import assert from 'node:assert/strict';
import { createElement } from 'react';
import { test } from 'vitest';
import { App } from '../../src/ui/App.js';
import { parseCommands } from '../../src/ui/commands/commands.js';
import type { WitchCommand } from '../../src/ui/commands/commands.js';
import type { StateStore } from '../../src/persistence/store.js';
import { readRecord, unitFixture } from '../fixtures/coordinator.js';
import { TurnGate } from '../fixtures/agent.js';
import {
  show,
  fake,
  prompts,
  approval,
  composerReady,
  draft,
  settle,
  CTRL_P,
  ENTER,
  TAB,
  UP,
} from '../fixtures/ui.js';
import { onChange, until, within } from '../fixtures/within.js';

const cases: [string, WitchCommand[] | undefined][] = [
  ['/compact', [{ name: 'compact', argument: '' }]],
  [
    'please /compact then /model fable',
    [
      { name: 'compact', argument: '' },
      { name: 'model', argument: 'fable' },
    ],
  ],
  ['how do i use /model', [{ name: 'model', argument: '' }]],
  [
    '/new claude /model a:large high /task take task:work /clear rest',
    [
      { name: 'new', argument: 'claude' },
      { name: 'model', argument: 'a:large high' },
      { name: 'task', argument: 'take task:work' },
      { name: 'clear', argument: '' },
    ],
  ],
  [' /quit ', [{ name: 'exit', argument: '' }]],
  [
    '/compact first\nsecond /clear third',
    [
      { name: 'compact', argument: '' },
      { name: 'clear', argument: '' },
    ],
  ],
  ['`/clear` then /compact', [{ name: 'compact', argument: '' }]],
  [
    '```text\n/clear\n```\n/model fable',
    [{ name: 'model', argument: 'fable' }],
  ],
  ['``literal `/clear` text`` /compact', [{ name: 'compact', argument: '' }]],
  ['`unclosed /clear /model', undefined],
  ['```\n/compact\n', undefined],
  ['/compactly /unknown /path/clear prefix/clear /clear,', undefined],
  ['! printf /clear /compact', undefined],
  ['/audit please /clear /compact', undefined],
  ['prose /audit /clear', undefined],
  ['why does /clear keep the transcript?', undefined],
  ['rename the /exit command', undefined],
  ['please /compact and /clear', [{ name: 'compact', argument: '' }]],
  [
    'please /model fable then /new',
    [{ name: 'model', argument: 'fable then' }],
  ],
  [
    '/review a.md /clear',
    [
      { name: 'review', argument: 'a.md' },
      { name: 'clear', argument: '' },
    ],
  ],
  [
    '/compact /model fable',
    [
      { name: 'compact', argument: '' },
      { name: 'model', argument: 'fable' },
    ],
  ],
];

for (const [text, expected] of cases)
  test(`command parsing: ${JSON.stringify(text)}`, () => {
    assert.deepEqual(
      parseCommands(text, [
        { name: 'audit', description: 'Native audit' },
        { name: 'compact', description: 'Native name collision' },
      ]),
      expected,
    );
  });

test('native aliases keep embedded Witch commands as arguments while Witch names retain priority', () => {
  const skills = [
    {
      name: 'usage',
      description: 'Usage',
      builtin: true as const,
      aliases: ['cost'],
    },
    {
      name: 'config',
      description: 'Settings',
      builtin: true as const,
      aliases: ['settings'],
      sendAsText: true as const,
    },
    {
      name: 'code-review',
      description: 'Review',
      builtin: true as const,
      aliases: ['review'],
    },
    {
      name: 'clear',
      description: 'Clear',
      builtin: true as const,
      aliases: ['new'],
      sendAsText: true as const,
    },
    {
      name: 'agents',
      description: 'Agents',
      builtin: true as const,
      aliases: ['peers'],
    },
  ];

  assert.equal(parseCommands('/cost please /compact', skills), undefined);
  assert.equal(parseCommands('/settings /compact', skills), undefined);

  assert.deepEqual(parseCommands('/review target', skills), [
    { name: 'review', argument: 'target' },
  ]);

  for (const name of ['new', 'peers'])
    assert.deepEqual(parseCommands(`/${name}`, skills), [
      { name, argument: '' },
    ]);
});

