import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { test, vi } from 'vitest';
import { ClaudeCommands } from '../../../src/agents/claude/commands.js';
import type { AgentEvent } from '../../../src/agents/types.js';
import { fixture, frameWriter } from '../../fixtures/claude-adapter.js';
import { background, result, state } from '../../fixtures/claude-background.js';
import { within } from '../../fixtures/within.js';

function shellCommands() {
  const stopTask = vi
    .fn<(id: string) => Promise<void>>()
    .mockResolvedValue(undefined);

  const events: AgentEvent[] = [];

  const commands = new ClaudeCommands(
    {
      getTaskOutput: async () => ({ output: '' }),
      backgroundTasks: async () => true,
      stopTask,
    },
    undefined,
    () => 'session',
    () => false,
    (event) => events.push(event),
  );

  const receive = (fields: object) =>
    commands.receive({
      type: 'system',
      session_id: 'session',
      ...fields,
    } as SDKMessage);

  return { commands, events, receive, stopTask };
}

test('a switch keeps a listed brew open for a native failure buffered behind shutdown', async () => {
  const { commands, receive, events, stopTask } = shellCommands();

  receive({
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'review',
        run_id: '2',
        task_type: 'local_bash',
        description: 'build',
      },
    ],
  });

  const command = events.find((e) => e.type === 'command')!.command;
  assert.equal(commands.blocksSwitch, false);

  commands.switching = (id, startedAt) =>
    id === command.id && startedAt === command.startedAt;

  await commands.close();
  assert.deepEqual(stopTask.mock.calls, [['review']]);

  receive({
    subtype: 'task_updated',
    task_id: 'review',
    run_id: '2',
    patch: { status: 'failed', error: 'build failed' },
  });

  assert.deepEqual(
    events
      .filter((e) => e.type === 'command')
      .map((e) => [e.command.status, e.command.error]),
    [
      ['running', undefined],
      ['failed', 'build failed'],
    ],
  );
});

test('a switch stops a brew first listed while the earlier stop requests are pending', async () => {
  const { commands, receive, stopTask } = shellCommands();

  const listed = (...ids: string[]) =>
    receive({
      subtype: 'background_tasks_changed',
      tasks: ids.map((id) => ({
        task_id: id,
        run_id: '2',
        task_type: 'local_bash',
        description: id,
      })),
    });

  listed('build');
  commands.switching = () => true;

  stopTask.mockImplementationOnce(async () => {
    listed('build', 'watch');
  });

  await commands.close();
  assert.deepEqual(stopTask.mock.calls, [['build'], ['watch']]);
});

test('a stop refused after the switching brew ended keeps the switch going', async () => {
  const { commands, receive, stopTask } = shellCommands();

  receive({
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'build',
        run_id: '2',
        task_type: 'local_bash',
        description: 'build',
      },
    ],
  });

  const tracked = new Set(['build']);
  commands.switching = (id) => tracked.has(id);

  stopTask.mockImplementationOnce(async () => {
    tracked.delete('build');

    throw new Error('task already finished');
  });

  await commands.close();
});

test('a query the interrupt already closed gets no stop requests', async () => {
  const { commands, receive, stopTask } = shellCommands();

  receive({
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'build',
        run_id: '2',
        task_type: 'local_bash',
        description: 'build',
      },
    ],
  });

  commands.switching = () => true;
  stopTask.mockRejectedValue(new Error('query closed'));
  await commands.close(false);
  assert.equal(stopTask.mock.calls.length, 0);
});

