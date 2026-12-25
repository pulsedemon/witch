import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import type { JobWatch } from '../../src/core/jobs/jobs.js';
import { App } from '../../src/ui/App.js';
import { unitFixture as coordinatorFixture } from '../fixtures/coordinator.js';
import {
  show,
  forgedLink,
  fake,
  ENTER,
  SHIFT_ENTER,
  DOWN,
  CTRL_P,
  approval,
  drag,
  openCommand,
  commands,
  composerReady,
  draft,
  settle,
} from '../fixtures/ui.js';
import { CMD_C, mounted } from '../fixtures/ui-transcript.js';
import { onChange, until, within } from '../fixtures/within.js';

async function submitCommand(ui: ReturnType<typeof show>, command: string) {
  await composerReady(ui);
  await draft(ui, command);
  ui.stdin.write(ENTER);
}

test('Escape during model refresh keeps chat usable', async () => {
  const { coordinator, a, b } = await coordinatorFixture();
  const entered = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();
  const discover = b.models.bind(b);
  const session = a.sessions[0]!.session;
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));

  try {
    b.models = async (options) => {
      entered.resolve(options.signal!);

      options.signal!.addEventListener('abort', () => aborted.resolve(), {
        once: true,
      });

      await aborted.promise;
      options.signal!.throwIfAborted();

      return b.catalog;
    };

    await composerReady(ui);
    await draft(ui, '/model');
    ui.stdin.write(ENTER);
    const signal = await within(entered.promise, 2000, 'model discovery');

    await until('refresh activity', () =>
      ui.text().includes('ESC TO INTERRUPT'),
    );

    ui.stdin.write('\u001b');

    await until(
      'canceled refresh',
      () =>
        signal.aborted &&
        coordinator.snapshot.phase === 'idle' &&
        !ui.text().includes('ESC TO INTERRUPT'),
    );

    assert.equal(session.closed, false);
    assert.equal(coordinator.snapshot.error, undefined);
    assert.ok(!ui.text().includes('Models ·'), ui.text());
    assert.ok(!ui.text().includes('This operation was aborted'), ui.text());
    await draft(ui, 'after canceled refresh');
    ui.stdin.write(ENTER);

    await until(
      'next reply',
      () =>
        coordinator.snapshot.phase === 'idle' &&
        coordinator.snapshot.items.some(
          (item) => item.kind === 'assistant' && item.text === 'Done.',
        ),
    );

    assert.equal(a.sessions.length, 1);
    assert.equal(a.inputs.length, 1);
    assert.equal(a.inputs[0]!.session, session.info.id);
    assert.match(a.inputs[0]!.prompt, /^after canceled refresh$/);
    b.models = discover;
    await openCommand(ui, '/model', 'Models ·');
  } finally {
    ui.unmount();
    aborted.resolve();
    await coordinator.close();
  }
});