/** shell mode draws `!` apart from the command. */
async function type(ui: ReturnType<typeof show>, text: string) {
  if (!text.startsWith('!')) return draft(ui, text);

  ui.stdin.write(text);
  await until('the shell command', () => ui.text().includes(text.slice(1)));
}

async function submit(ui: ReturnType<typeof show>, text: string) {
  await type(ui, text);
  ui.stdin.write(ENTER);
}

test('embedded commands finish compaction and model application before queued prose, with a visible pending row at minimum size', async () => {
  const f = await unitFixture(),
    c = f.coordinator,
    gate = new TurnGate();

  const ui = show(
    createElement(App, { coordinator: c, onExit: () => {} }),
    80,
    24,
  );

  try {
    await composerReady(ui);
    f.a.gate = gate;
    const parent = c.send('original parent');
    await gate.entered;
    await submit(ui, 'please /compact then /model a-big high');
    await until('pending row', () => ui.text().includes('Pending: /compact'));
    ui.resize(30);

    await until('pending row after resize', () =>
      ui.text().includes('Pending: /compact'),
    );

    await submit(ui, 'exact later prompt');
    await until('queued prose', () => c.snapshot.queue.length === 1);
    assert.deepEqual(f.a.steers, []);
    assert.deepEqual(f.a.selections, []);

    const native = f.a.sessions[0]!.session,
      send = native.send.bind(native);

    const received: unknown[][] = [];

    native.send = (...args) => {
      received.push([args[0], native.info.model, native.info.effort]);

      return send(...args);
    };

    gate.open();
    await parent;

    await until(
      'command batch and queued prompt',
      () => c.snapshot.phase === 'idle' && f.a.inputs.length === 2,
    );

    assert.deepEqual(received, [['exact later prompt', 'a-big', 'high']]);
    assert.equal(c.snapshot.commandsPending, false);
    assert.equal(c.snapshot.pendingCompaction, false);
    assert.equal(f.a.compactions.length, 1);
  } finally {
    gate.open();
    ui.unmount();
    await c.close();
  }
});

for (const picker of [false, true])
  test(`an interrupted ${picker ? 'picked' : 'explicit'} model change reports its cancellation once`, async () => {
    const { coordinator: c, a, root } = await unitFixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let ui: ReturnType<typeof show> | undefined;

    try {
      await c.selectModel({ agent: 'a', id: 'a-big' });
      await a.sessions.at(-1)!.session.close();

      a.beforeCheck = async () => {
        entered.resolve();
        await release.promise;
      };

      ui = show(createElement(App, { coordinator: c, onExit: () => {} }));
      await composerReady(ui);
      await submit(ui, picker ? '/model /compact' : '/model a:a-new /compact');

      if (picker) {
        await until('model picker', () => ui!.text().includes('Models ·'));
        ui.stdin.write(`a-new${ENTER}`);
      }

      await within(entered.promise, 3000, 'the model check');
      ui.stdin.write('\u001b');
      await until('model interrupted', () => a.sessions.at(-1)!.session.closed);
      release.resolve();

      await until(
        'cancel settled',
        () => c.snapshot.phase === 'idle' && !c.snapshot.commandsPending,
      );

      const notices = c.snapshot.items.flatMap(({ kind, text }) =>
        kind === 'notice' && /^Model (change|choice) canceled/.test(text)
          ? [text]
          : [],
      );

      // the saved row replaces the transient refusal
      assert.deepEqual(notices, [
        'Model choice canceled: stopped before it applied',
      ]);

      assert.deepEqual(a.compactions, []);

      const saved = (await readRecord(root, c.snapshot.conversation!.id))
        .sessions.a;

      assert.deepEqual(
        [saved?.model, saved?.requestedModel],
        ['a-big', 'a-big'],
      );
    } finally {
      release.resolve();
      ui?.unmount();
      await c.close();
    }
  });

test('model and nested effort selection include native application before the following command', async () => {
  const { app, coordinator, calls } = fake({
    models: [{ agent: 'a', id: 'large', label: 'Large', efforts: ['high'] }],
  });

  const applied = Promise.withResolvers<void>();

  coordinator.selectModel = async (...args: unknown[]) => {
    calls.push(['selectModel', ...args]);
    await applied.promise;
  };

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await submit(ui, '/model /compact');
    await until('model picker', () => ui.text().includes('Models ·'));
    ui.stdin.write(ENTER);

    await until('effort picker', () =>
      ui.text().includes('Reasoning for Large'),
    );

    assert.deepEqual(calls, [['refreshModels']]);
    ui.stdin.write(`high${ENTER}`);
    await until('model applying', () => calls.length === 2);
    assert.equal(coordinator.snapshot.commandsPending, true);

    assert.equal(
      calls.some(([name]) => name === 'compact'),
      false,
    );

    applied.resolve();

    await until(
      'compact after native model application',
      () => !coordinator.snapshot.commandsPending,
    );

    assert.deepEqual(calls, [
      ['refreshModels'],
      ['selectModel', { agent: 'a', id: 'large', effort: 'high' }],
      ['compact'],
    ]);
  } finally {
    applied.resolve();
    ui.unmount();
  }
});