for (const order of ['before', 'after', 'missing after']) {
  test(`brew exit notification ${order} list removal`, () => {
    const { commands, receive, events } = shellCommands();
    const task = { task_id: 'shell', run_id: '2' };

    const exit = () =>
      receive({ ...task, subtype: 'task_notification', status: 'completed' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      receive({
        subtype: 'background_tasks_changed',
        tasks: [{ ...task, task_type: 'local_bash', description: 'build' }],
      });

      if (order === 'before') exit();

      receive({ subtype: 'background_tasks_changed', tasks: [] });

      if (order === 'after') exit();

      vi.advanceTimersByTime(10_000);

      const brews = events.flatMap((event) =>
        event.type === 'command' ? [event.command] : [],
      );

      assert.deepEqual(
        brews.map((command) =>
          command.awaitingExit ? 'waiting' : command.status,
        ),
        order === 'before'
          ? ['running', 'completed']
          : [
              'running',
              'waiting',
              order === 'missing after' ? 'failed' : 'completed',
            ],
      );

      if (order === 'missing after')
        assert.match(brews.at(-1)!.error!, /without reporting its exit/);

      assert.equal(commands.backgroundRunning(), false);
    } finally {
      vi.useRealTimers();
    }
  });
}

for (const [later, title] of [
  ['empty', 'a second omission keeps the original deadline'],
  ['listing', 'a listing before the deadline cancels it'],
] as const)
  test(`a started brew missing from Claude's list: ${title}`, () => {
    const { commands, receive, events } = shellCommands();
    const task = { task_id: 'shell', run_id: '2' };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      receive({
        ...task,
        subtype: 'task_started',
        task_type: 'local_bash',
        description: 'build',
        is_backgrounded: true,
      });

      receive({ subtype: 'background_tasks_changed', tasks: [] });
      vi.advanceTimersByTime(5_000);
      // a never-listed command stays running for every gate until its omission deadline
      assert.equal(commands.backgroundRunning(), true);

      receive({
        subtype: 'background_tasks_changed',
        tasks:
          later === 'empty'
            ? []
            : [{ ...task, task_type: 'local_bash', description: 'build' }],
      });

      vi.advanceTimersByTime(4_999);
      assert.equal(commands.backgroundRunning(false), true);
      // a listing must cancel the deadline rather than restart it
      vi.advanceTimersByTime(later === 'empty' ? 1 : 10_000);
      assert.equal(commands.backgroundRunning(false), later !== 'empty');

      assert.deepEqual(
        events.flatMap((event) =>
          event.type === 'command'
            ? [event.command.awaitingExit ? 'waiting' : event.command.status]
            : [],
        ),
        { empty: ['running', 'failed'], listing: ['running'] }[later],
      );
    } finally {
      vi.useRealTimers();
    }
  });

for (const blank of [false, true])
  test(`a started brew missing from Claude's list ${blank ? 'shows the generic failure, not a blank detail, at the deadline' : 'keeps the failure summary Claude reports before the deadline'}`, () => {
    const { receive, events } = shellCommands();
    const task = { task_id: 'shell', run_id: '2' };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      receive({
        ...task,
        subtype: 'task_started',
        task_type: 'local_bash',
        description: 'build',
        is_backgrounded: true,
      });

      receive({ subtype: 'background_tasks_changed', tasks: [] });

      if (blank) {
        vi.advanceTimersByTime(5_000);

        receive({
          ...task,
          subtype: 'task_updated',
          patch: { status: 'failed', error: '  ' },
        });

        // a blank detail waits for the summary like a missing one, until the omission's original deadline
        vi.advanceTimersByTime(4_999);

        assert.ok(
          !events.some(
            (event) =>
              event.type === 'command' && event.command.status === 'failed',
          ),
        );

        vi.advanceTimersByTime(1);
      } else
        receive({
          ...task,
          subtype: 'task_notification',
          status: 'failed',
          summary: 'Build failed (exit code 2)',
        });

      const end = events.at(-1);
      assert.ok(end?.type === 'command');
      assert.equal(end.command.status, 'failed');

      assert.equal(
        end.command.error,
        blank
          ? 'Claude reported that the command failed.'
          : 'Build failed (exit code 2)',
      );
    } finally {
      vi.useRealTimers();
    }
  });

test("a stale run's listing doesn't hide the current run's drop from Claude's list", () => {
  const { receive, events } = shellCommands();

  const listing = (run_id: string) => ({
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'shell',
        run_id,
        task_type: 'local_bash',
        description: 'build',
      },
    ],
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    receive(listing('2'));
    receive(listing('1'));

    assert.partialDeepStrictEqual(events.at(-1), {
      type: 'command',
      command: { status: 'running', awaitingExit: true },
    });
  } finally {
    vi.useRealTimers();
  }
});

