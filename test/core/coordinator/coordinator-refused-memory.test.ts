import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Coordinator } from '../../../src/core/coordinator.js';
import type { Memory } from '../../../src/memory/memory.js';
import { StateStore } from '../../../src/persistence/store.js';
import { FixtureAgent } from '../../fixtures/agent.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import {
  lifecycle,
  result,
  runInit,
  state,
} from '../../fixtures/claude-background.js';
import { readRecord, savedModelNotices } from '../../fixtures/coordinator.js';
import {
  exhaustion,
  continuation,
  models,
  reading,
} from '../../fixtures/coordinator-exhaustion.js';
import { harness } from '../../fixtures/review-harness.js';
import { coordinationFixture } from '../../fixtures/coordination.js';
import { git, passThrough } from '../../fixtures/git.js';
import { seededMemory } from '../../fixtures/seeded-memory.js';
import { until, within } from '../../fixtures/within.js';

async function recordedRefusal() {
  const { adapter, cwd, children } = await launcher('hold-initial');
  const model = 'claude-opus-5-5';
  const barriers = new Set<string>();
  const connect = adapter.connect.bind(adapter);

  vi.spyOn(adapter, 'connect').mockImplementation((options) =>
    connect({
      ...options,
      onEvent(event) {
        options.onEvent(event);

        if (event.type === 'skills')
          for (const { name } of event.skills) barriers.add(name);
      },
    }),
  );

  vi.spyOn(adapter, 'latest').mockResolvedValue({ opus: model });
  vi.spyOn(adapter, 'accountUsage').mockImplementation(reading(10));
  const codex = new FixtureAgent('codex');
  codex.catalog.splice(0, Infinity, ...models(['gpt-6-astra']));
  codex.accountRead = reading(40);
  const store = await StateStore.open(join(cwd, 'state'));
  const memory = await seededMemory(join(store.root, 'memory.git'));

  const agents = [adapter, codex].map((agent) => ({
    adapter: agent,
    executable: agent.id,
  }));

  const coordinator = new Coordinator(store, memory, agents);
  const project = (await memory.scopePaths(cwd)).project;

  const input = async (index: number) => {
    let message: SDKUserMessage | undefined;

    await until('written Claude input', async () => {
      const inputs = (await jsonLines(
        join(cwd, 'inputs.jsonl'),
      )) as SDKUserMessage[];

      // the frames below script the prompts, not the context messages sent ahead of them
      message = inputs.filter(({ shouldQuery }) => shouldQuery !== false)[
        index
      ];

      return !!message?.uuid;
    });

    return message!;
  };

  const init = async (
    input: SDKUserMessage,
    uuids?: string[],
    run?: number,
  ) => {
    assert.ok(input.session_id);

    return { ...(await runInit(input.session_id, uuids, run)), model };
  };

  /** the frames that settle the context message sent ahead of `typed`, as a native run answers it first. */
  const ahead = async (typed: SDKUserMessage) => {
    const inputs = (await jsonLines(
      join(cwd, 'inputs.jsonl'),
    )) as SDKUserMessage[];

    const context =
      inputs[inputs.findIndex(({ uuid }) => uuid === typed.uuid) - 1];

    assert.equal(context?.shouldQuery, false);
    const uuid = context!.uuid!;

    return [
      ...began(uuid),
      await init(context!, [uuid]),
      result('', [uuid]),
      lifecycle(uuid, 'completed'),
    ];
  };

  return {
    coordinator,
    codex,
    memory,
    project,
    input,
    ahead,
    connect: async () => {
      await coordinator.initialize(cwd);
      await coordinator.selectModel({ agent: 'claude', id: model });
      await until('Codex usage', () => !!coordinator.snapshot.accounts.codex);

      return frameWriter(cwd, (name) => barriers.has(name), children[0]!);
    },
    init,
    record: (id: string) => readRecord(cwd, id),
    reopen: () => new Coordinator(store, memory, agents),
    cwd,
  };
}