for (const key of ['\u001b', '\u0010'])
  test(`${key === '\u001b' ? 'Escape dismissal' : 'Ctrl+P replacement'} settles a picker before its command suffix`, async () => {
    const { app, coordinator, calls } = fake({});
    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await submit(ui, '/model /compact');
      await until('model picker', () => ui.text().includes('Models ·'));
      ui.stdin.write(key);

      await until(
        'suffix completes',
        () =>
          calls.some(([name]) => name === 'compact') &&
          !coordinator.snapshot.commandsPending,
      );

      assert.deepEqual(calls, [['refreshModels'], ['compact']]);

      if (key === '\u0010') {
        // the Commands picker that replaced Models stays open through the suffix
        assert.ok(ui.text().includes('Commands'));
        ui.stdin.write('\u001b');
        await until('chat', () => !ui.text().includes('Commands'));
      }

      await submit(ui, '/clear');

      await until('next explicit batch', () =>
        calls.some(([name]) => name === 'clear'),
      );
    } finally {
      ui.unmount();
    }
  });

for (const [typed, between] of [
  ['', false],
  ['', true],
  ['/clear', false],
  ['! printf /compact', false],
] as const)
  test(`canceling two batches preserves ordinary input ${between ? 'between batches' : 'after batches'} and draft ${JSON.stringify(typed)}`, async () => {
    const f = await unitFixture(),
      c = f.coordinator,
      gate = new TurnGate();

    const history = prompts([]);

    const ui = show(
      createElement(App, {
        coordinator: c,
        store: history.store as unknown as StateStore,
        onExit: () => {},
      }),
    );

    let cleared = 0;
    const clear = c.clear.bind(c);

    c.clear = async () => {
      cleared++;
      await clear();
    };

    try {
      await composerReady(ui);
      f.a.gate = gate;
      const parent = c.send('ordinary parent');
      await gate.entered;
      await submit(ui, '/compact');
      await until('compact admitted', () => c.snapshot.pendingCompaction);

      if (between) await submit(ui, 'fix the failing test');

      await submit(ui, '/clear');

      if (!between) await submit(ui, 'fix the failing test');

      await until('ordinary queue', () => c.snapshot.queue.length === 1);

      if (typed) await type(ui, typed);

      ui.stdin.write('\u0003');
      await parent;

      await until(
        'cancel settled',
        () =>
          c.snapshot.phase === 'idle' &&
          !c.snapshot.commandsPending &&
          !c.snapshot.pendingCompaction,
      );

      await until('pending rows gone', () => !ui.text().includes('Pending:'));
      assert.equal(cleared, 0);
      assert.deepEqual(f.a.steers, []);

      const notices = c.snapshot.items.filter((i) =>
        i.text.startsWith('Commands canceled.'),
      );

      assert.deepEqual(
        notices.map((i) => i.text),
        ['Commands canceled. Retry explicitly: /compact; /clear'],
      );

      assert.deepEqual(
        history.added.map(([, text]) => text),
        between
          ? ['/compact', 'fix the failing test', '/clear']
          : ['/compact', '/clear', 'fix the failing test'],
      );

      if (typed) {
        assert.deepEqual(c.snapshot.queue, ['fix the failing test']);
        ui.stdin.write(UP);
        await settle();
        assert.deepEqual(c.snapshot.queue, ['fix the failing test']);

        for (let i = typed.length; i > 0; i--) {
          ui.stdin.write('\u007f');
          await settle();

          if (i > 1)
            assert.deepEqual(c.snapshot.queue, ['fix the failing test']);
        }
      }

      await until(
        'safe recovery',
        () =>
          !c.snapshot.queue.length &&
          ui.text().includes('┃ fix the failing test'),
      );

      f.a.gate = undefined;
      ui.stdin.write(ENTER);

      await until(
        'recovered prose delivered',
        () => f.a.inputs.length === 2 && c.snapshot.phase === 'idle',
      );

      assert.equal(f.a.inputs[1]!.prompt, 'fix the failing test');
      assert.equal(cleared, 0);
      await submit(ui, '/clear');

      await until(
        'explicit command retry',
        () => cleared === 1 && !c.snapshot.commandsPending,
      );
    } finally {
      gate.open();
      ui.unmount();
      await c.close();
    }
  });

