import assert from 'node:assert/strict';
import { createElement } from 'react';
import { beforeEach, test, vi } from 'vitest';
import type { Snapshot } from '../../src/core/snapshot.js';
import { applyDisplayUpdate } from '../../src/core/state.js';
import type { DisplayUpdate } from '../../src/core/state.js';
import { App } from '../../src/ui/App.js';
import {
  approval,
  ENTER,
  fake,
  left,
  SHIFT_ENTER,
  sidebarTerminal,
  TAB,
} from '../fixtures/ui.js';
import {
  advance,
  change,
  mount as render,
  openCommand,
  write,
} from '../fixtures/ui-act.js';
import type { Terminal } from '../fixtures/ui-act.js';
import { wheelUp, first, CMD_C } from '../fixtures/ui-transcript.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(100_000);
});

const label = '↓ New messages';
const wheelDown = '\u001b[<65;10;10M';
const pageUp = '\u001b[5~';
const pageDown = '\u001b[6~';

const long = {
  id: 'long',
  kind: 'assistant' as const,
  cwd: '/work',
  text: Array.from({ length: 150 }, (_, i) => `row ${i + 1}`).join('\n'),
};

const rowOf = (ui: Terminal, text: string) =>
  ui
    .text()
    .split('\n')
    .findIndex((line) => line.includes(text));

function button(ui: Terminal): [number, number] {
  const row = rowOf(ui, label);
  assert.ok(row >= 0, ui.text());

  return [ui.text().split('\n')[row]!.indexOf(label), row];
}

async function click(ui: Terminal, cell = button(ui)) {
  await write(ui, left('press', ...cell) + left('release', ...cell));
}

async function mount(
  snapshot: Partial<Snapshot> = {},
  columns = 80,
  rows = 25,
) {
  const { app, coordinator, calls } = fake({ items: [long], ...snapshot });
  const copied: string[] = [];

  const ui = await render(
    createElement(App, {
      coordinator: app,
      onExit() {},
      copy: (text) => copied.push(text),
    }),
    columns,
    rows,
  );

  const update = (item: DisplayUpdate) =>
    coordinator.publish({
      items: applyDisplayUpdate(coordinator.snapshot.items, item),
    });

  return { ui, coordinator, calls, copied, update };
}

async function readEarlier(ui: Terminal) {
  assert.ok(first(ui) > 0, 'the transcript');
  const before = first(ui);
  await write(ui, pageUp);
  assert.ok(first(ui) < before, 'earlier rows');
}

for (const phase of ['idle', 'running'] as const) {
  test(`new output while reading shows a jump button and clicking resumes following while ${phase}`, async () => {
    const { ui, update, calls } = await mount({ phase });

    try {
      assert.ok(ui.text().includes('row 150'), 'latest row');
      update({ ...long, text: '\nalready followed' });
      await advance(40);
      assert.ok(ui.text().includes('already followed'), 'live arrival');
      await write(ui, 'retained draft');
      await readEarlier(ui);
      assert.ok(!ui.text().includes(label));
      const reading = first(ui);
      const prompt = rowOf(ui, 'retained draft');
      update({ id: 'new', kind: 'notice', cwd: '/work', text: 'new arrival' });
      await advance(40);
      assert.ok(ui.text().includes(label), 'new messages button');
      assert.equal(first(ui), reading);
      assert.equal(rowOf(ui, 'retained draft'), prompt);
      assert.equal(rowOf(ui, label), prompt - (phase === 'running' ? 3 : 2));

      if (phase === 'running')
        assert.equal(rowOf(ui, 'ESC TO INTERRUPT'), prompt - 2);

      await click(ui);

      assert.ok(
        ui.text().includes('new arrival') && !ui.text().includes(label),
        'latest output',
      );

      assert.ok(!ui.text().includes('READING EARLIER OUTPUT'));
      assert.equal(rowOf(ui, 'retained draft'), prompt);

      update({
        id: 'later',
        kind: 'notice',
        cwd: '/work',
        text: 'following arrival',
      });

      await advance(40);
      assert.ok(ui.text().includes('following arrival'), 'following output');
      assert.ok(ui.text().includes('retained draft'));
      assert.deepEqual(calls, []);
    } finally {
      await change(ui.unmount);
    }
  });
}

