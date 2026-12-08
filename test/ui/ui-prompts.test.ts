import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement, useLayoutEffect } from 'react';
import { App } from '../../src/ui/App.js';
import { TurnGate } from '../fixtures/agent.js';
import { fixture, readRecord, turns } from '../fixtures/coordinator.js';
import { png } from '../fixtures/png.js';
import {
  show,
  fake,
  prompts,
  ENTER,
  SHIFT_ENTER,
  DOWN,
  UP,
  tools,
  composerReady,
  draft,
  settle,
} from '../fixtures/ui.js';
import { until, within } from '../fixtures/within.js';

/** a small PNG written into `directory`, with the bracketed paste a terminal sends for its path. */
async function image(directory: string) {
  const bytes = png(16, 16);
  const path = join(directory, 'shot.png');
  await writeFile(path, bytes);

  return { bytes, paste: `\u001b[200~${path}\u001b[201~` };
}

/** the bytes of the images a turn was sent with. */
const delivered = (images: readonly string[] = []) =>
  Promise.all(images.map((path) => readFile(path)));

test('Escape returns a quiet reserved queue to the live composer', async () => {
  const { coordinator, a } = await fixture();
  const release = coordinator.reserveSource();
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));

  try {
    await coordinator.send('reserved draft');

    await until('reserved queue visible', () =>
      ui.text().includes('❯ reserved draft'),
    );

    ui.stdin.write('\u001b');

    await until(
      'returned to the composer',
      () =>
        !coordinator.snapshot.queue.length &&
        ui.text().includes('┃ reserved draft'),
    );

    release();
    assert.equal(a.inputs.length, 0);
  } finally {
    ui.unmount();
    await coordinator.close();
  }
});

test('Enter during a turn sends the draft and empties the composer', async () => {
  const { app, calls } = fake({ phase: 'running' });
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, 'hello');
    ui.stdin.write(ENTER);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', 'hello', { composer: true }]]);

    await until('the empty composer', () =>
      ui.text().includes('┃ Ask the agent'),
    );
  } finally {
    ui.unmount();
  }
});

test('queued prompts show above the command window with a hint, and ↑ on the first line takes them back ahead of the draft, where ↑ on a later line moves the cursor', async () => {
  const { app, calls } = fake({
    phase: 'running',
    queue: ['one', 'two\nlines'],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the queue', () => ui.text().includes('❯ two lines'));
    const lines = ui.text().split('\n');
    const window = lines.findIndex((line) => line.trim() === 'TOOLS');

    assert.deepEqual(
      lines.slice(window - 2, window).map((line) => line.trim()),
      ['❯ one', '❯ two lines'],
    );

    assert.ok(ui.text().includes('┃ Press ↑ to edit queued messages'));
    ui.stdin.write('first');
    ui.stdin.write(SHIFT_ENTER);
    ui.stdin.write('second');
    await until('the draft', () => ui.text().includes('┃ second'));
    ui.stdin.write(UP);
    await settle();
    assert.deepEqual(calls, []);
    ui.stdin.write(UP);
    await until('the queue taken back', () => !ui.text().includes('❯ one'));
    assert.deepEqual(calls, [['unqueue', 'one\ntwo\nlines\nfirst\nsecond']]);

    const rows = ['┃ one', '┃ two', '┃ lines', '┃ first', '┃ second'].map(
      (row) => ui.text().indexOf(row),
    );

    assert.ok(
      rows.every((row, index) => row >= 0 && row > (rows[index - 1] ?? -1)),
      ui.text(),
    );
  } finally {
    ui.unmount();
  }
});

test('a queued prompt with an image marker, taken back with ↑ and sent again, is delivered with its image', async () => {
  const { coordinator, a, project } = await fixture();
  const gate = new TurnGate();
  a.gate = gate;
  a.refuseSteer = true;
  const { bytes, paste } = await image(project);
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));
  const sending = coordinator.send('held turn');

  try {
    await within(gate.entered, 3000, 'the gated turn');
    ui.stdin.write('look');
    await until('the draft', () => ui.text().includes('┃ look'));
    ui.stdin.write(paste);
    await until('the marker', () => ui.text().includes('┃ look [Image #1]'));
    ui.stdin.write(ENTER);

    await until('the queued prompt', () =>
      ui.text().includes('❯ look [Image #1]'),
    );

    ui.stdin.write(UP);

    await until(
      'the prompt taken back',
      () =>
        !ui.text().includes('❯ look') &&
        ui.text().includes('┃ look [Image #1]'),
    );

    assert.deepEqual(coordinator.snapshot.queue, []);
    ui.stdin.write(ENTER);

    await until('the prompt queued again', () =>
      ui.text().includes('❯ look [Image #1]'),
    );

    gate.open();
    await within(sending, 5000, 'the queued turn');
    await until('the image prompt', () => a.inputs.length === 2);

    assert.deepEqual(turns(a), [
      ['held turn', undefined],
      ['look [Image #1]', undefined],
    ]);

    assert.deepEqual(await delivered(a.inputs[1]!.images), [bytes]);
    assert.deepEqual(a.steers, []);
  } finally {
    gate.open();
    await sending;
    ui.unmount();
    await coordinator.close();
  }
});

