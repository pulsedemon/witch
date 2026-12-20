import assert from 'node:assert/strict';
import { createElement } from 'react';
import { tokenize } from '@alcalzone/ansi-tokenize';
import { Text } from 'ink';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import { test, vi } from 'vitest';
import type { DisplayItem } from '../../src/core/state.js';
import { App } from '../../src/ui/App.js';
import {
  castAnimation,
  castTitle,
  useCasting,
} from '../../src/ui/status/cast.js';
import type { CastAnimation } from '../../src/ui/status/cast-animation.js';
import { chantCast } from '../../src/ui/status/cast-chant.js';
import { fireCast } from '../../src/ui/status/cast-fire.js';
import { hellfireCast } from '../../src/ui/status/cast-hellfire.js';
import { sigilCast } from '../../src/ui/status/cast-sigil.js';
import { kaomojiCast } from '../../src/ui/status/cast-kaomoji.js';
import { tickMs } from '../../src/ui/useTick.js';
import { foreground, isFinal } from '../fixtures/cast.js';
import { drag, fake } from '../fixtures/ui.js';
import type { Terminal } from '../fixtures/ui-act.js';
import { advance, change, mount, write } from '../fixtures/ui-act.js';
import {
  long,
  first as firstRow,
  CMD_C,
  wheelUp,
} from '../fixtures/ui-transcript.js';

const castFrames = kaomojiCast.frames;
const castMs = castFrames * tickMs;

/** `null` represents a row saved before Witch recorded spell names. */
const cast = (
  id: string,
  at: number,
  spell: string | null = 'brainstorming',
): DisplayItem => ({
  id,
  kind: 'notice',
  cast: true,
  ...(spell === null ? {} : { spell }),
  text: `Cast \`${id}\``,
  cwd: '/work',
  at: new Date(at).toISOString(),
});

/** the first `${prefix}-n` id whose cast of `spell` plays `animation`, since a purpose can choose among several. */
function idFor(
  animation: CastAnimation,
  spell: string | undefined,
  prefix: string,
): string {
  for (let n = 0; ; n++)
    if (castAnimation({ id: `${prefix}-${n}`, spell }) === animation)
      return `${prefix}-${n}`;
}

const ticker = (prefix: string) => idFor(kaomojiCast, 'brainstorming', prefix);

const titlesIn = (frame: string) =>
  frame
    .split('\n')
    .filter((line) => stripAnsi(line).trim().startsWith('✦ Spell'));

const titles = (ui: Terminal) => titlesIn(ui.frame());

const settled = (ui: Terminal) => {
  const shown = titles(ui);

  return shown.length > 0 && shown.every(isFinal);
};

const animating = (ui: Terminal) => titles(ui).some((line) => !isFinal(line));

const render = async (items: DisplayItem[], columns = 100, rows = 40) => {
  const { app, coordinator } = fake({ items });
  const copied: string[] = [];

  return {
    coordinator,
    copied,
    ui: await mount(
      createElement(App, {
        coordinator: app,
        onExit: () => {},
        copy: (text: string) => copied.push(text),
      }),
      columns,
      rows,
    ),
  };
};