const began = (uuid: string) => [
  lifecycle(uuid, 'queued'),
  lifecycle(uuid, 'started'),
];

const replyStarted = (uuid: string) => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event: { type: 'message_start', message: { id: 'refused-reply' } },
  user_message_uuid: uuid,
  user_message_uuids: [uuid],
});

const refusal = (uuid: string) => [
  {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'rejected',
      rateLimitType: 'seven_day',
      resetsAt: Math.floor(Date.now() / 1000 + 3600),
    },
  },
  {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['API Error: 429'],
    user_message_uuids: [uuid],
  },
  lifecycle(uuid, 'completed'),
  state('idle'),
];

async function assertPublishedNotes(
  memory: Memory,
  project: string,
  base: string,
  notes: Record<string, string>,
  attribution: { conversation: string; turn: string },
) {
  const revision = await git(memory.root, 'rev-parse', 'main');

  assert.equal(
    await git(memory.root, 'rev-list', '--count', `${base}..${revision}`),
    '1',
  );

  assert.equal(await git(memory.root, 'rev-parse', `${revision}^`), base);

  assert.deepEqual(
    (
      await git(
        memory.root,
        'diff-tree',
        '-r',
        '--no-commit-id',
        '--name-only',
        revision,
      )
    ).split('\n'),
    Object.keys(notes)
      .sort()
      .map((name) => `${project}/${name}`),
  );

  for (const [name, bytes] of Object.entries(notes))
    assert.deepEqual(
      await memory.readBytes(revision, `${project}/${name}`),
      Buffer.from(bytes),
    );

  assert.equal(
    await git(
      memory.root,
      'show',
      '-s',
      '--format=%(trailers:key=conversation,key=turn)',
      revision,
    ),
    `conversation: ${attribution.conversation}\nturn: ${attribution.turn}`,
  );
}

for (const entry of [
  'first prompt',
  'steer',
  'steer refused before assistant output',
  'steer before native idle',
  'steer sent after the first result',
] as const)
  test(`a Claude ${entry} with a late acknowledgement publishes before continuation`, async (t) => {
    const f = await recordedRefusal();
    const { coordinator, codex, memory, project } = f;
    t.onTestFinished(() => coordinator.close());
    const emit = await f.connect();
    const base = await git(memory.root, 'rev-parse', 'main');
    const [, directory] = await coordinator.memoryDirectories();
    const sending = coordinator.send('Write the task note');
    const first = await f.input(0);
    const conversation = coordinator.snapshot.conversation!.id;
    const { activity } = await f.record(conversation);
    assert.ok(activity);
    const notes: Record<string, string> = {};
    const steer = entry !== 'first prompt';
    const afterResult = entry === 'steer sent after the first result';
    const beforeIdle = afterResult || entry === 'steer before native idle';
    let current = first;

    await emit(
      state('running'),
      ...(await f.ahead(first)),
      ...began(first.uuid!),
    );

    if (steer) {
      await emit(await f.init(first, [first.uuid!]));
      notes['earlier.md'] = 'Earlier note.\n';
      await writeFile(join(directory!, 'earlier.md'), notes['earlier.md']);

      const firstResult = [
        result('First reply', [first.uuid!]),
        lifecycle(first.uuid!, 'completed'),
      ];

      if (afterResult) await emit(...firstResult);

      await coordinator.send('Add one more note');
      current = await f.input(1);

      if (!afterResult)
        await emit(...firstResult, ...(beforeIdle ? [] : [state('idle')]));

      await emit(
        ...(beforeIdle ? [] : [state('running')]),
        ...began(current.uuid!),
      );
    }

    notes['refused.md'] = 'Note from the refused prompt.\n';
    await writeFile(join(directory!, 'refused.md'), notes['refused.md']);
    await emit(await f.init(current, [current.uuid!], steer ? 1 : 0));

    if (entry === 'steer') await emit(replyStarted(current.uuid!));

    let atContinuation: Promise<void> | undefined;

    codex.onSend = (prompt) => {
      atContinuation = (async () => {
        assert.equal(prompt, continuation);
        assert.equal(coordinator.snapshot.recovery, undefined);
        const { lastTurn } = await f.record(conversation);
        assert.equal(lastTurn?.id, activity.id);
        assert.equal(lastTurn.status, 'failed');

        await assertPublishedNotes(memory, project, base, notes, {
          conversation,
          turn: activity.id,
        });
      })();

      return atContinuation;
    };

    await emit(...refusal(current.uuid!));
    await within(sending, 6000, 'the continued Claude refusal');
    assert.ok(atContinuation);
    await atContinuation;

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation],
    );
  });

