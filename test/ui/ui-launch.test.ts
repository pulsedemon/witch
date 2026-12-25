import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Coordinator } from '../../src/core/coordinator.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import { App } from '../../src/ui/App.js';
import {
  show,
  fake,
  composerReady,
  draft,
  commands,
  settle,
} from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';
import { unitFixture } from '../fixtures/coordinator.js';
import { record } from '../fixtures/store.js';

test('startup reports missing conversation directories without blocking the initial prompt', async () => {
  const f = await unitFixture();
  await f.coordinator.close();
  const missing = join(f.root, 'missing checkout');

  for (const id of ['old-one', 'old-two'])
    await (await f.store.create(record(id, missing))).close();

  const coordinator = new Coordinator(f.store, f.memory, [
    { adapter: f.a, executable: 'a' },
  ]);

  const ui = show(
    createElement(App, {
      coordinator,
      store: f.store,
      initialPrompt: 'start once',
      onExit: () => {},
    }),
  );

  try {
    await coordinator.initialize(f.project);

    await until(
      'the completed initial prompt',
      () => f.a.inputs.length === 1 && coordinator.snapshot.phase === 'idle',
    );

    const notices = coordinator.snapshot.items.filter(
      (item) =>
        item.kind === 'notice' && item.text.includes('--recover-directory'),
    );

    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.text.includes(missing));
    assert.match(notices[0]!.text, /2 conversation\(s\)/);
    assert.ok(!notices[0]!.text.includes(f.project));
    assert.equal(coordinator.snapshot.error, undefined);

    assert.equal(
      f.a.inputs.filter(({ prompt }) => prompt.endsWith('start once')).length,
      1,
    );

    ui.stdin.write('still typing');

    await until('the usable composer', () =>
      ui.text().includes('still typing'),
    );

    assert.equal(f.a.inputs.length, 1);
  } finally {
    ui.unmount();
    await coordinator.close();
  }
});

for (const unreadable of [false, true]) {
  test(`startup ${unreadable ? 'inspection errors' : 'missing-directory notices'} do not become saved conversation history`, async () => {
    const f = await unitFixture();
    const previous = f.coordinator.snapshot.conversation!.id;

    try {
      await f.coordinator.send('previous task');
    } finally {
      await f.coordinator.close();
    }

    const history = join(
      f.root,
      'state/conversations',
      previous,
      'history.jsonl',
    );

    const original = await readFile(history);
    const modified = (await stat(history)).mtimeMs;
    const parent = join(f.root, 'old parent');
    await mkdir(parent);

    await (
      await f.store.create(record('missing', join(parent, 'missing checkout')))
    ).close();

    if (unreadable) await chmod(parent, 0);

    try {
      const coordinator = new Coordinator(f.store, f.memory, [
        { adapter: f.a, executable: 'a' },
      ]);

      const ui = show(
        createElement(App, {
          coordinator,
          store: f.store,
          onExit: () => {},
        }),
      );

      try {
        await coordinator.initialize(f.project);

        await until('the visible startup notice', () =>
          ui
            .text()
            .replace(/\s+/g, ' ')
            .includes(unreadable ? 'Could not inspect' : '--recover-directory'),
        );

        assert.equal(coordinator.snapshot.error, undefined);
        assert.equal(f.a.inputs.length, 1);

        assert.deepEqual(
          (await coordinator.conversations()).map(({ id }) => id),
          [previous],
        );

        ui.stdin.write('still typing');

        await until('the usable composer', () =>
          ui.text().includes('still typing'),
        );

        // a saved draft would make the new conversation resumable
        ui.stdin.write('\u0015');

        await until(
          'the cleared composer',
          () => !ui.text().includes('still typing'),
        );
      } finally {
        ui.unmount();
        await coordinator.close();
      }

      const continued = await f.reopen();

      try {
        assert.equal(continued.snapshot.conversation!.id, previous);
        assert.deepEqual(await readFile(history), original);
        assert.equal((await stat(history)).mtimeMs, modified);
        assert.equal(f.a.inputs.length, 1);
      } finally {
        await continued.close();
      }
    } finally {
      if (unreadable) await chmod(parent, 0o700);
    }
  });
}

for (const cleanup of [false, true]) {
  test(`an initial prompt is sent once when ${cleanup ? 'merge cleanup' : 'the load'} ends idle with nothing reported`, async () => {
    const { app, coordinator, calls } = fake({ phase: 'starting' });

    const ui = show(
      createElement(App, {
        coordinator: app,
        onExit: () => {},
        initialPrompt: 'say hello',
      }),
    );

    try {
      await composerReady(ui);

      if (cleanup) {
        coordinator.publish({ phase: 'cleaning' });
        await until('cleanup', () => ui.text().startsWith(' CLEANING'));
        await settle();
        assert.deepEqual(calls, []);
        assert.ok(!ui.text().includes('say hello'));
      }

      coordinator.publish({ phase: 'idle' });
      await until('the send', () => calls.some(([name]) => name === 'send'));
      assert.ok(ui.text().includes('Ask the agent, or type /help'));
      assert.ok(!ui.text().includes('say hello'));
      coordinator.publish({ phase: 'running' });
      await until('running', () => ui.text().startsWith(' RUNNING'));
      coordinator.publish({ phase: 'idle' });
      await until('idle again', () => !ui.text().startsWith(' RUNNING'));
      await settle();

      assert.deepEqual(
        calls.filter(([name]) => name === 'send'),
        [['send', 'say hello', { composer: false }]],
      );
    } finally {
      ui.unmount();
    }
  });
}

