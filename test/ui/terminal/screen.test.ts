import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, vi } from 'vitest';
import { Box, Text, render } from 'ink';
import type { RenderOptions } from 'ink';
import { createElement } from 'react';
import stripAnsi from 'strip-ansi';
import { App } from '../../../src/ui/App.js';
import { hyperlink } from '../../../src/ui/links.js';
import { MouseInput } from '../../../src/ui/terminal/mouse.js';
import { Screen, recorded } from '../../../src/ui/terminal/screen.js';
import { fake } from '../../fixtures/ui.js';

class Tty extends EventEmitter {
  readonly isTTY = true;
  output = '';
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
  }
  write(data: string, callback?: () => void) {
    this.output += data;
    callback?.();

    return true;
  }
}

class Keys extends EventEmitter {
  setEncoding() {}
  setRawMode() {}
  ref() {}
  unref() {}
}

const docs = 'https://example.com/docs';

const link = (text: string, target: string) =>
  `\u001b]8;;${target}\u0007${text}\u001b]8;;\u0007`;

function terminal(columns: number, rows: number) {
  const tty = new Tty(columns, rows);
  const keys = new Keys();
  const stream = tty as unknown as NodeJS.WriteStream;
  const stdin = new MouseInput(keys, stream);
  const screen = new Screen(tty, stdin);

  const options = {
    stdout: recorded(stream, screen),
    stdin: stdin as unknown as NodeJS.ReadStream,
    onRender: stdin.onRender,
    interactive: true,
    alternateScreen: true,
    isScreenReaderEnabled: false,
    exitOnCtrlC: false,
    patchConsole: false,
  };

  return { tty, screen, keys, options };
}

function renderWithLink(
  mode: Pick<RenderOptions, 'interactive' | 'isScreenReaderEnabled'> = {},
  previousOutput = '',
) {
  const { tty, screen, keys, options } = terminal(80, 24);

  if (previousOutput) options.stdout.write(previousOutput);

  const { app, calls, drafts } = fake({
    items: [
      { id: 'a', kind: 'assistant', text: `[docs](${docs})`, cwd: '/work' },
    ],
  });

  const instance = render(
    createElement(App, { coordinator: app, screen, onExit() {} }),
    { ...options, ...mode, incrementalRendering: true },
  );

  screen.locate();

  return { tty, screen, keys, stdout: options.stdout, instance, calls, drafts };
}

/** the compact frame ends on its last line. only the terminal sees the shell rows above it. returns the one-based row reported. */
function reportCursor(tty: Tty, keys: Keys, shellRows: number) {
  const query = tty.output.indexOf('\u001b[6n');
  assert.notEqual(query, -1);
  const lines = stripAnsi(tty.output.slice(0, query)).split('\n');
  const row = Math.min(tty.rows, shellRows + lines.length);
  keys.emit('data', `\u001b[${row};`);
  keys.emit('data', `${lines.at(-1)!.length + 1}R`);

  return row;
}

test.each([
  ['Ctrl+L in a read with text', '\u000cx', 'x'],
  ['an unbracketed paste with a form feed', 'one\ftwo', 'onetwo'],
])(
  '%s clears stray output without changing the pointer over a link',
  async (_, input, text) => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const { tty, screen, keys, stdout, instance, drafts } = renderWithLink();

    try {
      await instance.waitUntilRenderFlush();
      assert.match(stripAnsi(tty.output), /^ IDLE\b/);
      assert.equal(screen.linkAt(1, 2), docs);
      assert.equal(screen.point(1, 2), hand);
      // tag the stray byte with a link so Screen can track its cell independently of Ink.
      stdout.write(`\u001b[H${link('^', docs + '/stray')}`);
      tty.output = '';
      vi.advanceTimersByTime(5000);
      await instance.waitUntilRenderFlush();
      assert.equal(screen.linkAt(0, 0), docs + '/stray');
      keys.emit('data', input);
      await instance.waitUntilRenderFlush();
      assert.deepEqual(drafts.at(-1), ['c', text]);
      assert.equal(screen.linkAt(0, 0), undefined);
      assert.match(stripAnsi(tty.output), /^ IDLE\b/);
      assert.equal(screen.linkAt(1, 2), docs);
      assert.ok(!tty.output.includes('\u001b]22;'));
      assert.equal(screen.point(0, 0), arrow);
    } finally {
      instance.unmount();
    }
  },
);