for (const earlierOwned of [false, true])
  test(`a native run that folds a Witch prompt leaves both writers' notes pending (earlier owned batch: ${earlierOwned})`, async (t) => {
    const f = await recordedRefusal();
    const { coordinator, codex, memory, project } = f;
    let current = coordinator;
    t.onTestFinished(() => current.close());
    const emit = await f.connect();
    await emit(state('idle'));
    const base = await git(memory.root, 'rev-parse', 'main');
    const [, directory] = await coordinator.memoryDirectories();
    const sending = coordinator.send('Write the task note');
    const first = await f.input(0);
    const notes: Record<string, string> = {};
    let input = first;
    await emit(state('running'), ...(await f.ahead(first)));

    if (earlierOwned) {
      await emit(...began(first.uuid!), await f.init(first, [first.uuid!]));
      notes['earlier.md'] = 'Earlier note.\n';
      await writeFile(join(directory!, 'earlier.md'), notes['earlier.md']);
      await coordinator.send('Add one more note');
      input = await f.input(1);

      await emit(
        result('First reply', [first.uuid!]),
        lifecycle(first.uuid!, 'completed'),
      );
    }

    await emit(
      lifecycle(input.uuid!, 'queued'),
      await f.init(input, undefined, earlierOwned ? 1 : 0),
    );

    notes['foreign.md'] = 'Independent note.\n';
    await writeFile(join(directory!, 'foreign.md'), notes['foreign.md']);
    await emit(lifecycle(input.uuid!, 'started'));
    notes['refused.md'] = 'Note from the folded prompt.\n';
    await writeFile(join(directory!, 'refused.md'), notes['refused.md']);
    await emit(replyStarted(input.uuid!), ...refusal(input.uuid!));
    await within(sending, 6000, 'the competing Claude refusal');
    assert.equal(codex.inputs.length, 0);

    const assertPending = async () => {
      const recovery = current.snapshot.recovery;
      assert.equal(recovery?.kind, 'pending');

      const committed = (
        await git(memory.root, 'ls-tree', '-r', '--name-only', 'main')
      ).split('\n');

      for (const [name, bytes] of Object.entries(notes)) {
        assert.ok(recovery.diff.includes(bytes.trimEnd()));
        assert.ok(!committed.includes(`${project}/${name}`));
      }

      assert.equal(await git(memory.root, 'rev-parse', 'main'), base);
    };

    await assertPending();
    await current.close();
    current = f.reopen();
    await current.initialize(f.cwd, { continue: true });
    await assertPending();
    await current.recoverMemory('accept');
    assert.equal(current.snapshot.recovery, undefined);

    await assertPublishedNotes(memory, project, base, notes, {
      conversation: 'manual',
      turn: 'manual',
    });
  });

