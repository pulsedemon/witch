import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createElement, useLayoutEffect } from 'react';
import type { ReactElement } from 'react';
import { Box, flushSync, render, Text, useWindowSize } from 'ink';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import * as wrapping from 'wrap-ansi';
import { beforeEach, onTestFinished, test, vi } from 'vitest';
import { Preview as PreviewOwner } from '../../src/core/preview.js';
import { App } from '../../src/ui/App.js';
import { Preview } from '../../src/ui/Preview.js';
import { previewLayout } from '../../src/ui/preview-layout.js';
import { MouseInput } from '../../src/ui/terminal/mouse.js';
import { usePreview } from '../../src/ui/usePreview.js';
import {
  approval,
  DOWN,
  drag,
  ENTER,
  fake,
  left,
  TAB,
  tools,
  UP,
} from '../fixtures/ui.js';
import { CMD_C, mounted } from '../fixtures/ui-transcript.js';
import type { Terminal } from '../fixtures/ui-act.js';
import { advance, change, mount, write } from '../fixtures/ui-act.js';

vi.mock('wrap-ansi', { spy: true });

beforeEach(() => {
  vi.stubEnv('INK_SCREEN_READER', undefined);

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(100_000);
});

const question = {
  id: 'q',
  kind: 'question' as const,
  title: 'Question',
  detail: '',
  questions: [
    {
      id: 'choice',
      title: 'Keep the current preview?',
      options: ['Keep it', 'Change it'],
    },
  ],
};

function cell(ui: Pick<Terminal, 'text'>, text: string): [number, number] {
  const rows = ui.text().split('\n');
  const row = rows.findIndex((line) => line.includes(text));
  assert.ok(row >= 0, `missing ${text}:\n${ui.text()}`);
  const line = rows[row]!;

  return [stringWidth(line.slice(0, line.indexOf(text))), row];
}

function button(ui: Pick<Terminal, 'text'>, text: string) {
  const at = cell(ui, text);

  return left('press', ...at) + left('release', ...at);
}

function click(ui: Terminal, text: string) {
  return write(ui, button(ui, text));
}

function select(ui: Terminal, text: string) {
  const [x, y] = cell(ui, text);

  return change(() => drag(ui, [x, y], [x + text.length - 1, y]));
}

function withPreview(snapshot: Parameters<typeof fake>[0]) {
  const f = fake(snapshot);
  const owner = new PreviewOwner();

  Object.assign(f.coordinator, {
    coordination: {
      preview: owner,
      subscribe: () => () => {},
      snapshot: undefined,
    },
  });

  return { ...f, owner };
}

async function fixture(
  rows = 30,
  snapshot: Parameters<typeof fake>[0] = {
    items: [
      {
        id: 'text',
        kind: 'assistant',
        text: 'Transcript remains readable',
        cwd: '/work',
      },
    ],
  },
) {
  const f = withPreview(snapshot);
  const view = await change(() => mounted(f.app, 80, rows));

  onTestFinished(async () => {
    await change(view.ui.unmount);
  });

  function publish(update: Parameters<typeof f.coordinator.publish>[0]) {
    return change(() => {
      f.coordinator.publish(update);
      vi.advanceTimersByTime(40);
    });
  }

  return { ...view, calls: f.calls, owner: f.owner, publish };
}

const reply = {
  id: 'reply',
  kind: 'assistant' as const,
  text: 'Reply opens here\nQ1 does it look right?\nQ2 is it readable?\nQ3 should I continue?',
  cwd: '/work',
};

const history = {
  ...reply,
  text: Array.from({ length: 36 }, (_, i) => `history ${i}`).join('\n'),
};

function tall(rows: number) {
  return {
    title: 'Tall',
    frames: [Array.from({ length: rows }, (_, i) => `frame row ${i}`)],
  };
}

const range = (ui: Terminal) => /rows \d+–\d+ of \d+/u.exec(ui.text())?.[0];

/** a one-based SGR wheel report at column 5 of a zero-based screen row. */
const wheel = (button: 64 | 65, row: number) =>
  `\u001b[<${button};5;${row + 1}M`;

test('a minimized chat preview keeps its position across a question without disturbing either draft', async () => {
  const { ui, owner, publish, calls } = await fixture(24);
  await write(ui, 'Unsent message');
  await change(() => owner.show(tall(48)));
  const id = owner.snapshot!.status.id;
  await write(ui, wheel(65, 10).repeat(3));
  assert.equal(range(ui), 'rows 4–8 of 48');
  await click(ui, '−');
  assert.ok(ui.text().includes('Unsent message'));
  assert.ok(!ui.text().includes('frame row'));
  assert.equal(owner.snapshot!.status.placement?.rows, 0);
  await publish({ requests: [question] });
  assert.equal(owner.snapshot!.status.placement?.request, 'q');
  assert.equal(owner.snapshot!.status.placement?.rows, 0);
  await click(ui, 'Tall');
  assert.match(ui.text(), /rows 4–/u);

  for (const text of [
    'Keep the current preview?',
    'Keep it',
    'Change it',
    'Type an answer or option number.',
    'frame row 3',
  ])
    assert.ok(ui.text().includes(text), ui.text());

  await write(ui, wheel(65, cell(ui, 'frame row 3')[1]));
  assert.match(ui.text(), /rows 5–/u);
  await advance(500);
  await write(ui, DOWN);
  await write(ui, 'Keep this version');
  await click(ui, '−');
  await click(ui, 'Restore');
  assert.equal(owner.snapshot!.status.id, id);
  assert.match(ui.text(), /rows 5–/u);
  await click(ui, '×');
  assert.equal(owner.snapshot, undefined);
  assert.ok(!ui.text().includes('Tall'));
  assert.ok(ui.text().includes('Keep this version'));
  assert.ok(ui.text().includes('› 2. Change it'));
  assert.deepEqual(calls, []);
  await write(ui, ENTER);

  assert.deepEqual(calls, [
    [
      'respond',
      'q',
      { decision: 'accept', answers: { choice: ['Keep this version'] } },
    ],
  ]);

  await publish({ requests: [] });
  assert.ok(ui.text().includes('Unsent message'));
});