for (const [command, message] of [
  ['/task unexpected', 'Use /task, /task release or /task take <reference>.'],
  ['/new', 'Stop the current operation first'],
  ['/clear', 'Stop the current operation first'],
] as const)
  test(`${command} leaves queued prompts runnable`, async () => {
    const { coordinator, a } = await fixture();
    const gate = new TurnGate();
    a.gate = gate;
    a.refuseSteer = true;
    const ui = show(createElement(App, { coordinator, onExit: () => {} }));
    const sending = coordinator.send('held turn');

    try {
      await within(gate.entered, 3000, 'the gated turn');
      await coordinator.send('queued followup');

      await until('the queued followup', () =>
        ui.text().includes('❯ queued followup'),
      );

      ui.stdin.write(command);

      await until('the command in the composer', () =>
        ui.text().includes(`┃ ${command}`),
      );

      ui.stdin.write(ENTER);
      await until('the notice', () => ui.text().includes(message));
      gate.open();
      await within(sending, 5000, 'the queued turns');

      assert.deepEqual(turns(a), [
        ['held turn', undefined],
        ['queued followup', undefined],
      ]);

      assert.deepEqual(coordinator.snapshot.queue, []);
      assert.equal(coordinator.snapshot.error, undefined);
      assert.deepEqual(a.steers, []);
      assert.deepEqual(a.compactions, []);

      await until('the empty composer', () =>
        ui.text().includes('┃ Ask the agent'),
      );

      assert.ok(ui.text().includes(message), ui.text());
    } finally {
      gate.open();
      await sending;
      ui.unmount();
      await coordinator.close();
    }
  });

test('/model during a turn with a familiar running shows its pending choice and delivers queued input after the handoff', async () => {
  const { coordinator, a, b } = await fixture();
  const gate = new TurnGate();
  a.gate = gate;
  a.refuseSteer = true;
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));
  const sending = coordinator.send('held turn');

  // an agent-launched familiar dies with its session, so the choice waits instead of interrupting
  const familiar = (status: 'running' | 'completed') =>
    a.sessions.at(-1)!.options.onEvent({
      type: 'subagent',
      subagent: { id: 'native', name: 'native review', kind: 'review', status },
    });

  try {
    await within(gate.entered, 3000, 'the gated turn');
    familiar('running');
    ui.stdin.write('/model b:b-big');

    await until('the model command', () =>
      ui.text().includes('┃ /model b:b-big'),
    );

    ui.stdin.write(ENTER);

    await until('the pending model', () =>
      ui.text().includes('Pending: /model b:b-big'),
    );

    assert.equal(coordinator.snapshot.phase, 'running');
    assert.equal(b.sessions.length, 0);
    ui.stdin.write('queued followup');

    await until('the followup draft', () =>
      ui.text().includes('┃ queued followup'),
    );

    ui.stdin.write(ENTER);

    await until('the queued followup', () =>
      coordinator.snapshot.queue.includes('queued followup'),
    );

    familiar('completed');
    gate.open();

    await until('the destination turn', () =>
      b.inputs.some(({ prompt }) => prompt === 'queued followup'),
    );

    await until(
      'the completed batch',
      () =>
        coordinator.snapshot.phase === 'idle' &&
        !coordinator.snapshot.commandsPending,
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'b');
    assert.equal(b.sessions.at(-1)!.session.info.model, 'b-big');
    assert.deepEqual(turns(b), [['queued followup', undefined]]);
    assert.equal(coordinator.snapshot.pendingModel, undefined);
    assert.deepEqual(coordinator.snapshot.queue, []);
    assert.equal(coordinator.snapshot.error, undefined);
  } finally {
    gate.open();
    await sending;
    ui.unmount();
    await coordinator.close();
  }
});