for (const cause of [
  'native background activity',
  'finished brew',
  'reported brew',
  'unread input',
  'mixed memory',
] as const)
  test(`${cause} leaves notes pending on a refused user turn`, async () => {
    const { coordinator, claude } = await exhaustion();

    try {
      const { session, options } = claude.sessions.at(-1)!;

      if (cause === 'native background activity')
        Object.defineProperty(session, 'backgroundActive', { value: true });

      if (cause === 'reported brew')
        options.onEvent({
          type: 'command',
          command: {
            id: 'earlier',
            status: 'running',
            startedAt: 0,
            description: 'background write',
          },
        });

      vi.spyOn(session, 'send').mockImplementationOnce(async () => {
        const command = { id: 'transient', description: 'write' };

        if (cause === 'finished brew')
          options.onEvent({
            type: 'command',
            command: { ...command, status: 'running', startedAt: 0 },
          });

        await writeFile(
          join(options.memoryDirectories[1]!, 'later.md'),
          'unowned',
        );

        if (cause === 'finished brew')
          options.onEvent({
            type: 'command',
            command: { ...command, status: 'completed', startedAt: 0 },
          });

        return {
          status: 'failed',
          text: '',
          exhausted: true,
          ...(cause === 'unread input' && { inputUnread: true }),
          ...(cause === 'mixed memory' && { mixedMemory: true }),
        };
      });

      await coordinator.send('first');
      assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
      assert.match(coordinator.snapshot.recovery!.diff, /unowned/);
    } finally {
      await coordinator.close();
    }
  });

test('a snapshot failure retains the refused turn as the unfinished task', async () => {
  const { coordinator, claude, store, hook } = await exhaustion();

  try {
    await coordinator.send('Earlier success');
    const id = coordinator.snapshot.conversation!.id;

    const record = async () =>
      (await store.records()).records.find((entry) => entry.id === id)!;

    const previous = (await record()).lastTurn!.id;
    claude.exhaust = (prompt) => prompt === 'remember-port';

    hook.current = async (args, run) => {
      if (args[0] === 'write-tree') {
        hook.current = passThrough;

        throw new Error('capture failed');
      }

      return run();
    };

    await coordinator.send('remember-port');
    assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
    assert.match(coordinator.snapshot.error ?? '', /capture failed/);
    const last = (await record()).lastTurn!;
    assert.equal(last.status, 'failed');
    assert.notEqual(last.id, previous);
  } finally {
    await coordinator.close();
  }
});

type HandoffMode = 'manual' | 'foreground' | 'background';

/** `exhaustion()` chooses Opus before each test. */
const opusChoice = [
  'Model choice: claude · Opus 5.5',
  'Model applied: claude · Opus 5.5',
];

async function reachHandoffRecovery(
  { coordinator, claude }: Awaited<ReturnType<typeof exhaustion>>,
  mode: HandoffMode,
) {
  await coordinator.send('first');
  const { session, options } = claude.sessions.at(-1)!;
  const close = session.close.bind(session);

  claude.onSend = async (prompt) => {
    if (prompt.includes('handoff summary') || prompt === 'refused job')
      options.onEvent({
        type: 'subagent',
        subagent: {
          id: 'source-reader',
          run: 'reader-run',
          kind: 'task',
          name: 'reader',
          status: 'running',
        },
      });
  };

  vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
    await writeFile(join(options.memoryDirectories[1]!, 'late.md'), 'late');
    await close(stop);
  });

  if (mode === 'manual')
    await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
  else if (mode === 'foreground') {
    claude.exhaust = (prompt) => prompt === 'refused job';
    await coordinator.send('refused job');
  } else {
    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'exhausted' });
    options.onEvent({ type: 'running', running: false });
  }

  await until(
    'late memory recovery',
    () => coordinator.snapshot.phase === 'recovery',
  );
}