for (const [choice, keys, effort, outcome] of [
  ['Keep current effort', ENTER, undefined, 'without an effort'],
  ['a listed effort', `high${ENTER}`, 'high', 'with that effort'],
] as const)
  test(`/model with ${choice} selects the model ${outcome}`, async () => {
    const { app, calls } = fake({
      models: [
        { agent: 'a', id: 'm', label: 'Model M', efforts: ['low', 'high'] },
      ],
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await openCommand(ui, '/model', 'Model M');
      ui.stdin.write(ENTER);

      await until('the effort picker', () =>
        ui.text().includes('Keep current effort'),
      );

      ui.stdin.write(keys);
      await until('the selection', () => calls.length === 2);

      assert.deepEqual(calls, [
        ['refreshModels'],
        ['selectModel', { agent: 'a', id: 'm', effort }],
      ]);
    } finally {
      ui.unmount();
    }
  });

test('/model then Enter, an effort and Enter in one read select that effort', async () => {
  const { app, calls } = fake({
    models: [
      { agent: 'a', id: 'm', label: 'Model M', efforts: ['low', 'high'] },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Model M');
    ui.stdin.write(`${ENTER}high${ENTER}`);
    await until('the selection', () => calls.length === 2);

    assert.deepEqual(calls, [
      ['refreshModels'],
      ['selectModel', { agent: 'a', id: 'm', effort: 'high' }],
    ]);
  } finally {
    ui.unmount();
  }
});

for (const [choice, keys, outcome] of [
  ['1M', ENTER, 'selects its 1M form'],
  ['Keep', `${DOWN}${ENTER}`, 'keeps the model'],
] as const)
  test(`/model then ${choice} in the context window picker ${outcome}`, async () => {
    const { app, calls, coordinator } = fake({
      models: [
        { agent: 'a', id: 'm', label: 'Model M', efforts: ['low', 'high'] },
      ],
    });

    coordinator.publish({
      usage: { contextWindow: 200000, longContext: 'm[1m]' },
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await openCommand(ui, '/model', 'Model M');
      ui.stdin.write(ENTER);

      await until('the effort picker', () =>
        ui.text().includes('Keep current effort'),
      );

      ui.stdin.write(ENTER);

      await until('the window picker', () =>
        ui.text().includes('Context window for Model M'),
      );

      assert.match(ui.text(), /1M[\s\S]*Keep 200K/);
      ui.stdin.write(keys);

      await until(
        'the picker closed',
        () => !ui.text().includes('Context window for Model M'),
      );

      await settle();

      assert.deepEqual(calls, [
        ['refreshModels'],
        ['selectModel', { agent: 'a', id: 'm', effort: undefined }],
        ...(choice === '1M'
          ? [['selectModel', { agent: 'a', id: 'm[1m]' }]]
          : []),
      ]);
    } finally {
      ui.unmount();
    }
  });

test('Escape while a picked model is still being selected opens no context window picker', async () => {
  const { app, calls, coordinator } = fake({
    models: [{ agent: 'a', id: 'm', label: 'Model M', efforts: [] }],
  });

  const selecting = Promise.withResolvers<void>();

  coordinator.selectModel = async (...args: unknown[]) => {
    calls.push(['selectModel', ...args]);
    await selecting.promise;
  };

  coordinator.publish({
    usage: { contextWindow: 200000, longContext: 'm[1m]' },
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Model M');
    ui.stdin.write(ENTER);

    await until('the selection', () =>
      calls.some(([name]) => name === 'selectModel'),
    );

    ui.stdin.write('\u001b');

    await until(
      'the selection canceled',
      () => !coordinator.snapshot.commandsPending,
    );

    selecting.resolve();
    await settle();
    assert.ok(!ui.text().includes('Context window'), ui.text());
  } finally {
    selecting.resolve();
    ui.unmount();
  }
});

test('a failed 1M choice for a model without efforts stops the rest of the command batch', async () => {
  const { app, calls, coordinator } = fake({
    models: [{ agent: 'a', id: 'm', label: 'Model M', efforts: [] }],
  });

  coordinator.selectModel = async (...args: unknown[]) => {
    calls.push(['selectModel', ...args]);

    if ((args[0] as { id: string }).id === 'm[1m]')
      throw new Error('Usage credits are required for long context requests');
  };

  coordinator.publish({
    usage: { contextWindow: 200000, longContext: 'm[1m]' },
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model /clear', 'Model M');
    ui.stdin.write(ENTER);

    await until('the window picker', () =>
      ui.text().includes('Context window for Model M'),
    );

    ui.stdin.write(ENTER);

    await until('the reported failure', () =>
      calls.some(([name]) => name === 'report'),
    );

    await until('batch released', () => !coordinator.snapshot.commandsPending);

    assert.equal(
      calls.some(([name]) => name === 'clear'),
      false,
    );
  } finally {
    ui.unmount();
  }
});

test('a model picked on another runtime is never offered a context window', async () => {
  const { app, calls, coordinator } = fake({
    models: [{ agent: 'b', id: 'x', label: 'X', efforts: [] }],
  });

  coordinator.publish({
    usage: { contextWindow: 200000, longContext: 'x[1m]' },
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'b · X');
    ui.stdin.write(ENTER);
    await until('the selection', () => calls.length === 2);
    await settle();

    assert.deepEqual(calls, [
      ['refreshModels'],
      ['selectModel', { agent: 'b', id: 'x', effort: undefined }],
    ]);

    assert.ok(!ui.text().includes('Context window'), ui.text());
  } finally {
    ui.unmount();
  }
});

test('a model name carrying a link sequence shows as plain text in the effort picker title', async () => {
  const { app } = fake({
    models: [
      {
        agent: 'a',
        id: forgedLink('x-evil:payload', 'm'),
        label: forgedLink('x-evil:payload', 'Model M'),
        efforts: ['low', 'high'],
      },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Model M');
    ui.stdin.write(ENTER);

    await until('the effort picker', () =>
      ui.text().includes('Reasoning for Model M'),
    );

    assert.ok(
      !ui.frame().includes('\u001b]8;;x-evil'),
      JSON.stringify(ui.frame()),
    );
  } finally {
    ui.unmount();
  }
});

for (const [typed, expected] of [
  ['gpt-5.1', 'gpt-5.1'],
  [' gpt-5.1', 'gpt-5.1'],
  ['gpt-6', 'gpt-6'],
] as const)
  test(`typing "${typed}" on the first model picker frame selects ${expected}`, async () => {
    const { app, calls } = fake({
      models: ['gpt-5.1-codex', 'gpt-5.1'].map((id) => ({
        agent: 'a',
        id,
        label: id === 'gpt-5.1' ? 'Standard' : id,
        efforts: [],
      })),
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await submitCommand(ui, '/model');

      await onChange(
        ui.onFrame,
        () => ui.text().includes('gpt-5.1-codex'),
        'the model picker',
      );

      ui.stdin.write(`${typed}${ENTER}`);
      await ui.rendered('the selection', () => calls.length === 2);

      assert.deepEqual(calls, [
        ['refreshModels'],
        ['selectModel', { agent: 'a', id: expected, effort: undefined }],
      ]);
    } finally {
      ui.unmount();
    }
  });

test('a long picker shows as many choices as its rows hold', async () => {
  const { app } = fake({
    models: Array.from({ length: 40 }, (_, n) => ({
      agent: 'a',
      id: `model-${n + 1}`,
      label: `model-${n + 1}`,
      efforts: [],
    })),
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit: () => {} }),
    100,
    24,
  );

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Models ·');

    const shown = ui
      .text()
      .split('\n')
      .filter((row) => row.trim().startsWith('a · model-'));

    // 24 rows less the phase row, title, filter, hint, the row every view leaves free and the status line's two
    assert.equal(shown.length, 17);
  } finally {
    ui.unmount();
  }
});

test('a picker keeps a choice row at terminal heights from 3 to 12 rows', async () => {
  const { app } = fake({
    models: Array.from({ length: 5 }, (_, n) => ({
      agent: 'a',
      id: `model-${n + 1}`,
      label: `model-${n + 1}`,
      efforts: [],
    })),
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit: () => {} }),
    80,
    12,
  );

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Models ·');

    for (let rows = 12; rows >= 3; rows--) {
      ui.resize(80, rows);

      await until(`a choice at ${rows} rows`, () => {
        const frame = ui.text().split('\n');

        return (
          frame.length === rows &&
          frame.some((row) => row.trim().startsWith('a · model-'))
        );
      });
    }
  } finally {
    ui.unmount();
  }
});

for (const [typed, call] of [
  ['/model m high', ['selectModel', { agent: 'a', id: 'm', effort: 'high' }]],
  ['/model b:m high', ['selectModel', { agent: 'b', id: 'm', effort: 'high' }]],
  ['/new b', ['newConversation', 'b']],
  [
    '/model vendor:model',
    ['selectModel', { agent: 'a', id: 'vendor:model', effort: undefined }],
  ],
  ['/agent b', ['send', '/agent b', { composer: true }]],
] as const)
  test(`${typed} passes its arguments`, async () => {
    const { app, calls } = fake({});
    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await draft(ui, typed);
      ui.stdin.write(ENTER);
      await until('the call', () => calls.length > 0);
      assert.deepEqual(calls, [call]);
    } finally {
      ui.unmount();
    }
  });

test('an empty model ID reports a command error and the composer accepts the next choice', async () => {
  const { app, calls, coordinator } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await submitCommand(ui, '/model b:');

    await until(
      'the invalid model command to finish',
      () =>
        !coordinator.snapshot.commandsPending &&
        calls.some(([kind]) => kind === 'report'),
    );

    assert.deepEqual(
      calls.find(([kind]) => kind === 'report'),
      ['report', 'Error: Choose a model ID.'],
    );

    await submitCommand(ui, '/model b:m high');

    await until('the next model to be selected', () =>
      calls.some(([kind]) => kind === 'selectModel'),
    );

    assert.deepEqual(calls.at(-1), [
      'selectModel',
      { agent: 'b', id: 'm', effort: 'high' },
    ]);
  } finally {
    ui.unmount();
  }
});

test('/model with an ID only another runtime lists selects that runtime', async () => {
  const { app, calls } = fake({
    models: [{ agent: 'b', id: 'x', label: 'X', efforts: [] }],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, '/model x');
    ui.stdin.write(ENTER);
    await until('the call', () => calls.length > 0);

    assert.deepEqual(calls, [
      ['selectModel', { agent: 'b', id: 'x', effort: undefined }],
    ]);
  } finally {
    ui.unmount();
  }
});

for (const effort of ['low', undefined])
  test(`duplicate model IDs select the chosen runtime with ${effort ?? 'omitted'} effort`, async () => {
    const { app, calls } = fake({
      models: [
        { agent: 'a', id: 'shared', label: 'Same', efforts: ['high'] },
        { agent: 'b', id: 'shared', label: 'Same', efforts: ['low'] },
      ],
    });

    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await openCommand(ui, '/model', 'b · Same');
      assert.match(ui.text(), /a · Same/);
      ui.stdin.write(DOWN);
      ui.stdin.write(ENTER);

      await until('destination effort', () =>
        ui.text().includes("Use b's current/default effort"),
      );

      assert.match(ui.text(), /low/);
      assert.doesNotMatch(ui.text(), /high/);
      ui.stdin.write(`${effort ?? ''}${ENTER}`);
      await until('selection', () => calls.length === 2);

      assert.deepEqual(calls, [
        ['refreshModels'],
        ['selectModel', { agent: 'b', id: 'shared', effort }],
      ]);
    } finally {
      ui.unmount();
    }
  });

test('closing the combined picker sends no selection and help advertises no agent command', async () => {
  const { app, calls } = fake({
    models: [{ agent: 'a', id: 'm', label: 'M', efforts: [] }],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    assert.match(ui.text(), /Use \/model/);
    await openCommand(ui, '/model', 'a · M');
    ui.stdin.write('\u001b');
    await until('picker closed', () => !ui.text().includes('Models ·'));
    assert.deepEqual(calls, [['refreshModels']]);
    await openCommand(ui, '/help', 'Keyboard help');
    assert.match(ui.text(), /\/model/);
    assert.doesNotMatch(ui.text(), /\/agent/);
    ui.stdin.write('\u001b');
    await until('help closed', () => !ui.text().includes('Keyboard help'));
    await commands(ui);
    assert.match(ui.text(), /Choose model and reasoning/);
    assert.doesNotMatch(ui.text(), /Switch agent/);
  } finally {
    ui.unmount();
  }
});

test('the composer stays closed while a second switch waits in the command queue and opens after both finish', async () => {
  const { coordinator, app, calls } = fake({});
  const switching = Promise.withResolvers<void>();

  coordinator.newConversation = async (...args: unknown[]) => {
    calls.push(['newConversation', ...args]);

    if (coordinator.snapshot.phase !== 'idle')
      throw new Error('Stop the current operation first');

    coordinator.publish({ phase: 'starting' });
    await switching.promise;
    coordinator.publish({ phase: 'idle' });
  };

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, '/new b');
    ui.stdin.write(ENTER);
    await until('the switch', () => calls.length > 0);
    ui.stdin.write('hello');
    await settle();
    assert.ok(!ui.text().includes('┃ hello'));
    await commands(ui);
    ui.stdin.write(`new${ENTER}`);
    await until('the chat view', () => !ui.text().includes('Commands'));
    assert.deepEqual(calls, [['newConversation', 'b']]);
    assert.equal(coordinator.snapshot.commandsPending, true);
    ui.stdin.write('again');
    await settle();
    assert.ok(!ui.text().includes('┃ again'));

    coordinator.publish({
      conversation: { ...coordinator.snapshot.conversation!, id: 'c2' },
    });

    switching.resolve();

    await until(
      'both switches finish',
      () => !coordinator.snapshot.commandsPending,
    );

    assert.deepEqual(calls, [
      ['newConversation', 'b'],
      ['newConversation', undefined],
    ]);

    await until(
      'the next conversation',
      () => !ui.text().startsWith(' STARTING'),
    );

    await settle();
    ui.stdin.write('there');

    await until('typing in the next conversation', () =>
      ui.text().includes('┃ there'),
    );
  } finally {
    switching.resolve();
    ui.unmount();
  }
});

test('a prompt sent in the same read as a switch stays in the draft of the conversation it was typed in', async () => {
  const { coordinator, app, calls } = fake({});
  const switching = Promise.withResolvers<void>();

  coordinator.newConversation = async (...args: unknown[]) => {
    calls.push(['newConversation', ...args]);
    coordinator.publish({ phase: 'starting' });
    await switching.promise;
  };

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    ui.stdin.write(`/new b${ENTER}hello${ENTER}`);
    await until('the switch', () => calls.length > 0);
    await settle();
    assert.deepEqual(calls, [['newConversation', 'b']]);

    coordinator.publish({
      conversation: { ...coordinator.snapshot.conversation!, id: 'c2' },
      phase: 'idle',
    });

    switching.resolve();
    await until('the next conversation', () => !ui.text().includes('┃ hello'));

    coordinator.publish({
      conversation: { ...coordinator.snapshot.conversation!, id: 'c' },
    });

    await until('the kept draft', () => ui.text().includes('┃ hello'));
  } finally {
    switching.resolve();
    ui.unmount();
  }
});

