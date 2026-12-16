import assert from 'node:assert/strict';
import { createElement } from 'react';
import { beforeEach, test, vi } from 'vitest';
import type { DisplayItem } from '../../src/core/state.js';
import { App } from '../../src/ui/App.js';
import { Screen } from '../../src/ui/terminal/screen.js';
import { unitFixture, when } from '../fixtures/coordinator.js';
import { fake, drag, left, ENTER, SHIFT_ENTER } from '../fixtures/ui.js';
import type { Terminal } from '../fixtures/ui-act.js';
import { advance, change, mount, write } from '../fixtures/ui-act.js';
import { CMD_C } from '../fixtures/ui-transcript.js';

const reminder = 'Earlier messages shown here';
const wheelUp = '\u001b[<64;5;5M';
const wheelDown = '\u001b[<65;5;5M';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

const marker = (id: string): DisplayItem => ({
  id,
  kind: 'notice',
  text: 'Context cleared.',
  cwd: '/work',
  contextCleared: true,
});

const message = (id: string, text = id): DisplayItem => ({
  id,
  kind: 'assistant',
  text,
  cwd: '/work',
});

async function submit(ui: Terminal, text: string) {
  await write(ui, text);
  assert.ok(ui.text().includes(`┃ ${text}`), ui.text());
  await write(ui, ENTER);
}

test('clear runs in the current conversation and its visible boundary survives reopening', async () => {
  const f = await unitFixture();
  let c = f.coordinator;
  let ui: Terminal | undefined;

  try {
    await c.send('earlier context');
    const id = c.snapshot.conversation!.id;
    const native = c.snapshot.native!.id;

    ui = await mount(
      createElement(App, { coordinator: c, onExit: () => {} }),
      80,
      25,
    );

    assert.match(ui.text(), /earlier context/);
    await submit(ui, '/clear');

    await when(
      c,
      () => c.snapshot.phase === 'idle' && c.snapshot.native!.id !== native,
    );

    await advance(40);
    assert.match(ui.text(), /Context cleared\./);
    assert.ok(ui.text().includes(reminder));
    assert.equal(c.snapshot.conversation!.id, id);
    assert.equal(f.a.inputs.length, 1);
    assert.match(ui.text(), /earlier context/);
    await change(ui.unmount);
    await c.close();
    c = await f.reopen();

    ui = await mount(
      createElement(App, { coordinator: c, onExit: () => {} }),
      80,
      25,
    );

    assert.match(ui.text(), /Context cleared\./);
    assert.ok(ui.text().includes(reminder));
    assert.match(ui.text(), /earlier context/);
  } finally {
    if (ui) await change(ui.unmount);

    await c.close();
  }
});

test('clear dispatches locally, discards prose and appears in help', async () => {
  const { app, calls } = fake({});

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    assert.ok(ui.text().includes('Ask the agent'), 'composer');
    await submit(ui, '/clear');
    assert.deepEqual(calls, [['clear']]);
    await submit(ui, '/clear extra');
    assert.deepEqual(calls, [['clear'], ['clear']]);
    await submit(ui, '/help');

    assert.ok(
      ui.text().includes('/clear  Clear agent context'),
      'help with clear',
    );

    assert.equal(
      calls.some(([name]) => name === 'send'),
      false,
    );
  } finally {
    await change(ui.unmount);
  }
});

test('the reminder stays stable when its row displaces the last archived row', async () => {
  // the post-clear rows leave exactly one archived row in the unpinned 13-row viewport
  const items = [
    message('old'),
    marker('clear'),
    message('one'),
    message('two'),
    message('three', 'three\nextra'),
  ];

  const { app, coordinator } = fake({ items });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    80,
    24,
  );

  try {
    assert.ok(ui.text().includes(reminder), 'pinned last-row reminder');

    for (let i = 0; i < 3; i++) {
      coordinator.publish({ usage: { context: i } });
      await advance(40);
      assert.ok(ui.text().includes(`CTX ${i}%`), `context ${i}`);
      assert.match(ui.text(), /Earlier messages shown here/);

      assert.equal(
        ui
          .text()
          .split('\n')
          .filter((line) => line.includes(reminder)).length,
        1,
      );
    }

    await change(() => {
      ui.stdin.write('draft');
      ui.stdin.write(SHIFT_ENTER);
    });

    assert.ok(
      !ui.text().includes(reminder),
      'a smaller viewport has no archived rows',
    );

    await write(ui, '\u007f');

    assert.ok(
      ui.text().includes(reminder),
      'the original viewport needs the reminder again',
    );

    coordinator.publish({ items: [...items, message('four')] });
    await advance(40);

    assert.ok(
      !ui.text().includes(reminder),
      'new rows move the boundary above the viewport',
    );
  } finally {
    await change(ui.unmount);
  }
});

