import assert from 'node:assert/strict';
import { createElement } from 'react';
import stripAnsi from 'strip-ansi';
import { beforeEach, test, vi } from 'vitest';
import { App } from '../../src/ui/App.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import { CMD_C } from '../fixtures/ui-transcript.js';
import { DOWN, ENTER, fake, left } from '../fixtures/ui.js';
import {
  advance,
  change,
  mount as render,
  openCommand,
  write,
} from '../fixtures/ui-act.js';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'performance',
      'Date',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
    ],
  });
});

async function mount(snapshot: Partial<Snapshot>, columns = 60, rows = 24) {
  const state = fake(snapshot);
  const copied: string[] = [];
  const confirmations: (() => void)[] = [];

  const ui = await render(
    createElement(App, {
      coordinator: state.app,
      onExit() {},
      copy(text, confirmed) {
        copied.push(text);
        confirmations.push(confirmed);
      },
    }),
    columns,
    rows,
  );

  return { ...state, ui, copied, confirmations };
}

type Mounted = Awaited<ReturnType<typeof mount>>;

function cell(ui: Mounted['ui'], text: string): [number, number] {
  const rows = ui.text().split('\n');
  const row = rows.findIndex((line) => line.includes(text));
  assert.ok(row >= 0, `missing ${text}:\n${ui.text()}`);

  return [rows[row]!.indexOf(text), row];
}

const click = (column: number, row: number) =>
  left('press', column, row) + left('release', column, row);

async function copy(mounted: Mounted, reports: string, expected: string) {
  const count = mounted.copied.length;
  await write(mounted.ui, reports + CMD_C);
  assert.equal(mounted.copied.length, count + 1);
  assert.equal(mounted.copied.at(-1), expected);
}

function dragText(ui: Mounted['ui'], text: string) {
  const [x, y] = cell(ui, text);

  return (
    left('press', x, y) +
    left('drag', x + text.length - 1, y) +
    left('release', x + text.length - 1, y)
  );
}

for (const surface of ['help', 'approval', 'pending', 'conflict'] as const) {
  test(`${surface} body supports same-read drag, word and line copy without acting on its controls`, async () => {
    const mounted = await mount(
      surface === 'help'
        ? {}
        : surface === 'approval'
          ? {
              requests: [
                {
                  id: 'r',
                  kind: 'approval',
                  title: 'Approval probe',
                  detail: 'alpha beta gamma',
                },
              ],
            }
          : {
              phase: 'recovery',
              recovery: {
                kind: surface,
                paths: [],
                root: '/work',
                diff: 'alpha beta gamma',
              },
            },
    );

    const { ui, copied, confirmations, calls } = mounted;
    const word = surface === 'help' ? '/new' : 'beta';

    const line =
      surface === 'help' ? '/new  New conversation' : 'alpha beta gamma';

    try {
      if (surface === 'help') await openCommand(ui, '/help', '/new  New');
      else assert.ok(ui.text().includes(line), 'the body');

      await copy(mounted, dragText(ui, word), word);
      assert.ok(!ui.text().split('\n')[0]!.includes('COPIED'));
      await change(confirmations[0]!);

      assert.ok(
        ui.text().split('\n')[0]!.includes('COPIED'),
        'clipboard confirmation',
      );

      const [x, y] = cell(ui, word);
      await copy(mounted, click(0, 0) + click(x, y).repeat(2), word);
      await copy(mounted, click(0, 0) + click(x, y).repeat(3), line);
      assert.ok(ui.frame().includes('\u001b[7m'));
      assert.deepEqual(calls, []);
      const count = copied.length;
      await write(ui, click(0, 0) + CMD_C);
      assert.equal(copied.length, count);

      await write(
        ui,
        left('press', 0, y) +
          left('drag', x + 2, y) +
          left('release', x + 2, y) +
          CMD_C,
      );

      assert.equal(copied.length, count);
      await copy(mounted, dragText(ui, word), word);
      await change(() => ui.resize(80));

      assert.ok(
        !ui.frame().includes('\u001b[7m'),
        'selection invalidated by resize',
      );

      await write(ui, CMD_C);
      assert.equal(copied.length, count + 1);
    } finally {
      await change(ui.unmount);
    }
  });
}