test('a /sessions choice refused during a turn leaves queued prompts runnable', async () => {
  const { coordinator, a } = await fixture();
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));
  await coordinator.send('first prompt');
  await coordinator.newConversation();
  const { id } = coordinator.snapshot.conversation!;
  const gate = new TurnGate();
  a.gate = gate;
  a.refuseSteer = true;
  const sending = coordinator.send('held turn');

  try {
    await within(gate.entered, 3000, 'the gated turn');
    await coordinator.send('queued followup');

    await until('the queued followup', () =>
      ui.text().includes('❯ queued followup'),
    );

    ui.stdin.write('/sessions');

    await until('the command in the composer', () =>
      ui.text().includes('┃ /sessions'),
    );

    ui.stdin.write(ENTER);

    await until('the first conversation', () =>
      ui.text().includes('a · first prompt'),
    );

    ui.stdin.write('first prompt');
    ui.stdin.write(ENTER);

    await until('the notice', () =>
      ui.text().includes('Stop the current operation first'),
    );

    assert.equal(coordinator.snapshot.error, undefined);
    gate.open();
    await within(sending, 5000, 'the queued turns');
    assert.equal(coordinator.snapshot.conversation!.id, id);

    assert.deepEqual(turns(a), [
      ['first prompt', undefined],
      ['held turn', undefined],
      ['queued followup', undefined],
    ]);
  } finally {
    gate.open();
    await sending;
    ui.unmount();
    await coordinator.close();
  }
});

test('accepting failed-turn memory returns queued prompts ahead of the draft', async () => {
  const { coordinator, a } = await fixture();
  const gate = new TurnGate();
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));

  try {
    await until('the composer', () => ui.text().includes('┃ Ask the agent'));
    // the app batches snapshots on a 40 ms timer, which `flush` runs, and the recovery view's key guard is a 500 ms one
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const flush = () => {
      vi.advanceTimersByTime(40);

      return true;
    };

    a.gate = gate;
    a.failNext = true;
    a.refuseSteer = true;
    const sending = coordinator.send('remember-port');
    await within(gate.entered, 3000, 'the gated turn');
    await coordinator.send('/audit');
    await coordinator.send('queued followup');
    ui.stdin.write('unsent draft');
    await until('the draft', () => ui.text().includes('┃ unsent draft'));
    gate.open();
    await sending;

    await until(
      'the recovery page',
      () => flush() && ui.text().includes('Unfinished memory changes'),
    );

    vi.advanceTimersByTime(500);
    await settle();
    ui.stdin.write('a');
    const rows = ['┃ /audit', '┃ queued followup', '┃ unsent draft'];

    await until(
      'the restored draft',
      () => flush() && rows.every((row) => ui.text().includes(row)),
    );

    const offsets = rows.map((row) => ui.text().indexOf(row));

    assert.ok(
      offsets.every((offset, index) => offset > (offsets[index - 1] ?? -1)),
      ui.text(),
    );

    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(coordinator.snapshot.queue, []);
    assert.deepEqual(turns(a), [['remember-port', undefined]]);
    ui.stdin.write(ENTER);

    await until(
      'the explicit submission completes',
      () =>
        flush() && a.inputs.length > 1 && coordinator.snapshot.phase === 'idle',
    );

    assert.deepEqual(turns(a), [
      ['remember-port', undefined],
      ['/audit\nqueued followup\nunsent draft', undefined],
    ]);
  } finally {
    gate.open();
    ui.unmount();
    await coordinator.close();
  }
});

test('a queue longer than the free rows shows its first prompts and keeps the composer in view', async () => {
  const { app } = fake({
    phase: 'running',
    queue: Array.from({ length: 60 }, (_, index) => `prompt ${index}`),
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit: () => {} }),
    100,
    24,
  );

  try {
    await until('the queue', () => ui.text().includes('❯ prompt 0'));
    assert.ok(ui.text().includes('┃ Press ↑ to edit queued messages'));
    assert.ok(!ui.text().includes('❯ prompt 59'));
  } finally {
    ui.unmount();
  }
});

test('↑ in an open completion list leaves the queue', async () => {
  const { app, calls } = fake({ phase: 'running', queue: ['one'] });
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the queue', () => ui.text().includes('❯ one'));
    await draft(ui, '/');
    ui.stdin.write(UP);
    await settle();
    assert.deepEqual(calls, []);
    assert.ok(ui.text().includes('❯ one'));
  } finally {
    ui.unmount();
  }
});

test('Tab and ↑ in one read focus tools and leave the queue', async () => {
  const { app, calls } = fake({
    phase: 'running',
    items: tools('first'),
    queue: ['one'],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the queue', () => ui.text().includes('❯ one'));
    ui.stdin.write(`\t${UP}`);
    await until('the focused tools', () => ui.text().includes('TAB COMPOSE'));
    await settle();
    assert.deepEqual(calls, []);
    assert.ok(ui.text().includes('❯ one'));
  } finally {
    ui.unmount();
  }
});

test('↑ with nothing queued and no earlier prompts leaves the draft as typed', async () => {
  const { app, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, 'abc');
    ui.stdin.write(UP);
    await settle();
    assert.deepEqual(calls, []);
    assert.ok(ui.text().includes('┃ abc'));
  } finally {
    ui.unmount();
  }
});

