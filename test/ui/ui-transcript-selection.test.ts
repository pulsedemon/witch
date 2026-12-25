import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { createElement } from 'react';
import { App } from '../../src/ui/App.js';
import { ENTER, drag, fake, left, tools } from '../fixtures/ui.js';
import { advance, change, mount, write } from '../fixtures/ui-act.js';
import type { Terminal } from '../fixtures/ui-act.js';
import {
  CMD_C,
  SHIFT_DOWN,
  first,
  long,
  mounted,
  wheelUp,
} from '../fixtures/ui-transcript.js';
import { codes, twoFileEdit } from '../fixtures/two-file-edit.js';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'performance',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
    ],
  });
});

const transcript = (...args: Parameters<typeof mounted>) =>
  change(() => mounted(...args));

async function openHelp(ui: Terminal) {
  await write(ui, '/help');
  assert.ok(ui.text().includes('┃ /help'));
  await write(ui, ENTER);
  // flush the command's snapshot before counting drag timers.
  await advance(40);
  assert.ok(ui.text().includes('/new  New'));
}

const click = (column: number, row: number) =>
  left('press', column, row) + left('release', column, row);

const words =
  'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi';

test('a drag over the transcript highlights it and Cmd+C copies it with wrapped rows joined, a click or a resize clears it, and a drag from above the transcript, the composer or the sidebar selects nothing', async () => {
  const { app } = fake({
    items: [{ id: 'u', kind: 'user', text: words, cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the transcript starts at row 1 and column 1 under the phase row, the message wraps onto rows 2 and 3, and the composer's text is on row 15
    assert.ok(ui.text().includes(' omicron pi'));

    for (const data of [
      click(1, 2),
      left('press', 5, 0),
      left('drag', 5, 2),
      left('release', 5, 2),
      CMD_C,
      left('press', 5, 15),
      left('drag', 5, 2),
      left('release', 5, 2),
      CMD_C,
    ]) {
      await write(ui, data);
    }

    assert.deepEqual(copied, []);
    await change(() => drag(ui, [1, 2], [58, 3]));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, [words]);
    await write(ui, click(1, 2));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, [words]);
    // a second press on 1,2 would count as a double click
    await write(ui, click(2, 2));
    await change(() => drag(ui, [1, 2], [58, 3]));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    await change(() => ui.resize(120));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, left('press', 50, 2));
    await change(() => ui.resize(60));
    assert.ok(ui.text().includes(' omicron pi'));

    for (const data of [left('drag', 5, 2), left('release', 5, 2), CMD_C]) {
      await write(ui, data);
    }

    assert.ok(!ui.frame().includes('\u001b[7m'));
    assert.deepEqual(copied, [words]);
  } finally {
    await change(ui.unmount);
  }

  // mounted at its width, so the first press runs on a handler measured at it
  const { ui: wide, copied: copiedWide } = await transcript(app, 130);

  try {
    // the sidebar takes the 35 columns from 95, and the message fits on row 2
    assert.ok(wide.text().includes(' omicron pi'));

    for (const data of [
      left('press', 110, 2),
      left('drag', 5, 2),
      left('release', 5, 2),
      CMD_C,
    ]) {
      await write(wide, data);
    }

    assert.deepEqual(copiedWide, []);
    // the title row reads the same at both widths, so only the width drops a selection past its text
    await change(() => drag(wide, [1, 1], [90, 1]));
    assert.ok(wide.frame().includes('\u001b[7mYou'));
    await change(() => wide.resize(60));
    assert.ok(wide.text().includes('\n lambda mu'));
    assert.ok(!wide.frame().includes('\u001b[7m'));
  } finally {
    await change(wide.unmount);
  }
});