test('a replacement for a minimized preview opens expanded and reports placement for the active view', async () => {
  const { ui, owner, publish } = await fixture();
  await change(() => owner.show(tall(24)));
  const previous = owner.snapshot!.status;
  await click(ui, '−');

  await change(() =>
    owner.show({ title: 'Replacement', frames: [['LATEST']] }),
  );

  assert.equal(owner.close(previous.id), false);
  assert.ok(ui.text().includes('LATEST'));
  assert.ok(!ui.text().includes('frame row'));
  const before = owner.snapshot!.status.placement!;
  await publish({ requests: [question] });

  assert.deepEqual(owner.snapshot!.status.placement, {
    ...before,
    request: 'q',
  });

  await publish({ requests: [] });
  assert.deepEqual(owner.snapshot!.status.placement, before);
  await change(() => ui.resize(20, 7));
  assert.equal(owner.snapshot!.status.placement?.rows, 0);
  assert.ok(!ui.text().includes('LATEST'));
  await change(() => ui.resize(80, 30));
  assert.ok(ui.text().includes('LATEST'));
  await write(ui, '/help');
  await write(ui, ENTER);
  assert.ok(ui.text().includes('Keyboard'), ui.text());
  assert.equal(owner.snapshot!.status.placement, undefined);
});

test('clicking a preview button preserves a selection in the request body', async () => {
  const { ui, owner, copied, calls } = await fixture(30, {
    requests: [approval],
  });

  await change(() => owner.show(tall(10)));
  await advance(500);
  await write(ui, DOWN);
  await select(ui, 'build');
  await click(ui, '−');
  await write(ui, CMD_C);
  assert.deepEqual(copied, ['build']);
  assert.ok(ui.text().includes('› Decline'));
  assert.deepEqual(calls, []);
});

test('clicking a preview in a request preserves the covered transcript selection', async () => {
  const { ui, owner, copied, publish } = await fixture();
  await change(() => owner.show(tall(10)));
  await select(ui, 'remains readable');
  await publish({ requests: [question] });
  await click(ui, '−');
  await publish({ requests: [] });
  assert.ok(ui.text().includes('[Restore]'));
  await write(ui, CMD_C);
  assert.deepEqual(copied, ['remains readable']);
});

for (const options of [[], ['one', 'two', 'three', 'four']])
  test(`a narrow approval ignores ${options.length} forwarded question options`, async () => {
    const { ui, owner, calls } = await fixture(24, {
      requests: [
        {
          ...approval,
          questions: [{ id: 'extra', title: 'Unrelated', options }],
        },
      ],
    });

    await change(() => ui.resize(26));
    await change(() => owner.show(tall(4)));
    await advance(500);
    assert.ok(ui.text().includes('Approval required'));
    assert.ok(ui.text().includes(approval.title));
    await write(ui, DOWN);
    assert.ok(ui.text().includes('› Decline'));
    await write(ui, DOWN.repeat(2));
    assert.ok(ui.text().includes('› Cancel turn'));
    await write(ui, ENTER);
    assert.deepEqual(calls, [['respond', approval.id, { decision: 'cancel' }]]);
  });

test('free-text hints describe the answers accepted by each question', async () => {
  const { ui, calls } = await fixture(24, {
    requests: [
      {
        ...question,
        questions: [
          { id: 'name', title: 'Name?', options: [] },
          { id: 'tags', title: 'Tags?', options: [], multiple: true },
        ],
      },
    ],
  });

  await advance(500);
  assert.ok(ui.text().includes('Type an answer.'));
  assert.ok(!ui.text().includes('option number'));
  await write(ui, 'sample');
  await write(ui, ENTER);
  assert.ok(ui.text().includes('Type answers separated by commas.'));
  assert.ok(!ui.text().includes('option number'));
  await write(ui, 'first, second');
  await write(ui, ENTER);

  assert.deepEqual(calls, [
    [
      'respond',
      question.id,
      {
        decision: 'accept',
        answers: { name: ['sample'], tags: ['first', 'second'] },
      },
    ],
  ]);
});

test('a request with a URL and required fields asks for JSON before submitting', async () => {
  const url = 'https://example.com/form';

  const { ui, owner, calls } = await fixture(30, {
    requests: [
      {
        id: 'form',
        kind: 'elicitation',
        title: 'Connect',
        detail: 'MCP server',
        url,
        schema: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' } },
        },
      },
    ],
  });

  await change(() => owner.show(tall(10)));
  await advance(500);
  const rows = ui.text().split('\n');

  assert.ok(
    rows.some((line) => line.trim() === url),
    ui.text(),
  );

  assert.ok(
    ui.text().includes('Enter a JSON object with the requested fields.'),
  );

  assert.ok(!ui.text().includes('Click the URL'));
  await write(ui, ENTER);
  assert.deepEqual(calls, []);
  assert.match(ui.text(), /required property 'name'/);
  await write(ui, '{"name":"sample"}');
  await write(ui, ENTER);

  assert.deepEqual(calls, [
    ['respond', 'form', { decision: 'accept', content: { name: 'sample' } }],
  ]);
});

test('Enter submits the selected option even when its label is empty', async () => {
  const { ui, calls } = await fixture(24, {
    requests: [
      {
        ...question,
        questions: [{ ...question.questions[0]!, options: ['Other', ''] }],
      },
    ],
  });

  await advance(500);
  await write(ui, DOWN);
  await write(ui, ENTER);

  assert.deepEqual(calls, [
    ['respond', 'q', { decision: 'accept', answers: { choice: [''] } }],
  ]);
});