for (const mode of ['manual', 'foreground', 'background'] as const) {
  test(`a ${mode} handoff releases new input when a failed recovery settles idle`, async (t) => {
    const f = await exhaustion();
    const { coordinator, claude, codex, hook } = f;
    t.onTestFinished(() => coordinator.close());
    await reachHandoffRecovery(f, mode);
    const failure = new Error('Git cleanup failed after removing the note');

    hook.current = async (args, run) => {
      if (args[0] !== 'clean') return run();

      hook.current = passThrough;
      await run();

      throw failure;
    };

    await assert.rejects(
      coordinator.recoverMemory('discard'),
      (error) => error === failure,
    );

    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.recovery, undefined);
    await coordinator.send('next prompt');
    assert.equal(claude.inputs.at(-1)?.prompt, 'next prompt');
    assert.equal(codex.inputs.length, 0);
    const { id } = coordinator.snapshot.conversation!;
    await coordinator.close();

    assert.deepEqual(
      await savedModelNotices(f.store, id),
      mode === 'manual'
        ? [
            ...opusChoice,
            'Model choice: codex · gpt-6.1-astra',
            'Model choice canceled: memory recovery failed: Git cleanup failed after removing the note',
          ]
        : opusChoice,
    );
  });

  test(`a ${mode} handoff held by a source-disconnect write resumes its destination`, async () => {
    const f = await exhaustion();
    const { coordinator, claude, codex } = f;

    try {
      await reachHandoffRecovery(f, mode);
      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      assert.equal(codex.inputs.length, 0);
      await coordinator.send('Queued during recovery');
      await coordinator.recoverMemory('accept');

      await until(
        'resumed switch',
        () =>
          coordinator.snapshot.phase === 'idle' &&
          coordinator.snapshot.conversation!.agent === 'codex' &&
          codex.inputs.at(-1)?.prompt === 'Queued during recovery',
      );

      assert.equal(
        claude.inputs.filter((input) =>
          input.prompt.includes('handoff summary'),
        ).length,
        mode === 'manual' ? 1 : 0,
      );

      assert.ok(
        !claude.inputs.some(
          (input) => input.prompt === 'Queued during recovery',
        ),
      );

      assert.deepEqual(
        codex.inputs.map((input) => input.prompt),
        mode === 'manual'
          ? ['Queued during recovery']
          : [continuation, 'Queued during recovery'],
      );

      if (mode !== 'background') {
        const context = codex.inputs[0]!.context!;
        assert.match(context, /Their results are incomplete/);
        assert.match(context, /id: source-reader \| run: reader-run/);

        assert.match(
          context,
          mode === 'manual' ? /finish the migration/ : /refused job/,
        );
      }

      const { id } = coordinator.snapshot.conversation!;
      await coordinator.close();

      // the retry after recovery continues the same choice
      assert.deepEqual(
        await savedModelNotices(f.store, id),
        mode === 'manual'
          ? [
              ...opusChoice,
              'Model choice: codex · gpt-6.1-astra',
              'Model applied: codex · gpt-6.1-astra',
            ]
          : opusChoice,
      );
    } finally {
      await coordinator.close();
    }
  });
}

test('a held manual switch whose retry never reaches its handoff saves why it was canceled', async () => {
  const f = await exhaustion();
  const { coordinator } = f;

  try {
    await reachHandoffRecovery(f, 'manual');

    vi.spyOn(coordinator, 'selectModel').mockRejectedValueOnce(
      new Error('retry refused'),
    );

    await assert.rejects(coordinator.recoverMemory('accept'), /retry refused/);
    const { id } = coordinator.snapshot.conversation!;
    await coordinator.close();

    assert.deepEqual(await savedModelNotices(f.store, id), [
      ...opusChoice,
      'Model choice: codex · gpt-6.1-astra',
      'Model choice canceled: the retry after memory recovery did not run',
    ]);
  } finally {
    vi.restoreAllMocks();
    await coordinator.close();
  }
});