for (const failure of ['native', 'refusal'] as const)
  test(`${failure} failure flushes a separately submitted command batch and preserves its exact retry arguments`, async () => {
    const { app, coordinator, calls } = fake({
      phase: failure === 'refusal' ? 'running' : 'idle',
    });

    const stopped = Promise.withResolvers<boolean>();

    coordinator.compact = async () => {
      calls.push(['compact']);

      return stopped.promise;
    };

    coordinator.newConversation = async (...args: unknown[]) => {
      calls.push(['newConversation', ...args]);
      await stopped.promise;

      throw new Error('Stop the current operation first');
    };

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));
    const first = failure === 'native' ? '/compact' : '/new b';

    try {
      await composerReady(ui);
      await submit(ui, first);
      await submit(ui, '/model a-big high /clear');
      stopped.resolve(false);

      await until(
        'all holds released',
        () => !coordinator.snapshot.commandsPending,
      );

      assert.equal(
        calls.some(([name]) => name === 'selectModel' || name === 'clear'),
        false,
      );

      assert.deepEqual(
        calls.filter(([name]) => name === 'notice'),
        [
          [
            'notice',
            `Commands canceled. Retry explicitly: ${first}; /model a-big high; /clear`,
            { save: false },
          ],
        ],
      );

      await submit(ui, '/clear');

      await until('fresh explicit batch', () =>
        calls.some(([name]) => name === 'clear'),
      );
    } finally {
      stopped.resolve(false);
      ui.unmount();
    }
  });

test('unsafe queued-message merging retains native shell boundaries until an explicit ordinary submission', async () => {
  const f = await unitFixture(),
    c = f.coordinator,
    gate = new TurnGate();

  const ui = show(createElement(App, { coordinator: c, onExit: () => {} }));

  try {
    await composerReady(ui);
    f.a.gate = gate;
    const parent = c.send('original');
    await gate.entered;
    await submit(ui, '/compact');
    await until('pending compact', () => c.snapshot.pendingCompaction);
    await submit(ui, 'queued prose');
    await submit(ui, '! printf /compact');

    await until(
      'separate queued messages',
      () => c.snapshot.queue.length === 2,
    );

    ui.stdin.write('\u0003');
    await parent;

    await until(
      'cancel completes',
      () => !c.snapshot.commandsPending && !c.snapshot.pendingCompaction,
    );

    await until('truthful queue hint', () =>
      ui.text().includes('Messages remain queued'),
    );

    assert.equal(ui.text().includes('Press ↑ to edit queued messages'), false);
    ui.stdin.write(UP);
    await settle();
    assert.deepEqual(c.snapshot.queue, ['queued prose', '! printf /compact']);
    f.a.gate = undefined;
    f.a.refuseSteer = true;
    await submit(ui, 'explicit continuation');

    await until(
      'original messages delivered',
      () =>
        c.snapshot.phase === 'idle' &&
        !c.snapshot.queue.length &&
        f.a.inputs.at(-1)?.prompt === 'explicit continuation',
    );

    assert.deepEqual(f.a.shells, [' printf /compact']);
    assert.equal(f.a.inputs[1]!.prompt, 'queued prose');
    assert.equal(f.a.inputs.length, 4);
  } finally {
    gate.open();
    ui.unmount();
    await c.close();
  }
});