test('a second Enter in the same read cannot submit the highlighted option after a typed answer', async () => {
  const { ui, calls } = await fixture(24, { requests: [question] });
  await advance(500);
  await write(ui, 'typed' + ENTER + ENTER);

  assert.deepEqual(calls, [
    ['respond', 'q', { decision: 'accept', answers: { choice: ['typed'] } }],
  ]);
});

test('the wheel cannot scroll a request while only its approval controls fit', async () => {
  const { ui } = await fixture(1, {
    requests: [{ ...approval, detail: 'detail\n'.repeat(30) }],
  });

  assert.ok(ui.text().includes('Allow once'));
  assert.ok(!ui.text().includes(approval.title));
  await write(ui, wheel(65, 0).repeat(5));
  await change(() => ui.resize(80, 18));
  assert.ok(ui.text().includes(approval.title), ui.text());
});

test('a long question keeps its full scrollable viewport when a preview cannot fit', async () => {
  const { ui, owner, publish } = await fixture();

  const visible = () =>
    [...ui.text().matchAll(/Read question line (\d+)/gu)].map((match) =>
      Number(match[1]),
    );

  const lines = Array.from({ length: 40 }, (_, i) => `Read question line ${i}`);

  await publish({
    requests: [
      {
        ...question,
        questions: [{ ...question.questions[0]!, title: lines.join('\n') }],
      },
    ],
  });

  assert.ok(ui.text().includes('Keep it'));
  await write(ui, '\u001b[5~'.repeat(3));
  const before = visible();
  assert.equal(before[0], 0);
  await change(() => owner.show(tall(48)));
  assert.equal(owner.snapshot!.status.placement?.request, 'q');
  assert.equal(owner.snapshot!.status.placement?.rows, 0);
  assert.deepEqual(visible(), before);
  assert.ok(!ui.text().includes('frame row'));
  await write(ui, wheel(65, 5));
  assert.equal(visible()[0], 1);
  const seen = new Set([...before, ...visible()]);

  for (let page = 0; page < 3 && !seen.has(39); page++) {
    const first = visible()[0];
    await write(ui, '\u001b[6~');
    assert.notEqual(visible()[0], first);

    for (const line of visible()) seen.add(line);
  }

  assert.deepEqual(
    [...seen].sort((a, b) => a - b),
    [...lines.keys()],
  );
});

for (const [rows, expected] of [
  [24, 5],
  [60, 23],
] as const)
  test(`a tall chat preview leaves the reply readable at ${rows} rows`, async () => {
    const { ui, owner } = await fixture(rows, { items: [reply] });
    await change(() => owner.show(tall(rows * 2)));
    assert.equal(owner.snapshot!.status.placement?.rows, expected);

    for (const text of [
      ...reply.text.split('\n'),
      'frame row 0',
      `rows 1–${expected} of ${rows * 2} · Tall`,
    ])
      assert.ok(ui.text().includes(text), ui.text());
  });

test('Restore keeps a visible focused tool in view when the transcript shrinks', async () => {
  const { ui, owner } = await fixture(24, {
    items: [tools('alpha')[0]!, { ...reply, text: '1\n2\n3\n4\n5\n6' }],
  });

  await change(() => owner.show(tall(48)));
  await click(ui, '−');
  await write(ui, TAB);
  assert.ok(ui.text().includes('+ ✓ alpha tool 1'));
  assert.ok(!ui.text().includes('READING EARLIER OUTPUT'));
  await click(ui, 'Restore');
  assert.ok(ui.text().includes('frame row 0'), ui.text());
  assert.ok(ui.text().includes('+ ✓ alpha tool 1'), ui.text());
  await write(ui, ENTER);
  assert.ok(ui.text().includes('alpha output 1'), ui.text());
});

test('Restore respects scrolling away from a focused tool', async () => {
  const { ui, owner } = await fixture(24, {
    items: [
      tools('alpha')[0]!,
      { ...reply, text: 'line\n'.repeat(30) + 'end here' },
    ],
  });

  await change(() => owner.show(tall(48)));
  await click(ui, '−');
  await write(ui, TAB);
  assert.ok(ui.text().includes('+ ✓ alpha tool 1'));
  await write(ui, '\u001b[F');
  assert.ok(!ui.text().includes('+ ✓ alpha tool 1'));
  await click(ui, 'Restore');
  assert.ok(ui.text().includes('frame row 0'), ui.text());
  assert.ok(ui.text().includes('end here'), ui.text());
  assert.ok(!ui.text().includes('READING EARLIER OUTPUT'));
});

test('a wheel step and Restore in one read keep the new transcript position', async () => {
  const { ui, owner } = await fixture(24, {
    items: [tools('alpha')[0]!, history],
  });

  await change(() => owner.show(tall(48)));
  await click(ui, '−');
  await write(ui, TAB);
  assert.ok(ui.text().includes('+ ✓ alpha tool 1'));
  await write(ui, wheel(65, 5).repeat(3) + button(ui, 'Restore'));
  assert.ok(ui.text().includes('frame row 0'), ui.text());
  assert.equal(ui.text().split('\n')[1]?.trim(), 'history 0');
  assert.ok(!ui.text().includes('+ ✓ alpha tool 1'));
});

function queueRows(ui: Terminal) {
  return ui
    .text()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('❯ '));
}

test('queued prompts fit complete graphemes beside the prompt marker', async () => {
  const family = '👩‍👩‍👧‍👦';
  const fits = family.repeat(9) + ' end';
  const prefix = 'x'.repeat(33) + family;

  const { ui } = await fixture(24, {
    phase: 'running',
    queue: [fits, prefix + 'zzyyextra'],
  });

  await change(() => ui.resize(42, 24));
  assert.deepEqual(queueRows(ui), [`❯ ${fits}`, `❯ ${prefix}zz…`]);
});