test('a held manual switch replaced by another choice saves its cancellation', async () => {
  const f = await exhaustion();
  const { coordinator, codex } = f;

  try {
    await reachHandoffRecovery(f, 'manual');
    const select = coordinator.selectModel.bind(coordinator);

    // the retry carries a different choice, as a new switch would
    vi.spyOn(coordinator, 'selectModel').mockImplementationOnce(() =>
      select({ agent: 'codex', id: 'gpt-6-astra' }),
    );

    await coordinator.recoverMemory('accept');

    await until(
      'replacing switch',
      () =>
        coordinator.snapshot.phase === 'idle' &&
        coordinator.snapshot.conversation!.agent === 'codex',
    );

    assert.equal(codex.sessions.length, 1);
    const { id } = coordinator.snapshot.conversation!;
    await coordinator.close();

    assert.deepEqual(await savedModelNotices(f.store, id), [
      ...opusChoice,
      'Model choice: codex · gpt-6.1-astra',
      'Model choice: codex · gpt-6-astra',
      'Model choice canceled: replaced by another switch',
      'Model applied: codex · gpt-6-astra',
    ]);
  } finally {
    vi.restoreAllMocks();
    await coordinator.close();
  }
});

for (const dirty of [true, false])
  test(`Escape during the post-disconnect memory read cancels destination launch (dirty: ${dirty})`, async () => {
    const { coordinator, claude, codex, hook, store } = await exhaustion();
    const source = claude.sessions.at(-1)!.session;

    try {
      await coordinator.send('first');

      if (dirty) {
        const close = source.close.bind(source);

        vi.spyOn(source, 'close').mockImplementationOnce(async (stop) => {
          await writeFile(
            join(
              claude.sessions.at(-1)!.options.memoryDirectories[1]!,
              'late.md',
            ),
            'late',
          );

          await close(stop);
        });
      }

      let stopped = false;

      hook.current = async (args, run) => {
        if (!stopped && source.closed && args.includes('status')) {
          stopped = true;
          await coordinator.interrupt();
        }

        return run();
      };

      await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });

      if (dirty) {
        assert.equal(coordinator.snapshot.phase, 'recovery');
        await coordinator.recoverMemory('accept');
      }

      assert.equal(stopped, true);
      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      assert.equal(codex.sessions.length, 0);
      assert.equal(coordinator.snapshot.phase, 'idle');
      const { id } = coordinator.snapshot.conversation!;
      await coordinator.close();

      assert.deepEqual(await savedModelNotices(store, id), [
        ...opusChoice,
        'Model choice: codex · gpt-6.1-astra',
        'Model choice canceled: stopped before it applied',
      ]);
    } finally {
      await coordinator.close();
    }
  });

test('a file-review handoff keeps its continuation through a late memory decision', async (t) => {
  const h = await harness(t, undefined, coordinationFixture);
  const held = Promise.withResolvers<void>();
  h.state.hold = held.promise;
  const reviewing = h.coordinator.review('plan.md');

  try {
    await until('review dispatched', () => h.rounds.length === 1);
    const { session, options } = h.claude.sessions.at(-1)!;
    const close = session.close.bind(session);

    vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
      await writeFile(join(options.memoryDirectories[1]!, 'late.md'), 'late');
      await close(stop);
    });

    const switching = h.coordinator.selectModel({
      agent: 'codex',
      id: 'codex-model',
    });

    await until(
      'held review switch',
      () => h.coordinator.snapshot.phase === 'recovery',
    );

    assert.equal(h.codex.inputs.length, 0);
    await h.coordinator.recoverMemory('accept');
    await switching;
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
    assert.equal(h.codex.inputs.length, 1);
    assert.match(h.codex.inputs[0]!.prompt, /Do not restart the review loop/);
  } finally {
    held.resolve();
    await reviewing;
  }

  const { id } = h.coordinator.snapshot.conversation!;
  await h.coordinator.close();

  // the review handoff interrupts, and its retry after recovery continues the same choice
  assert.deepEqual(await savedModelNotices(h.f.store, id), [
    'Model choice: codex · codex-model, interrupts the current work',
    'Model applied: codex · codex-model',
  ]);
});