test('↑ on the first line shows older prompts from this directory with the cursor at the end, and ↓ on the last line newer ones with the cursor at the start, back to the draft', async () => {
  const { app } = fake({});
  const { store } = prompts(['newer\nlines', 'older']);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    await draft(ui, 'draft');
    ui.stdin.write(UP);
    await until('the newer prompt', () => ui.text().includes('┃ newer'));
    ui.stdin.write(UP);
    await settle();
    assert.ok(!ui.text().includes('┃ older'), ui.text());
    ui.stdin.write(UP);
    await until('the older prompt', () => ui.text().includes('┃ older'));
    ui.stdin.write(DOWN);
    await until('the newer prompt again', () => ui.text().includes('┃ newer'));
    ui.stdin.write(DOWN);
    await settle();
    assert.ok(!ui.text().includes('┃ draft'), ui.text());
    ui.stdin.write(DOWN);
    await until('the draft again', () => ui.text().includes('┃ draft'));
  } finally {
    ui.unmount();
  }
});

test('an edit to a recalled prompt survives browsing and is sent and recorded, the recalled prompt stays as it was, and browsing then starts at the newest', async () => {
  const { app, calls } = fake({});
  const { store, added } = prompts(['first', 'second']);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write(UP);
    await until('the first prompt', () => ui.text().includes('┃ first'));
    ui.stdin.write(' edited');
    await until('the edit', () => ui.text().includes('┃ first edited'));
    ui.stdin.write(UP);
    await until('the second prompt', () => ui.text().includes('┃ second'));
    ui.stdin.write(DOWN);
    await until('the edit kept', () => ui.text().includes('┃ first edited'));
    ui.stdin.write(ENTER);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', 'first edited', { composer: true }]]);
    assert.deepEqual(added, [['/work', 'first edited']]);
    ui.stdin.write(UP);
    await until('the sent prompt', () => ui.text().includes('┃ first edited'));
    ui.stdin.write(UP);

    await until('the first prompt as it was', () =>
      /┃ first +┃/.test(ui.text()),
    );
  } finally {
    ui.unmount();
  }
});

test('a prompt with an image marker recalled with ↑ delivers its image again', async () => {
  const { coordinator, a, store, project } = await fixture();
  const { bytes, paste } = await image(project);
  const ui = show(createElement(App, { coordinator, store, onExit: () => {} }));

  try {
    await until('the composer', () => ui.text().includes('┃ Ask the agent'));
    ui.stdin.write('look');
    await until('the draft', () => ui.text().includes('┃ look'));
    ui.stdin.write(paste);
    await until('the marker', () => ui.text().includes('┃ look [Image #1]'));
    ui.stdin.write(ENTER);

    await until(
      'the first turn',
      () => a.inputs.length === 1 && coordinator.snapshot.phase === 'idle',
    );

    ui.stdin.write(UP);

    await until('the recalled prompt', () =>
      ui.text().includes('┃ look [Image #1]'),
    );

    ui.stdin.write(ENTER);
    await until('the second turn', () => a.inputs.length === 2);

    assert.deepEqual(turns(a), [
      ['look [Image #1]', undefined],
      ['look [Image #1]', undefined],
    ]);

    assert.deepEqual(await delivered(a.inputs[0]!.images), [bytes]);
    assert.deepEqual(await delivered(a.inputs[1]!.images), [bytes]);
  } finally {
    ui.unmount();
    await coordinator.close();
  }
});

test('a prompt and a Witch command are recorded once each, and neither a blank send nor a repeat of the newest is', async () => {
  const { app, calls } = fake({});
  const { store, added } = prompts([]);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write(ENTER);
    await draft(ui, 'hello');
    ui.stdin.write(ENTER);
    await until('the send', () => calls.some(([, text]) => text === 'hello'));
    ui.stdin.write(UP);
    await until('the recalled prompt', () => ui.text().includes('┃ hello'));
    ui.stdin.write(ENTER);

    await until(
      'the second send',
      () => calls.filter(([, text]) => text === 'hello').length === 2,
    );

    await draft(ui, '/model gpt');
    ui.stdin.write(ENTER);

    await until('the model', () =>
      calls.some(([name]) => name === 'selectModel'),
    );

    assert.deepEqual(added, [
      ['/work', 'hello'],
      ['/work', '/model gpt'],
    ]);
  } finally {
    ui.unmount();
  }
});

test('↑ takes queued prompts back before it shows earlier ones, and ↓ returns to them', async () => {
  const { app, calls } = fake({ phase: 'running', queue: ['queued'] });
  const { store } = prompts(['earlier']);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await until('the queue', () => ui.text().includes('❯ queued'));
    ui.stdin.write(UP);
    await until('the queue taken back', () => ui.text().includes('┃ queued'));
    assert.deepEqual(calls, [['unqueue', 'queued']]);
    ui.stdin.write(UP);
    await until('the earlier prompt', () => ui.text().includes('┃ earlier'));
    ui.stdin.write(DOWN);
    await until('the queue again', () => ui.text().includes('┃ queued'));
  } finally {
    ui.unmount();
  }
});

