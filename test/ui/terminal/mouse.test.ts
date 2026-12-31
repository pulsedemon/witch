import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { Text, useInput, usePaste, useStdin } from 'ink';
import type { Cell, Pointer } from '../../../src/ui/terminal/mouse.js';
import {
  MouseInput,
  captureMouse,
  followVisibility,
  releaseMouse,
  usePointer,
} from '../../../src/ui/terminal/mouse.js';
import { show } from '../../fixtures/ui.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class Source extends EventEmitter {
  raw: boolean[] = [];
  setEncoding() {}
  setRawMode(mode: boolean) {
    this.raw.push(mode);
  }
  ref() {}
  unref() {}
}

function input() {
  const source = new Source();
  const mouse = new MouseInput(source);
  const read: string[] = [];
  const wheel: [number, Cell][] = [];
  const hovers: Cell[] = [];
  const clicked: number[] = [];
  const presses: number[] = [];
  const pointer: [Pointer, Cell][] = [];

  mouse.on('readable', () => {
    let text;

    while ((text = mouse.read()) !== null) read.push(text);
  });

  mouse.on('wheel', (rows: number, cell: Cell) => wheel.push([rows, cell]));
  mouse.on('hover', (cell: Cell) => hovers.push(cell));
  mouse.on('click', (count: number) => clicked.push(count));

  mouse.on('pointer', (kind: Pointer, cell: Cell, count?: number) => {
    pointer.push([kind, cell]);

    if (kind === 'press') presses.push(count!);
  });

  return {
    source,
    mouse,
    read,
    wheel,
    hovers,
    clicks: () => clicked.length,
    clicked,
    presses,
    pointer,
  };
}

function noMouse(found: ReturnType<typeof input>) {
  assert.deepEqual(found.pointer, []);
  assert.deepEqual(found.wheel, []);
  assert.deepEqual(found.hovers, []);
  assert.equal(found.clicks(), 0);
}

async function showInput() {
  const events: ([Pointer, Cell] | ['key', string, string[]])[] = [];

  function Probe() {
    usePointer((action, cell) => events.push([action, cell]));

    useInput((input, key) =>
      events.push([
        'key',
        input,
        Object.entries(key)
          .filter(([, value]) => value === true)
          .map(([name]) => name),
      ]),
    );

    return createElement(Text, {}, 'ready');
  }

  let ui!: ReturnType<typeof show>;

  await act(async () => {
    ui = show(createElement(Probe));
  });

  return { ...ui, events };
}

const press = '\u001b[<0;4;7M';
const release = '\u001b[<0;4;7m';

const pair = [
  ['press', { column: 3, row: 6 }],
  ['release', { column: 3, row: 6 }],
];

test('mouse reports leave the input as wheel steps and left clicks, and the keys around them read through', () => {
  const { source, read, wheel, clicks, pointer } = input();

  // a wheel up, a left click around a right drag, Alt+wheel down and a Ctrl+left click
  source.emit(
    'data',
    'a\u001b[<64;5;6Mb\u001b[<0;12;3M\u001b[<2;1;1M\u001b[<34;2;1M\u001b[<2;2;1m\u001b[<0;12;3mc\u001b[<73;1;1M\u001b[<16;2;9M\u001b[<16;2;9m',
  );

  assert.deepEqual(read, ['a', 'b', 'c']);

  assert.deepEqual(wheel, [
    [-1, { column: 4, row: 5 }],
    [1, { column: 0, row: 0 }],
  ]);

  assert.equal(clicks(), 2);

  assert.deepEqual(pointer, [
    ['press', { column: 11, row: 2 }],
    ['release', { column: 11, row: 2 }],
    ['press', { column: 1, row: 8 }],
    ['release', { column: 1, row: 8 }],
  ]);
});

test('only the release of a left press on its own cell clicks, and only once', () => {
  const { source, clicks } = input();
  source.emit('data', '\u001b[<0;5;5M\u001b[<2;5;5m');
  assert.equal(clicks(), 0);
  source.emit('data', '\u001b[<0;5;5m\u001b[<0;5;5m');
  assert.equal(clicks(), 1);
  // a release Ghostty withheld, as it does one with Shift held, leaves the next release on another cell
  source.emit('data', '\u001b[<0;5;5M\u001b[<0;5;9m');
  source.emit('data', '\u001b[<0;5;5M\u001b[<0;9;5m');
  assert.equal(clicks(), 1);
  // or the next press while the last is held, and that press's own release still clicks
  source.emit('data', '\u001b[<0;5;5M\u001b[<0;9;9M\u001b[<0;9;9m');
  assert.equal(clicks(), 2);
});