test('the queue drops an oversized grapheme whole and shows one ellipsis', async () => {
  const cluster = 'X' + '\u0301'.repeat(220_000);
  const queue = [cluster + ' after', 'before ' + cluster + ' after'];
  const { ui } = await fixture(24, { phase: 'running', queue });
  assert.deepEqual(queueRows(ui), ['❯ …', '❯ before …']);
  assert.deepEqual(queue, [cluster + ' after', 'before ' + cluster + ' after']);
});

test('queued prompts come out of the rows a preview leaves before the transcript takes half', async () => {
  const { ui, owner } = await fixture(24, {
    phase: 'running',
    queue: ['queued 0', 'queued 1', 'queued 2', 'queued 3'],
    items: [{ ...reply, text: 'Short reply' }],
  });

  await change(() => owner.show(tall(48)));
  assert.equal(owner.snapshot!.status.placement?.rows, 2);

  for (const text of ['Short reply', 'queued 0', 'queued 3', 'frame row 1'])
    assert.ok(ui.text().includes(text), ui.text());
});

test('the wheel scrolls a cropped chat preview over its frame and the transcript elsewhere', async () => {
  const { ui, owner } = await fixture(24, {
    items: [
      {
        id: 'history',
        kind: 'assistant',
        text: Array.from({ length: 60 }, (_, i) => `history ${i}`).join('\n'),
        cwd: '/work',
      },
      reply,
    ],
  });

  await change(() => owner.show(tall(48)));
  assert.equal(owner.snapshot!.status.placement?.rows, 5);
  const close = cell(ui, '×');

  await write(
    ui,
    left('press', ...close) + wheel(65, 10) + left('release', ...close),
  );

  assert.equal(range(ui), 'rows 2–6 of 48');
  assert.equal(ui.text().split('\n')[9]?.trim(), 'frame row 1');
  await write(ui, wheel(65, 10).repeat(2));
  assert.equal(range(ui), 'rows 4–8 of 48');
  await write(ui, wheel(65, 10).repeat(60));
  assert.equal(range(ui), 'rows 44–48 of 48');
  assert.ok(ui.text().includes('frame row 47'));
  assert.ok(ui.text().includes('Q3 should I continue?'));
  await change(() => ui.resize(80, 60));
  assert.equal(range(ui), 'rows 26–48 of 48');
  await write(ui, wheel(64, 30));
  assert.equal(range(ui), 'rows 25–47 of 48');

  const reading = () =>
    ui.text().split('\n')[0]!.includes('READING EARLIER OUTPUT');

  assert.ok(!reading());
  await write(ui, wheel(64, 5).repeat(3));
  assert.ok(reading());
  assert.equal(range(ui), 'rows 25–47 of 48');
  const top = () => /history (\d+)/u.exec(ui.text())?.[1];
  const above = top();
  await write(ui, wheel(64, 26));
  assert.notEqual(top(), above);
  assert.equal(range(ui), 'rows 25–47 of 48');
  await change(() => owner.show(tall(30)));
  assert.equal(range(ui), 'rows 1–23 of 30');

  await change(() =>
    owner.show({
      title: 'Short',
      frames: [['short 0', 'short 1', 'short 2']],
    }),
  );

  assert.ok(ui.text().includes('short 2'));
  const before = top();
  await write(ui, wheel(64, 48));
  assert.notEqual(top(), before);
  assert.ok(!ui.text().includes('rows 1–'));
});

function View({
  owner,
  placements,
}: {
  owner: PreviewOwner;
  placements?: (number | undefined)[];
}) {
  const pane = usePreview(owner);
  const { columns, rows } = useWindowSize();
  const layout = previewLayout(rows, 0, columns, pane);

  useLayoutEffect(() => {
    placements?.push(owner.snapshot?.status.placement?.rows);
  });

  return createElement(Preview, { pane, width: columns, layout });
}

async function panel(
  document: Parameters<PreviewOwner['show']>[0],
  width: number,
  height: number,
) {
  const owner = new PreviewOwner();
  owner.show(document);
  const placements: (number | undefined)[] = [];

  const ui = await mount(
    createElement(View, { owner, placements }),
    width,
    height,
  );

  onTestFinished(async () => {
    await change(ui.unmount);
    assert.equal(owner.snapshot?.status.placement, undefined);
    assert.equal(vi.getTimerCount(), 0);
  });

  return { ui, owner, placements };
}

test('a cropped pane keeps the range and buttons ahead of a long wide title', async () => {
  const { ui } = await panel({ ...tall(5), title: '🙂'.repeat(100) }, 80, 3);
  const header = ui.text().split('\n')[0]!;
  assert.ok(header.startsWith('rows 1–2 of 5 · 🙂'));
  assert.ok(header.endsWith('[−] [×]'));
  assert.equal(stringWidth(header), 80);
  await click(ui, '🙂');
  assert.equal(range(ui), 'rows 1–2 of 5');
  await click(ui, '−');
  assert.equal(stringWidth(ui.text()), 80);
  await click(ui, '🙂');
  assert.equal(range(ui), 'rows 1–2 of 5');
});

test('a cropped pane gives a complete range priority over button brackets', async () => {
  const { ui } = await panel(tall(5), 16, 3);
  assert.equal(ui.text().split('\n')[0], 'rows 1–2 of 5 −×');
  await click(ui, '−');
  await click(ui, '+');
  await change(() => ui.resize(15, 3));
  assert.equal(ui.text().split('\n')[0], 'rows 1–2 of 5−×');
  await change(() => ui.resize(21, 3));
  assert.equal(ui.text().split('\n')[0], 'rows 1–2 of 5 [−] [×]');
});