test('prompts that come back mid-browse end browsing and go ahead of the draft typed before it', async () => {
  const { app, coordinator } = fake({});
  const { store } = prompts(['one']);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    await draft(ui, 'draft');
    ui.stdin.write(UP);
    await until('the recalled prompt', () => ui.text().includes('┃ one'));
    coordinator.publish({ queue: ['late'] });
    await until('the returned prompt', () => ui.text().includes('┃ late'));

    const [late, typed] = ['┃ late', '┃ draft'].map((row) =>
      ui.text().indexOf(row),
    );

    assert.ok(late! >= 0 && typed! > late!, ui.text());
    assert.ok(!ui.text().includes('┃ one'), ui.text());
    ui.stdin.write(DOWN);
    ui.stdin.write(DOWN);
    await settle();
    assert.ok(ui.text().includes('┃ late'), ui.text());
  } finally {
    ui.unmount();
  }
});

test('an initial prompt sent mid-browse leaves the browsed prompt in place without a list, and comes back between it and the draft', async () => {
  const { app, coordinator, calls } = fake({ phase: 'starting' });
  const { store } = prompts(['/mo', 'older']);

  const ui = show(
    createElement(App, {
      coordinator: app,
      store,
      onExit: () => {},
      initialPrompt: 'say hello',
    }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write(UP);
    await until('the recalled command', () => ui.text().includes('┃ /mo'));
    coordinator.publish({ phase: 'idle' });

    await until('the initial prompt sent', () =>
      calls.some(([name]) => name === 'send'),
    );

    await settle();
    assert.ok(ui.text().includes('┃ /mo'), ui.text());
    assert.ok(!ui.text().includes('Choose model and reasoning'), ui.text());
    ui.stdin.write(UP);
    await until('the older prompt', () => ui.text().includes('┃ older'));
    ui.stdin.write(DOWN);
    await until('the command again', () => ui.text().includes('┃ /mo'));
    ui.stdin.write(DOWN);
    await until('the initial prompt', () => ui.text().includes('┃ say hello'));
    ui.stdin.write(DOWN);
    await until('the draft', () => ui.text().includes('┃ Ask the agent'));
  } finally {
    ui.unmount();
  }
});

test('an initial prompt sent after browsing back to the draft is the first prompt ↑ shows', async () => {
  const { app, coordinator, calls } = fake({ phase: 'starting' });
  const { store } = prompts(['newest', 'older']);

  const ui = show(
    createElement(App, {
      coordinator: app,
      store,
      onExit: () => {},
      initialPrompt: 'say hello',
    }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write(UP);
    await until('the newest prompt', () => ui.text().includes('┃ newest'));
    ui.stdin.write(DOWN);
    await until('the draft', () => ui.text().includes('┃ Ask the agent'));
    coordinator.publish({ phase: 'idle' });

    await until('the initial prompt sent', () =>
      calls.some(([name]) => name === 'send'),
    );

    ui.stdin.write(UP);
    await until('the initial prompt', () => ui.text().includes('┃ say hello'));
    ui.stdin.write(UP);

    await until('the newest prompt again', () =>
      ui.text().includes('┃ newest'),
    );

    ui.stdin.write(UP);
    await until('the older prompt', () => ui.text().includes('┃ older'));
  } finally {
    ui.unmount();
  }
});

test('a recalled prompt opens no completion list until it is edited, even with the cursor in its file token, so ↑ goes on to older prompts', async () => {
  const { app } = fake({}, ['src/a.ts']);
  const { store } = prompts(['@src/a.ts\nnext', '/mo', 'older']);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write(UP);
    await until('the prompt naming a file', () => ui.text().includes('┃ next'));
    ui.stdin.write(UP);
    await settle();
    assert.doesNotMatch(ui.text(), /^ *@src\/a\.ts *$/m);
    ui.stdin.write(UP);
    await until('the command', () => ui.text().includes('┃ /mo'));
    assert.ok(!ui.text().includes('Choose model and reasoning'), ui.text());
    ui.stdin.write(UP);
    await until('the older prompt', () => ui.text().includes('┃ older'));
    ui.stdin.write(DOWN);
    await until('the command again', () => ui.text().includes('┃ /mo'));
    ui.stdin.write('\u001b[F');
    ui.stdin.write('d');

    await until('the list once edited', () =>
      ui.text().includes('Choose model and reasoning'),
    );
  } finally {
    ui.unmount();
  }
});

test('a conversation switch starts browsing again at the newest prompt as recorded, and the conversation left gets back the draft typed before browsing', async () => {
  const { app, coordinator } = fake({});
  const { store } = prompts(['one', 'two']);
  const conversation = coordinator.snapshot.conversation!;

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    await draft(ui, 'draft');
    ui.stdin.write(UP);
    await until('the newest prompt', () => ui.text().includes('┃ one'));
    ui.stdin.write(' edited');
    await until('the edit', () => ui.text().includes('┃ one edited'));
    ui.stdin.write(UP);
    await until('the older prompt', () => ui.text().includes('┃ two'));
    coordinator.publish({ conversation: { ...conversation, id: 'c2' } });

    await until('the next conversation', () =>
      ui.text().includes('┃ Ask the agent'),
    );

    ui.stdin.write(DOWN);
    await settle();
    assert.ok(ui.text().includes('┃ Ask the agent'), ui.text());
    ui.stdin.write(UP);

    await until('the newest prompt as recorded', () =>
      /┃ one +┃/.test(ui.text()),
    );

    coordinator.publish({ conversation });
    await until('the draft back', () => ui.text().includes('┃ draft'));
  } finally {
    ui.unmount();
  }
});