test('the composer takes typing again once a switch fails', async () => {
  const { coordinator, app, calls } = fake({});

  coordinator.newConversation = async (...args: unknown[]) => {
    calls.push(['newConversation', ...args]);

    throw new Error('Prompts are still queued for this conversation');
  };

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, '/new b');
    ui.stdin.write(ENTER);

    await until('the reported failure', () =>
      calls.some(([name]) => name === 'notice'),
    );

    ui.stdin.write('hello');
    await until('typing', () => ui.text().includes('┃ hello'));
  } finally {
    ui.unmount();
  }
});

for (const [name, keys] of [
  ['Down and Enter', DOWN + ENTER],
  ['a filter and Enter', `sess${ENTER}`],
  ['a filter, Down past it and Enter', `saved${DOWN}${ENTER}`],
] as const)
  test(`${name} in one read pick the selected command`, async () => {
    const { app, calls } = fake({});
    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await composerReady(ui);
      await commands(ui);
      ui.stdin.write(keys);

      await until('the conversations picker', () =>
        ui.text().includes('a · Other'),
      );

      ui.stdin.write(ENTER);
      await until('the selection', () => calls.length > 0);
      assert.deepEqual(calls, [['selectConversation', 'c2']]);
    } finally {
      ui.unmount();
    }
  });