test('a drag, missed release or replacement cancels a preview button click', async () => {
  const { ui, owner } = await panel(tall(5), 40, 3);
  const [x, y] = cell(ui, '×');
  const press = left('press', x, y);
  const release = left('release', x, y);
  await write(ui, press + left('drag', x - 1, y) + release);
  assert.equal(range(ui), 'rows 1–2 of 5');
  await write(ui, press + '\u001b[<35;1;1M' + release);
  assert.equal(range(ui), 'rows 1–2 of 5');
  await write(ui, press);
  await change(() => owner.show(tall(6)));
  await write(ui, release);
  assert.equal(range(ui), 'rows 1–2 of 6');
  await click(ui, '×');
  assert.equal(owner.snapshot, undefined);
});

async function interactive(element: ReactElement, columns = 40, rows = 4) {
  const source = Object.assign(new PassThrough(), {
    setRawMode() {},
    ref() {},
    unref() {},
  });

  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns,
    rows,
  });

  const stdin = new MouseInput(source);
  const frames: string[] = [];
  let output = '';

  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();

    if (chunk.includes('\n')) frames.push(stripAnsi(chunk.toString()));
  });

  const send = (data: string) => source.write(data);

  const close = (row: number) =>
    send(left('press', columns - 2, row) + left('release', columns - 2, row));

  const ui = await change(() =>
    render(element, {
      stdin: stdin as unknown as NodeJS.ReadStream,
      onRender: stdin.onRender,
      stdout,
      interactive: true,
      patchConsole: false,
      exitOnCtrlC: false,
    }),
  );

  onTestFinished(async () => {
    await change(ui.unmount);
  });

  async function flush() {
    await ui.waitUntilRenderFlush();
    await advance(40);
  }

  await flush();

  return {
    ui,
    close,
    send,
    flush,
    frames,
    output: () => output,
    text: () => frames.at(-1) ?? '',
  };
}

async function interactiveApp(snapshot: Parameters<typeof fake>[0] = {}) {
  const { owner, app, coordinator } = withPreview({
    items: [history],
    ...snapshot,
  });

  const copied: string[] = [];

  const terminal = await interactive(
    createElement(App, {
      coordinator: app,
      onExit() {},
      copy: (text) => copied.push(text),
    }),
    80,
    24,
  );

  return { ...terminal, owner, coordinator, copied };
}

test('a visible Close preserves selection without dismissing the queued replacement', async () => {
  const terminal = await interactiveApp();
  const { owner, copied, send, flush, text } = terminal;
  const [x, y] = cell(terminal, 'history 34');

  await change(() =>
    send(
      left('press', x, y) + left('drag', x + 6, y) + left('release', x + 6, y),
    ),
  );

  await flush();

  await change(() => {
    flushSync(() => owner.show(tall(48)));
    assert.ok(text().includes('Tall'));
    const close = button(terminal, '×');
    const row = cell(terminal, 'frame row 1')[1];
    flushSync(() => owner.show({ ...tall(48), title: 'Replacement' }));
    assert.equal(owner.snapshot?.status.placement?.rows, 5);
    assert.ok(!text().includes('Replacement'));
    send(close + CMD_C);
    send(wheel(65, row));
    assert.equal(owner.snapshot?.status.title, 'Replacement');
  });

  await flush();
  assert.deepEqual(copied, ['history']);
  assert.ok(text().includes('rows 1–5 of 48 · Replacement'), text());
  await change(() => send(button(terminal, '×')));
  assert.equal(owner.snapshot, undefined);
});

test('an identical replacement rejects an old press and accepts a fresh click without a rewrite', async () => {
  const owner = new PreviewOwner();
  const original = owner.show(tall(48));
  const terminal = await interactive(createElement(View, { owner }));
  const { send, frames, flush } = terminal;
  const before = frames.length;
  const at = cell(terminal, '×');

  await change(() => {
    send(left('press', ...at));
    flushSync(() => owner.show(tall(48)));
  });

  await flush();
  assert.equal(frames.length, before);
  assert.notEqual(owner.snapshot!.status.id, original.id);
  await change(() => send(left('release', ...at)));
  assert.ok(owner.snapshot);
  await change(() => send(button(terminal, '×')));
  assert.equal(owner.snapshot, undefined);
});

for (const action of ['−', '×'])
  test(`a drag on the preview after ${action} cannot copy transcript text before redraw`, async () => {
    const terminal = await interactiveApp();
    const { owner, send, flush, text, copied } = terminal;
    await change(() => owner.show(tall(48)));
    await flush();
    const [x, y] = cell(terminal, 'frame row 1');
    const click = button(terminal, action);

    const dragAndCopy =
      left('press', x, y) +
      left('drag', x + 6, y) +
      left('release', x + 6, y) +
      CMD_C;

    await change(() => {
      flushSync(() => send('q'));
      flushSync(() => send(click));

      if (action === '−')
        assert.equal(owner.snapshot!.status.placement?.rows, 0);
      else assert.equal(owner.snapshot, undefined);

      assert.match(text().split('\n')[y]!, /frame row 1/);
      send(dragAndCopy);
    });

    await flush();
    assert.deepEqual(copied, []);
    assert.match(text().split('\n')[y]!, /history/);
    await change(() => send(dragAndCopy));
    assert.deepEqual(copied, ['history']);
  });

for (const action of ['−', '×'])
  test(`New messages stays clickable after ${action} commits and before the transcript redraws`, async () => {
    const terminal = await interactiveApp();
    const { owner, coordinator, send, flush, text } = terminal;
    await change(() => owner.show(tall(48)));
    await flush();
    await change(() => send(wheel(64, 3).repeat(15)));
    await flush();

    coordinator.publish({
      items: [history, { ...reply, id: 'latest', text: 'New arrival' }],
    });

    await advance(40);
    await flush();
    const notice = button(terminal, '↓ New messages');
    const control = button(terminal, action);

    await change(() => {
      flushSync(() => send('q'));
      flushSync(() => send(control));

      if (action === '−')
        assert.equal(owner.snapshot!.status.placement?.rows, 0);
      else assert.equal(owner.snapshot, undefined);

      assert.ok(text().includes('frame row 1'));
      assert.ok(text().includes('↓ New messages'));
      send(notice);
    });

    await flush();
    assert.ok(text().includes('New arrival'), text());
    assert.ok(!text().includes('READING EARLIER OUTPUT'));
    assert.ok(!text().includes('↓ New messages'));
    assert.ok(text().includes('┃ q'));
  });