test('a draft holding an image marker, left for another conversation and back, delivers the image when sent', async () => {
  const { coordinator, a, project } = await fixture();
  const { bytes, paste } = await image(project);
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));

  try {
    const original = coordinator.snapshot.conversation!.id;
    await until('the composer', () => ui.text().includes('┃ Ask the agent'));
    ui.stdin.write('look');
    await until('the draft', () => ui.text().includes('┃ look'));
    ui.stdin.write(paste);
    await until('the marker', () => ui.text().includes('┃ look [Image #1]'));
    await coordinator.newConversation();

    await until('the next conversation', () =>
      ui.text().includes('┃ Ask the agent'),
    );

    await coordinator.selectConversation(original);

    await until('the draft back', () =>
      ui.text().includes('┃ look [Image #1]'),
    );

    ui.stdin.write(ENTER);
    await until('the image prompt', () => a.inputs.length === 1);
    assert.deepEqual(turns(a), [['look [Image #1]', undefined]]);
    assert.deepEqual(await delivered(a.inputs[0]!.images), [bytes]);
  } finally {
    ui.unmount();
    await coordinator.close();
  }
});

test('an idle queue delivery still owns stays queued, and comes back to the composer once delivery lets go', async () => {
  const { app, coordinator, calls } = fake({
    queue: ['held'],
    queueOwned: true,
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the queue', () => ui.text().includes('❯ held'));
    // the take-back is rechecked on every snapshot, so a later one on screen means the recheck ran while delivery still owned the queue
    coordinator.publish({ usage: { context: 9 } });
    await until('a later snapshot', () => ui.text().includes('CTX 9%'));
    assert.deepEqual(calls, []);
    coordinator.publish({ queueOwned: false });
    await until('the queue taken back', () => calls.length > 0);
    assert.deepEqual(calls, [['unqueue', 'held']]);

    await until('the queue in the composer', () =>
      ui.text().includes('┃ held'),
    );
  } finally {
    ui.unmount();
  }
});

test('an error hands the queue back even while delivery owned it', async () => {
  const { app, calls } = fake({
    phase: 'error',
    error: 'Restart Witch',
    queue: ['held'],
    queueOwned: true,
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the queue taken back', () => calls.length > 0);
    assert.deepEqual(calls, [['unqueue', 'held']]);

    await until('the queue in the composer', () =>
      ui.text().includes('┃ held'),
    );
  } finally {
    ui.unmount();
  }
});

test('a taken-back prompt waits while the draft is a Witch command, goes ahead of the draft once an edit makes it safe, and a later one reaches a safe draft at once', async () => {
  const { coordinator, root } = await fixture();
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));

  try {
    await until('the composer', () => ui.text().includes('┃ Ask the agent'));
    ui.stdin.write('/compact');
    await until('the typed command', () => ui.text().includes('┃ /compact'));
    coordinator.takeBack('taken');
    // the composer's check of the filled slot has run once a later render commits
    ui.stdin.write(' x');

    await until('the next keystrokes', () =>
      ui.text().includes('┃ /compact x'),
    );

    assert.equal(coordinator.snapshot.takenBack, 'taken');
    assert.equal(ui.text().includes('┃ taken'), false);
    ui.stdin.write('\u007f\u007f\u007f');

    await until('the taken-back prompt ahead of the draft', () => {
      const text = ui.text();

      return (
        text.includes('┃ taken') &&
        text.indexOf('┃ taken') < text.indexOf('┃ /compac')
      );
    });

    const id = coordinator.snapshot.conversation!.id;

    await until('the merged draft saved', async () => {
      const { takenBack, draft } = await readRecord(root, id);

      return takenBack === undefined && draft === 'taken\n/compac';
    });

    coordinator.takeBack('again');
    await until('the later prompt', () => ui.text().includes('┃ again'));
    assert.equal(ui.text().split('taken').length, 2);
    assert.equal(coordinator.snapshot.takenBack, undefined);
  } finally {
    ui.unmount();
    await coordinator.close();
  }
});