test('the keys and reports in one read arrive in the order they were sent', () => {
  const { source, mouse, read } = input();
  const seen: string[] = [];

  mouse.on('pointer', (kind: Pointer) =>
    seen.push(`${kind} after ${read.join('')}`),
  );

  source.emit('data', 'a\u001b[<0;5;5Mb\u001b[<0;5;5mc');
  assert.deepEqual(seen, ['press after a', 'release after ab']);
  assert.deepEqual(read, ['a', 'b', 'c']);
});

test('a report split across reads waits for its end, and a double click split across reads or batched in one counts both presses', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  for (let split = 1; split < press.length; split++) {
    const { source, read, clicked, presses, pointer } = input();
    source.emit('data', 'x' + press.slice(0, split));
    assert.deepEqual(read, ['x'], `press prefix ${split}`);
    source.emit('data', press.slice(split));
    source.emit('data', release.slice(0, split));
    source.emit('data', release.slice(split) + 'y');
    source.emit('data', press.slice(0, split));
    source.emit('data', press.slice(split) + release.slice(0, split));
    source.emit('data', release.slice(split));
    assert.deepEqual(read, ['x', 'y']);
    assert.deepEqual(clicked, [1, 2]);
    assert.deepEqual(presses, [1, 2]);
    assert.deepEqual(pointer, [...pair, ...pair]);
  }

  const bytes = input();
  bytes.source.emit('data', 'x');

  for (const byte of press + release + press + release)
    bytes.source.emit('data', byte);

  bytes.source.emit('data', 'y');
  assert.deepEqual(bytes.read, ['x', 'y']);
  assert.deepEqual(bytes.clicked, [1, 2]);
  assert.deepEqual(bytes.pointer, [...pair, ...pair]);
  const batched = input();
  batched.source.emit('data', press + release + press + release);
  assert.deepEqual(batched.presses, [1, 2]);
  assert.deepEqual(batched.clicked, [1, 2]);
});

test('ambiguous prefixes expire once at 20 ms', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  for (const prefix of ['\u001b', '\u001b[', '\u001b\u001b', '\u001b\u001b[']) {
    const found = input();
    found.source.emit('data', 'x' + prefix);
    vi.advanceTimersByTime(19);
    assert.deepEqual(found.read, ['x']);
    vi.advanceTimersByTime(1);
    assert.deepEqual(found.read, ['x', prefix]);
    vi.advanceTimersByTime(100);
    assert.deepEqual(found.read, ['x', prefix]);
    noMouse(found);
  }
});

test('prefix progress cancels expiry and a recognized mouse body waits for completion', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const found = input();

  for (const [chunk, wait] of [
    ['\u001b', 19],
    ['[', 19],
    ['<0;4', 100],
  ] as const) {
    found.source.emit('data', chunk);
    assert.deepEqual(found.read, []);
    noMouse(found);
    vi.advanceTimersByTime(wait);
    assert.deepEqual(found.read, []);
    noMouse(found);
  }

  found.source.emit('data', ';7M' + release);
  assert.deepEqual(found.read, []);
  assert.deepEqual(found.pointer, pair);
  assert.equal(found.clicks(), 1);
});

test('stalled prefix progress expires at its renewed deadline', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const found = input();
  found.source.emit('data', '\u001b');
  vi.advanceTimersByTime(19);
  found.source.emit('data', '[');
  vi.advanceTimersByTime(19);
  assert.deepEqual(found.read, []);
  vi.advanceTimersByTime(1);
  assert.deepEqual(found.read, ['\u001b[']);
  vi.advanceTimersByTime(100);
  assert.deepEqual(found.read, ['\u001b[']);
  noMouse(found);
});

test('visibility reports leave the input as visible events, whole or split across reads', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const found = input();
  const visible: boolean[] = [];
  found.mouse.on('visible', (shown: boolean) => visible.push(shown));
  found.source.emit('data', 'a\u001b[?999;2nb');

  for (const byte of '\u001b[?999;1n') found.source.emit('data', byte);

  vi.advanceTimersByTime(100);
  assert.deepEqual(found.read, ['a', 'b']);
  assert.deepEqual(visible, [false, true]);
  noMouse(found);
});