test('a press before redraw requires the same text and anchor on its row', async () => {
  const first = { ...reply, text: 'stable row\nbefore text' };
  const second = { ...reply, id: 'second', text: 'repeat line' };
  const terminal = await interactiveApp({ items: [first, second] });
  const { owner, coordinator, send, flush, text, copied } = terminal;
  await change(() => owner.show(tall(48)));
  await flush();

  const dragAndCopy = (word: string) => {
    const [x, y] = cell(terminal, word);
    const last = x + word.length - 1;

    return (
      left('press', x, y) +
      left('drag', last, y) +
      left('release', last, y) +
      CMD_C
    );
  };

  await change(() => {
    flushSync(() => send('q'));

    coordinator.publish({
      items: [
        { ...first, text: 'stable row\nhidden text' },
        { ...second, id: 'replacement' },
      ],
    });

    flushSync(() => owner.show({ ...tall(48), title: 'Replacement' }));
    assert.equal(owner.snapshot!.status.placement?.rows, 5);
    assert.ok(text().includes('before text'));
    send(dragAndCopy('before') + dragAndCopy('repeat') + dragAndCopy('stable'));
  });

  await flush();
  assert.deepEqual(copied, ['stable']);
  await change(() => send(dragAndCopy('hidden') + dragAndCopy('repeat')));
  assert.deepEqual(copied, ['stable', 'hidden', 'repeat']);
});

test('the wheel stays with visible transcript text until Restore draws the cropped frame', async () => {
  const terminal = await interactiveApp();
  const { owner, send, flush, text } = terminal;
  await change(() => owner.show(tall(48)));
  await flush();
  const row = cell(terminal, 'frame row 1')[1];
  await change(() => send(button(terminal, '−')));
  await flush();
  await change(() => send(wheel(64, 4).repeat(6)));
  await flush();
  const restore = button(terminal, 'Restore');
  assert.equal(text().split('\n')[1]?.trim(), 'history 19');

  await change(() => {
    flushSync(() => send('q'));
    flushSync(() => send(restore));
    assert.equal(owner.snapshot!.status.placement?.rows, 5);
    assert.ok(text().includes('Restore'));
    assert.match(text().split('\n')[row]!, /history/);
    send(wheel(65, row));
  });

  await flush();
  assert.equal(text().split('\n')[1]?.trim(), 'history 20');
  assert.ok(text().includes('rows 1–5 of 48'));
  await change(() => send(wheel(65, row)));
  await flush();
  assert.ok(text().includes('rows 2–6 of 48'));
});

for (const page of ['help', 'recovery', 'approval'] as const)
  test(`a wheel over the outgoing preview cannot scroll the pending ${page} page`, async () => {
    const terminal = await interactiveApp();
    const { owner, coordinator, send, flush, text } = terminal;
    await change(() => owner.show(tall(48)));
    await flush();

    const first =
      page === 'help'
        ? 'COMMANDS'
        : page === 'recovery'
          ? 'history 0'
          : approval.title;

    await change(() => {
      flushSync(() => send(page === 'help' ? '/help' : 'q'));
      const row = cell(terminal, 'frame row 1')[1];

      if (page === 'help') flushSync(() => send(ENTER));
      else {
        coordinator.publish(
          page === 'approval'
            ? { requests: [{ ...approval, detail: history.text }] }
            : {
                phase: 'recovery',
                recovery: {
                  kind: 'pending',
                  identity: 'shown',
                  root: '/work',
                  paths: [],
                  diff: history.text,
                },
              },
        );

        flushSync(() => owner.show({ ...tall(48), title: 'Incoming' }));
      }

      assert.equal(
        owner.snapshot?.status.placement?.request,
        page === 'approval' ? approval.id : undefined,
      );

      assert.ok(text().includes('frame row 1'));
      send(wheel(65, row).repeat(3));
    });

    await flush();
    assert.ok(text().includes(first), text());
    await change(() => send(wheel(65, 4).repeat(3)));
    await flush();
    assert.ok(!text().includes(first), text());
  });

test('a visible preview keeps wheel steps during and after advancing a question before redraw', async () => {
  const terminal = await interactiveApp({
    requests: [
      {
        ...question,
        questions: [
          ...question.questions,
          { id: 'more', title: 'Second question', options: ['yes', 'no'] },
        ],
      },
    ],
  });

  const { owner, send, flush, text } = terminal;
  await change(() => owner.show(tall(48)));
  await advance(500);
  await flush();
  const row = cell(terminal, 'frame row 1')[1];

  await change(() => {
    flushSync(() => send(DOWN));
    flushSync(() => send(ENTER + wheel(65, row)));
    assert.ok(text().includes('Question 1/2'));
    send(wheel(65, row));
  });

  await flush();
  assert.ok(text().includes('Question 2/2'));
  assert.equal(text().split('\n')[row]?.trim(), 'frame row 3');
});

test('the next question in the same request owns the wheel only once drawn', async () => {
  const { owner, send, flush, text } = await interactiveApp({
    requests: [
      {
        ...question,
        questions: [
          ...question.questions,
          {
            id: 'more',
            title: 'Second question',
            options: Array.from({ length: 40 }, (_, i) => `answer ${i}`),
          },
        ],
      },
    ],
  });

  await change(() => owner.show(tall(48)));
  await advance(500);
  await flush();

  await change(() => {
    flushSync(() => send(DOWN));
    flushSync(() => send(ENTER));
    assert.equal(owner.snapshot!.status.placement?.rows, 0);
    assert.ok(text().includes('Question 1/2'));
    send(wheel(65, 4).repeat(3));
  });

  await flush();
  assert.ok(text().includes('Second question'), text());
  await change(() => send(wheel(65, 4).repeat(3)));
  await flush();
  assert.ok(text().includes('Question 2/2'));
  assert.ok(!text().includes('Second question'), text());
});

