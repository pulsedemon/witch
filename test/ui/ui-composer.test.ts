import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import chalk from 'chalk';
import { createElement } from 'react';
import type { Snapshot } from '../../src/core/snapshot.js';
import { App } from '../../src/ui/App.js';
import {
  show,
  forgedLink,
  fake,
  prompts,
  ENTER,
  CTRL_P,
  SHIFT_ENTER,
  DOWN,
  UP,
  LEFT,
  TAB,
  commands,
  composerReady,
  draft,
  settle,
} from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';

const skills = [
  { name: 'x-one', description: 'First skill' },
  { name: 'x-two', description: 'Second skill' },
];

/** publishes `phase` once the starting view is on screen, and waits for the header to show it. */
async function reach(
  context: ReturnType<typeof fake>,
  ui: ReturnType<typeof show>,
  phase: Snapshot['phase'],
) {
  await until('the starting view', () => ui.text().startsWith(' STARTING'));
  context.coordinator.publish({ phase });

  await until(`the ${phase} phase`, () =>
    ui.text().startsWith(` ${phase.toUpperCase()}`),
  );
}

/** mounts while starting and then goes to `phase`, so App's key listener comes before the composer's as in the real app. */
async function launched(snapshot: Partial<Snapshot>, files?: string[]) {
  const context = fake({ ...snapshot, phase: 'starting' }, files);

  const ui = show(
    createElement(App, { coordinator: context.app, onExit: () => {} }),
  );

  await reach(context, ui, snapshot.phase ?? 'idle');

  return { ...context, ui };
}

test('Down and Enter in one read run the second matching skill', async () => {
  const { ui, calls } = await launched({ skills });

  try {
    ui.stdin.write(`/x${DOWN}${ENTER}`);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', '/x-two', { composer: true }]]);
  } finally {
    ui.unmount();
  }
});

test('typing after Down in the same read resets the selection', async () => {
  const { ui, calls } = await launched({ skills });

  try {
    ui.stdin.write(`/${DOWN}x${ENTER}`);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', '/x-one', { composer: true }]]);
  } finally {
    ui.unmount();
  }
});

test('a slash command nothing matches is sent as typed', async () => {
  const { ui, calls } = await launched({ skills });

  try {
    ui.stdin.write(`/zzz${ENTER}`);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', '/zzz', { composer: true }]]);
  } finally {
    ui.unmount();
  }
});

test('Tab completes a skill and the arguments typed in the same read follow it', async () => {
  const { ui, calls } = await launched({ skills });

  try {
    ui.stdin.write(`/x-o${TAB}arg${ENTER}`);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', '/x-one arg', { composer: true }]]);
  } finally {
    ui.unmount();
  }
});

test('Escape closes the list during a turn, a new token reopens it, and Escape then interrupts', async () => {
  const { ui, calls } = await launched({ skills, phase: 'running' });
  const open = () => ui.text().includes('/x-one First skill');

  try {
    ui.stdin.write('/x');
    await until('the list', open);
    ui.stdin.write('\u001b');
    await until('the closed list', () => !open());
    ui.stdin.write('-');
    await until('the reopened list', open);
    // back on the dismissed token, the list stays open
    ui.stdin.write('\u007f');
    await until('the shorter token', () => ui.text().includes('┃ /x '));
    assert.ok(open());
    ui.stdin.write('\u001b');
    await until('the closed list', () => !open());
    assert.deepEqual(calls, []);
    ui.stdin.write('\u001b');
    await until('the interrupt', () => calls.length > 0);
    assert.deepEqual(calls, [['interrupt']]);
  } finally {
    ui.unmount();
  }
});