for (const order of ['before', 'after'])
  test(`a brew's failure summary shows when its notification comes ${order} list removal`, () => {
    const { receive, events } = shellCommands();
    const task = { task_id: 'shell', run_id: '2' };
    const summary = 'Build failed (exit code 2)';

    const exit = () =>
      receive({
        ...task,
        subtype: 'task_notification',
        status: 'failed',
        summary,
      });

    receive({
      subtype: 'background_tasks_changed',
      tasks: [{ ...task, task_type: 'local_bash', description: 'build' }],
    });

    if (order === 'before') exit();

    receive({ subtype: 'background_tasks_changed', tasks: [] });

    if (order === 'after') exit();

    assert.partialDeepStrictEqual(events.at(-1), {
      type: 'command',
      command: { status: 'failed', error: summary },
    });
  });

for (const order of ['after', 'before'])
  for (const summary of ['Build failed (exit code 2)', undefined])
    test(`a brew's failed update ${order} list removal waits for ${summary ? 'the failure summary' : 'the exit deadline'}`, () => {
      const { commands, receive, events } = shellCommands();
      const task = { task_id: 'shell', run_id: '2' };

      const listing = [
        { ...task, task_type: 'local_bash', description: 'build' },
      ];

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      try {
        receive({ subtype: 'background_tasks_changed', tasks: listing });

        if (order === 'after')
          receive({ subtype: 'background_tasks_changed', tasks: [] });

        receive({
          ...task,
          subtype: 'task_updated',
          patch: { status: 'failed' },
        });

        if (order === 'before') {
          // a listing after the failure neither clears nor restarts its wait
          vi.advanceTimersByTime(5_000);
          receive({ subtype: 'background_tasks_changed', tasks: listing });
          receive({ subtype: 'background_tasks_changed', tasks: [] });
        }

        assert.equal(commands.backgroundRunning(false), true);

        if (summary)
          receive({
            ...task,
            subtype: 'task_notification',
            status: 'failed',
            summary,
          });

        vi.advanceTimersByTime(order === 'before' ? 5_000 : 10_000);

        assert.deepEqual(
          events.map((event) =>
            event.type !== 'command'
              ? event.type
              : event.command.failure
                ? 'failing'
                : event.command.awaitingExit
                  ? 'waiting'
                  : event.command.status,
          ),
          order === 'after'
            ? ['running', 'waiting', 'failing', 'failed']
            : ['running', 'failing', 'failed'],
        );

        assert.partialDeepStrictEqual(events.at(-1), {
          type: 'command',
          command: {
            status: 'failed',
            error: summary ?? 'Claude reported that the command failed.',
          },
        });
      } finally {
        vi.useRealTimers();
      }
    });

test('a shell moved to the background becomes a brew timed from its task start', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { events, receive } = shellCommands();
  vi.setSystemTime(10_000);

  receive({
    subtype: 'task_started',
    task_id: 'shell',
    task_type: 'local_bash',
    description: 'Run tests',
    is_backgrounded: false,
  });

  vi.setSystemTime(20_000);

  receive({
    subtype: 'task_updated',
    task_id: 'shell',
    patch: { is_backgrounded: true },
  });

  assert.deepEqual(
    events.flatMap((event) =>
      event.type === 'command' ? [event.command] : [],
    ),
    [
      {
        id: 'shell',
        description: 'Run tests',
        status: 'running',
        startedAt: 10_000,
      },
    ],
  );
});