async function staysFinal(ui: Terminal) {
  for (let read = 0; read < 5; read++) {
    assert.ok(settled(ui), ui.frame());
    await advance(100);
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function freeze(at = 100_000) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(at);
}

function cells(text: string): string[] {
  return [...graphemes.segment(stripAnsi(text))].flatMap(({ segment }) => [
    segment,
    ...Array<string>(stringWidth(segment) - 1).fill(''),
  ]);
}

const frame = (
  step: number,
  width = 120,
  seed = 'spell/demo-1',
  lift = false,
) => kaomojiCast.rows(step, width, seed, lift);

test('live overlays fit their terminal cells without changing the anchored heading', () => {
  const glyphs = new Set<string>();

  for (const seed of ['spell/0', 'spell/review', 'spell/demo-1'])
    for (const width of [7, 8, 9, 12, 28, 78, 120, 163])
      for (let step = 0; step < castFrames; step++)
        for (const lift of [false, true]) {
          const { heading, above } = frame(step, width, seed, lift);
          assert.ok(stripAnsi(heading).startsWith('✦ Spell'));
          assert.equal(above !== undefined, lift && width > 8);

          for (const row of [heading, above]) {
            if (row === undefined) continue;

            const text = stripAnsi(row);
            assert.equal(stringWidth(text), width > 8 ? width : 7);
            assert.ok(!row.includes('\n'));

            for (const { segment } of graphemes.segment(text))
              glyphs.add(segment);
          }
        }

  for (const glyph of glyphs) assert.ok(stringWidth(glyph) <= 2, glyph);

  assert.equal(stripAnsi(castTitle()), '✦ Spell');
});

test('the seeded chain advances one cell and keeps its identity through a resize', () => {
  const before = cells(frame(10).heading);
  const after = cells(frame(11).heading);
  assert.deepEqual(after.slice(17, 99), before.slice(16, 98));

  for (const seed of ['spell/0', 'spell/review', 'spell/demo-1']) {
    assert.deepEqual(frame(10, 120, seed), frame(10, 120, seed));

    assert.deepEqual(
      cells(frame(10, 160, seed).heading).slice(-88),
      cells(frame(10, 100, seed).heading).slice(-88),
    );
  }

  assert.notEqual(
    frame(10, 120, 'first').heading,
    frame(10, 120, 'second').heading,
  );
});

test('a local glitch restores the same moving chain after its burst', () => {
  const frames = Array.from({ length: castFrames }, (_, step) =>
    cells(frame(step).heading),
  );

  const glitched = frames.findIndex((row) =>
    row.some((cell) => /[░▒]/u.test(cell)),
  );

  assert.ok(glitched > 10 && glitched < 30);
  const baseline = frames[10]!;
  const shift = glitched - 10;
  const start = 12 + shift;

  const changed = frames[glitched]!.slice(start, 110).filter(
    (cell, index) => cell !== baseline[start + index - shift],
  );

  assert.ok(changed.length > 0 && changed.length <= 14, String(changed.length));
  const restored = glitched + 3;
  const later = restored - 10;

  assert.deepEqual(
    frames[restored]!.slice(12 + later, 110),
    baseline.slice(12, 110 - later),
  );
});

function light(row: string, at: number): number {
  let column = 0;
  let level = 0;

  for (const token of tokenize(row)) {
    if (token.type === 'ansi') {
      const color = foreground(token.code);

      if (color) level = color.reduce((sum, value) => sum + value, 0);
      else if (token.code === '\u001b[39m') level = 0;

      continue;
    }

    if (token.type !== 'char') continue;

    const width = stringWidth(token.value);

    if (column <= at && at < column + width) return level;

    column += width;
  }

  return 0;
}

test('a complete face rises and lands on the same moving chain before the fade', () => {
  const face = '(@￣ρ￣@)';
  const airborne = frame(24, 160, 'spell/demo-1', true);
  const landed = frame(34, 160, 'spell/demo-1', true);
  const above = stripAnsi(airborne.above!);
  const ground = stripAnsi(landed.heading);
  const liftedIndex = above.indexOf(face);
  const landedIndex = ground.indexOf(face);
  assert.ok(liftedIndex >= 0 && landedIndex >= 0);
  const liftedColumn = stringWidth(above.slice(0, liftedIndex));
  const landedColumn = stringWidth(ground.slice(0, landedIndex));
  assert.equal(landedColumn, liftedColumn + 10);

  assert.ok(
    light(airborne.above!, liftedColumn) >
      light(airborne.heading, liftedColumn),
  );

  assert.ok(!stripAnsi(landed.above!).includes(face));

  assert.ok(
    light(landed.heading, landedColumn) > light(airborne.heading, liftedColumn),
  );

  assert.equal(
    stripAnsi(frame(0, 160, 'spell/demo-1', true).above!).trim(),
    '',
  );

  assert.equal(
    stripAnsi(frame(castFrames - 1, 160, 'spell/demo-1', true).above!).trim(),
    '',
  );

  assert.equal(stripAnsi(frame(castFrames - 1).heading).trim(), '✦ Spell');
});

test('glitch and sparkle highlights stay in the violet palette with or without room to hop', () => {
  for (const seed of ['spell/0', 'spell/demo-1'])
    for (const width of [9, 120])
      for (let step = 0; step < castFrames; step++)
        for (const lift of [false, true]) {
          const { heading, above } = frame(step, width, seed, lift);

          for (const row of [heading, above ?? ''])
            for (const token of tokenize(row)) {
              if (token.type !== 'ansi') continue;

              const color = foreground(token.code);

              if (!color) continue;

              const [red, green, blue] = color as [number, number, number];

              assert.ok(
                blue <= 255 && blue >= red && red >= green && green >= 0,
                token.code,
              );
            }
        }
});

/** the fire sweep at one of its 20 steps, each of which lasts two ticks. */
const sweep = (step: number, width = 48) =>
  fireCast.rows(2 * step, width, 'spell/demo-1', false).heading;

test('every live fire frame fills the available width with the title anchored on one row', () => {
  for (const width of [7, 28, 78, 120]) {
    for (let step = 0; step < 20; step++) {
      const line = sweep(step, width);
      assert.ok(stripAnsi(line).startsWith('✦ Spell'));
      assert.equal(stringWidth(line), width);
      assert.ok(!line.includes('\n'));
    }

    if (width > 7) {
      assert.equal(stripAnsi(sweep(0, width)).lastIndexOf('*'), width - 1);
      assert.equal(stripAnsi(sweep(12, width)).lastIndexOf('*'), width - 1);
    }
  }
});

test('sparks gather, ignite, travel outward and thin into embers before the static title returns', () => {
  const plain = (step: number) => stripAnsi(sweep(step));
  assert.equal(plain(0).indexOf('*'), 47);
  assert.equal(plain(3).indexOf('*'), 8);
  assert.ok(sweep(4).includes('\u001b[48;2;154;52;18m'));
  assert.equal(plain(4).slice(8, 13), '*:+:*');
  assert.equal(plain(6).indexOf('*'), 8);
  assert.equal(plain(9).indexOf('*'), 37);
  assert.equal(plain(12).indexOf('*'), 47);
  assert.ok(!sweep(13).includes('\u001b[48;'));
  assert.equal(plain(19).slice(8).trim(), '.          .          .          .');
  assert.ok(sweep(19).includes('\u001b[38;2;91;33;182m'));
});

test('each fire step holds for two ticks without a lift row', () => {
  for (let step = 0; step < 20; step++) {
    const first = fireCast.rows(2 * step, 78, 'spell/demo-1', true);

    assert.deepEqual(
      fireCast.rows(2 * step + 1, 78, 'spell/demo-1', true),
      first,
    );

    assert.equal(first.above, undefined);
  }
});

test('a new cast animates its title, then settles on the final title and stays', async () => {
  freeze();
  const { ui } = await render([cast('review', Date.now())]);

  try {
    assert.ok(animating(ui), 'the animated title');
    await advance(castMs);
    assert.ok(settled(ui), 'the final title');
    await staysFinal(ui);
  } finally {
    await change(ui.unmount);
  }
});

test('a cast from history shows final and unanimated, at mount and when published after a live cast settles', async () => {
  freeze();
  const old = Date.now() - 60_000;
  const mounted = await render([cast('review', old)]);

  try {
    assert.ok(titles(mounted.ui).length > 0, 'the transcript');
    await staysFinal(mounted.ui);
    assert.ok(mounted.ui.text().includes('✦ Spell'));
    assert.ok(mounted.ui.text().includes('Cast review'));
  } finally {
    await change(mounted.ui.unmount);
  }

  const live = cast('tdd', Date.now(), null);
  const published = await render([live]);

  try {
    assert.ok(animating(published.ui), 'the animated title');
    await advance(castMs);
    assert.ok(settled(published.ui), 'the live cast to settle');
    published.coordinator.publish({ items: [live, cast('review', old)] });
    await advance(40);
    assert.equal(titles(published.ui).length, 2);
    await staysFinal(published.ui);
  } finally {
    await change(published.ui.unmount);
  }
});

test('selecting a live heading shows and copies its canonical text through settlement', async () => {
  freeze();
  const { ui, copied } = await render([cast('review', Date.now())], 60, 24);

  try {
    assert.ok(animating(ui), 'the animated title');
    const rows = ui.text().split('\n');
    const heading = rows.findIndex((line) => line.includes('✦ Spell'));
    const body = rows.findIndex((line) => line.includes('Cast review'));
    await change(() => drag(ui, [1, heading], [58, body]));
    const selected = () => stripAnsi(titles(ui)[0] ?? '').trim() === '✦ Spell';
    assert.ok(selected(), 'the selected canonical heading');
    assert.ok(titles(ui)[0]!.includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['✦ Spell\nCast review']);
    await advance(castMs);
    assert.ok(selected());
    assert.ok(titles(ui)[0]!.includes('\u001b[7m'));
    await write(ui, CMD_C);
    assert.deepEqual(copied, ['✦ Spell\nCast review', '✦ Spell\nCast review']);
  } finally {
    await change(ui.unmount);
  }
});

test('resizing a live cast preserves its rows and original expiry', async () => {
  freeze();
  const id = ticker('review');
  const { ui } = await render([cast(id, Date.now())]);

  const bodyRow = () =>
    ui
      .text()
      .split('\n')
      .findIndex((line) => line.includes('Cast review'));

  try {
    assert.ok(animating(ui), 'the animated title');

    assert.equal(
      stripAnsi(titles(ui)[0]!).trim(),
      stripAnsi(frame(0, 98, id).heading).trim(),
    );

    const original = bodyRow();
    await advance(1000);
    await change(() => ui.resize(30));

    assert.equal(
      stripAnsi(titles(ui)[0] ?? '').trim(),
      stripAnsi(frame(20, 28, id).heading).trim(),
    );

    assert.ok(animating(ui));
    assert.equal(bodyRow(), original);
    await change(() => ui.resize(100));

    assert.equal(
      stripAnsi(titles(ui)[0] ?? '').trim(),
      stripAnsi(frame(20, 98, id).heading).trim(),
    );

    assert.ok(animating(ui));
    assert.equal(bodyRow(), original);
    await advance(castMs - 1000);
    assert.ok(settled(ui), 'expiry at the original time');
    assert.equal(bodyRow(), original);
  } finally {
    await change(ui.unmount);
  }
});

test('staggered casts settle by their own timestamps', async () => {
  freeze();
  const now = Date.now();
  const half = castMs / 2;

  const { ui } = await render([
    cast(ticker('first'), now - half),
    cast(ticker('second'), now),
  ]);

  try {
    assert.ok(
      titles(ui).length === 2 && titles(ui).every((line) => !isFinal(line)),
      'both casts',
    );

    await advance(half);

    assert.ok(
      isFinal(titles(ui)[0]!) && !isFinal(titles(ui)[1]!),
      'only the second cast animates',
    );

    await advance(half);
    assert.ok(settled(ui), 'both casts settle');
  } finally {
    await change(ui.unmount);
  }
});

function Casting({ items }: { items: DisplayItem[] }) {
  const active = useCasting(items);

  return createElement(Text, null, active.size ? 'casting' : 'settled');
}

test('each animation stays live for its approved lifetime', async () => {
  for (const [animation, spell, lifetime] of [
    [kaomojiCast, 'brainstorming', 3600],
    [fireCast, 'commit-message', 2000],
    [hellfireCast, 'commit-message', 3200],
    [sigilCast, 'brainstorming', 3200],
    [chantCast, 'code-review', 3800],
  ] as const) {
    freeze();

    const items = [
      cast(idFor(animation, spell, 'duration'), Date.now(), spell),
    ];

    function Duration() {
      const active = useCasting(items);

      return createElement(
        Text,
        null,
        `${active.size ? 'casting' : 'settled'} at ${Date.now()}`,
      );
    }

    const ui = await mount(createElement(Duration));

    try {
      assert.equal(ui.text(), 'casting at 100000');
      await advance(lifetime - 50);
      assert.equal(ui.text(), `casting at ${100_000 + lifetime - 50}`, spell);
      await advance(50);
      assert.equal(ui.text(), `settled at ${100_000 + lifetime}`, spell);
    } finally {
      await change(ui.unmount);
    }
  }
});

test('the shared clock releases cast subscriptions after expiry and on unmount', async () => {
  freeze();

  for (const expire of [true, false]) {
    const ui = await mount(
      createElement(Casting, { items: [cast('review', Date.now())] }),
    );

    try {
      assert.equal(ui.text(), 'casting');
      assert.equal(vi.getTimerCount(), 1);

      if (expire) {
        await advance(castMs);
        assert.equal(ui.text(), 'settled');
        assert.equal(vi.getTimerCount(), 0);
      }
    } finally {
      await change(ui.unmount);
    }

    assert.equal(vi.getTimerCount(), 0);
  }
});

test('a cast published again after its window, while hidden, shows final from its first frame', async () => {
  freeze();
  const live = cast('review', Date.now());
  const { ui, coordinator } = await render([live]);

  try {
    assert.ok(animating(ui), 'the animated title');
    coordinator.publish({ items: [] });
    await advance(40);
    assert.equal(titles(ui).length, 0);
    vi.setSystemTime(Date.parse(live.at!) + castMs + 300);
    const before = ui.frames().length;
    coordinator.publish({ items: [live] });
    await advance(40);
    const shown = ui.frames().slice(before).flatMap(titlesIn);
    assert.ok(shown.length > 0);
    assert.ok(shown.every(isFinal), shown.join('\n'));
  } finally {
    await change(ui.unmount);
  }
});

test('typing and scrolling take effect while a cast animates', async () => {
  freeze();
  const { ui } = await render([long, cast('review', Date.now())]);
  const first = () => firstRow(ui);

  try {
    assert.ok(animating(ui), 'the animated title');
    await write(ui, 'abc');
    await advance(tickMs);
    assert.ok(ui.text().includes('abc'), 'the typed draft');
    assert.ok(animating(ui));
    const bottom = first();
    await write(ui, wheelUp.repeat(3));
    assert.equal(first(), bottom - 3);
    await write(ui, '\u001b[<65;10;10M'.repeat(3));
    assert.ok(animating(ui));
  } finally {
    await change(ui.unmount);
  }
});

test('simultaneous casts render the chains belonging to their own ids', async () => {
  freeze();
  const ids = [ticker('first'), ticker('second')];
  const { ui } = await render(ids.map((id) => cast(id, Date.now())));

  try {
    assert.equal(titles(ui).length, 2);

    assert.deepEqual(
      titles(ui).map((line) => stripAnsi(line).trim()),
      ids.map((id) => stripAnsi(frame(0, 98, id).heading).trim()),
    );
  } finally {
    await change(ui.unmount);
  }
});

test('casts of different animations draw and settle by their own choice', async () => {
  freeze();
  const ship = idFor(fireCast, 'commit-message', 'ship');
  const write = ticker('write');

  const { ui } = await render([
    cast(ship, Date.now(), 'commit-message'),
    cast(write, Date.now(), 'brainstorming'),
  ]);

  try {
    assert.equal(titles(ui).length, 2);

    assert.deepEqual(
      titles(ui).map((line) => stripAnsi(line).trim()),
      [
        fireCast.rows(0, 98, ship, false).heading,
        kaomojiCast.rows(0, 98, write, false).heading,
      ].map((line) => stripAnsi(line).trim()),
    );

    await advance(2000);
    assert.ok(isFinal(titles(ui)[0]!), 'the fire cast to settle');
    assert.ok(!isFinal(titles(ui)[1]!));
    await advance(1600);
    assert.ok(settled(ui), 'both casts to settle');
  } finally {
    await change(ui.unmount);
  }
});

test('selecting the upper blank row suppresses hops without hiding the heading animation', async () => {
  freeze();

  const before: DisplayItem = {
    id: 'before',
    kind: 'assistant',
    text: 'keep this text',
    cwd: '/work',
  };

  const { ui } = await render(
    [before, cast(ticker('spell/demo-1'), Date.now())],
    100,
    24,
  );

  try {
    assert.ok(animating(ui), 'the cast');
    await advance(900);

    const heading = () =>
      ui
        .text()
        .split('\n')
        .findIndex((line) => line.includes('✦ Spell'));

    const upper = () => ui.text().split('\n')[heading() - 1]?.trim();
    assert.ok(upper(), 'a lifted face');
    await change(() => drag(ui, [1, heading() - 1], [98, heading() - 1]));
    assert.equal(upper(), '');
    assert.ok(animating(ui));
    assert.ok(ui.text().includes('keep this text'));
  } finally {
    await change(ui.unmount);
  }
});

test('a cast at the top of the viewport keeps the phase row intact', async () => {
  freeze();
  const { ui } = await render([long, cast('review', Date.now())], 60, 14);

  try {
    assert.ok(animating(ui), 'the top cast');
    await advance(900);
    const rows = ui.text().split('\n');
    assert.equal(rows[0]?.trim(), 'IDLE');
    assert.ok(rows[1]?.includes('✦ Spell'), ui.text());
  } finally {
    await change(ui.unmount);
  }
});

test('a cast between clock boundaries stays live until its actual expiry', async () => {
  freeze(100_023);

  const ui = await mount(
    createElement(Casting, {
      items: [cast(ticker('boundary'), Date.now())],
    }),
  );

  try {
    await advance(27);
    assert.equal(ui.text(), 'casting');
    await advance(castMs - 28);
    assert.equal(ui.text(), 'casting');
    await advance(tickMs);
    assert.equal(ui.text(), 'settled');
  } finally {
    await change(ui.unmount);
  }
});

test('a live cast too narrow for its heading preserves the canonical wrapped rows', async () => {
  freeze();
  const old = await render([cast('narrow', Date.now() - 60_000)], 8, 30);
  const live = await render([cast('narrow', Date.now())], 8, 30);

  try {
    assert.ok(
      old.ui.text().includes('Spell') && live.ui.text().includes('Spell'),
      'both wrapped headings',
    );

    await advance(900);
    assert.equal(live.ui.text().match(/Spell/gu)?.length, 1);
    assert.equal(live.ui.text(), old.ui.text());
    await write(live.ui, 'x');
    assert.ok(live.ui.text().includes('x'), 'the narrow draft');
  } finally {
    await change(live.ui.unmount);
    await change(old.ui.unmount);
  }
});