const foo = [{ name: 'foo', description: 'Foo' }];

const ahead = (text: string, first: string, second: string) =>
  text.includes(first) && text.indexOf(first) < text.indexOf(second);

for (const { hold, held, release, returned } of [
  {
    hold: 'a typed Witch command until an error',
    held: { draft: '/compact' },
    release: { phase: 'error' as const, error: 'Restart Witch' },
    returned: 'held\n/compact y',
  },
  {
    hold: 'a command batch until it releases',
    held: { commandsPending: true },
    release: { commandsPending: false },
    returned: 'held\ny',
  },
  {
    hold: 'compaction until it clears',
    held: { pendingCompaction: true },
    release: { pendingCompaction: false },
    returned: 'held\ny',
  },
])
  test(`a taken-back prompt waits behind ${hold}, then goes ahead of the draft`, async () => {
    const { app, coordinator, calls } = fake({ ...held, takenBack: 'held' });
    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await until('the composer', () => ui.text().includes('┃'));
      // the composer's first check has run once a later render commits
      ui.stdin.write(held.draft ? ' y' : 'y');

      await until('the keystrokes', () =>
        ui.text().includes(held.draft ? '┃ /compact y' : '┃ y'),
      );

      assert.deepEqual(calls, []);
      coordinator.publish(release);

      await until('the prompt ahead of the draft', () =>
        ahead(ui.text(), '┃ held', held.draft ? '┃ /compact y' : '┃ y'),
      );

      assert.deepEqual(calls, [['giveBack', returned]]);
    } finally {
      ui.unmount();
    }
  });