test('native familiar model-only frames preserve task state', async () => {
  const events: AgentEvent[] = [];
  const f = await fixture((event) => events.push(event), 'background');

  const emit = frameWriter(
    f.cwd,
    (name) =>
      events.some(
        (event) =>
          event.type === 'skills' &&
          event.skills.some((skill) => skill.name === name),
      ),
    f.child,
  );

  const current = () =>
    events
      .flatMap((event) =>
        event.type === 'subagent' && event.subagent.id === 'reader'
          ? [event.subagent]
          : [],
      )
      .at(-1)!;

  let sequence = 0;

  const assistant = (model: string, content: object[], agent = 'reader') => ({
    type: 'assistant',
    parent_tool_use_id: 'spawn-tool',
    agent_id: agent,
    message: {
      id: `message-${++sequence}`,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

  const thinking = [
    { type: 'thinking', thinking: 'Inspecting', signature: 'signature' },
  ];

  try {
    await emit({
      type: 'system',
      subtype: 'init',
      model: 'parent-model',
      permissionMode: 'default',
      skills: [],
    });

    await emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'reader',
      run_id: 'one',
      task_type: 'local_agent',
      description: 'Inspect source',
    });

    assert.equal(current().runtime, 'claude');
    assert.equal(current().model, undefined);
    await emit(assistant('child-observed', thinking));
    assert.equal(current().model, 'child-observed');

    await emit(
      assistant('child-observed', [
        {
          type: 'tool_use',
          id: 'read-1',
          name: 'Read',
          input: { file_path: join(f.cwd, 'source.ts') },
        },
      ]),
      assistant('child-observed', [{ type: 'text', text: 'Read complete.' }]),
      assistant('changed-model', thinking),
      assistant('<synthetic>', thinking),
      assistant('unlisted-model', thinking, 'unlisted'),
    );

    assert.equal(current().model, 'changed-model');
    assert.equal(current().tools, 1);
    assert.equal(current().activity, 'Read  ./source.ts');
    assert.equal(current().report, 'Read complete.');

    await emit(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'reader',
        run_id: 'one',
        status: 'completed',
      },
      assistant('late-model', thinking),
    );

    assert.equal(current().model, 'late-model');
    assert.equal(current().status, 'completed');
    assert.equal(current().report, 'Read complete.');
    assert.equal(f.session.info.model, 'parent-model');

    await emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'reader',
      run_id: 'two',
      task_type: 'local_agent',
      description: 'Inspect source again',
    });

    assert.equal(current().model, undefined);
    await emit(assistant('resumed-model', thinking));
    assert.equal(current().model, 'resumed-model');
    assert.equal(current().tools, 0);
    assert.equal(current().report, undefined);
  } finally {
    await f.session.close();
  }
});

test("a Claude familiar's tool calls give its latest activity, with a path under the session's directory shown relative and a spell under Witch's name, and its count, its last message's text is its report, and an unlisted agent's frames are ignored", async () => {
  const events: AgentEvent[] = [];
  const { session, cwd } = await fixture((event) => events.push(event));

  try {
    // without it Claude Code sends a familiar's tool calls but not its text
    assert.equal(
      JSON.parse(await readFile(join(cwd, 'initialize.json'), 'utf8'))
        .forwardSubagentText,
      true,
    );

    assert.equal((await session.send('familiar-work')).status, 'completed');

    const reader = {
      id: 'reader',
      parent: undefined,
      name: 'Read tests',
      kind: '',
      runtime: 'claude',
      status: 'running',
      run: undefined,
    };

    const observed = { ...reader, model: 'claude-a' };

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'subagent' ? [event.subagent] : [],
      ),
      [
        reader,
        {
          ...observed,
          activity: undefined,
          tools: 0,
          report: 'Reading the tests.',
        },
        {
          ...observed,
          activity: 'Read  ./a.test.ts',
          tools: 1,
          report: 'Reading the tests.',
        },
        {
          ...observed,
          activity: 'Bash  Run tests  $ pnpm test',
          tools: 2,
          report: 'Reading the tests.',
        },
        {
          ...observed,
          activity: 'Spell  tdd',
          spells: [{ id: 'r-3', name: 'tdd' }],
          tools: 3,
          report: 'Reading the tests.',
        },
        // a later message's text replaces the report
        {
          ...observed,
          activity: 'Spell  tdd',
          spells: [{ id: 'r-3', name: 'tdd' }],
          tools: 3,
          report: 'All tests pass.',
        },
        // the report's second block arrives as its own frame of the same message
        {
          ...observed,
          activity: 'Spell  tdd',
          spells: [{ id: 'r-3', name: 'tdd' }],
          tools: 3,
          report: 'All tests pass.\nSee a.test.ts.',
        },
        {
          ...observed,
          activity: 'Spell  tdd',
          spells: [{ id: 'r-3', name: 'tdd' }],
          tools: 3,
          report: 'All tests pass.\nSee a.test.ts.',
          status: 'completed',
        },
      ],
    );
  } finally {
    await session.close();
  }
});