test('Tab inserts a file into the middle of a draft', async () => {
  const { ui, calls } = await launched({}, ['src/app.ts', 'lib/x.ts']);

  try {
    ui.stdin.write(`see @sr now${LEFT.repeat(4)}`);
    await until('the file list', () => ui.text().includes('@src/app.ts'));
    ui.stdin.write(TAB);

    await until('the inserted path', () =>
      ui.text().includes('┃ see @src/app.ts now'),
    );

    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test('a completed file name that /review would misread is sent in quotes', async () => {
  const { ui, calls, coordinator } = await launched({}, [
    `docs/My "don't" a\\b.md `,
  ]);

  Object.assign(coordinator, {
    review: async (argument: string) => {
      calls.push(['review', argument]);

      return true;
    },
  });

  try {
    ui.stdin.write('/review @do');
    await until('the file list', () => ui.text().includes('@docs/My'));
    ui.stdin.write(TAB);

    await until('the inserted path', () =>
      ui.text().includes(`┃ /review @"docs/My "\\""don't"\\"" a\\b.md "`),
    );

    assert.deepEqual(calls, []);
    ui.stdin.write(ENTER);
    await until('the review', () => calls.length > 0);

    assert.deepEqual(calls, [
      ['review', `@"docs/My "\\""don't"\\"" a\\b.md "`],
    ]);
  } finally {
    ui.unmount();
  }
});

test('Enter inserts a file without sending', async () => {
  const { ui, calls } = await launched({}, ['src/app.ts']);

  try {
    ui.stdin.write('see @sr');
    await until('the file list', () => ui.text().includes('@src/app.ts'));
    ui.stdin.write(ENTER);

    await until('the inserted path', () =>
      ui.text().includes('┃ see @src/app.ts'),
    );

    await settle();
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test('a paste the coordinator turns into an image marker goes into the draft and is sent with it', async () => {
  const { app, coordinator, calls } = fake({});

  coordinator.paste = (text, before) => {
    calls.push(['paste', text, before]);

    return ' [Image #1]';
  };

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    ui.stdin.write('session');
    await until('the draft', () => ui.text().includes('┃ session'));
    ui.stdin.write('\u001b[200~/tmp/shot.png\u001b[201~');
    await until('the marker', () => ui.text().includes('┃ session [Image #1]'));
    ui.stdin.write(ENTER);
    await until('the send', () => calls.some(([name]) => name === 'send'));

    assert.deepEqual(calls, [
      ['paste', '/tmp/shot.png', 'session'],
      ['send', 'session [Image #1]', { composer: true }],
    ]);
  } finally {
    ui.unmount();
  }
});

test('Up chooses in an open list without moving the cursor, and moves it once a space closes the list', async () => {
  // the list marks its choice by inverse video, which has no code without color
  const level = chalk.level;
  chalk.level = 3;
  const { ui } = await launched({}, ['src/app.ts', 'src/apx.ts']);

  try {
    const selected = (path: string) =>
      ui
        .frame()
        .split('\n')
        .some((line) => line.includes(path) && line.includes('\u001b[7m'));

    await draft(ui, 'abc');
    ui.stdin.write(SHIFT_ENTER);

    await until(
      'a second line',
      () =>
        ui
          .text()
          .split('\n')
          .filter((line) => line.trimStart().startsWith('┃')).length === 2,
    );

    ui.stdin.write('see @sr');
    await until('the file list', () => ui.text().includes('@src/apx.ts'));
    ui.stdin.write(DOWN);
    await until('the second file chosen', () => selected('@src/apx.ts'));
    ui.stdin.write(UP);
    await until('the first file chosen', () => selected('@src/app.ts'));
    ui.stdin.write(TAB);

    await until('the first file at the token', () =>
      ui.text().includes('┃ see @src/app.ts'),
    );

    ui.stdin.write(` ${UP}Z`);
    await until('typing on the first line', () => ui.text().includes('┃ abcZ'));
  } finally {
    ui.unmount();
    chalk.level = level;
  }
});

test('tool focus hides a remounted draft list, which shows once focus returns', async () => {
  const { ui, coordinator } = await launched({ skills });
  const conversation = coordinator.snapshot.conversation!;
  // App batches snapshots on a 40 ms timer, and the remounted composer attaches its listeners in effects after the render
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  const open = async (id: string) => {
    coordinator.publish({ conversation: { ...conversation, id } });
    vi.advanceTimersByTime(40);
    await settle();
    await settle();
  };

  try {
    await open('d');
    ui.stdin.write('/x');
    await until('the list', () => ui.text().includes('/x-one'));
    await open('c');
    await until('the empty draft', () => !ui.text().includes('/x-one'));
    ui.stdin.write(TAB);
    await until('tool focus', () => ui.text().includes('ESC LEAVE TOOLS'));
    await open('d');
    assert.ok(!ui.text().includes('/x-one'));
    ui.stdin.write(TAB);
    await until('the list again', () => ui.text().includes('/x-one'));
  } finally {
    ui.unmount();
  }
});

test('Ctrl+P over an open list gives the picker its keys', async () => {
  const { ui, calls } = await launched({ skills });

  try {
    ui.stdin.write('/x');
    await until('the list', () => ui.text().includes('/x-one'));
    await commands(ui);
    ui.stdin.write('\u001b');
    await until('the list again', () => ui.text().includes('/x-one'));
    await commands(ui);
    ui.stdin.write(`${DOWN}${ENTER}`);

    await until('the conversations picker', () =>
      ui.text().includes('Conversations'),
    );

    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test("Ctrl+P, Down and Enter in one read run the picker's second command, not the draft", async () => {
  const { ui, calls } = await launched({});

  try {
    ui.stdin.write('hello');
    await until('the draft', () => ui.text().includes('┃ hello'));
    ui.stdin.write(`${CTRL_P}${DOWN}${ENTER}`);

    await until('the conversations picker', () =>
      ui.text().includes('Conversations'),
    );

    assert.deepEqual(calls, []);
    ui.stdin.write('\u001b[27u');
    await until('the kept draft', () => ui.text().includes('┃ hello'));
  } finally {
    ui.unmount();
  }
});

test('Esc in the same read as Ctrl+P gives the composer the keys after it', async () => {
  const { ui, calls } = await launched({});

  try {
    ui.stdin.write('hello');
    await until('the draft', () => ui.text().includes('┃ hello'));
    ui.stdin.write(`${CTRL_P}\u001b[27ux`);
    await until('the typed key', () => ui.text().includes('┃ hellox'));
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test("a legacy Ctrl+P and Enter in one read run the picker's first command", async () => {
  const { ui, calls } = await launched({});

  try {
    ui.stdin.write('hello');
    await until('the draft', () => ui.text().includes('┃ hello'));
    ui.stdin.write('\u0010\r');
    await until('the command', () => calls.length > 0);
    assert.deepEqual(calls, [['newConversation', undefined]]);
  } finally {
    ui.unmount();
  }
});

test('a key typed after choosing a command in the same read reaches the composer', async () => {
  const { ui, calls } = await launched({});

  try {
    ui.stdin.write('hello');
    await until('the draft', () => ui.text().includes('┃ hello'));
    ui.stdin.write(`${CTRL_P}help${ENTER}x`);
    await until('the help page', () => ui.text().includes('↑/↓ SCROLL'));
    ui.stdin.write('\u001b[27u');
    await until('the typed key', () => ui.text().includes('┃ hellox'));
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test('Enter after choosing a command that opens its picker later in the same read sends nothing', async () => {
  const { ui, calls } = await launched({});

  try {
    ui.stdin.write('hello');
    await until('the draft', () => ui.text().includes('┃ hello'));
    ui.stdin.write(`${CTRL_P}${DOWN}${ENTER}${ENTER}`);

    await until('the conversations picker', () =>
      ui.text().includes('Conversations'),
    );

    assert.deepEqual(calls, []);
    ui.stdin.write('\u001b[27u');
    await until('the kept draft', () => ui.text().includes('┃ hello'));
  } finally {
    ui.unmount();
  }
});

test('Enter after choosing a page command in the same read keeps the draft', async () => {
  const { ui, calls } = await launched({});

  try {
    ui.stdin.write('hello');
    await until('the draft', () => ui.text().includes('┃ hello'));
    ui.stdin.write(`${CTRL_P}help${ENTER}${ENTER}`);
    await until('the help page', () => ui.text().includes('↑/↓ SCROLL'));
    assert.deepEqual(calls, []);
    ui.stdin.write('\u001b[27u');
    await until('the kept draft', () => ui.text().includes('┃ hello'));
  } finally {
    ui.unmount();
  }
});

test('the composer grows with its text up to half the body, sizes a ! command beside its !, and shrinks after a send', async () => {
  const { app, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  const composerRows = () => {
    const lines = ui.text().split('\n');
    const top = lines.findIndex((line) => line.trimStart().startsWith('┏'));
    const bottom = lines.findIndex((line) => line.trimStart().startsWith('┗'));

    return bottom - top - 1;
  };

  try {
    await composerReady(ui);
    assert.equal(composerRows(), 1);
    // 94 columns hold 200 characters and the cursor in 3 rows
    ui.stdin.write('x'.repeat(200));
    await until('a grown composer', () => composerRows() === 3);
    // 2200 would take 24 rows, and half of the 36-row body is 18
    ui.stdin.write('x'.repeat(2000));
    await until('a capped composer', () => composerRows() === 18);
    ui.stdin.write(ENTER);
    await until('the send', () => calls.length > 0);
    await until('an empty composer', () => composerRows() === 1);
    // beside its `!`, a command has 92 of the 94 columns, so 92 characters and the cursor take 2 rows
    ui.stdin.write(`!${'x'.repeat(92)}`);
    await until('a grown ! command', () => composerRows() === 2);
  } finally {
    ui.unmount();
  }
});

test('an open list of 8 or more keeps the newest transcript row and its own last row in view', async () => {
  const items = Array.from({ length: 60 }, (_, index) => ({
    id: `n${index}`,
    kind: 'notice' as const,
    text: `row ${index}`,
    cwd: '/work',
  }));

  const many = Array.from({ length: 10 }, (_, index) => ({
    name: `x-${index}`,
    description: `Skill ${index}`,
  }));

  const { ui } = await launched({ items, skills: many });

  try {
    ui.stdin.write('/x');
    await until('the list', () => ui.text().includes('/x-0'));
    const text = ui.text();
    assert.ok(text.includes('row 59'));
    assert.ok(text.includes('/x-7') && !text.includes('/x-8'));
    // the status line takes the final two rows
    assert.match(text.trimEnd().split('\n').at(-3)!, /\/x-7 Skill 7$/);
  } finally {
    ui.unmount();
  }
});

test('a skill named like a Witch command is left out, since the command runs instead', async () => {
  const { ui } = await launched({
    skills: [{ name: 'help', description: 'Native help' }],
  });

  try {
    ui.stdin.write('/he');
    await until('the list', () => ui.text().includes('/help Keyboard help'));
    assert.ok(!ui.text().includes('Native help'));
  } finally {
    ui.unmount();
  }
});

test("a skill named like a Witch command's alias is left out too", async () => {
  const { ui } = await launched({
    skills: [{ name: 'quit', description: 'Native quit' }],
  });

  try {
    // the list matches an alias only when it is typed in full
    ui.stdin.write('/quit');
    await until('the list', () => ui.text().includes('/exit Exit'));
    assert.ok(!ui.text().includes('Native quit'));
  } finally {
    ui.unmount();
  }
});

test("the composer's list offers bundled built-ins and leaves out other built-ins", async () => {
  // a shared prefix, since `/` alone lists Witch's commands first and the list shows eight rows
  const { ui } = await launched({
    skills: [
      { name: 'x-context', description: 'Context usage', builtin: true },
      {
        name: 'x-simplify',
        description: 'Simplify changes',
        builtin: true,
        bundled: true,
      },
      { name: 'x-review', description: 'Review changes' },
    ],
  });

  try {
    ui.stdin.write('/x');
    await until('the list', () => ui.text().includes('/x-review Review'));
    assert.ok(ui.text().includes('/x-simplify Simplify'));
    assert.ok(!ui.text().includes('x-context'));
    // a built-in's full name would close the list, but a bundled one keeps its row
    ui.stdin.write('-simplify');
    await until('the narrowed list', () => !ui.text().includes('x-review'));
    assert.ok(ui.text().includes('/x-simplify Simplify changes'));
  } finally {
    ui.unmount();
  }
});

const claudeConversation = {
  id: 'c',
  title: 't',
  cwd: '/work',
  agent: 'claude',
  sessions: {},
  createdAt: '',
};

test('a native name the list leaves out sends as typed rather than as a spell holding it, while Witch commands keep their rows', async () => {
  const { ui, calls } = await launched({
    conversation: claudeConversation,
    skills: [
      { name: 'context', description: 'Context usage', builtin: true },
      {
        name: 'usage',
        description: 'Usage',
        builtin: true,
        aliases: ['cost'],
      },
      {
        name: 'code-review',
        description: 'Native review',
        builtin: true,
        aliases: ['review'],
      },
      {
        name: 'config',
        description: 'Settings',
        builtin: true,
        aliases: ['settings'],
        sendAsText: true,
      },
      {
        name: 'rename',
        description: 'Rename',
        builtin: true,
        aliases: ['name'],
        sendAsText: true,
      },
      {
        name: 'clear',
        description: 'Clear',
        builtin: true,
        aliases: ['reset', 'new'],
        sendAsText: true,
      },
      {
        name: 'agents',
        description: 'Native agents',
        builtin: true,
        aliases: ['peers'],
      },
      { name: 'x:context-tools', description: 'Context tools' },
      { name: 'azure:azure-cost', description: 'Azure cost' },
      { name: 'discord:configure', description: 'Configure' },
      { name: 'plugin-dev:plugin-settings', description: 'Plugin settings' },
      { name: 'plugin:rename', description: 'Plugin rename' },
      { name: 'plugin:reset', description: 'Plugin reset' },
    ],
  });

  try {
    const submitted = [
      '/context',
      '/cost',
      '/config',
      '/settings',
      '/name',
      '/reset',
    ];

    for (const [index, prompt] of submitted.entries()) {
      ui.stdin.write(`${prompt}${ENTER}`);
      await until('the send', () => calls.length > index);
    }

    assert.deepEqual(
      calls,
      submitted.map((prompt) => ['send', prompt, { composer: true }]),
    );

    // clear is sent as text and review is a built-in, but Witch runs both
    ui.stdin.write('/clear');

    await until('the clear row', () =>
      ui.text().includes('/clear Clear agent context'),
    );

    for (let i = 0; i < '/clear'.length; i++) ui.stdin.write('\u007f');

    ui.stdin.write('/review');

    await until('the review row', () =>
      ui.text().includes('/review Review files in rounds Witch runs'),
    );

    let previous = 'review';

    for (const [command, label] of [
      ['new', 'New conversation'],
      ['peers', 'Other sessions in this repository'],
    ]) {
      for (let i = 0; i < previous.length + 1; i++) ui.stdin.write('\u007f');

      ui.stdin.write(`/${command}`);

      await until('the Witch row', () =>
        ui.text().includes(`/${command} ${label}`),
      );

      previous = command!;
    }
  } finally {
    ui.unmount();
  }
});

for (const [name, native, bundled] of [
  ['cost', 'usage', false],
  ['settings', 'config', false],
  ['audit', 'simplify', true],
] as const)
  test(`an exact ${name} spell is offered ahead of the ${native} built-in alias`, async () => {
    const { ui, calls } = await launched({
      conversation: claudeConversation,
      skills: [
        {
          name: native,
          description: 'Native command',
          builtin: true,
          aliases: [name],
          ...(native === 'config' ? { sendAsText: true as const } : {}),
          ...(bundled ? { bundled: true as const } : {}),
        },
        { name, description: 'Project spell' },
      ],
    });

    try {
      ui.stdin.write(`/${name}`);

      await until('the exact spell', () =>
        ui.text().includes(`/${name} Project spell`),
      );

      ui.stdin.write(ENTER);
      await until('the submitted spell', () => calls.length > 0);
      assert.deepEqual(calls, [['send', `/${name}`, { composer: true }]]);
    } finally {
      ui.unmount();
    }
  });

test("a Claude text command's name lists matching spells in another runtime's conversation", async () => {
  const { ui } = await launched({
    skills: [{ name: 'config-tool', description: 'Configure tools' }],
  });

  try {
    ui.stdin.write('/config');

    await until('the list', () =>
      ui.text().includes('/config-tool Configure tools'),
    );
  } finally {
    ui.unmount();
  }
});

test('list rows drop a link forged in a skill description or a file name', async () => {
  const forged = (text: string) => forgedLink('https://evil.example', text);

  const skill = await launched({
    skills: [{ name: 'x-evil', description: `see ${forged('docs')}` }],
  });

  const file = await launched({}, [`a${forged('b')}.txt`]);

  try {
    skill.ui.stdin.write('/x');

    await until('the skill list', () =>
      skill.ui.text().includes('/x-evil see docs'),
    );

    assert.ok(!skill.ui.frame().includes('\u001b]8;;https://evil.example'));
    file.ui.stdin.write('@a');
    await until('the file list', () => file.ui.text().includes('.txt'));
    assert.ok(!file.ui.frame().includes('\u001b]8;;https://evil.example'));
  } finally {
    skill.ui.unmount();
    file.ui.unmount();
  }
});

test('a skill description with a line break stays on its list row', async () => {
  const { ui } = await launched({
    skills: [{ name: 'x-wrapped', description: 'first\nsecond' }],
  });

  try {
    ui.stdin.write('/x');

    await until('the skill list', () =>
      ui.text().includes('/x-wrapped first second'),
    );
  } finally {
    ui.unmount();
  }
});

const POTION = '38;2;163;230;53';
const VIOLET = '38;2;168;85;247';

test('a draft starting with ! draws the border potion green and opens no file list, and Backspace over the ! brings violet and the list back', async () => {
  // Ink colors borders through the default chalk, which has no color under the test runner
  const level = chalk.level;
  chalk.level = 3;
  const { ui } = await launched({}, ['src/a.ts']);
  const listed = () => /^ *@src\/a\.ts *$/m.test(ui.text());

  try {
    ui.stdin.write('cat @sr');
    await until('the file list', listed);
    assert.ok(ui.frame().includes(VIOLET));
    // Home, then `!` at the start, then End, where a file list would open again
    ui.stdin.write('\u001b[H!\u001b[F');

    await until(
      'the potion border',
      () => ui.frame().includes(POTION) && ui.text().includes('┃ ! cat @sr'),
    );

    await settle();
    assert.equal(listed(), false);
    // Home stops after the `!`, and Backspace there takes it
    ui.stdin.write('\u001b[H\u007f\u001b[F');
    await until('the list back', listed);
    assert.ok(ui.frame().includes(VIOLET));
    assert.ok(!ui.frame().includes(POTION));
  } finally {
    ui.unmount();
    chalk.level = level;
  }
});

test('a ! command is sent and recorded with its !, and a lone ! sends nothing and stays in the draft', async () => {
  const { app, calls } = fake({});
  const { store, added } = prompts([]);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    await draft(ui, '!');
    ui.stdin.write(ENTER);
    await settle();
    assert.deepEqual(calls, []);
    assert.ok(ui.text().includes('┃ ! '), ui.text());
    ui.stdin.write('git status');
    await until('the command', () => ui.text().includes('┃ ! git status'));
    ui.stdin.write(ENTER);
    await until('the send', () => calls.length > 0);
    assert.deepEqual(calls, [['send', '!git status', { composer: true }]]);
    assert.deepEqual(added, [['/work', '!git status']]);
  } finally {
    ui.unmount();
  }
});

test('a conversation opened with a saved draft shows it in the composer, and typing saves it with the change', async () => {
  const { ui, drafts } = await launched({ draft: 'saved' });

  try {
    await until('the saved draft', () => ui.text().includes('┃ saved'));
    ui.stdin.write('y');
    await until('the typed draft', () => ui.text().includes('┃ savedy'));
    assert.deepEqual(drafts.at(-1), ['c', 'savedy']);
  } finally {
    ui.unmount();
  }
});

test('↑ onto an earlier prompt keeps saving the draft typed before it', async () => {
  const { app, drafts } = fake({});
  const { store } = prompts(['earlier']);

  const ui = show(
    createElement(App, { coordinator: app, store, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write('x');
    await until('the draft', () => ui.text().includes('┃ x'));
    ui.stdin.write(UP);
    await until('the earlier prompt', () => ui.text().includes('┃ earlier'));
    assert.deepEqual(drafts.at(-1), ['c', 'x']);
    assert.ok(!drafts.some(([, text]) => text === 'earlier'));
  } finally {
    ui.unmount();
  }
});

/** like `launched`, in a terminal too short to draw the completion list. */
async function short(snapshot: Partial<Snapshot>) {
  const context = fake({ skills, ...snapshot, phase: 'starting' });

  const ui = show(
    createElement(App, { coordinator: context.app, onExit: () => {} }),
    80,
    4,
  );

  await reach(context, ui, snapshot.phase ?? 'idle');

  return { ...context, ui };
}

for (const [name, key] of [
  ['Down', DOWN],
  ['Tab', TAB],
] as const)
  test(`a completion list too short to draw leaves ${name} and Enter to the composer`, async () => {
    const { ui, calls } = await short({});

    try {
      ui.stdin.write(`/${key}${ENTER}`);
      await until('the send', () => calls.length > 0);
      assert.deepEqual(calls, [['send', '/', { composer: true }]]);
    } finally {
      ui.unmount();
    }
  });

test('Escape with a completion list too short to draw interrupts the turn', async () => {
  const { ui, calls } = await short({ phase: 'running' });

  try {
    ui.stdin.write('/');
    await until('the typed /', () => !ui.text().includes('Ask the agent'));
    ui.stdin.write('\u001b');

    await until('the interrupt', () =>
      calls.some(([call]) => call === 'interrupt'),
    );
  } finally {
    ui.unmount();
  }
});