test('pending compaction and new messages preserve the reading line and composer together', async () => {
  const { ui, update, coordinator } = await mount({ phase: 'running' });

  try {
    await readEarlier(ui);
    await write(ui, 'retained draft');
    assert.ok(ui.text().includes('retained draft'), 'draft');
    const reading = first(ui);
    const prompt = rowOf(ui, 'retained draft');
    coordinator.publish({ pendingCompaction: true });
    await advance(40);
    assert.ok(ui.text().includes('Pending: /compact'), 'pending compaction');
    assert.equal(first(ui), reading);
    assert.equal(rowOf(ui, 'retained draft'), prompt);
    assert.ok(!ui.text().includes(label));
    update({ ...long, text: '\narrival during pending compact' });
    await advance(40);
    assert.ok(ui.text().includes(label), 'new messages');
    assert.equal(first(ui), reading);
    assert.equal(rowOf(ui, 'retained draft'), prompt);
    assert.ok(ui.text().includes('Pending: /compact'));
    await click(ui);

    assert.ok(
      ui.text().includes('arrival during pending compact') &&
        !ui.text().includes(label),
      'latest arrival',
    );

    assert.equal(rowOf(ui, 'retained draft'), prompt);
    assert.ok(ui.text().includes('Pending: /compact'));
    coordinator.publish({ pendingCompaction: false });
    await advance(40);
    assert.ok(!ui.text().includes('Pending: /compact'), 'compaction cleared');
    assert.equal(rowOf(ui, 'retained draft'), prompt);
    assert.ok(ui.text().includes('arrival during pending compact'));
  } finally {
    await change(ui.unmount);
  }
});

test('updates to existing items notify without adding rows', async () => {
  const tool = {
    id: 'tool',
    kind: 'tool' as const,
    title: 'command',
    cwd: '/work',
    text: 'tool output',
    shell: true,
    done: false,
  };

  const { ui, update, coordinator } = await mount({
    items: [
      long,
      tool,
      {
        id: 'tail',
        kind: 'notice',
        cwd: '/work',
        text: 'tail marker',
      },
    ],
  });

  try {
    for (const item of [
      { ...long, text: ' streamed suffix' },
      { ...tool, text: ' appended output' },
      { ...tool, text: '', done: true },
    ]) {
      await readEarlier(ui);
      const reading = first(ui);
      const count = coordinator.snapshot.items.length;
      update(item);
      await advance(40);
      assert.ok(ui.text().includes(label), 'updated item indication');
      assert.equal(first(ui), reading);
      assert.equal(coordinator.snapshot.items.length, count);
      await click(ui);

      assert.ok(
        ui.text().includes('tail marker') && !ui.text().includes(label),
        'updated content',
      );
    }

    assert.match(ui.text(), /row 150 streamed suffix/);
    assert.match(ui.text(), /tool output appended output/);
    assert.match(ui.text(), /✓ command/);
  } finally {
    await change(ui.unmount);
  }
});

test('returning to live output clears the indication, including bottom then up in one read', async () => {
  const { ui, update } = await mount({
    items: [
      long,
      {
        id: 'tool',
        kind: 'tool',
        title: 'command',
        cwd: '/work',
        text: '',
        done: true,
      },
    ],
  });

  try {
    for (const [index, action] of [
      wheelDown.repeat(250),
      pageDown.repeat(20),
      `${TAB}\u001b[F`,
    ].entries()) {
      await readEarlier(ui);
      update({ ...long, text: '\nan arrival' });
      await advance(40);
      assert.ok(ui.text().includes(label), 'pending output');
      await write(ui, action);
      assert.ok(!ui.text().includes('READING EARLIER OUTPUT'), 'live output');
      assert.ok(!ui.text().includes(label));

      if (action.includes(TAB)) await write(ui, TAB);

      update({ ...long, text: `\ncontinued output ${index}` });
      await advance(40);

      assert.ok(
        ui.text().includes(`continued output ${index}`),
        'continued output',
      );

      const bottom = first(ui);
      await write(ui, wheelUp);
      assert.equal(first(ui), bottom - 1, 'one row up');
      assert.ok(!ui.text().includes(label));
      update({ ...long, text: '\nanother arrival' });
      await advance(40);
      assert.ok(ui.text().includes(label), 'another indication');
      await write(ui, wheelDown.repeat(250) + wheelUp);

      assert.ok(
        ui.text().includes('READING EARLIER OUTPUT') &&
          !ui.text().includes(label),
        'read after visiting bottom',
      );

      const reading = first(ui);
      await write(ui, wheelDown);

      assert.ok(
        !ui.text().includes('READING EARLIER OUTPUT'),
        'one step to bottom',
      );

      assert.equal(first(ui), reading + 1);
    }
  } finally {
    await change(ui.unmount);
  }
});