test("Claude's subagent tasks report their parent, run and how they finished, its shell and ambient tasks are not subagents, and an earlier run's late start and notification are ignored", async () => {
  const events: AgentEvent[] = [];
  const { session } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('familiars')).status, 'completed');

    const resumed = {
      id: 'resumed',
      parent: undefined,
      name: 'Fix lint',
      kind: '',
      runtime: 'claude',
      status: 'running',
      run: '2',
    };

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'subagent' ? [event.subagent] : [],
      ),
      [
        {
          id: 'outer',
          parent: undefined,
          name: 'Map the code',
          kind: 'Explore',
          runtime: 'claude',
          status: 'running',
          run: undefined,
        },
        {
          id: 'inner',
          parent: 'outer',
          name: 'Read tests',
          kind: '',
          runtime: 'claude',
          status: 'running',
          run: undefined,
        },
        // one per run
        { ...resumed, run: '1' },
        resumed,
        { ...resumed, status: 'completed' },
        {
          id: 'inner',
          parent: 'outer',
          name: 'Read tests',
          kind: '',
          runtime: 'claude',
          status: 'completed',
          run: undefined,
        },
        {
          id: 'outer',
          parent: undefined,
          name: 'Map the code',
          kind: 'Explore',
          runtime: 'claude',
          status: 'failed',
          run: undefined,
        },
      ],
    );
  } finally {
    await session.close();
  }
});

test("Claude's listed background shells, whether started there or moved there, stay commands until their notification, a failed update first starting the wait for its summary, and neither foreground shells nor agents are", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const startedAt = Date.now();
  const events: AgentEvent[] = [];
  const { session } = await fixture((event) => events.push(event));

  try {
    assert.equal((await session.send('brews')).status, 'completed');

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'command' ? [event.command] : [],
      ),
      [
        {
          id: 'serve',
          description: 'Start the server',
          status: 'running',
          startedAt,
        },
        { id: 'moved', description: 'Run tests', status: 'running', startedAt },
        // the failed update leaves the brew waiting for the summary its notification carries
        {
          id: 'serve',
          description: 'Start the server',
          status: 'running',
          startedAt,
          awaitingExit: true,
          failure: 'Claude reported that the command failed.',
        },
        {
          id: 'serve',
          description: 'Start the server',
          status: 'failed',
          startedAt,
          error:
            'Background command "Start the server" failed with exit code 1',
        },
        { id: 'moved', description: 'Run tests', status: 'stopped', startedAt },
      ],
    );

    const outer = {
      id: 'outer',
      parent: undefined,
      name: 'Map the code',
      kind: '',
      runtime: 'claude',
      run: undefined,
    };

    // the live set's agent entries don't start a familiar, and one it drops after its notification has already ended
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'subagent' ? [event.subagent] : [],
      ),
      [
        { ...outer, status: 'running' },
        { ...outer, status: 'completed' },
      ],
    );
  } finally {
    await session.close();
  }
});

test('a background command from a run Claude Code starts on its own is a brew until its notification', async () => {
  const f = await background();

  const brews = () =>
    f.events.flatMap((e) =>
      e.type === 'command'
        ? [e.command.awaitingExit ? 'waiting' : e.command.status]
        : [],
    );

  const task = { type: 'system', task_id: 'bench', run_id: '1' } as const;

  try {
    await f.emit(result('First answer.'), state('idle'));
    await within(f.turn, 2000, 'first turn');

    await f.emit(
      state('running'),
      {
        ...task,
        subtype: 'task_started',
        task_type: 'local_bash',
        is_backgrounded: true,
        tool_use_id: 'bench-tool',
        description: 'Run the benchmark',
      },
      result('Started.'),
      state('idle'),
    );

    const list = { type: 'system', subtype: 'background_tasks_changed' };

    await f.emit(
      state('running'),
      {
        ...list,
        tasks: [
          {
            task_id: task.task_id,
            run_id: task.run_id,
            task_type: 'local_bash',
            description: 'Run the benchmark',
          },
        ],
      },
      { ...list, tasks: [] },
      result('Finished.'),
      state('idle'),
    );

    assert.deepEqual(
      f.events.flatMap((e) =>
        e.type === 'running' && e.run ? [[e.run, e.background]] : [],
      ),
      [
        ['completed', true],
        ['completed', undefined],
      ],
    );

    assert.deepEqual(brews(), ['running', 'waiting']);

    await f.emit({
      ...task,
      subtype: 'task_notification',
      status: 'completed',
      output_file: '',
      summary: 'Complete',
    });

    assert.deepEqual(brews(), ['running', 'waiting', 'completed']);
  } finally {
    await f.session.close();
  }
});