test('a taken-back prompt waits when going ahead would make a safe draft run a Witch command', async () => {
  const { app, calls } = fake({
    draft: '/foo /compact',
    skills: foo,
    takenBack: 'look',
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the draft', () => ui.text().includes('┃ /foo /compact'));
    ui.stdin.write(' y');

    await until('the keystrokes', () =>
      ui.text().includes('┃ /foo /compact y'),
    );

    assert.deepEqual(calls, []);
    assert.equal(ui.text().includes('┃ look'), false);
  } finally {
    ui.unmount();
  }
});

for (const slot of ['queue', 'takenBack'] as const)
  test(`a ${slot === 'queue' ? 'queued' : 'taken-back'} prompt held behind a typed Witch command comes back once a skill makes the merge safe`, async () => {
    const { app, coordinator, calls } = fake({
      draft: '/foo /compact',
      ...(slot === 'queue' ? { queue: ['look `'] } : { takenBack: 'look `' }),
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await until('the draft', () => ui.text().includes('┃ /foo /compact'));
      // the composer's first check has run once a later render commits
      ui.stdin.write(' y');

      await until('the keystrokes', () =>
        ui.text().includes('┃ /foo /compact y'),
      );

      assert.deepEqual(calls, []);
      coordinator.publish({ skills: foo });

      await until('the prompt ahead of the draft', () =>
        ahead(ui.text(), '┃ look `', '┃ /foo /compact y'),
      );

      assert.deepEqual(calls, [
        [slot === 'queue' ? 'unqueue' : 'giveBack', 'look `\n/foo /compact y'],
      ]);
    } finally {
      ui.unmount();
    }
  });

for (const slot of ['queue', 'takenBack'] as const)
  test(`a ${slot === 'queue' ? 'queued' : 'taken-back'} prompt the coordinator refuses to hand over stays out of the composer`, async () => {
    const { app, coordinator, calls } = fake(
      slot === 'queue' ? { queue: ['held'] } : { takenBack: 'held' },
    );

    Object.assign(coordinator, {
      unqueue: () => {
        calls.push(['unqueue']);

        return [];
      },
      giveBack: () => {
        calls.push(['giveBack']);

        return false;
      },
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await until('the refused handoff', () => calls.length > 0);
      ui.stdin.write('y');
      await until('the keystroke', () => ui.text().includes('┃ y'));
      assert.equal(ui.text().includes('┃ held'), false);
    } finally {
      ui.unmount();
    }
  });

test("a queue a stale ↑ can't take goes to the composer of the conversation that owns it", async () => {
  const { app, coordinator, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the composer', () => ui.text().includes('┃ Ask the agent'));

    coordinator.publish({
      conversation: { ...coordinator.snapshot.conversation!, id: 'd' },
      queue: ['held'],
    });

    // read before the switch renders, as keys in one read are
    ui.stdin.write(UP);

    await until('the queue in the composer', () =>
      ui.text().includes('┃ held'),
    );

    assert.deepEqual(calls, [['unqueue', 'held']]);
  } finally {
    ui.unmount();
  }
});

test('a taken-back prompt one conversation refused goes to the composer of the next one holding it', async () => {
  const { app, coordinator, calls } = fake({ takenBack: 'held' });
  const give = coordinator.giveBack;
  let closing = true;

  Object.assign(coordinator, {
    giveBack: (id: string, draft: string) => {
      if (!closing) return give(id, draft);

      calls.push(['refused', draft]);

      return false;
    },
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the composer', () => ui.text().includes('┃ Ask the agent'));
    // the composer's first check has run once a later render commits
    ui.stdin.write('y');
    await until('the keystroke', () => ui.text().includes('┃ y'));
    closing = false;

    coordinator.publish({
      conversation: { ...coordinator.snapshot.conversation!, id: 'd' },
      // the same draft, so only the conversation changes
      draft: 'y',
    });

    await until('the prompt in the composer', () =>
      ahead(ui.text(), '┃ held', '┃ y'),
    );

    assert.deepEqual(calls[0], ['refused', 'held']);
    assert.deepEqual(calls.at(-1), ['giveBack', 'held\ny']);
  } finally {
    ui.unmount();
  }
});

test('a taken-back prompt waits for a command the initial prompt starts in the same render', async () => {
  const { app, coordinator, calls } = fake({ takenBack: 'held' });
  const compacted = Promise.withResolvers<boolean>();

  Object.assign(coordinator, {
    compact: () => {
      calls.push(['compact']);

      return compacted.promise;
    },
  });

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      initialPrompt: '/compact',
    }),
  );

  try {
    await until('the command', () => calls.length > 0);
    // the composer's check has run against the held commit once a later render commits
    ui.stdin.write('y');
    await until('the keystroke', () => ui.text().includes('┃ y'));
    assert.deepEqual(calls, [['compact']]);
    compacted.resolve(true);

    await until('the prompt handed back', () =>
      ahead(ui.text(), '┃ held', '┃ y'),
    );

    assert.deepEqual(calls, [['compact'], ['giveBack', 'held\ny']]);
  } finally {
    compacted.resolve(true);
    ui.unmount();
  }
});

test('a taken-back prompt comes back once a command the initial prompt starts ends before the next render', async () => {
  const { app, coordinator, calls } = fake({ takenBack: 'held' });
  const give = coordinator.giveBack;
  // the command's hold has to be released when the composer takes the prompt
  const held: boolean[] = [];

  Object.assign(coordinator, {
    giveBack: (id: string, draft: string) => {
      held.push(coordinator.snapshot.commandsPending);

      return give(id, draft);
    },
  });

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      initialPrompt: '/compact',
    }),
  );

  try {
    await until('the prompt in the composer', () =>
      ui.text().includes('┃ held'),
    );

    assert.deepEqual(calls, [['compact'], ['giveBack', 'held']]);
    assert.deepEqual(held, [false]);
  } finally {
    ui.unmount();
  }
});

test('a take-back published for the next conversation before the composer checks stays with that conversation', async () => {
  const { app, coordinator, calls } = fake({});

  // a parent's layout effect runs before the composer's own effects, as a switch published mid-commit would
  function Switching() {
    useLayoutEffect(() => {
      coordinator.publish({
        conversation: { ...coordinator.snapshot.conversation!, id: 'd' },
        takenBack: 'held',
      });
    }, []);

    return createElement(App, { coordinator: app, onExit: () => {} });
  }

  const ui = show(createElement(Switching));

  try {
    await until('the prompt in the composer', () =>
      ui.text().includes('┃ held'),
    );

    assert.deepEqual(calls, [['giveBack', 'held']]);
  } finally {
    ui.unmount();
  }
});

test('a returned queue comes back once a command the initial prompt starts ends before the next render', async () => {
  const { app, coordinator, calls } = fake({ queue: ['held'] });
  const take = coordinator.unqueue;
  // the command's hold has to be released when the composer takes the queue
  const held: boolean[] = [];

  Object.assign(coordinator, {
    unqueue: (id: string, draft: string) => {
      held.push(coordinator.snapshot.commandsPending);

      return take(id, draft);
    },
  });

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      initialPrompt: '/compact',
    }),
  );

  try {
    await until('the queue in the composer', () =>
      ui.text().includes('┃ held'),
    );

    assert.deepEqual(calls, [['compact'], ['unqueue', 'held']]);
    assert.deepEqual(held, [false]);
  } finally {
    ui.unmount();
  }
});