test('a visibility state other than 2 counts as visible', () => {
  const found = input();
  const visible: boolean[] = [];
  found.mouse.on('visible', (shown: boolean) => visible.push(shown));
  found.source.emit('data', '\u001b[?999;2n\u001b[?999;0n\u001b[?999;3n');
  assert.deepEqual(found.read, []);
  assert.deepEqual(visible, [false, true, true]);
});

test('visibility is asked every 2 seconds whatever the replies, and an unanswered question shows the pane', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(0);
  const found = input();
  const asked: number[] = [];
  const held: boolean[] = [];

  const stop = followVisibility(
    found.mouse,
    (data) => {
      assert.equal(data, '\u001b[?998n');
      asked.push(Date.now());
    },
    (hold) => held.push(hold),
  );

  const advance = (ms: number) => vi.advanceTimersByTime(ms);

  try {
    advance(2000);
    advance(500);
    found.source.emit('data', '\u001b[?999;2n');
    advance(1500);
    assert.deepEqual(asked, [2000, 4000]);
    assert.deepEqual(held, [true]);
    found.source.emit('data', '\u001b[?999;2n');
    advance(2000);
    assert.deepEqual(held, [true, true]);
    advance(2000);
    assert.deepEqual(held, [true, true, false]);
    assert.deepEqual(asked, [2000, 4000, 6000, 8000]);
  } finally {
    stop();
  }

  advance(10_000);
  assert.equal(asked.length, 4);
  found.source.emit('data', '\u001b[?999;2n');
  assert.deepEqual(held, [true, true, false]);
});

test('non-mouse escape sequences pass through unchanged', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  for (const sequence of [
    '\u001bb',
    '\u001b[D',
    '\u001b[27u',
    '\u001b[99;9u',
    // the terminal's reply to Ink's Kitty keyboard query starts like a visibility report
    '\u001b[?1u',
    '\u001b[200~first\nsecond\u001b[201~',
  ]) {
    const found = input();

    for (const byte of sequence) found.source.emit('data', byte);

    assert.equal(found.read.join(''), sequence);
    vi.advanceTimersByTime(100);
    assert.equal(found.read.join(''), sequence);
    noMouse(found);
  }
});

test('long Escape runs before a key keep input responsive', () => {
  const found = input();
  const sequence = '\u001b'.repeat(32_768) + 'b';
  const started = process.cpuUsage();
  found.source.emit('data', sequence);
  const { user, system } = process.cpuUsage(started);
  assert.ok(user + system < 100_000, `input used ${user + system} µs of CPU`);
  assert.deepEqual(found.read, [sequence]);
  noMouse(found);
});

test('disabling raw mode cancels a pending prefix', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  for (const prefix of ['\u001b', '\u001b[<0;4']) {
    const found = input();
    found.mouse.setRawMode(true);
    found.source.emit('data', prefix);
    found.mouse.setRawMode(false);
    vi.advanceTimersByTime(100);
    assert.deepEqual(found.read, []);
    noMouse(found);
    found.mouse.setRawMode(true);
    found.source.emit('data', 'z');
    assert.deepEqual(found.read, ['z']);
    noMouse(found);
    assert.deepEqual(found.source.raw, [true, false, true]);
  }
});

test('a disabled raw-mode timer cannot flush a new activation', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const found = input();
  found.mouse.setRawMode(true);
  found.source.emit('data', '\u001b');
  found.mouse.setRawMode(false);
  vi.advanceTimersByTime(10);
  found.mouse.setRawMode(true);
  found.source.emit('data', '\u001b[<0;4');
  vi.advanceTimersByTime(10);
  assert.deepEqual(found.read, []);
  noMouse(found);
  found.source.emit('data', ';7M');
  assert.deepEqual(found.read, []);
  assert.deepEqual(found.pointer, [['press', { column: 3, row: 6 }]]);
  assert.deepEqual(found.wheel, []);
  assert.deepEqual(found.hovers, []);
  assert.equal(found.clicks(), 0);
  assert.deepEqual(found.source.raw, [true, false, true]);
});