test('only a click on the shown button jumps and transcript selection still copies', async () => {
  const { ui, update, copied } = await mount();

  try {
    await readEarlier(ui);
    update({ ...long, text: '\narrival for clicking' });
    await advance(40);
    assert.ok(ui.text().includes(label), 'button');
    const reading = first(ui);
    const [column, row] = button(ui);
    await click(ui, [column - 2, row]);

    await write(
      ui,
      left('press', column, row) +
        left('drag', column + 3, row) +
        left('release', column + 3, row),
    );

    await write(
      ui,
      left('press', column, row) + wheelUp + left('release', column, row),
    );

    // reads are handled in order, so the wheel landing one row up means the click and drag before it did not jump
    assert.equal(first(ui), reading - 1, 'wheel only');
    assert.ok(ui.text().includes(label));

    await write(
      ui,
      left('press', 1, 1) + left('drag', 3, 1) + left('release', 3, 1) + CMD_C,
    );

    assert.deepEqual(copied, ['row']);
    await click(ui);

    assert.ok(
      ui.text().includes('arrival for clicking') && !ui.text().includes(label),
      'clicked latest',
    );
  } finally {
    await change(ui.unmount);
  }
});

test('indications belong to their conversation and survive covered chat', async () => {
  const { ui, update, coordinator } = await mount();

  try {
    await readEarlier(ui);
    const reading = first(ui);
    await openCommand(ui, '/help', '/new  New');
    update({ ...long, text: '\narrival behind help' });
    coordinator.publish({ usage: { context: 41 } });
    await advance(40);
    assert.ok(ui.text().includes('CTX 41%'), 'later status');
    assert.ok(!ui.text().includes(label));
    await click(ui, [40, 20]);
    await write(ui, '\u001b');
    await advance(40);
    assert.ok(ui.text().includes(label), 'returned to chat');
    assert.equal(first(ui), reading);
    const cell = button(ui);
    coordinator.publish({ phase: 'running', requests: [approval] });
    await advance(40);
    assert.ok(ui.text().includes('Approval required'), 'approval');
    assert.ok(!ui.text().includes(label));
    update({ ...long, text: '\narrival behind approval' });
    await click(ui, cell);
    coordinator.publish({ requests: [] });
    await advance(40);
    assert.ok(ui.text().includes(label), 'returned from approval');
    assert.equal(first(ui), reading);
    const original = coordinator.snapshot.conversation!;

    coordinator.publish({
      conversation: { ...original, id: 'second' },
      items: [
        {
          ...long,
          id: 'second-output',
          text: long.text + '\nsecond conversation',
        },
      ],
    });

    await advance(40);

    assert.ok(
      ui.text().includes('second conversation') &&
        !ui.text().includes('READING EARLIER OUTPUT'),
      'second conversation',
    );

    assert.ok(!ui.text().includes(label));
    await readEarlier(ui);
    assert.ok(!ui.text().includes(label));
    coordinator.publish({ conversation: original, items: [long] });
    await advance(40);

    assert.ok(
      ui.text().includes('row 150') &&
        !ui.text().includes('READING EARLIER OUTPUT'),
      'original conversation',
    );

    assert.ok(!ui.text().includes(label));
  } finally {
    await change(ui.unmount);
  }
});

test('layout and status changes do not announce messages', async () => {
  const { ui, coordinator } = await mount({
    phase: 'running',
    items: [
      {
        id: 'tool',
        kind: 'tool',
        title: 'expandable command',
        cwd: '/work',
        text: 'expanded output',
        done: true,
      },
      long,
    ],
  });

  try {
    await readEarlier(ui);
    await write(ui, 'retained');
    await write(ui, SHIFT_ENTER);
    await write(ui, 'second line');
    assert.ok(ui.text().includes('second line'), 'draft');
    await change(() => ui.resize(45));
    coordinator.publish({ phase: 'compacting', usage: { context: 37 } });
    await advance(40);

    assert.ok(
      ui.text().includes('COMPACTING') && ui.text().includes('CTX 37%'),
      'status change',
    );

    assert.ok(!ui.text().includes(label));
    await write(ui, TAB + ENTER);
    assert.ok(ui.text().includes('expanded output'), 'expanded tool');
    assert.ok(!ui.text().includes(label));
    await write(ui, TAB);
    assert.ok(ui.text().includes('second line'), 'composer');
  } finally {
    await change(ui.unmount);
  }
});