test('Ctrl+L leaves the shell untouched on a TTY when Ink is noninteractive', async () => {
  const { tty, keys, instance, drafts } = renderWithLink({
    interactive: false,
  });

  try {
    await instance.waitUntilRenderFlush();
    tty.output = '';
    keys.emit('data', '\u000c');
    await instance.waitUntilRenderFlush();
    assert.equal(tty.output, '');
    keys.emit('data', 'x');
    await instance.waitUntilRenderFlush();
    assert.deepEqual(drafts.at(-1), ['c', 'x']);
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L preserves shell rows and the saved cursor when the terminal ignores the screen switch', async () => {
  const shell = docs + '/shell';

  const { tty, keys, stdout, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  const display = new Screen(tty);

  try {
    await instance.waitUntilRenderFlush();
    assert.ok(tty.output.includes('\u001b[?1049h'));
    assert.ok(!tty.output.includes('\u001b7'));
    display.write(link('previous command', shell) + '\n\n\n' + tty.output);
    reportCursor(tty, keys, 3);
    assert.equal(display.linkAt(0, 5), docs);

    display.write(
      '\u001b[4;80H' + link('^', docs + '/stray') + '\u001b[H\u001b7',
    );

    assert.equal(display.linkAt(79, 3), docs + '/stray');
    tty.output = '';
    stdout.write('\u001b[?2026h');
    stdout.write('\u001b[?2026l');
    assert.equal(tty.output, '\u001b[?2026h\u001b[?2026l');
    tty.output = '';
    keys.emit('data', '\u000c');
    await instance.waitUntilRenderFlush();
    assert.ok(!tty.output.includes('\u001b8'));
    assert.ok(!tty.output.includes('\u001b7'));
    display.write(tty.output);
    assert.equal(display.linkAt(0, 0), shell);
    assert.equal(display.linkAt(79, 3), undefined);
    assert.equal(display.linkAt(0, 5), docs);
  } finally {
    instance.unmount();
  }
});

test('a mode report inside a bracketed paste cannot change where Ctrl+L redraws', async () => {
  const shell = docs + '/shell';

  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  const display = new Screen(tty);

  try {
    await instance.waitUntilRenderFlush();
    display.write(link('previous command', shell) + '\n' + tty.output);
    reportCursor(tty, keys, 1);
    display.write('\u001b[3;80H' + link('^', docs + '/stray'));
    assert.equal(display.linkAt(79, 2), docs + '/stray');
    tty.output = '';
    keys.emit('data', '\u000c\u001b[200');
    keys.emit('data', '~\u001b[?1049;1$y\u001b[201~');
    await instance.waitUntilRenderFlush();
    display.write(tty.output);
    assert.equal(display.linkAt(79, 2), undefined);
    assert.equal(display.linkAt(0, 0), shell);
    assert.equal(display.linkAt(0, 3), docs);
  } finally {
    instance.unmount();
  }
});

test('a lone unbracketed pasted newline submits like Enter', async () => {
  const { keys, instance, calls, drafts } = renderWithLink();

  try {
    await instance.waitUntilRenderFlush();
    keys.emit('data', 'message');
    keys.emit('data', '\u001b[200~\n\u001b[201~');
    await instance.waitUntilRenderFlush();
    assert.deepEqual(drafts.at(-1), ['c', 'message\n']);
    assert.ok(calls.every(([name]) => name !== 'send'));
    // tmux sends a lone unbracketed pasted newline as the same carriage return as Enter.
    keys.emit('data', '\r');
    await instance.waitUntilRenderFlush();

    assert.deepEqual(
      calls.filter(([name]) => name === 'send'),
      [['send', 'message\n', { composer: true }]],
    );
  } finally {
    instance.unmount();
  }
});

test('a form feed before a carriage return in an unbracketed paste keeps the newline in the draft', async () => {
  const { keys, instance, calls, drafts } = renderWithLink();

  try {
    await instance.waitUntilRenderFlush();
    keys.emit('data', 'abc\f\r');
    await instance.waitUntilRenderFlush();
    assert.deepEqual(calls, []);
    assert.deepEqual(drafts.at(-1), ['c', 'abc\n']);
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L still clears a scrolled alternate screen when a key precedes a split mode reply', async () => {
  const { tty, screen, keys, stdout, instance, drafts } = renderWithLink(
    { isScreenReaderEnabled: true },
    '\n'.repeat(23),
  );

  try {
    await instance.waitUntilRenderFlush();

    const row = Array.from({ length: tty.rows }, (_, i) => i).find(
      (i) => screen.linkAt(0, i) === docs,
    );

    assert.ok(row !== undefined && row > 4);
    const stray = docs + '/stray';
    stdout.write(`\u001b[${row - 1};80H${link('^', stray)}\u001b[24;1H`);
    assert.equal(screen.linkAt(79, row - 2), stray);
    stdout.write('\n\n');
    assert.equal(screen.linkAt(79, row - 4), stray);
    assert.equal(screen.linkAt(0, row - 2), docs);
    tty.output = '';
    keys.emit('data', '\u000c');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    keys.emit('data', 'x\u001b[?1u\u001b[?1049;1$');
    // past Ink's Escape deadline, so a held half would reach it alone
    vi.advanceTimersByTime(100);
    vi.useRealTimers();
    keys.emit('data', 'y');
    await instance.waitUntilRenderFlush();
    assert.deepEqual(drafts.at(-1), ['c', 'x']);
    assert.equal(screen.linkAt(79, row - 4), undefined);
    assert.equal(screen.linkAt(0, row - 2), undefined);
    assert.equal(screen.linkAt(0, row), docs);
    assert.ok(tty.output.includes('\u001b[?1049l\u001b[?1049h'));
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L keeps the shell after an outside writer left the alternate screen, whatever the mode reply says', async () => {
  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  const shell = new Screen(tty);
  shell.write(link('previous command', docs + '/shell') + '\n');

  try {
    await instance.waitUntilRenderFlush();
    reportCursor(tty, keys, 1);
    // an outside writer switches back to the shell without going through recorded().
    tty.output = '\u001b[?1049l';
    keys.emit('data', '\u000c');
    keys.emit('data', '\u001b[?1049;1$y');
    await instance.waitUntilRenderFlush();
    const [primary, alternate] = tty.output.split('\u001b[?1049h');
    shell.write(primary!);
    assert.equal(shell.linkAt(0, 0), docs + '/shell');
    assert.ok(alternate);
    const display = new Screen(tty);
    display.write(alternate);
    assert.equal(display.linkAt(0, 3), docs);
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L keeps the shell rows above a compact frame when switching is ignored and a mode report claims the alternate screen', async () => {
  const shell = docs + '/shell';

  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  const display = new Screen(tty);

  try {
    await instance.waitUntilRenderFlush();
    display.write(link('previous command', shell) + '\n\n\n' + tty.output);
    reportCursor(tty, keys, 3);
    display.write('\u001b[4;80H' + link('^', docs + '/stray'));
    tty.output = '';
    keys.emit('data', '\u000c');
    keys.emit('data', '\u001b[?1049;1$y');
    await instance.waitUntilRenderFlush();
    assert.ok(!tty.output.includes('\u001b[H\u001b[J'));
    display.write(tty.output);
    assert.equal(display.linkAt(0, 0), shell);
    assert.equal(display.linkAt(79, 3), undefined);
    assert.equal(display.linkAt(0, 5), docs);
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L replaces a scrolled compact frame in tmux', async () => {
  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  const scrolled = new Screen(tty);

  try {
    await instance.waitUntilRenderFlush();
    reportCursor(tty, keys, tty.rows - 1);
    scrolled.write('\n'.repeat(tty.rows - 1) + tty.output);

    const row = Array.from({ length: tty.rows }, (_, i) => i).find(
      (i) => scrolled.linkAt(0, i) === docs,
    );

    assert.ok(row !== undefined && row > 4);
    scrolled.write('\u001b[24;1H\n\n\n\n');
    assert.equal(scrolled.linkAt(0, row - 4), docs);
    tty.output = '';
    keys.emit('data', '\u000c');
    await instance.waitUntilRenderFlush();
    // tmux ignores a second entry while already on the alternate screen.
    const [before, after] = tty.output.split('\u001b[?1049l\u001b[?1049h');
    scrolled.write(before!);
    const display = after === undefined ? scrolled : new Screen(tty);

    if (after !== undefined) display.write(after);

    assert.equal(display.linkAt(0, row - 4), undefined);
    assert.equal(display.linkAt(0, row), docs);
  } finally {
    instance.unmount();
  }
});

/** a resize as Witch handles it: clearing ahead of Ink's listener makes the resized frame a full one. */
async function resize(
  tty: Tty,
  instance: ReturnType<typeof render>,
  size: { columns?: number; rows?: number },
) {
  tty.prependListener('resize', () => instance.clear());
  tty.output = '';
  Object.assign(tty, size);
  tty.emit('resize');
  await instance.waitUntilRenderFlush();
  assert.ok(tty.output.includes('\u001b[?2026l\u001b[6n'));
}

async function redrawAt(
  tty: Tty,
  keys: Keys,
  instance: ReturnType<typeof render>,
) {
  tty.output = '';
  keys.emit('data', '\u000c');
  await instance.waitUntilRenderFlush();

  // eslint-disable-next-line no-control-regex
  return /\u001b\[\?1049h\u001b\[(\d+);1H/.exec(tty.output)?.[1];
}

test('a queued resize measures the frame painted when the query goes out', async () => {
  const { tty, keys, options, screen } = terminal(80, 40);

  const paint = (row: number) =>
    options.stdout.write('\u001b[?2026h\u001b[' + row + ';1Htext\u001b[?2026l');

  keys.on('data', () => options.stdin.read());
  paint(9);
  screen.locate();
  tty.rows = 45;
  paint(9);
  await Promise.resolve();
  paint(11);
  keys.emit('data', '\u001b[5;1R');
  assert.ok(tty.output.endsWith('\u001b[6n'));
  keys.emit('data', '\u001b[11;1R');
  screen.redraw({ stdout: options.stdout, write() {} });
  assert.ok(tty.output.endsWith('\u001b[11;1H'));
});

test('Ctrl+L right after a resize waits for the frame to be measured', async () => {
  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  try {
    await instance.waitUntilRenderFlush();
    const row = reportCursor(tty, keys, 3);
    tty.prependListener('resize', () => instance.clear());
    Object.assign(tty, { rows: tty.rows + 5 });
    tty.output = '';
    tty.emit('resize');
    keys.emit('data', '\u000c');
    await instance.waitUntilRenderFlush();
    assert.ok(tty.output.includes('\u001b[6n'));
    assert.ok(!tty.output.includes('\u001b[?1049l'));
    keys.emit('data', `\u001b[${row + 5};1R`);
    await instance.waitUntilRenderFlush();
    // eslint-disable-next-line no-control-regex
    const entry = /\u001b\[\?1049h\u001b\[(\d+);1H/.exec(tty.output);
    assert.equal(entry?.[1], String(row + 5));
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L redraws a compact frame where a taller pane moved it', async () => {
  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  try {
    await instance.waitUntilRenderFlush();
    const row = reportCursor(tty, keys, 3);
    // tmux brings five history rows into view above the frame
    await resize(tty, instance, { rows: tty.rows + 5 });
    keys.emit('data', `\u001b[${row + 5};1R`);
    assert.equal(await redrawAt(tty, keys, instance), String(row + 5));
  } finally {
    instance.unmount();
  }
});

test('Ctrl+L redraws a compact frame a shorter pane moved above its replayed row', async () => {
  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  try {
    await instance.waitUntilRenderFlush();
    reportCursor(tty, keys, 0);
    await resize(tty, instance, { rows: tty.rows - 5 });
    keys.emit('data', '\u001b[2;1R');
    assert.equal(await redrawAt(tty, keys, instance), '2');
  } finally {
    instance.unmount();
  }
});

test('a resize whose cursor query goes unanswered keeps the measured frame row', async () => {
  const { tty, keys, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  try {
    await instance.waitUntilRenderFlush();
    const row = reportCursor(tty, keys, 3);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await resize(tty, instance, { columns: tty.columns + 10 });
    vi.advanceTimersByTime(100);
    assert.equal(await redrawAt(tty, keys, instance), String(row));
  } finally {
    vi.useRealTimers();
    instance.unmount();
  }
});

test('Ctrl+L restores the compact screen-reader frame at the top after the cursor moves below it', async () => {
  const { tty, screen, keys, stdout, instance } = renderWithLink({
    isScreenReaderEnabled: true,
  });

  try {
    await instance.waitUntilRenderFlush();
    assert.equal(screen.linkAt(0, 2), docs);
    reportCursor(tty, keys, 0);
    stdout.write(`\u001b[1;80H${link('^', docs + '/stray')}\u001b[24;1H`);
    assert.equal(screen.linkAt(79, 0), docs + '/stray');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    keys.emit('data', '\u000c');
    vi.advanceTimersByTime(100);
    await instance.waitUntilRenderFlush();
    assert.equal(screen.linkAt(79, 0), undefined);
    assert.equal(screen.linkAt(0, 2), docs);
  } finally {
    instance.unmount();
  }
});

test('a link Ink draws is found at its cells, and a redraw that moves it leaves no link behind', async () => {
  const { screen, options } = terminal(40, 6);

  const frame = (row: number) =>
    createElement(
      Box,
      { flexDirection: 'column', height: 6 },
      createElement(Text, null, 'header'),
      ...Array.from({ length: row }, (_, index) =>
        createElement(Text, { key: index }, '-'),
      ),
      createElement(
        Box,
        { paddingLeft: 4 },
        createElement(Text, null, `see ${hyperlink('docs', docs, '/')} here`),
      ),
    );

  const instance = render(frame(1), options);

  try {
    await instance.waitUntilRenderFlush();
    // `see ` starts at column 4, so the link fills columns 8 to 11
    assert.equal(screen.linkAt(7, 2), undefined);
    assert.equal(screen.linkAt(8, 2), docs);
    assert.equal(screen.linkAt(11, 2), docs);
    assert.equal(screen.linkAt(12, 2), undefined);
    instance.rerender(frame(3));
    await instance.waitUntilRenderFlush();
    assert.equal(screen.linkAt(8, 4), docs);
    assert.equal(screen.linkAt(8, 2), undefined);
  } finally {
    instance.unmount();
  }
});

test('wide characters before a link move it right, and a line that fills the width wraps', () => {
  const screen = new Screen({ columns: 10, rows: 3 });
  screen.write(`漢字${link('ab', docs)}`);
  assert.equal(screen.linkAt(3, 0), undefined);
  assert.equal(screen.linkAt(4, 0), docs);
  assert.equal(screen.linkAt(5, 0), docs);
  screen.write(`\u001b[2;9H${link('xyz', docs)}`);
  assert.equal(screen.linkAt(8, 1), docs);
  assert.equal(screen.linkAt(9, 1), docs);
  assert.equal(screen.linkAt(0, 2), docs);
  assert.equal(screen.linkAt(1, 2), undefined);
});

test('repeated graphemes reuse their widths across writes and resize', () => {
  const segmentation = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  const size = { columns: 40, rows: 2 };
  const screen = new Screen(size);
  const graphemes = ['─', '漢', '👩‍💻', '\u200B'];
  const text = graphemes.join('').repeat(2);

  for (const [columns, label, target] of [
    [40, 'A', docs],
    [50, 'B', `${docs}/resized`],
  ] as const) {
    size.columns = columns;
    screen.write(`\u001b[H${text}${link(label, target)}`);
    assert.equal(screen.linkAt(9, 0), undefined);
    assert.equal(screen.linkAt(10, 0), target);
    assert.equal(screen.linkAt(11, 0), undefined);
  }

  // string-width segments each grapheme. Screen's own calls receive the whole run.
  for (const grapheme of graphemes)
    assert.equal(
      segmentation.mock.calls.filter((call) => call[0] === grapheme).length,
      1,
      JSON.stringify(grapheme),
    );
});

test('ASCII links need no grapheme measurements', () => {
  const segmentation = vi.spyOn(Intl.Segmenter.prototype, 'segment');
  const screen = new Screen({ columns: 20, rows: 1 });
  screen.write(`plain ${link('AB', docs)}`);
  assert.equal(segmentation.mock.calls.length, 0);
  assert.equal(screen.linkAt(5, 0), undefined);
  assert.equal(screen.linkAt(6, 0), docs);
  assert.equal(screen.linkAt(7, 0), docs);
  assert.equal(screen.linkAt(8, 0), undefined);
});

test('keycaps keep both cells before a link, including at the right margin', () => {
  for (const keycap of ['1️⃣', '#⃣', '*️⃣']) {
    for (const [columns, lastColumn, lastRow] of [
      [12, 5, 0],
      [5, 0, 1],
    ] as const) {
      const screen = new Screen({ columns, rows: 2 });
      screen.write(`ab${keycap}${link('XY', docs)}`);
      assert.equal(screen.linkAt(3, 0), undefined, keycap);
      assert.equal(screen.linkAt(4, 0), docs, keycap);
      assert.equal(screen.linkAt(lastColumn, lastRow), docs, keycap);
      assert.equal(screen.linkAt(lastColumn + 1, lastRow), undefined, keycap);
    }
  }
});

test('a resize starts a new grid of the new size, and a terminal that reports no size gets 80 by 24', () => {
  const size = { columns: 4, rows: 2 };
  const screen = new Screen(size);
  screen.write(link('ab', docs));
  size.columns = 10;
  size.rows = 4;
  screen.write(`\u001b[4;8H${link('c', docs)}`);
  assert.equal(screen.linkAt(7, 3), docs);
  assert.equal(screen.linkAt(0, 0), undefined);
  const sizeless = new Screen({ columns: 0, rows: 0 });
  // a cursor move past the grid stops at its last cell
  sizeless.write(`\u001b[99;99H${link('d', docs)}`);
  assert.equal(sizeless.linkAt(79, 23), docs);
});

test('a link sequence split across writes still opens', () => {
  const screen = new Screen({ columns: 10, rows: 2 });
  screen.write(`ab\u001b]8;;${docs.slice(0, 10)}`);
  screen.write(`${docs.slice(10)}\u0007cd\u001b]8;;\u0007e`);
  assert.equal(screen.linkAt(2, 0), docs);
  assert.equal(screen.linkAt(3, 0), docs);
  assert.equal(screen.linkAt(4, 0), undefined);
});

test('erasing a line and the screen below removes their links', () => {
  const screen = new Screen({ columns: 6, rows: 3 });

  screen.write(
    `${link('abcdef', docs)}\n${link('ghi', docs)}\n${link('jk', docs)}`,
  );

  screen.write('\u001b[2;3H\u001b[K');
  assert.equal(screen.linkAt(1, 1), docs);
  assert.equal(screen.linkAt(2, 1), undefined);
  screen.write('\u001b[1;4H\u001b[J');
  assert.equal(screen.linkAt(2, 0), docs);
  assert.equal(screen.linkAt(3, 0), undefined);
  assert.equal(screen.linkAt(0, 2), undefined);
});

test('cursor moves place what follows them', () => {
  const screen = new Screen({ columns: 10, rows: 5 });
  // to row 4 column 6, up 2, back 3, forward 1, down 1, then to column 2 of that row
  screen.write(`\u001b[4;6H\u001b[2A${link('a', docs)}`);
  assert.equal(screen.linkAt(5, 1), docs);
  screen.write(`\u001b[3D${link('b', docs)}`);
  assert.equal(screen.linkAt(3, 1), docs);
  screen.write(`\u001b[C\u001b[B${link('c', docs)}`);
  assert.equal(screen.linkAt(5, 2), docs);
  screen.write(`\u001b[2G${link('d', docs)}`);
  assert.equal(screen.linkAt(1, 2), docs);
  assert.equal(screen.linkAt(0, 2), undefined);
});

test('only http, https, vscode and image file links open, since open would launch a file for any other target', () => {
  const screen = new Screen({ columns: 20, rows: 1 });

  screen.write(
    `${link('a', 'file:///bin/sh')}${link('b', '/Applications/Calculator.app')}${link('c', 'smb://host/x')}${link('d', 'vscode://file/a.ts')}${link('e', 'HTTP://example.com')}${link('f', 'file:///tmp/a%20b.PNG')}${link('g', 'file:///bin/sh#.png')}${link('h', 'file:///bin/sh?.png')}`,
  );

  assert.equal(screen.linkAt(0, 0), undefined);
  assert.equal(screen.linkAt(1, 0), undefined);
  assert.equal(screen.linkAt(2, 0), undefined);
  assert.equal(screen.linkAt(3, 0), 'vscode://file/a.ts');
  assert.equal(screen.linkAt(4, 0), 'HTTP://example.com');
  assert.equal(screen.linkAt(5, 0), 'file:///tmp/a%20b.PNG');
  // the fragment or query would hide the file's real extension
  assert.equal(screen.linkAt(6, 0), undefined);
  assert.equal(screen.linkAt(7, 0), undefined);
});

const hand = '\u001b]22;pointer\u0007';
const arrow = '\u001b]22;default\u0007';

test('a synchronized redraw that removes a hovered link changes the pointer when the frame ends', () => {
  const screen = new Screen({ columns: 20, rows: 2 });
  screen.write(link('AB', docs));
  assert.equal(screen.point(0, 0), hand);
  assert.equal(screen.write('\u001b[?2026h\u001b[H\u001b[J'), '');
  assert.equal(screen.write('plain'), '');
  assert.equal(screen.write('\u001b[?2026l'), arrow);
});

test('styles preserve link cells and pointer positions', () => {
  const screen = new Screen({ columns: 20, rows: 2 });
  screen.write(`\u001b[38;2;17;34;51m${link('AB', docs)}\u001b[0m`);
  assert.equal(screen.linkAt(0, 0), docs);
  assert.equal(screen.linkAt(1, 0), docs);
  assert.equal(screen.linkAt(2, 0), undefined);
  assert.equal(screen.point(0, 0), hand);
  assert.equal(screen.point(1, 0), '');
  assert.equal(screen.point(2, 0), arrow);
});

test('the pointer turns into a hand over a link and back to the arrow off it, once per change', () => {
  const screen = new Screen({ columns: 20, rows: 2 });
  assert.equal(screen.write(`ab${link('cd', docs)}e`), '');
  assert.equal(screen.point(2, 0), hand);
  assert.equal(screen.point(3, 0), '');
  assert.equal(screen.point(4, 0), arrow);
  assert.equal(screen.point(1, 0), '');
});

test('a frame that draws a link under a still pointer or covers it changes the shape', () => {
  const screen = new Screen({ columns: 20, rows: 2 });
  assert.equal(screen.point(2, 0), '');
  assert.equal(screen.write(`ab${link('cd', docs)}`), hand);
  assert.equal(screen.write('\u001b[1;1Habcd'), arrow);
});

test('the recorded stream follows a frame with the shape change it makes', () => {
  const chunks: string[] = [];

  const stub = {
    write: (chunk: string) => chunks.push(chunk) > 0,
  } as unknown as NodeJS.WriteStream;

  const screen = new Screen({ columns: 20, rows: 2 });
  screen.point(2, 0);
  const stream = recorded(stub, screen);
  const frame = `ab${link('cd', docs)}`;
  stream.write(frame);
  stream.write('\u001b[1;1Hab');
  assert.deepEqual(chunks, [frame + hand, '\u001b[1;1Hab']);
});

test('a shape change waits for the write that ends a split sequence, so it never lands inside one', () => {
  const chunks: string[] = [];

  const stub = {
    write: (chunk: string) => chunks.push(chunk) > 0,
  } as unknown as NodeJS.WriteStream;

  const screen = new Screen({ columns: 20, rows: 2 });
  screen.point(2, 0);
  const stream = recorded(stub, screen);
  const start = `ab\u001b]8;;${docs}\u0007cd\u001b]8;;`;
  stream.write(start);
  assert.equal(screen.point(3, 0), '');
  stream.write('\u0007e');
  assert.deepEqual(chunks, [start, `\u0007e${hand}`]);
});

test('a shape change waits for a split style sequence to finish', () => {
  const chunks: string[] = [];

  const stub = {
    write: (chunk: string) => chunks.push(chunk) > 0,
  } as unknown as NodeJS.WriteStream;

  const screen = new Screen({ columns: 20, rows: 2 });
  screen.point(2, 0);
  const stream = recorded(stub, screen);
  const start = `ab${link('cd', docs)}\u001b[3`;
  stream.write(start);
  assert.equal(screen.linkAt(2, 0), docs);
  assert.deepEqual(chunks, [start]);
  stream.write('1m');
  assert.deepEqual(chunks, [start, `1m${hand}`]);
});