test('Ink receives keys once after fragmented mouse input', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  for (const split of [1, 2]) {
    const ui = await showInput();

    try {
      await act(async () => {
        for (const report of [press, release]) {
          ui.stdin.write(report.slice(0, split));
          ui.stdin.write(report.slice(split));
        }
      });

      assert.deepEqual(ui.events, pair);
      ui.events.length = 0;

      await act(async () => {
        for (const chunk of [
          '\u001b',
          '[',
          'D',
          '\u001b',
          'b',
          '\u001b[27u',
          '\u001b',
        ])
          ui.stdin.write(chunk);

        vi.advanceTimersByTime(40);
      });

      assert.deepEqual(ui.events, [
        ['key', '', ['leftArrow']],
        ['key', 'b', ['meta']],
        ['key', '', ['escape']],
        ['key', '', ['escape']],
      ]);

      ui.events.length = 0;

      await act(async () => {
        ui.stdin.write('\u001b\u001b');
        vi.advanceTimersByTime(40);
      });

      assert.deepEqual(ui.events, [['key', '\u001b', ['escape', 'meta']]]);
    } finally {
      await act(async () => {
        ui.unmount();
      });
    }
  }
});

test('Ink preserves Escape before a slow mouse body', async () => {
  const ui = await showInput();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    await act(async () => {
      ui.stdin.write('\u001b\u001b[<0;4');
      vi.advanceTimersByTime(20);
    });

    assert.deepEqual(ui.events, [['key', '', ['escape']]]);

    await act(async () => {
      ui.stdin.write(';7M' + release + 'b');
    });

    assert.deepEqual(ui.events, [
      ['key', '', ['escape']],
      ...pair,
      ['key', 'b', []],
    ]);
  } finally {
    await act(async () => {
      ui.unmount();
    });
  }
});

test('legacy Escape stays ambiguous through both input waits', async () => {
  const ui = await showInput();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    await act(async () => {
      ui.stdin.write('\u001b');
      vi.advanceTimersByTime(20);
      vi.advanceTimersByTime(10);
    });

    assert.deepEqual(ui.events, []);

    await act(async () => {
      ui.stdin.write('b');
    });

    assert.deepEqual(ui.events, [['key', 'b', ['meta']]]);

    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    assert.deepEqual(ui.events, [['key', 'b', ['meta']]]);
    ui.events.length = 0;

    await act(async () => {
      ui.stdin.write('\u001b');
      vi.advanceTimersByTime(20);
      vi.advanceTimersByTime(19);
    });

    assert.deepEqual(ui.events, []);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });

    assert.deepEqual(ui.events, [['key', '', ['escape']]]);

    await act(async () => {
      ui.stdin.write('b');
    });

    assert.deepEqual(ui.events, [
      ['key', '', ['escape']],
      ['key', 'b', []],
    ]);
  } finally {
    await act(async () => {
      ui.unmount();
    });
  }
});

test('a press dragged off its cell is a drag, not a click, even released where it began', () => {
  const { source, clicks, pointer } = input();

  source.emit(
    'data',
    '\u001b[<0;5;5M\u001b[<32;6;5M\u001b[<32;5;5M\u001b[<0;5;5m',
  );

  assert.equal(clicks(), 0);

  assert.deepEqual(pointer, [
    ['press', { column: 4, row: 4 }],
    ['drag', { column: 5, row: 4 }],
    ['drag', { column: 4, row: 4 }],
    ['release', { column: 4, row: 4 }],
  ]);
});

test('presses on one cell count up while each follows the last within 500 ms, a click carries its press count, and another cell, a wheel step or a drag starts again at one', () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { source, presses, clicked } = input();

  const click = (column: number) =>
    source.emit('data', `\u001b[<0;${column};5M\u001b[<0;${column};5m`);

  click(5);
  vi.advanceTimersByTime(499);
  click(5);
  vi.advanceTimersByTime(499);
  click(5);
  assert.deepEqual(presses, [1, 2, 3]);
  vi.advanceTimersByTime(500);
  click(5);
  vi.advanceTimersByTime(501);
  click(5);
  assert.deepEqual(presses, [1, 2, 3, 4, 1]);
  click(6);
  click(6);
  source.emit('data', '\u001b[<65;6;5M');
  click(6);
  click(6);

  source.emit(
    'data',
    '\u001b[<0;6;5M\u001b[<32;7;5M\u001b[<32;6;5M\u001b[<0;6;5m',
  );

  click(6);
  assert.deepEqual(presses, [1, 2, 3, 4, 1, 1, 2, 1, 2, 3, 1]);
  assert.deepEqual(clicked, [1, 2, 3, 4, 1, 1, 2, 1, 2, 1]);
});