test('a wrapped note copies source spaces across rows while recovery diff rows stay separate', async () => {
  const note = await mount({}, 18, 40);

  Object.assign(note.coordinator, {
    memoryView: async () => ({
      revision: 'r',
      root: '/work',
      scope: 'project',
    }),
  });

  Object.assign(note.coordinator.memory, {
    catalog: async () => [{ path: 'note.md' }],
    read: async () =>
      'alpha beta gamma delta epsilon zeta\n[guide](https://example.com/docs)',
  });

  try {
    await openCommand(note.ui, '/memory', 'note.md');
    await write(note.ui, 'note.md' + ENTER);
    assert.ok(note.ui.text().includes('alpha beta'), 'the note');
    const [x, y] = cell(note.ui, 'alpha');
    const [end, last] = cell(note.ui, 'zeta');

    await copy(
      note,
      left('press', x, y) +
        left('drag', end + 3, last) +
        left('release', end + 3, last),
      'alpha beta gamma delta epsilon zeta',
    );

    await copy(
      note,
      click(0, 0) + click(x, y).repeat(3),
      'alpha beta gamma delta epsilon zeta',
    );

    const [linkX, linkY] = cell(note.ui, 'guide');

    await copy(
      note,
      click(0, 0) + click(linkX, linkY).repeat(2),
      'guide (https://example.com/docs)',
    );
  } finally {
    await change(note.ui.unmount);
  }

  const diff = await mount(
    {
      phase: 'recovery',
      recovery: {
        kind: 'pending',
        identity: 'shown',
        root: '/work',
        paths: [],
        diff: '+abcdef',
      },
    },
    7,
    40,
  );

  try {
    assert.ok(diff.ui.text().includes('+abcd'), 'wrapped recovery diff');
    const [x, y] = cell(diff.ui, '+abcd');
    const [end, last] = cell(diff.ui, 'ef');

    await copy(
      diff,
      left('press', x, y) +
        left('drag', end + 1, last) +
        left('release', end + 1, last),
      '+abcd\nef',
    );

    await copy(diff, click(0, 0) + click(end, last).repeat(3), 'ef');
  } finally {
    await change(diff.ui.unmount);
  }
});

for (const [presses, expected] of [
  [2, 'beta gamma\none two'],
  [3, 'alpha beta gamma\none two three'],
] as const) {
  test(`a page drag extends its ${presses === 2 ? 'word' : 'line'} selection by whole units`, async () => {
    const mounted = await mount({
      requests: [
        {
          id: 'r',
          kind: 'approval',
          title: 'Read',
          detail: 'alpha beta gamma\none two three',
        },
      ],
    });

    try {
      assert.ok(mounted.ui.text().includes('one two three'), 'two body lines');
      const [x, y] = cell(mounted.ui, 'beta');
      const [end, last] = cell(mounted.ui, 'two');

      await copy(
        mounted,
        click(x, y).repeat(presses - 1) +
          left('press', x, y) +
          left('drag', end, last) +
          left('release', end, last),
        expected,
      );

      assert.deepEqual(mounted.calls, []);
    } finally {
      await change(mounted.ui.unmount);
    }
  });
}