const uncheckedNotes = () =>
  fake({
    phase: 'recovery',
    recovery: {
      kind: 'pending',
      root: '/m',
      paths: [],
      diff: history.text,
      discardOnly: true,
      confirmDiscard: true,
    },
  });

test('discard waits for the whole warning to fit again after shrinking', async () => {
  const { app, calls } = uncheckedNotes();
  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await advance(500);
    await write(ui, 'd');
    assert.match(ui.text(), /y DISCARD INCLUDING UNCHECKED FILES/);
    await change(() => ui.resize(18, 5));
    assert.match(ui.text(), /RESIZE/);
    assert.doesNotMatch(ui.text(), /y DISCARD/);
    await write(ui, 'y');
    assert.deepEqual(calls, []);
    await change(() => ui.resize(100, 12));
    assert.match(ui.text(), /y DISCARD INCLUDING UNCHECKED FILES/);
    await write(ui, 'y');
    assert.deepEqual(calls, [['recoverMemory', 'discard']]);
  } finally {
    await change(ui.unmount);
  }
});

test('discard waits for Ink to draw the confirmation for unchecked notes', async () => {
  const { app, calls } = uncheckedNotes();

  const { send, flush, text } = await interactive(
    createElement(App, { coordinator: app, onExit() {} }),
    100,
    12,
  );

  await advance(500);

  await change(() => {
    flushSync(() => send(DOWN));
    flushSync(() => send('d'));
    assert.match(text(), /d DISCARD/);
    send('y');
  });

  assert.deepEqual(calls, []);
  await flush();
  assert.match(text(), /y DISCARD INCLUDING/);
  await change(() => send('y'));
  assert.deepEqual(calls, [['recoverMemory', 'discard']]);
});