test('a press released on another cell, or never released, clicks nothing, and the next click on its cell is a first click', () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { source, presses, clicked } = input();
  source.emit('data', '\u001b[<0;5;5M\u001b[<0;9;5m');
  source.emit('data', '\u001b[<0;5;5M\u001b[<0;5;5m');
  assert.deepEqual(presses, [1, 1]);
  assert.deepEqual(clicked, [1]);
  // a press whose release never arrived, then a click on its cell
  source.emit('data', '\u001b[<0;7;7M');
  source.emit('data', '\u001b[<0;7;7M\u001b[<0;7;7m');
  assert.deepEqual(presses, [1, 1, 1, 1]);
  assert.deepEqual(clicked, [1, 1]);
});

test('a wheel step while the button is down keeps its release from clicking', () => {
  const { source, wheel, clicks } = input();
  source.emit('data', '\u001b[<0;5;5M\u001b[<65;5;5M\u001b[<0;5;5m');
  assert.deepEqual(wheel, [[1, { column: 4, row: 4 }]]);
  assert.equal(clicks(), 0);
});

test('motion without a button cancels an unfinished click and its repeat count', () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const hover = '\u001b[<35;5;7M';

  for (const lateRelease of ['', release]) {
    const { source, presses, clicked } = input();
    source.emit('data', press + release + hover + press + hover);
    source.emit('data', lateRelease + press + release);
    assert.deepEqual(presses, [1, 2, 1]);
    assert.deepEqual(clicked, [1, 1]);
  }
});

test('motion with no button held and middle or right reports are hovers at their cell, and neither click nor reach the input', () => {
  const { source, read, clicks, pointer, hovers } = input();

  // a hover, then a middle and a right press, drag and release
  source.emit(
    'data',
    'a\u001b[<35;3;2Mb\u001b[<1;4;2M\u001b[<33;5;2M\u001b[<1;5;2m\u001b[<2;6;2M\u001b[<34;7;2M\u001b[<2;7;2m',
  );

  assert.deepEqual(read, ['a', 'b']);

  assert.deepEqual(hovers, [
    { column: 2, row: 1 },
    { column: 3, row: 1 },
    { column: 4, row: 1 },
    { column: 4, row: 1 },
    { column: 5, row: 1 },
    { column: 6, row: 1 },
    { column: 6, row: 1 },
  ]);

  assert.equal(clicks(), 0);
  assert.deepEqual(pointer, []);
});

function queries() {
  const source = new Source();
  let output = '';

  const mouse = new MouseInput(source, {
    write: (data: string) => ((output += data), true),
  });

  mouse.on('readable', () => {
    while (mouse.read() !== null);
  });

  const events: string[] = [];

  return {
    source,
    mouse,
    events,
    output: () => output,
    sent: () => output.split('\u001b[6n').length - 1,
  };
}

/** shows Ink with a paste handler and a measurement outstanding. `steps` run inside act, with timers faked. */
async function pasteProbe(steps: (write: (data: string) => void) => unknown[]) {
  const pastes: string[] = [];
  const rows: number[] = [];
  const pointers: Pointer[] = [];

  function Probe() {
    const { stdin } = useStdin();
    usePaste((text) => pastes.push(text));
    usePointer((action) => pointers.push(action));

    useEffect(() => {
      (stdin as unknown as MouseInput).locate(() => (row) => rows.push(row));
    }, [stdin]);

    return createElement(Text, null, 'probe');
  }

  vi.useFakeTimers();
  const ui = await act(async () => show(createElement(Probe)));

  try {
    const write = (data: string) => ui.stdin.write(data);

    await act(async () => {
      steps(write);
    });

    return { pastes, rows, pointers };
  } finally {
    await act(async () => {
      ui.unmount();
    });

    vi.useRealTimers();
  }
}

test('a delayed paste terminator delivers one paste and lets the next cursor reply place the frame', async () => {
  const text = 'draft\u001b[99;1R\u001b[<0;4;7M';

  const held = await pasteProbe((write) => [
    write('\u001b[200~draft\u001b[99;1R\u001b['),
    vi.advanceTimersByTime(25),
    write('<0;4;7M\u001b[201'),
    vi.advanceTimersByTime(50),
  ]);

  assert.deepEqual(held.pastes, []);
  assert.deepEqual(held.rows, []);

  const done = await pasteProbe((write) => [
    write('\u001b[200~draft\u001b[99;1R\u001b['),
    vi.advanceTimersByTime(25),
    write('<0;4;7M\u001b[201'),
    vi.advanceTimersByTime(50),
    write('~\u001b[7;1R'),
  ]);

  assert.deepEqual(done.pastes, [text]);
  assert.deepEqual(done.rows, [6]);
  assert.deepEqual(done.pointers, []);
});