test('a conversation picked in /sessions keeps the composer from typing until it opens', async () => {
  const { coordinator, app, calls } = fake({});
  const switching = Promise.withResolvers<void>();

  coordinator.selectConversation = async (...args: unknown[]) => {
    calls.push(['selectConversation', ...args]);
    coordinator.publish({ phase: 'starting' });
    await switching.promise;
  };

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await commands(ui);
    ui.stdin.write(`sess${ENTER}`);

    await until('the conversations picker', () =>
      ui.text().includes('a · Other'),
    );

    ui.stdin.write(ENTER);
    await until('the switch', () => calls.length > 0);
    ui.stdin.write('hello');
    await settle();
    assert.ok(!ui.text().includes('┃ hello'));

    coordinator.publish({
      conversation: { ...coordinator.snapshot.conversation!, id: 'c2' },
      phase: 'idle',
    });

    await until(
      'the next conversation',
      () => !ui.text().startsWith(' STARTING'),
    );

    await settle();
    ui.stdin.write('there');

    await until('typing in the next conversation', () =>
      ui.text().includes('┃ there'),
    );
  } finally {
    switching.resolve();
    ui.unmount();
  }
});

test('/sessions tells same-titled conversations apart by when they last changed', async () => {
  const { coordinator, app, calls } = fake({});

  coordinator.conversations = async () => [
    {
      id: 'newer',
      title: "what's next?",
      agent: 'codex',
      cwd: '/work',
      modified: new Date(2026, 10, 3, 23, 46).getTime(),
    },
    {
      id: 'older',
      title: "what's next?",
      agent: 'codex',
      cwd: '/work',
      modified: new Date(2026, 0, 2, 8, 0).getTime(),
    },
  ];

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await commands(ui);
    ui.stdin.write(`sess${ENTER}`);

    await until('the conversations picker', () =>
      ui.text().includes("2026-01-02 08:00 · codex · what's next?"),
    );

    assert.ok(ui.text().includes("2026-11-03 23:46 · codex · what's next?"));
    ui.stdin.write(`01-02${ENTER}`);
    await until('the selection', () => calls.length > 0);
    assert.deepEqual(calls, [['selectConversation', 'older']]);
  } finally {
    ui.unmount();
  }
});