test.each([
  'model',
  'effort',
  'window',
  'over an approval replayed',
  'over an approval',
  'over an approval with encoded Enter and Escape in one read',
  'over an approval replaced before Enter',
])(
  'canceled /model refuses its choice (%s) and allows retry from tool focus',
  async (stage) => {
    const { app, coordinator, calls } = fake({
      models: [
        {
          agent: 'a',
          id: 'large',
          label: 'Large',
          efforts: stage === 'effort' ? ['high'] : [],
          contextWindows:
            stage === 'window'
              ? { default: 258400, maximum: 828400 }
              : undefined,
        },
      ],
    });

    const compact = Promise.withResolvers<boolean>();
    coordinator.compact = () => compact.promise;
    const ui = show(createElement(App, { coordinator: app, onExit() {} }));
    const covering = stage.startsWith('over');

    const refusal =
      'The pending choice was canceled. Press Ctrl+P and choose /model to try again.';

    const openChoice = async () => {
      ui.stdin.write(`${CTRL_P}model${ENTER}`);
      await ui.rendered('Models', () => ui.text().includes('Models ·'));

      if (stage === 'window' || stage === 'effort') {
        ui.stdin.write(ENTER);

        const title =
          stage === 'effort' ? 'Reasoning for' : 'Context window for';

        await ui.rendered(title, () => ui.text().includes(title));
      }
    };

    try {
      await composerReady(ui);
      await submit(ui, '/compact');

      await onChange(
        coordinator.subscribe,
        () => !!coordinator.snapshot.commandsPending,
        'compact pending',
      );

      ui.stdin.write(TAB);

      await ui.rendered('tool focus', () =>
        ui.text().includes('ESC LEAVE TOOLS'),
      );

      if (covering) {
        coordinator.publish({ requests: [{ ...approval, instance: 'held' }] });
        await ui.rendered('approval', () => ui.text().includes('Decline'));
      }

      await openChoice();
      compact.resolve(false);

      await onChange(
        coordinator.subscribe,
        () => !coordinator.snapshot.commandsPending,
        'batch canceled',
      );

      if (stage === 'over an approval replayed') {
        coordinator.publish({
          requests: [{ ...approval, instance: 'held', replayed: true }],
        });

        await settle();
      }

      if (stage === 'over an approval replaced before Enter') {
        coordinator.publish({ requests: [] });
        await settle();

        // keeps the id: Codex request ids are its RPC ids
        coordinator.publish({
          requests: [{ ...approval, instance: 'new', title: 'rm -rf dist' }],
        });

        await settle();
        ui.stdin.write(ENTER);
      } else if (
        stage === 'over an approval with encoded Enter and Escape in one read'
      )
        ui.stdin.write('\u001b[13u\u001b[27u');
      else {
        ui.stdin.write(ENTER);
        await ui.rendered('refusal', () => ui.text().includes(refusal));
      }

      assert.equal(
        calls.some(([name]) => name === 'selectModel'),
        false,
      );

      if (stage === 'over an approval' || stage === 'over an approval replayed')
        ui.stdin.write('\u001b');

      if (covering) {
        const shown =
          stage === 'over an approval replaced before Enter'
            ? 'rm -rf dist'
            : 'Decline';

        await ui.rendered('approval shown', () => ui.text().includes(shown));
        assert.ok(!ui.text().includes(refusal));

        assert.equal(
          calls.some(([name]) => name === 'respond'),
          false,
        );
      }

      await openChoice();
      ui.stdin.write(ENTER);

      await onChange(
        coordinator.subscribe,
        () => !coordinator.snapshot.commandsPending,
        'retry complete',
      );

      assert.deepEqual(
        calls.filter(([name]) => name === 'selectModel'),
        [
          [
            'selectModel',
            {
              agent: 'a',
              id: 'large',
              effort: undefined,
              ...(stage === 'window' ? { contextWindow: 'default' } : {}),
            },
          ],
        ],
      );
    } finally {
      compact.resolve(false);
      ui.unmount();
    }
  },
);