test('Enter declines until Ink redraws the request after a blank page', async () => {
  const request = {
    ...approval,
    declineFirst: true,
    warning: 'Unchecked call',
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const { send, flush, text } = await interactive(
    createElement(App, { coordinator: app, onExit() {} }),
    120,
    4,
  );

  await advance(500);
  await change(() => send(UP));
  await flush();
  assert.match(text(), /› Allow once/);

  await change(() => {
    flushSync(() => send('\u001b[6~'));
    assert.doesNotMatch(text(), /Allow once/);
    flushSync(() => send('\u001b[5~'));
    assert.match(text(), /› Decline/);
    send(ENTER);
  });

  assert.deepEqual(calls, [['respond', approval.id, { decision: 'decline' }]]);
});

for (const [action, keys, decision] of [
  ['PageUp and y', '\u001b[5~y', 'accept'],
  ['PageUp and Enter', '\u001b[5~' + ENTER, 'accept'],
  ['Down and Enter', DOWN + ENTER, 'decline'],
  ['Up, Down and Enter', UP + DOWN + ENTER, 'decline'],
  ['Down twice and Enter', DOWN + DOWN + ENTER, 'cancel'],
] as const)
  test(`${action} follows the visible approval while a blank page awaits redraw`, async () => {
    const request = {
      ...approval,
      warning: 'Unchecked call',
      detail: '\nrun tool',
    };

    const { app, calls } = fake({ phase: 'running', requests: [request] });

    const { send, flush, text } = await interactive(
      createElement(App, { coordinator: app, onExit() {} }),
      120,
      10,
    );

    await advance(500);
    await change(() => send(DOWN));
    await flush();
    assert.match(text(), /› Decline/);

    await change(() => {
      flushSync(() => send(UP));
      flushSync(() => send('\u001b[6~'));
      assert.match(text(), /› Allow once/);
      assert.match(text(), /y ALLOW/);
      send(keys);
    });

    assert.deepEqual(calls, [['respond', approval.id, { decision }]]);
  });

for (const input of ['wheel', 'drag', 'wheel then PageUp', 'footer error'])
  test(`Enter waits for redraw when a ${input} hides Allow once`, async () => {
    const footer = input === 'footer error';

    const request = {
      ...approval,
      detail: '\n\nrun tool\nmore',
      declineFirst: true,
      warning: 'Unchecked call',
    };

    const { app, calls, coordinator } = fake({
      phase: 'running',
      requests: [request],
    });

    const view = () => createElement(App, { coordinator: app, onExit() {} });

    const { ui, send, flush, text } = await interactive(
      view(),
      120,
      footer ? 13 : 4,
    );

    await advance(500);

    if (footer) await change(() => send('\u001b[6~'));

    await flush();

    await change(() => {
      flushSync(() => send(UP));
      const [x, y] = cell({ text }, footer ? 'run tool' : request.title);

      if (footer) {
        coordinator.publish({ error: 'One line error' });
        flushSync(() => ui.rerender(view()));
      } else {
        const scroll =
          input === 'drag'
            ? left('press', x, y) +
              left('drag', x, y + 1) +
              left('release', x, y + 1)
            : wheel(65, y).repeat(input === 'wheel' ? 1 : 2);

        flushSync(() => send(scroll));
      }

      assert.match(text(), /› Allow once/);
      send(input === 'wheel then PageUp' ? '\u001b[5~' + ENTER : ENTER);
    });

    assert.deepEqual(calls, []);
    await flush();
    assert.doesNotMatch(text(), /Allow once/);
    assert.match(text(), /› Decline/);
    await change(() => send(ENTER));

    assert.deepEqual(calls, [
      ['respond', approval.id, { decision: 'decline' }],
    ]);
  });

test('Close ignores the new row of a moving pane until Ink draws it', async () => {
  const owner = new PreviewOwner();
  owner.show({ title: 'Moving', frames: [['one']] });
  const pane = createElement(View, { owner });

  const frame = (label: string, height: number) =>
    createElement(
      Box,
      { flexDirection: 'column' },
      createElement(Box, { height }, createElement(Text, null, label)),
      pane,
    );

  const { ui, close, output } = await interactive(frame('Initial', 2));

  await change(() => {
    flushSync(() => ui.rerender(frame('Before', 2)));
    assert.ok(output().includes('Before'));
    flushSync(() => ui.rerender(frame('After', 1)));
    assert.ok(!output().includes('After'));
    close(1);
    assert.ok(owner.snapshot);
  });

  await ui.waitUntilRenderFlush();
  assert.ok(output().includes('After'));
  await change(() => close(1));
  assert.equal(owner.snapshot, undefined);
});

test('preview loops reuse clipped frames and update them on resize or replacement', async () => {
  const wrap = vi.mocked(wrapping.default);
  wrap.mockClear();

  const clipped = () =>
    wrap.mock.calls.filter(([, , options]) => options?.wordWrap === false)
      .length;

  const { ui, owner } = await panel(
    {
      title: 'Loop',
      frames: [
        ['\u001b[38;2;120;80;200mFIRST FRAME', 'TAIL ONE'],
        ['\u001b[38;2;80;120;200mSECOND FRAME', 'TAIL TWO'],
      ],
    },
    8,
    2,
  );

  const frame = () => ui.text().split('\n').slice(1).join('\n').trimEnd();
  assert.equal(frame(), 'FIRST FR');
  await advance(50);
  assert.equal(frame(), 'SECOND F');
  const calls = clipped();
  assert.ok(calls > 0);
  await advance(50);
  assert.equal(frame(), 'FIRST FR');
  await advance(50);
  assert.equal(frame(), 'SECOND F');
  assert.equal(clipped(), calls);
  await change(() => ui.resize(4, 2));
  assert.equal(frame(), 'SECO');
  await change(() => ui.resize(8, 2));
  assert.equal(frame(), 'SECOND F');
  await change(() => ui.resize(8, 3));
  assert.equal(frame(), 'SECOND F\nTAIL TWO');

  await change(() =>
    owner.show({ title: 'New', frames: [['REPLACED'], ['LATEST']] }),
  );

  assert.equal(frame(), 'REPLACED');
  await advance(50);
  assert.equal(frame(), 'LATEST');
});

test('placement follows layout at commit and playback resumes on its original timeline', async () => {
  const { ui, owner, placements } = await panel(
    {
      title: 'Motion',
      frames: [['FIRST', 'TAIL'], ['SECOND']],
    },
    24,
    3,
  );

  assert.equal(placements[0], 2);
  assert.ok(ui.text().includes('FIRST'));
  await advance(50);
  assert.ok(ui.text().includes('SECOND'));
  assert.equal(owner.snapshot!.status.placement?.rows, 2);
  await advance(50);
  placements.length = 0;
  await click(ui, '−');
  assert.equal(placements[0], 0);
  assert.equal(vi.getTimerCount(), 0);
  await advance(150);
  assert.ok(!ui.text().includes('SECOND'));
  placements.length = 0;
  await click(ui, 'Restore');
  assert.equal(placements[0], 2);
  assert.ok(ui.text().includes('SECOND'));
  placements.length = 0;
  await change(() => ui.resize(24, 1));
  assert.equal(placements[0], 0);
  assert.equal(vi.getTimerCount(), 0);
  await change(() => owner.show({ title: 'Still', frames: [['UNCHANGED']] }));
  await change(() => ui.resize(24, 3));
  assert.ok(ui.text().includes('UNCHANGED'));
  assert.equal(vi.getTimerCount(), 0);
  await advance(500);
  assert.ok(!ui.text().includes('SECOND'));
});

test('one column clips whole graphemes and stacks separate Restore and Close cells', async () => {
  const { ui, owner } = await panel(
    { title: 'P', frames: [['🙂hello']] },
    1,
    2,
  );

  assert.equal(owner.snapshot!.status.placement?.columns, 1);
  assert.equal(owner.snapshot!.status.placement?.rows, 1);

  assert.ok(
    ui
      .text()
      .split('\n')
      .every((row) => stringWidth(row) <= 1),
  );

  assert.ok(!ui.text().includes('🙂'));
  await click(ui, '−');
  assert.equal(ui.text(), '+\n×');
  assert.equal(owner.snapshot!.status.placement?.rows, 0);
  await click(ui, '+');
  assert.equal(owner.snapshot!.status.placement?.rows, 1);
  await click(ui, '−');
  await click(ui, '×');
  assert.equal(owner.snapshot, undefined);
});

test('narrow bars keep both buttons and horizontal clipping retains every fitting cell', async () => {
  const { ui, owner } = await panel(
    { title: 'P', frames: [['abc defghij']] },
    8,
    2,
  );

  assert.equal(ui.text(), 'P     −×\nabc defg');
  await click(ui, '−');
  assert.equal(ui.text(), 'P     +×');
  await change(() => ui.resize(3, 2));
  assert.equal(ui.text(), 'P+×');
  await click(ui, '+');
  await change(() => ui.resize(2, 2));
  assert.equal(ui.text(), '−×\nab');
  await click(ui, '−');
  assert.equal(ui.text(), '+×');
  await click(ui, '×');
  assert.equal(owner.snapshot, undefined);
});

test('widening a minimized bar keeps its title as Restore gains its label', async () => {
  const { ui } = await panel(tall(1), 7, 2);
  await click(ui, '−');
  assert.equal(ui.text(), 'Tall +×');

  for (const width of [8, 11, 12, 13, 14, 17, 18]) {
    await change(() => ui.resize(width, 2));
    assert.ok(ui.text().startsWith('Tall '), ui.text());

    if (width === 12) assert.equal(ui.text(), 'Tall [+] [×]');
  }

  assert.equal(ui.text(), 'Tall [Restore] [×]');
});