test('a filter resets the picker selection within the same read', async () => {
  const { app, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await commands(ui);
    ui.stdin.write(`${DOWN}conv${ENTER}`);

    await until('the new conversation', () =>
      calls.some(([call]) => call === 'newConversation'),
    );
  } finally {
    ui.unmount();
  }
});

test('reopening the picker resets its selection', async () => {
  const { app, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await commands(ui);
    ui.stdin.write(DOWN);
    ui.stdin.write('\u001b');
    await until('the chat view', () => !ui.text().includes('Commands'));
    await commands(ui);
    ui.stdin.write(ENTER);

    await until('the new conversation', () =>
      calls.some(([call]) => call === 'newConversation'),
    );
  } finally {
    ui.unmount();
  }
});

for (const sameRead of [false, true])
  test(
    sameRead
      ? 'reopening commands clears the filter before Enter in the same read'
      : 'reopening commands clears the visible filter and submits the first command',
    async () => {
      const { app, calls } = fake({});
      let exits = 0;

      const ui = show(
        createElement(App, {
          coordinator: app,
          onExit: () => exits++,
        }),
      );

      try {
        await composerReady(ui);
        await commands(ui);
        ui.stdin.write('ex');

        await until(
          'the filtered Exit command',
          () =>
            ui.text().includes('Exit') &&
            !ui.text().includes('New conversation'),
        );

        if (sameRead) ui.stdin.write(`\u0010${ENTER}`);
        else {
          await commands(ui);

          await until('the full command list', () =>
            ui.text().includes('New conversation'),
          );

          assert.match(ui.text(), /Filter, then Enter/);
          ui.stdin.write(ENTER);
        }

        await until(
          'the command dispatch',
          () => exits > 0 || calls.length > 0,
        );

        assert.deepEqual(calls, [['newConversation', undefined]]);
        assert.equal(exits, 0);
      } finally {
        ui.unmount();
      }
    },
  );