test('Enter and copy in one read cannot copy the previous question or change the next answer', async () => {
  const mounted = await mount({
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Question',
        detail: '',
        questions: [
          { id: 'first', title: 'alpha beta gamma', options: ['one', 'two'] },
          {
            id: 'second',
            title: 'delta epsilon zeta',
            options: ['three', 'four'],
          },
        ],
      },
    ],
  });

  const { ui, calls, copied } = mounted;

  try {
    assert.ok(ui.text().includes('alpha beta gamma'), 'first question');
    await advance(500);
    await copy(mounted, dragText(ui, 'beta'), 'beta');
    await write(ui, ENTER + CMD_C);
    assert.ok(ui.text().includes('delta epsilon zeta'), 'second question');
    assert.deepEqual(copied, ['beta']);
    assert.deepEqual(calls, []);
    await write(ui, 'custom');
    assert.ok(ui.text().includes('custom'), 'the existing answer draft');
    await copy(mounted, dragText(ui, 'epsilon'), 'epsilon');
    await write(ui, DOWN + ENTER);

    assert.deepEqual(calls, [
      [
        'respond',
        'q',
        { decision: 'accept', answers: { first: ['one'], second: ['custom'] } },
      ],
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('request arrows and Escape retain their actions while request text is selected', async () => {
  const mounted = await mount({
    requests: [
      {
        id: 'r',
        kind: 'approval',
        title: 'Approve',
        detail: 'alpha beta gamma',
      },
    ],
  });

  try {
    assert.ok(
      mounted.ui.text().includes('alpha beta gamma'),
      'approval detail',
    );

    await advance(500);
    await copy(mounted, dragText(mounted.ui, 'beta'), 'beta');
    await write(mounted.ui, DOWN);
    assert.ok(mounted.ui.text().includes('› Decline'), 'decline selected');
    assert.deepEqual(mounted.calls, []);
    await write(mounted.ui, '\u001b[27u');

    assert.deepEqual(mounted.calls, [
      ['respond', 'r', { decision: 'decline' }],
    ]);
  } finally {
    await change(mounted.ui.unmount);
  }
});

const long = Array.from({ length: 80 }, (_, row) => `row ${row + 1}`).join(
  '\n',
);

test('wheel, drag and copy in one read use the latest page scroll position', async () => {
  const mounted = await mount({
    phase: 'recovery',
    recovery: {
      kind: 'pending',
      identity: 'shown',
      root: '/work',
      paths: [],
      diff: long,
    },
  });

  try {
    assert.ok(mounted.ui.text().includes('row 1\n'), 'first page');
    const [x, y] = cell(mounted.ui, 'row 1');

    await copy(
      mounted,
      left('press', x, y) +
        `\u001b[<65;${x + 1};${y + 2}M` +
        left('drag', x + 4, y + 1) +
        left('release', x + 4, y + 1),
      'row 1\nrow 2\nrow 3',
    );
  } finally {
    await change(mounted.ui.unmount);
  }
});

test('a batched replacement recovery cannot retain a matching range, click run or edge drag', async () => {
  const a = {
    kind: 'pending' as const,
    identity: 'shown',
    root: '/work',
    paths: [],
    diff: long,
  };

  const mounted = await mount({ phase: 'recovery', recovery: a });
  const { ui, coordinator, copied } = mounted;

  try {
    assert.ok(ui.text().includes('row 1\n'), 'recovery A');
    const baseline = vi.getTimerCount();
    const visibleRows = [...ui.text().matchAll(/row \d+/g)].length;
    const [x, y] = cell(ui, 'row 1');
    await write(ui, left('press', x, y) + left('drag', x + 8, 23));
    assert.equal(vi.getTimerCount(), baseline + 1, 'held edge scroll');

    await copy(
      mounted,
      '',
      long
        .split('\n')
        .slice(0, visibleRows + 1)
        .join('\n'),
    );

    const before = copied.length;
    const firstFrame = ui.frames().length;
    const b = { ...a, diff: long.replace('row 3\n', 'middle B\n') };
    coordinator.publish({ phase: 'editing' });
    coordinator.publish({ phase: 'recovery', recovery: b });
    await write(ui, CMD_C);
    await advance(40);
    assert.ok(ui.text().includes('middle B'), 'recovery B');

    assert.ok(
      ui
        .frames()
        .slice(firstFrame)
        .every((frame) =>
          stripAnsi(frame).includes('Unfinished memory changes'),
        ),
    );

    assert.equal(copied.length, before);
    assert.equal(vi.getTimerCount(), baseline);
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, left('drag', x + 4, y + 1) + CMD_C);
    await advance(150);
    assert.equal(copied.length, before);
    const [nextX, nextY] = cell(ui, 'middle B');
    await write(ui, click(nextX, nextY) + CMD_C);
    assert.equal(copied.length, before);
    await copy(mounted, click(nextX, nextY), 'middle');
  } finally {
    await change(ui.unmount);
  }
});

for (const edge of ['top', 'bottom'] as const) {
  test(`a held page ${edge} scroll advances on ticks and ends on release, lost motion or unmount`, async () => {
    const mounted = await mount({
      phase: 'recovery',
      recovery: {
        kind: 'pending',
        identity: 'shown',
        root: '/work',
        paths: [],
        diff: long,
      },
    });

    const { ui } = mounted;
    const first = () => Number(/row (\d+)/.exec(ui.text())?.[1]);
    const outside = edge === 'top' ? 0 : 23;

    try {
      assert.equal(first(), 1, 'first page');

      if (edge === 'top') {
        await write(ui, '\u001b[<65;2;5M'.repeat(5));
        assert.equal(first(), 6, 'five rows down');
      }

      const baseline = vi.getTimerCount();
      const [x, y] = cell(ui, `row ${first()}`);
      await write(ui, left('press', x, y) + left('drag', x, outside));
      assert.equal(first(), edge === 'top' ? 5 : 2, 'one edge step');
      assert.equal(vi.getTimerCount(), baseline + 1);
      await advance(150);
      assert.equal(first(), edge === 'top' ? 2 : 5, ui.text());
      await write(ui, left('release', x, outside));
      assert.equal(vi.getTimerCount(), baseline);
      const [nextX, nextY] = cell(ui, `row ${first()}`);

      await write(
        ui,
        left('press', nextX, nextY) + left('drag', nextX, outside),
      );

      assert.equal(vi.getTimerCount(), baseline + 1, 'second edge timer');
      await write(ui, '\u001b[<35;1;1M');
      assert.equal(vi.getTimerCount(), baseline);
      const stopped = first();
      await advance(150);
      await write(ui, left('drag', nextX, outside));
      assert.equal(first(), stopped);
      assert.equal(vi.getTimerCount(), baseline);
      const [lastX, lastY] = cell(ui, `row ${first()}`);

      await write(
        ui,
        left('press', lastX, lastY) + left('drag', lastX, outside),
      );

      assert.equal(vi.getTimerCount(), baseline + 1, 'timer before unmount');
    } finally {
      await change(ui.unmount);
      assert.equal(vi.getTimerCount(), 0);
    }
  });
}

test('narrow page selection keeps wide characters whole and an empty viewport starts no drag', async () => {
  const mounted = await mount(
    {
      requests: [
        { id: 'r', kind: 'approval', title: 'Read', detail: '日本語 alpha' },
      ],
    },
    8,
    40,
  );

  try {
    assert.ok(mounted.ui.text().includes('日本語'), 'wide text');
    const [x, y] = cell(mounted.ui, '日本語');
    await copy(mounted, click(x + 1, y).repeat(2), '日本語');
  } finally {
    await change(mounted.ui.unmount);
  }

  const empty = await mount(
    {
      requests: [
        { id: 'r', kind: 'approval', title: 'Read', detail: 'hidden text' },
      ],
    },
    1,
    1,
  );

  try {
    await write(empty.ui, left('press', 0, 0) + left('drag', 0, 2) + CMD_C);
    assert.deepEqual(empty.copied, []);
    assert.deepEqual(empty.calls, []);
  } finally {
    await change(empty.ui.unmount);
  }
});

test('page highlighting excludes rows outside the copied range', async () => {
  const mounted = await mount({
    requests: [
      {
        id: 'r',
        kind: 'approval',
        title: 'Read',
        detail: 'alpha beta gamma\nuntouched text',
      },
    ],
  });

  try {
    assert.ok(mounted.ui.text().includes('untouched text'), 'the body');
    await copy(mounted, dragText(mounted.ui, 'beta'), 'beta');

    assert.ok(
      mounted.ui.frame().includes('\u001b[7mbeta'),
      'the selected word drawn',
    );

    const untouched = mounted.ui
      .frame()
      .split('\n')
      .find((row) => row.includes('untouched text'))!;

    assert.ok(!untouched.includes('\u001b[7m'), untouched);
    assert.deepEqual(mounted.copied, ['beta']);
  } finally {
    await change(mounted.ui.unmount);
  }
});

test('wheel then Ctrl+O in one read copies the displayed approval title after the scroll reset', async () => {
  const mounted = await mount({
    requests: [
      {
        id: 'r',
        kind: 'approval',
        title: 'Approval title',
        detail: 'reason',
        diff: [
          {
            path: '/work/a',
            kind: 'add',
            hunks: [
              {
                oldStart: 0,
                newStart: 1,
                lines: Array.from(
                  { length: 45 },
                  (_, row) => `+line ${row + 1}`,
                ),
              },
            ],
          },
        ],
      },
    ],
  });

  try {
    assert.ok(
      mounted.ui.text().includes('Approval title'),
      'the approval title',
    );

    await write(mounted.ui, '\u001b[<65;3;4M\u001b[111;5u');

    assert.ok(
      mounted.ui.text().includes('CTRL+O SHOW PREVIEW'),
      'expanded approval',
    );

    await copy(
      mounted,
      dragText(mounted.ui, 'Approval title'),
      'Approval title',
    );

    assert.deepEqual(mounted.calls, []);
  } finally {
    await change(mounted.ui.unmount);
  }
});

for (const wheels of [2, 100]) {
  test(`Ctrl+O then a wheel step starts at the reset after ${wheels} scroll steps`, async () => {
    const mounted = await mount({
      requests: [
        {
          id: 'r',
          kind: 'approval',
          title: 'Approval title',
          detail: 'reason',
          diff: [
            {
              path: '/work/a',
              kind: 'add',
              hunks: [
                {
                  oldStart: 0,
                  newStart: 1,
                  lines: Array.from(
                    { length: 45 },
                    (_, row) => `+line ${row + 1}`,
                  ),
                },
              ],
            },
          ],
        },
      ],
    });

    const { ui } = mounted;

    try {
      assert.ok(ui.text().includes('Approval title'), 'the approval title');
      const [, top] = cell(ui, 'Approval title');
      await write(ui, '\u001b[<65;3;4M'.repeat(wheels));
      assert.ok(!ui.text().includes('Approval title'), 'the scrolled approval');
      await write(ui, '\u001b[111;5u\u001b[<65;3;4M');

      const rows = () =>
        ui
          .text()
          .split('\n')
          .slice(top, top + 3)
          .map((row) => row.trim());

      // the expanded view renders before the wheel step that follows it in the same write
      assert.ok(
        ui.text().includes('CTRL+O SHOW PREVIEW') &&
          rows()[0] !== 'Approval title',
        'the expanded approval one step down',
      );

      assert.deepEqual(rows(), ['', '', 'Create ./a +45']);
      await copy(mounted, dragText(ui, 'line 1'), 'line 1');
      assert.deepEqual(mounted.calls, []);
    } finally {
      await change(ui.unmount);
    }
  });
}

test('rewriting a page selection endpoint ends its held drag until a fresh press', async () => {
  const mounted = await mount({
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Question',
        detail: '',
        questions: [
          { id: 'choice', title: 'Question title', options: ['alpha', 'beta'] },
        ],
      },
    ],
  });

  const { ui, copied } = mounted;

  try {
    assert.ok(ui.text().includes('Question title'), 'the question');
    await advance(500);
    const [x, y] = cell(ui, 'Question title');
    const [end, last] = cell(ui, '› 1. alpha');
    await write(ui, left('press', x, y) + left('drag', end + 9, last));
    assert.ok(ui.frame().includes('\u001b[7m'), 'the held selection');
    await write(ui, DOWN);
    assert.ok(ui.text().includes('› 2. beta'), 'the rewritten endpoint');
    await write(ui, left('drag', x + 5, y) + CMD_C);
    assert.deepEqual(copied, []);
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await copy(mounted, dragText(ui, 'beta'), 'beta');
    assert.deepEqual(mounted.calls, []);
  } finally {
    await change(ui.unmount);
  }
});