test('cast animation frames do not announce new messages', async () => {
  const { ui } = await mount({
    items: [
      {
        id: 'cast',
        kind: 'notice',
        cwd: '/work',
        text: 'Cast spell',
        cast: true,
        at: new Date().toISOString(),
      },
      long,
    ],
  });

  try {
    assert.ok(first(ui) > 0, 'transcript');
    await write(ui, wheelUp.repeat(200));
    assert.ok(ui.text().includes('Cast spell'), 'spell shown');
    const frame = ui.frame();
    await advance(100);
    assert.ok(ui.frame() !== frame, 'next animation frame');
    assert.ok(!ui.text().includes(label));
    assert.ok(ui.text().includes('READING EARLIER OUTPUT'));
  } finally {
    await change(ui.unmount);
  }
});

test('a completion list keeps the prompt and reading line fixed when new messages arrive', async () => {
  const { ui, update } = await mount({ phase: 'running' }, 30, 24);

  try {
    await readEarlier(ui);
    await write(ui, '/');
    assert.ok(ui.text().includes('/sessions'), 'completions');
    const reading = first(ui);
    const prompt = rowOf(ui, '┃ /');
    update({ ...long, text: ' newest suffix' });
    await advance(40);
    assert.ok(ui.text().includes(label), 'button beside a cramped composer');
    assert.equal(first(ui), reading);
    assert.equal(rowOf(ui, '┃ /'), prompt);
    assert.ok(ui.text().includes('/sessions'));
    assert.equal(ui.text().split('\n').length, 24);
    await click(ui);

    assert.ok(
      ui.text().includes('newest suffix') && !ui.text().includes(label),
      'latest output with completions retained',
    );

    assert.equal(rowOf(ui, '┃ /'), prompt);
    assert.ok(ui.text().includes('/sessions'));
  } finally {
    await change(ui.unmount);
  }
});

for (const [columns, rows] of [
  [120, 30],
  [30, 24],
]) {
  test(`the button preserves the composer and reading line at ${columns} by ${rows}`, async () => {
    const { ui, update } = await mount(
      {
        phase: 'running',
        queue: ['queued prompt'],
        items: [
          long,
          {
            id: 'clear',
            kind: 'notice',
            cwd: '/work',
            text: 'Context cleared.',
            contextCleared: true,
          },
          {
            id: 'latest',
            kind: 'assistant',
            cwd: '/work',
            text: 'latest output',
          },
        ],
      },
      columns,
      rows,
    );

    try {
      assert.ok(ui.text().includes('latest output'), 'latest output');
      await write(ui, wheelUp.repeat(20));
      assert.ok(first(ui) > 0, 'earlier numbered rows');
      await write(ui, 'draft');

      if (rows! > 12) {
        await write(ui, SHIFT_ENTER);
        await write(ui, 'second draft line');
      }

      assert.ok(ui.text().includes('draft'), 'draft');
      const reading = first(ui);
      const prompt = rowOf(ui, '┃ draft');
      assert.match(ui.text(), /Earlier messages/);

      update({
        id: 'latest',
        kind: 'assistant',
        cwd: '/work',
        text: '\nnewest output',
      });

      await advance(40);
      assert.ok(ui.text().includes(label), 'button with context reminder');
      assert.equal(first(ui), reading);
      assert.equal(rowOf(ui, '┃ draft'), prompt);
      assert.equal(ui.text().split('\n').length, rows);

      if (columns! > 30) {
        for (const width of [sidebarTerminal - 1, sidebarTerminal, 45]) {
          const before = ui.frame();
          await change(() => ui.resize(width));
          assert.ok(ui.frame() !== before, 'resized frame');
          assert.equal(first(ui), reading);
          assert.ok(ui.text().includes(label));
          assert.ok(ui.text().includes('second draft line'));
        }
      }

      await click(ui);

      assert.ok(
        ui.text().includes('newest output') && !ui.text().includes(label),
        'latest after resize',
      );

      assert.ok(ui.text().includes('draft'));
    } finally {
      await change(ui.unmount);
    }
  });
}