test('/jobs lists each job on one row with its CPU, age and command, also after the terminal narrows, and stops the chosen group, reporting a stop that fails', async () => {
  const { app, calls } = fake({});

  const jobs: Pick<JobWatch, 'list' | 'stop'> = {
    list: async () => [
      {
        group: 4242,
        generation: 7,
        command: `node --import tsx test/screen.test.ts ${'x'.repeat(200)}`,
        cpu: 99.6,
        startedAt: Date.now() - 72_000_000,
      },
      {
        group: 4343,
        generation: 9,
        command: 'sleep 600',
        cpu: 0,
        startedAt: Date.now(),
      },
    ],
    stop: async ({ group, generation }) => {
      calls.push(['stop', group, generation]);

      throw new Error(`Job ${group} has not stopped.`);
    },
  };

  const ui = show(
    createElement(App, { coordinator: app, jobs, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    await commands(ui);
    ui.stdin.write(`jobs${ENTER}`);

    // the row is cut to the picker's 98 cells with an ellipsis, and the 61 cells before the command's x's leave room for 36
    await until('the jobs picker', () =>
      ui
        .text()
        .includes(
          `100% CPU · 1200M00S · node --import tsx test/screen.test.ts ${'x'.repeat(36)}…`,
        ),
    );

    ui.resize(40);

    // narrowing the terminal cuts it again, to the 38 cells left
    await until('the narrowed picker', () =>
      ui
        .text()
        .includes(
          'choose one to stop\n  100% CPU · 1200M00S · node --import …',
        ),
    );

    ui.stdin.write(DOWN);
    ui.stdin.write(ENTER);
    await until('the report', () => calls.length > 1);

    assert.deepEqual(calls, [
      ['stop', 4343, 9],
      ['report', 'Error: Job 4343 has not stopped.'],
      ['notice', 'Commands canceled. Retry explicitly: /jobs', { save: false }],
    ]);

    await until(
      'the chat view',
      () => !ui.text().includes('choose one to stop'),
    );
  } finally {
    ui.unmount();
  }
});

test('/jobs without jobs or with none listed says none are running', async () => {
  for (const jobs of [
    undefined,
    { list: async () => [], stop: async () => {} },
  ]) {
    const { app } = fake({});

    const ui = show(
      createElement(App, { coordinator: app, jobs, onExit: () => {} }),
    );

    try {
      await composerReady(ui);
      await commands(ui);
      ui.stdin.write(`jobs${ENTER}`);

      await until('the jobs page', () =>
        ui.text().includes('No jobs are running.'),
      );

      assert.doesNotMatch(ui.text(), /Filter, then Enter|ENTER SELECT/);
    } finally {
      ui.unmount();
    }
  }
});

test('/jobs reports a list that fails', async () => {
  const { app, calls } = fake({});

  const jobs = {
    list: () => Promise.reject(new Error('ps failed')),
    stop: async () => {},
  };

  const ui = show(
    createElement(App, { coordinator: app, jobs, onExit: () => {} }),
  );

  try {
    await composerReady(ui);
    await commands(ui);
    ui.stdin.write(`jobs${ENTER}`);
    await until('the report', () => calls.length > 0);

    assert.deepEqual(calls, [
      ['report', 'Error: ps failed'],
      ['notice', 'Commands canceled. Retry explicitly: /jobs', { save: false }],
    ]);
  } finally {
    ui.unmount();
  }
});

test('/compact dispatches locally and discards surrounding prose without sending a prompt', async () => {
  const { app, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, '/compact');
    ui.stdin.write(ENTER);
    await until('local compaction', () => calls.length === 1);
    assert.deepEqual(calls, [['compact']]);
    await draft(ui, '/compact instructions');
    ui.stdin.write(ENTER);
    await until('local compaction', () => calls.length === 2);
    assert.deepEqual(calls[1], ['compact']);
  } finally {
    ui.unmount();
  }
});

test('/compact discards multiline prose without sending a prompt', async () => {
  const { app, calls } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    ui.stdin.write('/compact first');
    ui.stdin.write(SHIFT_ENTER);
    await draft(ui, 'second');
    ui.stdin.write(ENTER);
    await until('local compaction', () => calls.length > 0);
    assert.deepEqual(calls, [['compact']]);
  } finally {
    ui.unmount();
  }
});