test('a drag inside the view leaves it where it is, on its first and last rows too', async () => {
  const { app } = fake({
    items: [long],
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    // scrolled up, so a drag could scroll either way
    await write(ui, wheelUp + wheelUp);
    assert.equal(first(ui), bottom - 2);

    const last = ui
      .text()
      .split('\n')
      .findLastIndex((row) => /row \d+/.test(row));

    await write(ui, left('press', 1, 5));
    await write(ui, left('drag', 1, 8));
    await write(ui, left('drag', 1, 1));
    assert.equal(first(ui), bottom - 2);
    await write(ui, left('drag', 1, last));
    assert.equal(first(ui), bottom - 2);
  } finally {
    await change(ui.unmount);
  }
});

test('copying a wrapped tool title keeps the space its wrap trimmed', async () => {
  const title =
    'echo alpha beta gamma delta epsilon zeta eta theta iota kappa lambda';

  const { app } = fake({
    items: [
      { id: 't', kind: 'tool', title, text: '', cwd: '/work', done: true },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the title starts at row 1 and wraps onto row 2
    assert.ok(ui.text().includes(' lambda'));
    await change(() => drag(ui, [1, 1], [58, 2]));
    assert.ok(ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, [`+ ✓ ${title}`]);
  } finally {
    await change(ui.unmount);
  }
});

test('copying across a diff joins its rows with line breaks', async () => {
  const { app } = fake({
    items: [
      {
        id: 't',
        kind: 'tool',
        title: 'Edit  ./a.txt',
        text: '',
        cwd: '/work',
        done: true,
        diff: [
          {
            path: '/work/a.txt',
            kind: 'update',
            hunks: [{ oldStart: 1, newStart: 1, lines: [' a', '-b', '+B'] }],
          },
        ],
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the title is on row 1 and the diff's header and rows on rows 2 to 5
    assert.ok(ui.text().includes('2 +B'));
    await change(() => drag(ui, [1, 1], [58, 5]));
    assert.ok(ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);

    assert.deepEqual(copied, [
      '− ✓ Edit  ./a.txt\nUpdate ./a.txt +1 -1\n1  a\n2 -b\n2 +B',
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('copying across a wrapped diff line breaks before its continuation', async () => {
  const { app } = fake({
    items: [
      {
        id: 't',
        kind: 'tool',
        title: 'Edit  ./a.txt',
        text: '',
        cwd: '/work',
        done: true,
        diff: [
          {
            path: '/work/a.txt',
            kind: 'update',
            hunks: [
              { oldStart: 1, newStart: 1, lines: [' a', '+' + 'x'.repeat(70)] },
            ],
          },
        ],
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the added line's 70 characters wrap at 55, after its number and marker, onto row 5
    assert.ok(ui.text().includes('x'.repeat(15)));
    await change(() => drag(ui, [1, 1], [58, 5]));
    assert.ok(ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);

    assert.deepEqual(copied, [
      `− ✓ Edit  ./a.txt\nUpdate ./a.txt +1 -0\n1  a\n2 +${'x'.repeat(55)}\n   ${'x'.repeat(15)}`,
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a wrapped title row the wrap changed beyond trimming joins the rows beside it with a space', async () => {
  // the wrap drops the space after the zero-width space, so the title's second row is not found in it
  const title = `${'a'.repeat(53)} \u00a0\u200b ${'b'.repeat(55)} tail`;

  const { app } = fake({
    items: [
      { id: 'u', kind: 'user', text: 'hello', cwd: '/work' },
      { id: 't', kind: 'tool', title, text: '', cwd: '/work', done: true },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2 and the title wraps from row 4 onto rows 5 and 6
    assert.ok(ui.text().includes('tail'));
    await change(() => drag(ui, [1, 2], [58, 6]));
    assert.ok(ui.frame().includes('\u001b[7mhello'));
    await write(ui, CMD_C);

    assert.deepEqual(copied, [
      `hello\n\n+ ✓ ${'a'.repeat(53)} ${'b'.repeat(55)} tail`,
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a wrapped title can be scrolled to and selected from its first row', async () => {
  const { app } = fake({
    items: [
      {
        id: 'tool',
        kind: 'tool',
        title: `${'a'.repeat(53)} \u00a0\u200b ${'b'.repeat(55)} tail`,
        text: '',
        cwd: '/work',
        done: true,
      },
      long,
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    assert.ok(ui.text().includes('row 300'));
    await write(ui, wheelUp.repeat(400));
    assert.ok(ui.text().includes('tail'));
    assert.equal(ui.text().split('\n')[1]?.trim(), `+ ✓ ${'a'.repeat(53)}`);
    await change(() => drag(ui, [1, 1], [4, 3]));
    assert.ok(ui.frame().includes('\u001b[7m+ ✓ a'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, [`+ ✓ ${'a'.repeat(53)} ${'b'.repeat(55)} tail`]);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag past the last transcript row or its right edge selects to the end without wrapping a row', async () => {
  const { app } = fake({
    items: [
      { id: 'u', kind: 'user', text: 'first message', cwd: '/work' },
      { id: 'a', kind: 'assistant', text: 'second reply', cwd: '/work' },
    ],
  });

  const { ui, copied } = await transcript(app);

  const rows = () =>
    ui
      .text()
      .split('\n')
      .map((row) => row.trimEnd());

  try {
    // the messages take rows 1 to 6 and the transcript runs on to row 13, between columns 1 and 58
    assert.ok(ui.text().includes('second reply'));
    const before = rows();
    // ending above the reply, so a highlighted row that wrapped would push the reply down
    await change(() => drag(ui, [1, 2], [59, 4]));
    assert.ok(ui.frame().includes('\u001b[7mfirst'));
    assert.deepEqual(rows(), before);
    await change(() => drag(ui, [1, 2], [5, 12]));
    assert.ok(ui.frame().includes('\u001b[7msecond reply'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['first message\n\nAssistant\nsecond reply\n']);
  } finally {
    await change(ui.unmount);
  }
});

test('a selection that runs past the bottom of the view stays drawn as the wheel scrolls', async () => {
  const { app } = fake({
    items: [long],
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);

    const last = ui
      .text()
      .split('\n')
      .findLastIndex((row) => /row \d+/.test(row));

    // the view ends with the blank row under the last row of text
    await change(() => drag(ui, [1, 1], [5, last + 1]));
    assert.ok(ui.frame().includes('\u001b[7m'));
    await write(ui, wheelUp);
    assert.equal(first(ui), bottom - 1);
    assert.ok(ui.frame().includes(`\u001b[7mrow ${bottom}`));
    assert.ok(ui.frame().split('\n')[last + 1]!.includes('\u001b[7mrow 300'));
  } finally {
    await change(ui.unmount);
  }
});

test('a selection follows its text as output above it grows, and drops for good when its tool collapses or its item leaves', async () => {
  const items = (first: string) => [
    { id: 'u', kind: 'user' as const, text: first, cwd: '/work' },
    {
      id: 'a',
      kind: 'assistant' as const,
      text: 'selected words',
      cwd: '/work',
    },
    {
      id: 't',
      kind: 'tool' as const,
      title: 'run',
      text: 'line one\nline two\nline three',
      cwd: '/work',
      done: true,
    },
  ];

  const { app, coordinator } = fake({ items: items('first') });
  const { ui, copied } = await transcript(app);

  const select = async (
    from: number,
    to: number,
    row: number,
    shown: string,
  ) => {
    await change(() => drag(ui, [from, row], [to, row]));
    assert.ok(ui.frame().includes(`\u001b[7m${shown}`));
  };

  try {
    // the message's title is on row 1, the reply's text on row 5, and the expanded tool's output on rows 8 to 10
    assert.ok(ui.text().includes('selected words'));
    await select(1, 8, 5, 'selected');
    coordinator.publish({ items: items('first\nsecond\nthird') });
    await advance(40);
    assert.ok(ui.text().includes('third'));
    assert.ok(ui.frame().includes('\u001b[7mselected'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['selected']);
    coordinator.publish({ items: items('first') });
    await advance(40);
    await write(ui, `\t${ENTER}`);
    assert.ok(ui.text().includes('line two'));
    await select(1, 8, 9, 'line two');
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['selected', 'line two']);
    await write(ui, ENTER);
    assert.ok(!ui.text().includes('line two'));
    await write(ui, CMD_C);
    assert.equal(copied.length, 2);
    await write(ui, ENTER);
    assert.ok(ui.text().includes('line two'));
    await write(ui, CMD_C);
    assert.equal(copied.length, 2);
    // the new transcript starts with a title like the one selected, so only the item drops it
    await select(1, 3, 1, 'You');

    coordinator.publish({
      items: [{ id: 'b', kind: 'user', text: 'first', cwd: '/work' }],
    });

    await advance(40);
    assert.ok(!ui.text().includes('run'));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.equal(copied.length, 2);
  } finally {
    await change(ui.unmount);
  }
});

test('a selection drops when output arrives under one of its ends', async () => {
  const reply = (text: string) => ({
    items: [{ id: 'a', kind: 'assistant' as const, text, cwd: '/work' }],
  });

  const { app, coordinator } = fake(reply('alpha\nbeta'));
  const { ui, copied } = await transcript(app);

  try {
    // the reply's lines are on rows 2 and 3, and the blank row under them is the next line's first
    assert.ok(ui.text().includes('beta'));
    await change(() => drag(ui, [1, 2], [30, 4]));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    coordinator.publish(reply('alpha\nbeta\ngamma'));
    await advance(40);
    assert.ok(ui.text().includes('gamma'));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, []);
    // pressed on the blank row now under gamma and dragged up, so the next line lands under the press
    await change(() => drag(ui, [30, 5], [1, 2]));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    coordinator.publish(reply('alpha\nbeta\ngamma\ndelta'));
    await advance(40);
    assert.ok(ui.text().includes('delta'));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, []);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag into the left margin or above a transcript at its top reaches the edge cell or row, and a press under a short transcript selects nothing', async () => {
  const { app } = fake({
    items: [{ id: 'u', kind: 'user', text: words, cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the title is on row 1, the message wraps onto rows 2 and 3 from column 1, and the blank row under it is row 4
    assert.ok(ui.text().includes(' omicron pi'));
    await change(() => drag(ui, [5, 2], [0, 3]));
    assert.ok(ui.frame().includes('\u001b[7ma beta'));
    await write(ui, CMD_C);

    assert.deepEqual(copied, [
      'a beta gamma delta epsilon zeta eta theta iota kappa l',
    ]);

    await change(() => drag(ui, [5, 3], [8, 0]));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    await write(ui, CMD_C);
    assert.equal(copied.length, 2);

    assert.equal(
      copied[1],
      '\nalpha beta gamma delta epsilon zeta eta theta iota kappa lambd',
    );

    await change(() => drag(ui, [5, 8], [8, 2]));
    await write(ui, CMD_C);
    assert.equal(copied.length, 2);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag back along a row selects from the pointer to the press, one forward from mid-row draws from the press, and a typed c or Cmd+V copies nothing', async () => {
  const { app } = fake({
    items: [{ id: 'u', kind: 'user', text: 'alpha beta gamma', cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2, from column 1
    assert.ok(ui.text().includes('alpha beta gamma'));
    await change(() => drag(ui, [11, 2], [1, 2]));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    // a typed c and Cmd+V leave the clipboard alone
    await write(ui, 'c');
    await write(ui, '\u001b[118;9u');
    assert.deepEqual(copied, []);
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['alpha beta']);
    await change(() => drag(ui, [7, 2], [10, 2]));
    assert.ok(ui.frame().includes('alpha \u001b[7mbeta\u001b[27m'));
  } finally {
    await change(ui.unmount);
  }
});

test('a press or release anywhere ends a drag, so a drag report with no press of its own selects nothing', async () => {
  const { app } = fake({
    items: [{ id: 'u', kind: 'user', text: 'alpha beta gamma', cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2, and the composer's text on row 15
    assert.ok(ui.text().includes('alpha beta gamma'));
    await write(ui, left('press', 1, 2));
    await write(ui, left('drag', 5, 2));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    await openHelp(ui);
    await write(ui, left('release', 5, 2));
    await write(ui, '\u001b[27u');
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    // Ghostty keeps a Shift+press for itself but reports its motion once Shift lifts
    await write(ui, left('drag', 16, 2));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['alpha']);
    await write(ui, left('press', 1, 2));
    await write(ui, left('drag', 5, 2));
    await change(() => drag(ui, [5, 15], [6, 15]));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['alpha']);
  } finally {
    await change(ui.unmount);
  }
});

test('a held press whose width changes ends its drag, so the width coming back brings no selection back', async () => {
  const { app } = fake({
    items: [
      {
        id: 'u',
        kind: 'user',
        text: 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi',
        cwd: '/work',
      },
    ],
  });

  const { ui, copied } = await transcript(app);
  // at 60 columns the message wraps before lambda, and at 120 it does not
  const narrow = () => /^ lambda/m.test(ui.text());

  try {
    assert.ok(narrow());
    await write(ui, left('press', 1, 2));
    await write(ui, left('drag', 5, 2));
    assert.ok(ui.frame().includes('\u001b[7malpha'));
    await change(() => ui.resize(120));
    assert.ok(!narrow());
    await change(() => ui.resize(60));
    assert.ok(narrow());
    await write(ui, left('drag', 10, 2));
    await write(ui, left('release', 10, 2));
    await write(ui, CMD_C);
    assert.ok(!ui.frame().includes('\u001b[7malpha'));
    assert.deepEqual(copied, []);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag and Cmd+C in one read copy what the drag selected, and a click and Cmd+C in one read copy nothing', async () => {
  const { app } = fake({
    items: [{ id: 'u', kind: 'user', text: 'alpha beta gamma', cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2, and row 9 is empty transcript
    assert.ok(ui.text().includes('alpha beta gamma'));

    await write(
      ui,
      left('press', 1, 2) + left('drag', 5, 2) + left('release', 5, 2) + CMD_C,
    );

    assert.deepEqual(copied, ['alpha']);

    await write(
      ui,
      left('press', 7, 2) + left('drag', 10, 2) + left('release', 10, 2),
    );

    assert.ok(ui.frame().includes('\u001b[7mbeta'));
    await write(ui, click(20, 9) + CMD_C);
    assert.deepEqual(copied, ['alpha']);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag past the transcript top or bottom scrolls it a row a move, and past the top each move in one read scrolls on from where the last left the view and selects the row it brings in', async () => {
  const { app } = fake({
    items: [long],
  });

  const { ui, copied } = await transcript(app, 100, 40);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, left('press', 1, 1));

    // released in the same read, so no held drag keeps scrolling
    await write(
      ui,
      left('drag', 1, 0) +
        left('drag', 2, 0) +
        left('drag', 3, 0) +
        left('release', 3, 0),
    );

    assert.equal(first(ui), bottom - 3);
    await write(ui, CMD_C);

    assert.deepEqual(copied, [
      `w ${bottom - 3}\nrow ${bottom - 2}\nrow ${bottom - 1}\nr`,
    ]);

    await write(ui, left('press', 1, 1));
    await write(ui, left('drag', 1, 39) + left('release', 1, 39));
    assert.equal(first(ui), bottom - 2);
  } finally {
    await change(ui.unmount);
  }
});

test('Cmd+C copies nothing while a page covers the selection or from blank rows alone', async () => {
  const { app } = fake({
    items: [
      { id: 'u', kind: 'user', text: 'hello', cwd: '/work' },
      {
        id: 't',
        kind: 'tool',
        title: 'run',
        text: 'one\n',
        cwd: '/work',
        done: true,
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2, and the expanded tool's output on row 5 ends with a blank line on row 6 and the blank row under it
    assert.ok(ui.text().includes('hello'));
    await change(() => drag(ui, [1, 2], [5, 2]));
    assert.ok(ui.frame().includes('\u001b[7mhello'));
    await openHelp(ui);
    await write(ui, CMD_C);
    assert.deepEqual(copied, []);
    await write(ui, '\u001b[27u');
    assert.ok(ui.frame().includes('\u001b[7mhello'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['hello']);
    await write(ui, `\t${ENTER}`);
    assert.ok(ui.text().includes('one'));
    await change(() => drag(ui, [1, 6], [20, 7]));
    assert.ok(ui.frame().includes('\u001b[7m        '));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['hello']);
  } finally {
    await change(ui.unmount);
  }
});

test('a composer press while scrolled above more transcript text cannot start a selection', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, wheelUp.repeat(20));
    assert.equal(first(ui), bottom - 20);
    await change(() => drag(ui, [5, 15], [5, 2]));
    await write(ui, CMD_C);
    assert.deepEqual(copied, []);
  } finally {
    await change(ui.unmount);
  }
});

test('selection starts on the last text column and visible row but not the right padding', async () => {
  const { app } = fake({
    items: [
      {
        ...long,
        text: Array.from(
          { length: 50 },
          (_, n) => `row ${n + 1}`.padEnd(57, '.') + 'Z',
        ).join('\n'),
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, wheelUp.repeat(20));
    assert.equal(first(ui), bottom - 20);
    await change(() => drag(ui, [58, 4], [57, 4]));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['.Z']);
    await change(() => drag(ui, [59, 4], [57, 4]));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['.Z']);

    const last = ui
      .text()
      .split('\n')
      .findLastIndex((row) => /row \d+/.test(row));

    assert.equal(last, 13);
    await change(() => drag(ui, [1, last], [2, last]));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['.Z', 'ro']);
  } finally {
    await change(ui.unmount);
  }
});

test('middle and right button reports preserve a held left click on a tool marker', async () => {
  const { app } = fake({ items: [tools('alpha')[0]!] });
  const { ui } = await transcript(app);

  const toggle = (button: 1 | 2) => {
    const report = `\u001b[<${button};2;2`;

    return write(
      ui,
      left('press', 1, 1) + report + 'M' + report + 'm' + left('release', 1, 1),
    );
  };

  try {
    assert.equal(ui.text().split('\n')[1]?.trim(), '+ ✓ alpha tool 1');
    await toggle(1);
    assert.ok(ui.text().includes('alpha output 1'));
    await toggle(2);
    assert.ok(!ui.text().includes('alpha output 1'));
  } finally {
    await change(ui.unmount);
  }
});

test('a wheel step while the left button is held preserves the press anchor for later dragging', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, wheelUp.repeat(20));
    assert.equal(first(ui), bottom - 20);
    const before = first(ui);
    await write(ui, left('press', 1, 5));
    await write(ui, wheelUp);
    assert.equal(first(ui), before - 1);
    await write(ui, left('drag', 5, 7) + left('release', 5, 7) + CMD_C);

    assert.deepEqual(copied, [
      `row ${before + 4}\n${`row ${before + 5}`.slice(0, 5)}`,
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a wheel during a held drag updates the endpoint before Cmd+C in the same read', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, wheelUp.repeat(20));
    assert.equal(first(ui), bottom - 20);
    const before = first(ui);
    await write(ui, left('press', 1, 5) + left('drag', 5, 7));
    await write(ui, '\u001b[<64;6;8M' + CMD_C);
    assert.equal(first(ui), before - 1);

    assert.deepEqual(copied, [
      `row ${before + 4}\n${`row ${before + 5}`.slice(0, 5)}`,
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a wheel that cannot move the transcript leaves a plain press unselected', async () => {
  const { app } = fake({
    items: [{ id: 'message', kind: 'assistant', text: 'hello', cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);

  try {
    assert.ok(ui.text().includes('hello'));

    await write(
      ui,
      left('press', 1, 2) + '\u001b[<65;2;3M' + left('release', 1, 2) + CMD_C,
    );

    assert.deepEqual(copied, []);
    assert.ok(!ui.frame().includes('\u001b[7m'));
  } finally {
    await change(ui.unmount);
  }
});

test('a wheel during a held double press extends the selection by whole words', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, wheelUp.repeat(20));
    assert.equal(first(ui), bottom - 20);
    const before = first(ui);
    await write(ui, click(5, 5) + left('press', 5, 5));
    await write(ui, '\u001b[<65;6;6M' + CMD_C);
    assert.equal(first(ui), before + 1);
    assert.deepEqual(copied, [`${before + 4}\nrow ${before + 5}`]);
  } finally {
    await change(ui.unmount);
  }
});

test('a double press highlights the word under it before its release and Cmd+C copies it, on a linked path the whole link, and on a blank row nothing', async () => {
  const path = '/work/my notes.md';

  const { app } = fake({
    items: [
      { id: 'u', kind: 'user', text: 'alpha beta gamma', cwd: '/work' },
      {
        id: 't',
        kind: 'tool',
        title: `Read  ${path}`,
        path,
        text: '',
        cwd: '/work',
        done: true,
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2, the blank row under it is row 3, and the tool's path runs from column 11 of row 4
    assert.ok(ui.text().includes('my notes.md'));
    await write(ui, click(8, 2));
    await write(ui, left('press', 8, 2));
    assert.ok(ui.frame().includes('alpha \u001b[7mbeta\u001b[27m gamma'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['beta']);
    await write(ui, left('release', 8, 2));
    await write(ui, click(20, 4));
    await write(ui, left('press', 20, 4));
    assert.ok(ui.frame().includes('\u001b[7m'));
    await write(ui, left('release', 20, 4) + CMD_C);
    assert.deepEqual(copied, ['beta', path]);
    await write(ui, click(8, 3));
    await write(ui, left('press', 8, 3));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, left('release', 8, 3) + CMD_C);
    assert.deepEqual(copied, ['beta', path]);
    await write(ui, click(8, 2));
    await write(ui, left('press', 8, 2) + CMD_C);
    assert.deepEqual(copied, ['beta', path, 'beta']);
  } finally {
    await change(ui.unmount);
  }
});

test('a second press on a cell whose text moved, was rewritten or was covered since the first is a first press on that text', async () => {
  const said = { id: 'u', kind: 'user' as const, text: words, cwd: '/work' };
  const { app, coordinator } = fake({ items: [said] });
  const { ui } = await transcript(app);

  try {
    assert.ok(ui.text().includes('alpha beta'));
    await write(ui, click(8, 2));

    coordinator.publish({
      items: [{ ...said, id: 'n', text: 'first second third' }, said],
    });

    await advance(40);
    assert.ok(ui.text().includes('first second'));
    await write(ui, left('press', 8, 2));
    await write(ui, left('drag', 10, 2));
    // a drag by cells, where one after a double press would take all of `second`
    assert.ok(ui.frame().includes('\u001b[7meco\u001b[27m'));
    await write(ui, left('release', 10, 2));
    await write(ui, click(8, 5));

    // the same row of the same message, rewritten as streamed output rewrites one
    coordinator.publish({
      items: [
        { ...said, id: 'n', text: 'first second third' },
        { ...said, text: words.replace('beta', 'betamax') },
      ],
    });

    await advance(40);
    assert.ok(ui.text().includes('betamax'));
    await write(ui, left('press', 8, 5));
    await write(ui, left('drag', 10, 5));
    assert.ok(ui.frame().includes('\u001b[7meta\u001b[27m'));
    await write(ui, left('release', 10, 5));
    await write(ui, click(8, 5));
    await openHelp(ui);
    // a press on the page over the same cell is no press on the transcript's text
    await write(ui, click(8, 5));
    await write(ui, '\u001b[27u');
    assert.ok(ui.text().includes('betamax'));
    await write(ui, left('press', 8, 5));
    await write(ui, left('drag', 9, 5));
    assert.ok(ui.frame().includes('\u001b[7met\u001b[27m'));
  } finally {
    await change(ui.unmount);
  }
});

test('a double press, a held drag and Cmd+C in one read copy the whole words dragged over', async () => {
  const { app } = fake({
    items: [
      { id: 'u', kind: 'user', text: 'alpha beta gamma delta', cwd: '/work' },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the message is on row 2, from column 1
    assert.ok(ui.text().includes('gamma delta'));

    await write(
      ui,
      click(8, 2) + left('press', 8, 2) + left('drag', 13, 2) + CMD_C,
    );

    assert.deepEqual(copied, ['beta gamma']);
  } finally {
    await change(ui.unmount);
  }
});

test('a third press on the middle row of a wrapped line highlights all its rows, the last through its text, and copies them as one line, and a fourth keeps it', async () => {
  const text = `${words} rho sigma tau upsilon phi chi psi omega one two three four five six seven`;

  const { app } = fake({
    items: [{ id: 'u', kind: 'user', text, cwd: '/work' }],
  });

  const { ui, copied } = await transcript(app);
  const rows = () => ui.frame().split('\n').slice(2, 5);

  const line = [
    ' \u001b[7malpha beta gamma delta epsilon zeta eta theta iota kappa  \u001b[27m',
    ' \u001b[7mlambda mu nu xi omicron pi rho sigma tau upsilon phi chi  \u001b[27m',
    ' \u001b[7mpsi omega one two three four five six seven\u001b[27m',
  ];

  try {
    // the message wraps over rows 2 to 4, from column 1
    assert.ok(ui.text().includes(' psi omega'));
    await write(ui, click(5, 3));
    await write(ui, click(5, 3));
    await write(ui, left('press', 5, 3));
    assert.ok(ui.frame().includes('seven\u001b[27m'));
    assert.deepEqual(rows(), line);
    await write(ui, left('release', 5, 3) + CMD_C);
    assert.deepEqual(copied, [text]);
    await write(ui, click(9, 3));
    assert.ok(!ui.frame().includes('\u001b[7m'));

    for (let press = 0; press < 4; press++) await write(ui, click(5, 3));

    assert.ok(ui.frame().includes('seven\u001b[27m'));
    assert.deepEqual(rows(), line);
    await write(ui, CMD_C);
    assert.deepEqual(copied, [text, text]);
  } finally {
    await change(ui.unmount);
  }
});

test('a triple press on a line whose last wrapped row holds only an undrawn character selects through its text', async () => {
  const text = 'a'.repeat(58);

  const { app } = fake({
    items: [
      {
        id: 'a',
        kind: 'assistant',
        text: `${text}${' '.repeat(20)}\u200b`,
        cwd: '/work',
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  try {
    // the a's fill row 2, and the zero-width space wraps alone onto row 3
    assert.ok(ui.text().includes(text));
    await write(ui, click(5, 2));
    await write(ui, click(5, 2));
    await write(ui, click(5, 2));
    assert.ok(ui.frame().includes(`\u001b[7m${text}\u001b[27m`));
    // a selection running on into the undrawn row would highlight a cell of it
    assert.equal(ui.frame().split('\u001b[7m').length, 2);
    await write(ui, CMD_C);
    assert.deepEqual(copied, [text]);
  } finally {
    await change(ui.unmount);
  }
});

test('a held double press dragged to another row selects whole words at both ends either way, and a held triple press dragged down selects whole lines', async () => {
  const { app } = fake({
    items: [
      { id: 'u', kind: 'user', text: words, cwd: '/work' },
      {
        id: 'a',
        kind: 'assistant',
        text: 'first line\nsecond line\nthird line',
        cwd: '/work',
      },
    ],
  });

  const { ui, copied } = await transcript(app);

  const dragged =
    'beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron';

  try {
    // beta is at column 8 of row 2, omicron at column 18 of row 3, and the reply's lines are on rows 6 to 8
    assert.ok(ui.text().includes('third line'));
    await write(ui, click(8, 2));

    await write(
      ui,
      left('press', 8, 2) +
        left('drag', 18, 3) +
        left('release', 18, 3) +
        CMD_C,
    );

    assert.equal(copied.length, 1);
    await write(ui, click(18, 3));

    await write(
      ui,
      left('press', 18, 3) + left('drag', 8, 2) + left('release', 8, 2) + CMD_C,
    );

    assert.equal(copied.length, 2);
    await write(ui, click(3, 6));
    await write(ui, click(3, 6));

    await write(
      ui,
      left('press', 3, 6) + left('drag', 3, 7) + left('release', 3, 7) + CMD_C,
    );

    assert.deepEqual(copied, [dragged, dragged, 'first line\nsecond line']);
  } finally {
    await change(ui.unmount);
  }
});

test('a held triple press whose line changes its last row selects the current line on the next drag and leaves no stale highlight', async () => {
  const longer = `${words} rho sigma tau upsilon phi chi psi omega one two three`;

  const message = (text: string) => ({
    items: [{ id: 'u', kind: 'user' as const, text, cwd: '/work' }],
  });

  const { app, coordinator } = fake(message(words));
  const { ui, copied } = await transcript(app);

  try {
    // the message wraps from row 2 onto row 3, and the longer one on to row 4 with row 2 unchanged
    assert.ok(ui.text().includes(' omicron pi'));
    await write(ui, click(3, 2));
    await write(ui, click(3, 2));
    await write(ui, left('press', 3, 2));
    assert.ok(ui.frame().includes('pi\u001b[27m'));
    coordinator.publish(message(longer));
    await advance(40);
    assert.ok(ui.text().includes(' psi omega'));
    assert.ok(!ui.frame().includes('\u001b[7m'));
    await write(ui, left('drag', 5, 2));
    assert.ok(ui.frame().includes('three\u001b[27m'));
    await write(ui, left('release', 5, 2) + CMD_C);
    assert.deepEqual(copied, [longer]);
  } finally {
    await change(ui.unmount);
  }
});

/** exclude timers already running before the drag, including the status line's interval. */
function timerBaseline(ui: Terminal) {
  assert.ok(first(ui) > 0);

  return vi.getTimerCount();
}

for (const edge of ['top', 'bottom'] as const) {
  test(`a wheel past the ${edge} selects the visible edge without scrolling twice, and a wheel inside stops held scrolling`, async () => {
    const { app } = fake({ items: [long] });
    const { ui, copied } = await transcript(app);
    const direction = edge === 'top' ? -1 : 1;

    try {
      const timers = timerBaseline(ui);
      const bottom = first(ui);
      await write(ui, wheelUp.repeat(20));
      assert.equal(first(ui), bottom - 20);
      const before = first(ui);

      assert.equal(
        ui
          .text()
          .split('\n')
          .findLastIndex((row) => /row \d+/.test(row)),
        13,
      );

      await write(ui, left('press', 1, 5));

      await write(
        ui,
        `\u001b[<${edge === 'top' ? 64 : 65};2;${edge === 'top' ? 1 : 21}M` +
          CMD_C,
      );

      assert.equal(first(ui), before + direction);

      assert.deepEqual(copied, [
        Array.from(
          { length: edge === 'top' ? 5 : 9 },
          (_, n) => `row ${before + (edge === 'top' ? -1 : 4) + n}`,
        ).join('\n') + '\nr',
      ]);

      assert.equal(vi.getTimerCount(), timers + 1);
      await advance(50);
      assert.equal(first(ui), before + direction * 2);
      await write(ui, '\u001b[<64;6;8M');
      assert.equal(first(ui), before + direction * 2 - 1);
      assert.equal(vi.getTimerCount(), timers);
      await advance(50);
      assert.equal(first(ui), before + direction * 2 - 1);
    } finally {
      await change(ui.unmount);
    }
  });
}

test('a drag held below the bottom while more rows arrive copies through the newest row', async () => {
  const rows = (count: number) => ({
    ...long,
    text: Array.from({ length: count }, (_, n) => `row ${n + 1}`).join('\n'),
  });

  const { app, coordinator } = fake({ items: [rows(300)] });
  const { ui, copied } = await transcript(app);

  try {
    assert.ok(first(ui) > 0);
    const bottom = first(ui);
    await write(ui, wheelUp.repeat(2));
    assert.equal(first(ui), bottom - 2);
    const pressed = first(ui) + 4;
    await write(ui, left('press', 1, 5));
    await write(ui, left('drag', 1, 20));
    assert.equal(first(ui), bottom - 1);
    await advance(50);
    assert.equal(first(ui), bottom);
    coordinator.publish({ items: [rows(305)] });
    await advance(40);
    assert.ok(ui.text().includes('row 305'));
    // the tick after the new layout selects with it
    await advance(50);
    await write(ui, CMD_C);

    assert.deepEqual(copied, [
      Array.from(
        { length: 306 - pressed },
        (_, n) => `row ${pressed + n}`,
      ).join('\n') + '\n',
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag back inside the transcript stops its scrolling and a further drag still extends the selection', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  try {
    const baseline = timerBaseline(ui);
    const bottom = first(ui);
    await write(ui, left('press', 1, 5));
    await write(ui, left('drag', 1, 0));
    assert.equal(first(ui), bottom - 1);
    await advance(50);
    assert.equal(first(ui), bottom - 2);
    assert.equal(vi.getTimerCount(), baseline + 1);
    await write(ui, left('drag', 1, 8));
    assert.equal(vi.getTimerCount(), baseline);
    await write(ui, left('drag', 3, 1) + left('release', 3, 1) + CMD_C);

    assert.deepEqual(copied, [
      [
        `w ${bottom - 2}`,
        ...Array.from({ length: 5 }, (_, n) => `row ${bottom - 1 + n}`),
        'r',
      ].join('\n'),
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a press held while a page opens and closes ends there, so a later drag selects nothing and one held past the edge stops scrolling', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  try {
    const baseline = timerBaseline(ui);
    const bottom = first(ui);
    await write(ui, left('press', 1, 5));
    await openHelp(ui);
    await write(ui, '\u001b[27u');
    assert.equal(first(ui), bottom);
    await write(ui, left('drag', 5, 5) + CMD_C);
    assert.deepEqual(copied, []);
    await write(ui, left('release', 5, 5));
    await write(ui, left('press', 1, 5) + left('drag', 3, 5) + CMD_C);
    assert.deepEqual(copied, ['row']);
    await write(ui, left('drag', 1, 0));
    assert.equal(first(ui), bottom - 1);
    assert.equal(vi.getTimerCount(), baseline + 1);
    await openHelp(ui);
    assert.equal(vi.getTimerCount(), baseline);
  } finally {
    await change(ui.unmount);
  }
});

test('a drag held past the edge keeps one 50 ms interval, which a release, a hover report, a resize that drops the press or unmounting clears', async () => {
  const { app } = fake({ items: [long] });
  const { ui, copied } = await transcript(app);

  const held = async () => {
    await write(ui, left('press', 1, 5));
    await write(ui, left('drag', 1, 0));
  };

  try {
    const baseline = timerBaseline(ui);
    const bottom = first(ui);
    await held();
    assert.equal(vi.getTimerCount(), baseline + 1);
    assert.equal(first(ui), bottom - 1);

    // no further report arrives, and each tick scrolls a row on the one interval
    for (let rows = 2; rows < 6; rows++) {
      await advance(50);
      assert.equal(first(ui), bottom - rows);
      assert.equal(vi.getTimerCount(), baseline + 1);
    }

    await write(ui, left('release', 1, 0));
    assert.equal(vi.getTimerCount(), baseline);
    await held();
    assert.equal(vi.getTimerCount(), baseline + 1);
    await write(ui, CMD_C);
    // motion with no button held ends the press, so the drag after it moves no end of the selection
    await write(ui, '\u001b[<35;2;1M');
    assert.equal(vi.getTimerCount(), baseline);
    await write(ui, left('drag', 3, 8) + CMD_C);
    assert.equal(copied.length, 2);
    assert.equal(copied[1], copied[0]);
    await held();
    await change(() => ui.resize(80));

    assert.ok(
      ui
        .text()
        .split('\n')
        .some((line) => line.length > 60),
    );

    // the press dropped with the width, and the next tick finds none
    await advance(50);
    assert.equal(vi.getTimerCount(), baseline);
    await held();
    assert.equal(vi.getTimerCount(), baseline + 1);
  } finally {
    await change(ui.unmount);
  }

  assert.equal(vi.getTimerCount(), 0);
});

const wheelDown = '\u001b[<65;10;10M';

/** the screen row and column where `code` is drawn. */
function cell(ui: Terminal, code: string): [number, number] {
  const rows = ui.text().split('\n');
  const row = rows.findIndex((text) => codes(text).includes(code));

  return [rows[row]!.indexOf(code), row];
}

/** scrolls to the transcript's top, with the title on its first row. */
async function toTop(ui: Terminal) {
  await write(ui, wheelUp.repeat(100));
  assert.ok(ui.text().includes('✓ Edit'));
}

test('Shift+Down keeps the moved end in view while the file header pins', async () => {
  const { app } = fake({ items: [twoFileEdit] });
  const { ui, copied } = await transcript(app);

  try {
    await toTop(ui);
    await write(ui, click(...cell(ui, 'a01')) + click(...cell(ui, 'a01')));

    for (let row = 2; row <= 30; row++) {
      const code = `a${String(row).padStart(2, '0')}`;
      const before = copied.length;
      await write(ui, SHIFT_DOWN + CMD_C);
      assert.equal(copied.length, before + 1, `a copy at ${code}`);
      assert.equal(codes(copied.at(-1)!).at(-1), code);
      assert.ok(codes(ui.text()).includes(code), `${code} in view`);
    }

    assert.ok(ui.text().split('\n')[1]!.includes('Update ./a.ts'));
    assert.ok(!ui.text().includes('✓ Edit'));
  } finally {
    await change(ui.unmount);
  }
});

test('a drag that scrolls the pinned header away in one read keeps its rows under the pointer', async () => {
  const { app } = fake({ items: [twoFileEdit] });
  const { ui, copied } = await transcript(app);

  try {
    await toTop(ui);
    // one row down from the real header reveals a row at the bottom, so the top reaches a02 and steps back to a01
    await write(ui, wheelDown.repeat(2) + wheelUp);
    const rows = ui.text().split('\n');
    const header = rows.findIndex((row) => row.includes('Update ./a.ts'));
    const [, a01] = cell(ui, 'a01');
    assert.equal(header, 1);
    assert.equal(a01, header + 1);

    // past the top edge scrolls the real header back, so a02's drawn row now holds a01 unless the origin moves
    await write(
      ui,
      left('press', 30, a01 + 2) +
        left('drag', 2, header) +
        left('drag', 2, a01 + 1) +
        left('release', 2, a01 + 1) +
        CMD_C,
    );

    assert.deepEqual(codes(copied.at(-1)!), ['a02', 'a03']);
  } finally {
    await change(ui.unmount);
  }
});

test('releasing an edge drag as the header drops copies both newly visible rows', async () => {
  const { app } = fake({ items: [twoFileEdit] });
  const { ui, copied } = await transcript(app);

  try {
    await toTop(ui);
    await write(ui, wheelDown.repeat(30));
    assert.equal(codes(ui.text())[0], 'a30');
    assert.equal(codes(ui.text()).at(-1), 'b09');
    const edge = cell(ui, 'b09')[1] + 1;

    await write(
      ui,
      left('press', ...cell(ui, 'a30')) +
        left('drag', 30, edge) +
        left('release', 30, edge) +
        CMD_C,
    );

    assert.equal(codes(ui.text()).at(-1), 'b11');
    assert.deepEqual(codes(copied.at(-1)!).slice(-2), ['b10', 'b11']);
  } finally {
    await change(ui.unmount);
  }
});