test('an MCP request covering a page owns copying before and after both view transitions', async () => {
  const mounted = await mount({});
  const { ui, coordinator, copied } = mounted;

  try {
    await openCommand(ui, '/help', '/new  New');
    await copy(mounted, dragText(ui, '/new'), '/new');

    coordinator.publish({
      requests: [
        {
          id: 'mcp',
          kind: 'elicitation',
          title: 'MCP input',
          detail: 'MCP payload value',
          schema: { type: 'object', properties: { value: { type: 'string' } } },
        },
      ],
    });

    await write(ui, CMD_C);
    await advance(40);
    assert.ok(ui.text().includes('MCP payload value'), 'the covering request');
    assert.deepEqual(copied, ['/new']);
    await copy(mounted, dragText(ui, 'payload'), 'payload');
    coordinator.publish({ requests: [] });
    await write(ui, CMD_C);
    await advance(40);
    assert.ok(ui.text().includes('Keyboard help'), 'the restored page');
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['/new', 'payload']);
    assert.deepEqual(mounted.calls, []);
  } finally {
    await change(ui.unmount);
  }
});

test('a request that covers recovery before the next frame blocks copying the recovery selection', async () => {
  const text = '+memory recovery line';

  const mounted = await mount({
    phase: 'recovery',
    recovery: {
      kind: 'pending',
      identity: 'shown',
      root: '/work',
      paths: [],
      diff: text,
    },
  });

  const { ui, coordinator, copied } = mounted;

  try {
    await advance(600);
    await write(ui, dragText(ui, text));

    await change(() => {
      coordinator.publish({
        nativeRunning: true,
        requests: [
          { id: 'r', kind: 'approval', title: 'rm -rf build', detail: '{}' },
        ],
      });

      ui.stdin.write(CMD_C);
    });

    await advance(40);
    assert.ok(ui.text().includes('rm -rf build'), ui.text());
    assert.deepEqual(copied, []);
  } finally {
    await change(ui.unmount);
  }
});