test('mouse and cursor reports inside one paste chunk reach Ink as pasted text', async () => {
  const text = 'a\u001b[<0;4;7Mb\u001b[<65;4;7M\u001b[?999;2n\u001b[99;1Rc';

  const { pastes, rows, pointers } = await pasteProbe((write) => [
    write(`\u001b[200~${text}\u001b[201~\u001b[7;1R`),
  ]);

  assert.deepEqual(pastes, [text]);
  assert.deepEqual(rows, [6]);
  assert.deepEqual(pointers, []);
});

test('a paste opener split before its last digit survives the escape deadline', async () => {
  const text = 'draft\u001b[99;1R';

  const { pastes, rows } = await pasteProbe((write) => [
    write('\u001b[20'),
    vi.advanceTimersByTime(50),
    write(`0~${text}\u001b[201~\u001b[7;1R`),
  ]);

  assert.deepEqual(pastes, [text]);
  assert.deepEqual(rows, [6]);
});

test('a late cursor reply releases the queued measurement without placing it', () => {
  vi.useFakeTimers();

  try {
    const { source, mouse, events, sent } = queries();
    mouse.locate(() => (row) => events.push('first ' + row));
    vi.advanceTimersByTime(90);
    mouse.locate(() => (row) => events.push('second ' + row));
    mouse.locate(() => (row) => events.push('third ' + row));
    vi.advanceTimersByTime(10);
    assert.equal(sent(), 1);
    source.emit('data', '\u001b[5;1R');
    assert.equal(sent(), 2);
    source.emit('data', '\u001b[0n\u001b[10;1R');
    assert.deepEqual(events, ['third 9']);
  } finally {
    vi.useRealTimers();
  }
});

test('a missing cursor reply needs a later status before the next query', () => {
  vi.useFakeTimers();

  try {
    const { source, mouse, events, sent, output } = queries();
    mouse.locate(() => (row) => events.push('first ' + row));
    mouse.locate(() => (row) => events.push('second ' + row));
    mouse.afterLocate(() => events.push('redraw'));
    mouse.afterLocate(() => events.push('coalesced'));
    vi.advanceTimersByTime(100);
    assert.ok(output().endsWith('\u001b[6n\u001b[5n'));
    assert.equal(sent(), 1);
    source.emit('data', '\u001b[0n');
    assert.equal(sent(), 2);
    source.emit('data', '\u001b[9;1R');
    assert.deepEqual(events, ['second 8', 'redraw']);
  } finally {
    vi.useRealTimers();
  }
});

test('a missing status releases the redraw without guessing which row arrived', () => {
  vi.useFakeTimers();

  try {
    const { source, mouse, events, sent } = queries();
    mouse.locate(() => (row) => events.push('first ' + row));
    mouse.locate(() => (row) => events.push('second ' + row));
    mouse.afterLocate(() => events.push('redraw'));
    vi.advanceTimersByTime(200);
    assert.deepEqual(events, ['redraw']);
    source.emit('data', '\u001b[5;1R');
    assert.equal(sent(), 1);
    assert.deepEqual(events, ['redraw']);
  } finally {
    vi.useRealTimers();
  }
});

test('a redraw waits for the cursor reply due before it and otherwise runs at once', () => {
  const { source, mouse, events } = queries();
  mouse.afterLocate(() => events.push('idle'));
  mouse.locate(() => (row) => events.push(`row ${row}`));
  mouse.afterLocate(() => events.push('redraw'));
  source.emit('data', '\u001b[0n\u001b[7;1R');
  assert.deepEqual(events, ['idle', 'row 6', 'redraw']);
});

test('raw mode reaches the terminal', () => {
  const { source, mouse } = input();
  mouse.setRawMode(true);
  mouse.setRawMode(false);
  assert.deepEqual(source.raw, [true, false]);
});

test('capturing the mouse asks for all motion, in SGR coordinates, and visibility reports, and releasing it ends every mode capture began', () => {
  const modes = (sequence: string, end: 'h' | 'l') =>
    [...sequence.matchAll(/\?(\d+)([hl])/g)]
      .filter(([, , kind]) => kind === end)
      .map(([, mode]) => mode)
      .sort();

  assert.deepEqual(modes(captureMouse, 'h'), ['1003', '1006', '2033']);
  assert.deepEqual(modes(releaseMouse, 'l'), modes(captureMouse, 'h'));
});