test('only the latest clear boundary controls the reminder while scrolling', async () => {
  const lines = (name: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${name} ${i}`).join('\n\n');

  const { app } = fake({
    items: [
      message('first', lines('before-first-clear', 30)),
      marker('first-clear'),
      message('middle', lines('between-clears', 40)),
      marker('second-clear'),
      message('latest', lines('after-last-clear', 30)),
    ],
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    80,
    24,
  );

  try {
    assert.ok(ui.text().includes('after-last-clear 29'), 'latest output');
    assert.ok(!ui.text().includes(reminder));
    await write(ui, wheelUp.repeat(55));
    assert.ok(ui.text().includes('between-clears'), 'history between clears');
    assert.match(ui.text(), /Earlier messages shown here/);
    assert.doesNotMatch(ui.text(), /before-first-clear/);
    await write(ui, wheelDown.repeat(100));

    assert.ok(
      ui.text().includes('after-last-clear 29') &&
        !ui.text().includes(reminder),
      'back at the latest output',
    );
  } finally {
    await change(ui.unmount);
  }
});

test('an empty clear and a transcript with no clear have no archived-row reminder', async () => {
  const { app, coordinator } = fake({ items: [message('ordinary')] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    assert.ok(ui.text().includes('ordinary'), 'ordinary history');
    assert.ok(!ui.text().includes(reminder));
    coordinator.publish({ items: [marker('empty-clear'), message('fresh')] });
    await advance(40);
    assert.ok(ui.text().includes('fresh'), 'fresh history');
    assert.ok(!ui.text().includes(reminder));
  } finally {
    await change(ui.unmount);
  }
});

test('batched drag events keep their row coordinates when scrolling removes the reminder', async () => {
  const { app } = fake({
    items: [
      message('old', 'old alpha'),
      marker('clear'),
      ...Array.from({ length: 8 }, (_, i) =>
        message(`fresh-${i}`, `fresh line ${i}`),
      ),
    ],
  });

  const copied: string[] = [];

  const ui = await mount(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      copy: (text) => copied.push(text),
    }),
    80,
    24,
  );

  try {
    assert.ok(ui.text().includes('fresh line 7'), 'latest rows');
    await write(ui, wheelUp.repeat(40));
    assert.ok(ui.text().includes('old alpha'), 'archived first row');

    await write(
      ui,
      left('press', 0, 3) +
        left('drag', 8, 14).repeat(4) +
        left('drag', 8, 12) +
        left('release', 8, 12) +
        CMD_C,
    );

    assert.equal(copied.length, 1);

    assert.equal(
      copied[0],
      'old alpha\n\nContext cleared.\n\nAssistant\nfresh line 0\n\nAssistant\nfresh line 1\n\nAssistant\nfresh line 2\n\nAssistant\nfresh li',
    );
  } finally {
    await change(ui.unmount);
  }
});

test('the reminder preserves archived colors, selection and hyperlink coordinates after expansion and resize', async () => {
  const old: DisplayItem = {
    id: 'old',
    kind: 'user',
    text: '**old alpha** [archive](https://example.com/archive)',
    cwd: '/work',
  };

  const tool: DisplayItem = {
    id: 'tool',
    kind: 'tool',
    title: 'old tool',
    text: 'retained tool output',
    cwd: '/work',
    done: true,
  };

  const { app, coordinator } = fake({ items: [old, tool] });
  const copied: string[] = [];

  const ui = await mount(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      copy: (text) => copied.push(text),
    }),
    80,
    25,
  );

  const copy = async (text: string) => {
    const lines = ui.text().split('\n');
    const row = lines.findIndex((line) => line.includes(text));
    assert.ok(row >= 0, ui.text());
    const column = lines[row]!.indexOf(text);
    const count = copied.length;

    await change(() => {
      drag(ui, [column, row], [column + text.length - 1, row]);
      ui.stdin.write(CMD_C);
    });

    assert.equal(copied.length, count + 1);
    assert.equal(copied.at(-1), text);
  };

  try {
    assert.ok(ui.text().includes('old alpha'), 'old colored row');

    const color = ui
      .frame()
      .split('\n')
      .find((line) => line.includes('old alpha'));

    assert.ok(color);

    coordinator.publish({
      items: [old, tool, marker('clear'), message('fresh', 'fresh beta')],
    });

    await advance(40);
    assert.ok(ui.text().includes(reminder), 'pinned history');

    assert.equal(
      ui
        .frame()
        .split('\n')
        .find((line) => line.includes('old alpha')),
      color,
    );

    await copy('old alpha');
    await copy('fresh beta');
    await write(ui, `\t${ENTER}`);

    assert.ok(
      ui.text().includes('retained tool output'),
      'expanded retained tool',
    );

    await change(() => ui.resize(60));

    assert.ok(
      ui.text().includes('retained tool output') &&
        ui.text().includes('old alpha') &&
        ui
          .text()
          .split('\n')
          .every((line) => line.length <= 60),
      'resized retained tool',
    );

    const screen = new Screen({ columns: 60, rows: 25 });
    screen.write(ui.frame());
    const rows = ui.text().split('\n');
    const row = rows.findIndex((line) => line.includes('archive'));
    const column = rows[row]!.indexOf('archive');
    assert.equal(screen.linkAt(column, row), 'https://example.com/archive');
    assert.equal(screen.linkAt(column, 1), undefined);
    await copy('old alpha');
  } finally {
    await change(ui.unmount);
  }
});