test.each(['pending', 'canceled'])(
  '/jobs stops a worker only while its command is active (model batch %s)',
  async (state) => {
    const { app, coordinator } = fake({});
    const entered = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();

    coordinator.selectModel = async () => {
      entered.resolve();
      await finished.promise;
    };

    const stopped: number[] = [];

    const job = {
      group: 61,
      generation: 12,
      command: 'private-review',
      cpu: 0,
      startedAt: Date.now(),
    };

    const ui = show(
      createElement(App, {
        coordinator: app,
        onExit() {},
        jobs: {
          list: async () => [job],
          stop: async ({ generation }) => {
            stopped.push(generation);
          },
        },
      }),
    );

    try {
      await composerReady(ui);
      await submit(ui, '/model b:b-model');
      await within(entered.promise, 3000, 'active model command');
      // the composer takes no input while tools have focus, so a retry route through it would fail
      ui.stdin.write(TAB);

      await ui.rendered('tool focus', () =>
        ui.text().includes('ESC LEAVE TOOLS'),
      );

      ui.stdin.write(`${CTRL_P}jobs${ENTER}`);
      await ui.rendered('live job', () => ui.text().includes('private-review'));

      if (state === 'canceled') {
        finished.reject(new Error('model failed'));

        await onChange(
          coordinator.subscribe,
          () => !coordinator.snapshot.commandsPending,
          'batch canceled',
        );
      }

      ui.stdin.write(ENTER);

      if (state === 'canceled') {
        await ui.rendered('the refusal page', () =>
          ui
            .text()
            .includes(
              'The /jobs command was canceled. Press Ctrl+P and choose /jobs to stop the job.',
            ),
        );

        assert.deepEqual(stopped, []);
        ui.stdin.write(`${CTRL_P}jobs${ENTER}`);

        await ui.rendered('Jobs again', () =>
          ui.text().includes('private-review'),
        );

        ui.stdin.write(ENTER);
      }

      await ui.rendered(
        'Jobs dismissed',
        () => !ui.text().includes('private-review'),
      );

      assert.deepEqual(stopped, [12]);
      assert.equal(coordinator.snapshot.commandsPending, state === 'pending');
    } finally {
      finished.resolve();
      ui.unmount();
    }
  },
);

test('a parked review cancels only the unrun commands across all waiting batches', async () => {
  const { app, coordinator, calls } = fake({});
  const parked = Promise.withResolvers<'parked'>();
  const waiting = Promise.withResolvers<void>();
  const hold = coordinator.holdPromptDelivery;

  coordinator.holdPromptDelivery = () => {
    if (coordinator.snapshot.commandsPending) waiting.resolve();

    return hold();
  };

  Object.assign(coordinator, { review: () => parked.promise });
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await submit(ui, '/review plan.md /compact');
    await submit(ui, '/clear');
    await waiting.promise;
    parked.resolve('parked');

    await until(
      'both holds released',
      () => !coordinator.snapshot.commandsPending,
    );

    assert.ok(!calls.some(([name]) => name === 'compact' || name === 'clear'));

    assert.ok(
      calls.some(
        ([name, text]) =>
          name === 'notice' &&
          text === 'Commands canceled. Retry explicitly: /compact; /clear',
      ),
    );
  } finally {
    parked.resolve('parked');
    ui.unmount();
  }
});

test('/review hands its files to the coordinator, and a failed review cancels the commands after it', async () => {
  const { app, coordinator, calls } = fake({});
  const results = [false, true];

  Object.assign(coordinator, {
    review: async (argument: string) => {
      calls.push(['review', argument]);

      return results.shift();
    },
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await submit(ui, '/review a.md docs/b.md /clear');

    await until('the canceled batch', () =>
      calls.some(
        ([name, text]) =>
          name === 'notice' &&
          text ===
            'Commands canceled. Retry explicitly: /review a.md docs/b.md; /clear',
      ),
    );

    assert.ok(!calls.some(([name]) => name === 'clear'));
    await submit(ui, '/review a.md /clear');

    await until('the next batch', () =>
      calls.some(([name]) => name === 'clear'),
    );

    assert.deepEqual(
      calls.filter(([name]) => name === 'review' || name === 'clear'),
      [['review', 'a.md docs/b.md'], ['review', 'a.md'], ['clear']],
    );
  } finally {
    ui.unmount();
  }
});

test('/help draws its section headings in bold violet', async () => {
  const { app } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await submit(ui, '/help');
    await until('the help page', () => ui.text().includes('COMPOSER'));
    assert.ok(ui.frame().includes('\u001b[38;2;168;85;247m\u001b[1mCOMMANDS'));
  } finally {
    ui.unmount();
  }
});

test('a page an earlier command in a batch opened stays open while a later one runs, and a later picker replaces it', async () => {
  const { app, coordinator, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await submit(ui, '/help /compact');

    await until(
      'compact',
      () =>
        calls.some(([name]) => name === 'compact') &&
        !coordinator.snapshot.commandsPending,
    );

    await settle();
    assert.ok(ui.text().includes('COMPOSER'), 'help after /compact ran');
    ui.stdin.write('\u001b');
    await until('chat', () => !ui.text().includes('COMPOSER'));
    await submit(ui, '/help /model');
    await until('the model picker', () => ui.text().includes('Models ·'));
  } finally {
    ui.unmount();
  }
});