test('/model starts on and marks the live model, and Keep names its effort', async () => {
  const { app } = fake({
    native: {
      id: 'session',
      agent: 'a',
      model: 'n',
      effort: 'high',
      permissionMode: 'on-request',
      hasHistory: false,
    },
    models: [
      { agent: 'a', id: 'm', label: 'Model M', efforts: ['low', 'high'] },
      { agent: 'a', id: 'n', label: 'Model N', efforts: ['low', 'high'] },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Model N');
    await until('the marked model', () => /Model N · current/.test(ui.text()));
    ui.stdin.write(ENTER);

    await until('the effort picker', () =>
      ui.text().includes('Reasoning for Model N'),
    );

    assert.match(ui.text(), /Keep current effort \(high\)/);
  } finally {
    ui.unmount();
  }
});

test('a picker with no drawn choice row takes only a typed command', async () => {
  const { app, calls } = fake({});

  const ui = show(
    createElement(App, { coordinator: app, onExit: () => {} }),
    80,
    1,
  );

  try {
    // one row draws no composer to wait for, so give the mount's input listeners their turn to attach
    await settle();
    ui.stdin.write(CTRL_P);
    await settle();
    ui.stdin.write(ENTER);
    await settle();
    assert.ok(!calls.some(([call]) => call === 'newConversation'));
    ui.stdin.write(`new${ENTER}`);

    await until('the typed command', () =>
      calls.some(([call]) => call === 'newConversation'),
    );
  } finally {
    ui.unmount();
  }
});

test('Down after a cleared filter in the same read moves through the unfiltered choices', async () => {
  const { app, calls } = fake({
    models: [
      { agent: 'a', id: 'm', label: 'Model M', efforts: [] },
      { agent: 'a', id: 'n', label: 'Model N', efforts: [] },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/model', 'Model M');
    ui.stdin.write('zzz');
    await until('the empty filter', () => !ui.text().includes('Model M'));
    ui.stdin.write(`\u0015${DOWN}${ENTER}`);

    await until('the selection', () =>
      calls.some(([call]) => call === 'selectModel'),
    );

    assert.deepEqual(calls.at(-1), [
      'selectModel',
      { agent: 'a', id: 'n', effort: undefined },
    ]);
  } finally {
    ui.unmount();
  }
});

test('the command picker names each command and says when a filter matches none', async () => {
  const { app } = fake({});
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await commands(ui);
    assert.match(ui.text(), /\/new +New conversation/);
    assert.match(ui.text(), /\/exit, \/quit +Exit/);
    ui.stdin.write('zzz');
    await until('the empty result', () => ui.text().includes('No matches'));
  } finally {
    ui.unmount();
  }
});

test('a canceled /delegation read leaves the next picker open', async () => {
  const { app, coordinator } = fake({});
  const connection = Promise.withResolvers<{ opencode: boolean }>();

  const ui = show(
    createElement(App, {
      coordinator: app,
      checkConnection: () => connection.promise,
      onExit() {},
    }),
  );

  try {
    await submitCommand(ui, '/delegation');
    assert.ok(coordinator.snapshot.commandsPending);
    ui.stdin.write('\u001b[27u');
    assert.equal(coordinator.snapshot.commandsPending, false);
    await commands(ui);
    connection.resolve({ opencode: false });
    await settle();
    assert.match(ui.text(), /\/new +New conversation/);
  } finally {
    connection.resolve({ opencode: false });
    ui.unmount();
  }
});

test('a note history that finishes after Escape opens no picker', async () => {
  const { app } = fake({});

  const history =
    Promise.withResolvers<{ revision: string; subject: string }[]>();

  let requested = false;

  Object.assign(app, {
    memoryView: async () => ({ revision: 'r', scope: [], root: '/m' }),
  });

  Object.assign(app.memory, {
    catalog: async () => [{ path: 'global/note.md' }],
    read: async () => 'note body',
    history: () => {
      requested = true;

      return history.promise;
    },
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await openCommand(ui, '/memory', 'global/note.md');
    ui.stdin.write(`note${ENTER}`);
    await until('the note page', () => ui.text().includes('e EDIT'));
    ui.stdin.write('h');
    await until('the history request', () => requested);
    ui.stdin.write('\u001b');
    await until('the chat', () => !ui.text().includes('e EDIT'));
    history.resolve([{ revision: 'past1234', subject: 'old entry' }]);
    await settle();
    assert.doesNotMatch(ui.text(), /Restore a memory version/);
  } finally {
    ui.unmount();
  }
});

test('a typed cross-runtime model choice reaches the coordinator during a file review', async () => {
  const { app, calls, coordinator } = fake({});
  const finished = Promise.withResolvers<boolean>();

  Object.assign(coordinator, {
    review(argument: string) {
      coordinator.publish({ phase: 'running', activityStartedAt: Date.now() });
      calls.push(['review', argument]);

      return finished.promise;
    },
  });

  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await submitCommand(ui, '/review main.ts');

    await until('review to start', () =>
      calls.some(([kind]) => kind === 'review'),
    );

    await submitCommand(ui, '/model b:b-model high');
    await until('model selected during review', () => calls.length > 1);

    assert.deepEqual(calls, [
      ['review', 'main.ts'],
      ['selectModel', { agent: 'b', id: 'b-model', effort: 'high' }],
    ]);

    assert.ok(coordinator.snapshot.commandsPending);
  } finally {
    finished.resolve(true);
    ui.unmount();
  }
});

test('Escape releases review and navigation holds before a pending model refresh finishes', async () => {
  const { app, calls, coordinator } = fake({});
  const review = Promise.withResolvers<boolean>();
  const refresh = Promise.withResolvers<boolean>();
  const begun = Promise.withResolvers<void>();

  Object.assign(coordinator, {
    review() {
      coordinator.publish({ phase: 'running' });

      return review.promise;
    },
    refreshModels() {
      begun.resolve();

      return refresh.promise;
    },
  });

  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await submitCommand(ui, '/review main.ts');

    await until(
      'review running',
      () => coordinator.snapshot.phase === 'running',
    );

    await submitCommand(ui, '/model');
    await within(begun.promise, 3000, 'model refresh');
    ui.stdin.write('\u001b');

    await until(
      'both delivery holds released',
      () => !coordinator.snapshot.commandsPending,
    );

    assert.ok(calls.some(([kind]) => kind === 'interrupt'));
    refresh.resolve(true);
    await settle();
    assert.doesNotMatch(ui.text(), /Models ·/);
  } finally {
    refresh.resolve(false);
    review.resolve(false);
    ui.unmount();
  }
});

test('/jobs can stop a worker before the current model command finishes', async () => {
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
    await submitCommand(ui, '/model b:b-model');
    await within(entered.promise, 3000, 'active model command');
    ui.stdin.write(`${CTRL_P}jobs${ENTER}`);
    await until('live job', () => ui.text().includes('private-review'));
    ui.stdin.write(ENTER);
    await until('job stopped during model command', () => stopped.length > 0);
    assert.deepEqual(stopped, [12]);
    assert.ok(coordinator.snapshot.commandsPending);
  } finally {
    finished.resolve();
    ui.unmount();
  }
});

const familiarApproval = { ...approval, id: 'familiar/run/r1' };

test.each([
  ['a coordinator', approval],
  ['a familiar', familiarApproval],
])(
  'opening Models from %s approval preserves the unanswered request',
  async (_, request) => {
    const { app, calls } = fake({ requests: [request] });
    const ui = show(createElement(App, { coordinator: app, onExit() {} }));

    try {
      await until('approval', () => ui.text().includes('Decline'));
      await commands(ui);
      ui.stdin.write(`model${ENTER}`);
      await until('Models picker', () => ui.text().includes('Models ·'));
      ui.stdin.write('\u001b');
      await until('approval restored', () => ui.text().includes('Decline'));
      assert.ok(!calls.some(([name]) => name === 'respond'));
    } finally {
      ui.unmount();
    }
  },
);

test('recovery owns clipboard selection while an MCP request is pending', async () => {
  const request = {
    id: 'mcp',
    kind: 'elicitation' as const,
    title: 'MCP input',
    detail: 'MCP payload value',
    schema: { type: 'object', properties: { value: { type: 'string' } } },
    survivesTurn: true,
  };

  const { app, calls, coordinator } = fake({ requests: [request] });
  const { ui, copied } = mounted(app);

  const copy = async (text: string) => {
    await until(`${text} to appear`, () => ui.text().includes(text));
    const lines = ui.text().split('\n');
    const row = lines.findIndex((line) => line.includes(text));
    assert.ok(row >= 0);
    const column = lines[row]!.indexOf(text);
    const count = copied.length;
    drag(ui, [column, row], [column + text.length - 1, row]);
    ui.stdin.write(CMD_C);
    await until('clipboard copy', () => copied.length > count);
  };

  try {
    await until('pending MCP request', () =>
      ui.text().includes(request.detail),
    );

    coordinator.publish({
      phase: 'recovery',
      recovery: {
        kind: 'pending',
        identity: 'shown',
        root: '/work',
        paths: [],
        diff: '+memory recovery line',
      },
    });

    await copy('+memory recovery line');
    assert.ok(!ui.text().includes(request.detail));
    coordinator.publish({ phase: 'idle', recovery: undefined });
    await copy(request.detail);
    assert.deepEqual(copied, ['+memory recovery line', 'MCP payload value']);
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});