test('a prompt sent while the load connects goes after the initial prompt, which stays out of the draft', async () => {
  const { app, coordinator, calls } = fake({ phase: 'starting' });

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      initialPrompt: 'say hello',
    }),
  );

  try {
    await composerReady(ui);
    await draft(ui, 'and then this');
    ui.stdin.write('\r');
    await until('the sends', () => calls.length > 1);
    coordinator.publish({ phase: 'running' });
    await until('running', () => ui.text().startsWith(' RUNNING'));
    await settle();

    assert.deepEqual(calls, [
      ['send', 'say hello', { composer: false }],
      ['send', 'and then this', { composer: true }],
    ]);

    assert.ok(!ui.text().includes('say hello'));
  } finally {
    ui.unmount();
  }
});

for (const [name, update, focusTools] of [
  [
    'recovery',
    {
      phase: 'recovery',
      recovery: {
        kind: 'pending',
        identity: 'shown',
        paths: [],
        diff: 'x',
        root: '/m',
      },
    },
    false,
  ],
  [
    'a launch report',
    { phase: 'idle', error: 'These conversations need attention.' },
    false,
  ],
  [
    'a failed open',
    { phase: 'error', error: 'Open failed.', conversation: undefined },
    false,
  ],
  ['a load that ends with tools focused', { phase: 'idle' }, true],
] as const) {
  test(`an initial prompt stays in the composer after ${name}`, async () => {
    const { app, coordinator, calls } = fake({ phase: 'starting' });

    const ui = show(
      createElement(App, {
        coordinator: app,
        onExit: () => {},
        initialPrompt: 'say hello',
      }),
    );

    try {
      await composerReady(ui);

      if (focusTools) {
        ui.stdin.write('\t');
        await until('tool focus', () => ui.text().includes('ESC LEAVE TOOLS'));
      }

      coordinator.publish(update as Partial<Snapshot>);

      if (update.phase === 'recovery') {
        await until('recovery', () => ui.text().startsWith(' RECOVERY'));
        coordinator.publish({ phase: 'idle', recovery: undefined });
      }

      await until('the seeded composer', () =>
        ui.text().includes('┃ say hello'),
      );

      assert.deepEqual(
        calls.filter(([call]) => call === 'send'),
        [],
      );
    } finally {
      ui.unmount();
    }
  });
}

test('an initial prompt that comes back to the composer goes ahead of a draft typed while connecting', async () => {
  const { app, coordinator } = fake({ phase: 'starting' });

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      initialPrompt: 'say hello',
    }),
  );

  try {
    await composerReady(ui);
    await draft(ui, 'typed');

    coordinator.publish({
      phase: 'idle',
      error: 'These conversations need attention.',
    });

    await until('the seeded composer', () => ui.text().includes('┃ say hello'));
    const text = ui.text();
    assert.ok(text.indexOf('┃ say hello') < text.indexOf('┃ typed'));
  } finally {
    ui.unmount();
  }
});

test('queued prompts left at idle or in an error come back ahead of the draft, also while a view covers the composer', async () => {
  for (const [phase, covered] of [
    ['idle', false],
    ['idle', true],
    ['error', false],
  ] as const) {
    const { app, coordinator, calls } = fake({ phase: 'running' });
    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await draft(ui, 'newer');

      if (covered) await commands(ui);

      coordinator.publish({
        phase,
        queue: ['hello'],
        ...(phase === 'error' ? { error: 'Restart Witch.' } : {}),
      });

      await until('the queue taken back', () => calls.length > 0);

      if (covered) ui.stdin.write('\u001b');

      await until('the queued prompt', () => ui.text().includes('┃ hello'));
      assert.ok(ui.text().indexOf('┃ hello') < ui.text().indexOf('┃ newer'));
      assert.deepEqual(calls, [['unqueue', 'hello\nnewer']]);
    } finally {
      ui.unmount();
    }
  }
});

test('a reopened conversation puts its saved queue ahead of its saved draft, also while a view covers the composer', async () => {
  const { app, coordinator, calls } = fake({ phase: 'starting' });
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await commands(ui);

    coordinator.publish({
      phase: 'idle',
      conversation: { ...coordinator.snapshot.conversation!, id: 'reopened' },
      queue: ['p1'],
      draft: 'x',
    });

    await until('the queue taken back', () => calls.length > 0);
    assert.deepEqual(calls, [['unqueue', 'p1\nx']]);
    ui.stdin.write('\u001b');
    await until('the composer', () => ui.text().includes('┃ x'));
    assert.ok(ui.text().indexOf('┃ p1') < ui.text().indexOf('┃ x'));
  } finally {
    ui.unmount();
  }
});

test('the composer takes typing while an open conversation connects, and none before the load opens one', async () => {
  for (const open of [true, false]) {
    const { app } = fake({
      phase: 'starting',
      ...(open ? {} : { conversation: undefined }),
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      ui.stdin.write('hello');

      if (open) await until('hello', () => ui.text().includes('┃ hello'));
      else await settle();

      assert.equal(ui.text().includes('┃ hello'), open);
    } finally {
      ui.unmount();
    }
  }
});
