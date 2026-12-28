import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { CodexAdapter } from '../../../src/agents/codex/adapter.js';
import {
  coordinatorFrames,
  unreportedContextCatalog,
} from '../../fixtures/codex-adapter.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import type { UserRequest } from '../../../src/agents/types.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import type { MemorySettlement } from '../../../src/core/memory-settlement.js';
import { StateStore } from '../../../src/persistence/store.js';
import { holdConnect, TurnGate } from '../../fixtures/agent.js';
import { unitFixture, turns } from '../../fixtures/coordinator.js';
import { scratch } from '../../fixtures/scratch.js';
import { record } from '../../fixtures/store.js';
import { seededMemory } from '../../fixtures/seeded-memory.js';
import { eventLog, onChange, within } from '../../fixtures/within.js';

const question = (id = 'choice'): UserRequest => ({
  id,
  kind: 'question',
  title: 'Questions',
  detail: '',
  questions: [
    {
      id: 'target',
      title: 'Which target?',
      options: ['Preview', 'Production'],
    },
    { id: 'notes', title: 'Any constraints?', options: [] },
  ],
  replyAsPrompt: true,
});

const response = {
  decision: 'accept' as const,
  answers: { target: ['Preview'], notes: ['Keep logs, please'] },
};

const answer =
  '**Which target?**\n→ Preview\n\n**Any constraints?**\n→ Keep logs, please';

const secondResponse = {
  decision: 'accept' as const,
  answers: { target: ['Production'], notes: ['Remove debug output'] },
};

const secondAnswer =
  '**Which target?**\n→ Production\n\n**Any constraints?**\n→ Remove debug output';

async function codexFixture() {
  const root = await scratch('witch-codex-requests-');
  const project = join(root, 'project');
  await mkdir(project);
  const store = await StateStore.open(join(root, 'state'));
  const files = eventLog<string>();

  const written = (name: string) =>
    files.received((file) => file === name, name);

  const adapter = new CodexAdapter((_, cwd, signal) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../../fixtures/codex.mjs', import.meta.url)),
        'file-approvals',
      ],
      { cwd, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], signal },
    ) as ChildProcessWithoutNullStreams;

    child.on('message', files.record);

    return child;
  }, unreportedContextCatalog);

  const memory = await seededMemory(join(root, 'state', 'memory.git'));

  const coordinator = new Coordinator(store, memory, [
    { adapter, executable: 'fixture' },
  ]);

  const emit = coordinatorFrames(project, coordinator);

  const receipt = async (id: number): Promise<unknown> => {
    const name = `response-${id}.json`;
    await written(name);

    return JSON.parse(await readFile(join(project, name), 'utf8')) as unknown;
  };

  const close = async () => {
    await writeMarker(project, 'release');
    await coordinator.close();
  };

  return { project, store, coordinator, emit, written, receipt, close };
}

const nativeExit = (coordinator: Coordinator) =>
  onChange(
    coordinator.subscribe,
    () =>
      coordinator.snapshot.items.some(
        (item) =>
          item.kind === 'notice' && item.text.includes('Agent process exited'),
      ),
    'the native exit notice',
  );

for (const completed of [false, true])
  test(`a native connection exit keeps async questions ${completed ? 'after' : 'during'} their turn`, async () => {
    const { project, coordinator, emit, written, close } = await codexFixture();

    try {
      await coordinator.initialize(project);
      const sending = coordinator.send('Start');
      await written('prompt.json');

      const frames = [
        {
          method: 'item/completed',
          params: {
            threadId: 'native-thread',
            turnId: 'turn-1',
            item: {
              type: 'agentMessage',
              id: 'choice',
              text: 'Which target?',
              phase: 'final_answer',
              delivery: 'async',
              memoryCitation: null,
              questions: [{ title: 'Which target?', options: ['Preview'] }],
            },
          },
        },
        ...(completed
          ? [
              {
                method: 'turn/completed',
                params: {
                  threadId: 'native-thread',
                  turn: {
                    id: 'turn-1',
                    items: [],
                    status: 'completed',
                    error: null,
                  },
                },
              },
            ]
          : []),
      ];

      await emit(...frames);

      await onChange(
        coordinator.subscribe,
        () =>
          coordinator.snapshot.requests.some(
            (request) => request.id === 'question/choice',
          ),
        'the async question',
      );

      if (completed) await within(sending, 3000, 'the completed turn');

      assert.equal(coordinator.snapshot.phase, completed ? 'idle' : 'running');
      await writeMarker(project, 'exit');
      await within(sending, 3000, 'the exited turn');
      await nativeExit(coordinator);

      assert.deepEqual(coordinator.snapshot.requests, [
        {
          id: 'question/choice',
          kind: 'question',
          title: 'Questions',
          detail: '',
          questions: [
            { id: '0', title: 'Which target?', options: ['Preview'] },
          ],
          replyAsPrompt: true,
        },
      ]);
    } finally {
      await close();
    }
  });

test('Codex conversations opt into managed commands and return the human decision', async () => {
  const { project, coordinator, written, emit, receipt, close } =
    await codexFixture();

  try {
    await coordinator.initialize(project);
    const sending = coordinator.send('hold');
    await written('prompt.json');

    assert.partialDeepStrictEqual(
      JSON.parse(await readFile(join(project, 'initialize.json'), 'utf8')),
      { capabilities: { experimentalApi: true, requiredHumanApproval: true } },
    );

    await emit({
      id: 904,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-1',
        itemId: 'managed',
        startedAtMs: 1,
        kind: 'humanCommand',
        command: 'echo managed',
        cwd: project,
      },
    });

    const managed = coordinator.snapshot.requests.find(
      ({ id }) => id === '904',
    );

    assert.partialDeepStrictEqual(managed, {
      kind: 'approval',
      title: 'echo managed',
      declineFirst: true,
      warning:
        'Codex requires your approval. The command may continue off screen.',
    });

    // the running turn owns it
    assert.equal(managed?.replayed, undefined);
    await coordinator.respond('904', { decision: 'decline' });

    assert.deepEqual(await receipt(904), {
      id: 904,
      result: { decision: 'decline' },
    });

    await emit({
      id: 906,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-1',
        itemId: 'refuse-only',
        startedAtMs: 1,
        kind: 'humanCommand',
        command: 'echo refuse',
        cwd: project,
        availableDecisions: ['decline'],
      },
    });

    // a decision Codex didn't offer never reaches it or stops the turn, and the request waits for one it did
    for (const decision of ['accept', 'cancel'] as const) {
      await coordinator.respond('906', { decision });
      assert.ok(coordinator.snapshot.requests.some(({ id }) => id === '906'));
      assert.equal(coordinator.snapshot.phase, 'running');
    }

    await coordinator.respond('906', { decision: 'decline' });

    assert.deepEqual(await receipt(906), {
      id: 906,
      result: { decision: 'decline' },
    });

    const child = {
      id: 907,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'child-thread',
        turnId: 'child-turn',
        itemId: 'child',
        startedAtMs: 1,
        kind: 'humanCommand',
        command: 'echo child',
        cwd: project,
      },
    };

    await emit({
      method: 'turn/started',
      params: {
        threadId: 'child-thread',
        turn: {
          id: 'child-turn',
          rootTurnId: 'turn-1',
          items: [],
          status: 'inProgress',
        },
      },
    });

    await emit(child);
    assert.equal(coordinator.snapshot.requests[0]?.replayed, undefined);

    await emit({
      method: 'turn/completed',
      params: {
        threadId: 'native-thread',
        turn: { id: 'turn-1', items: [], status: 'completed', error: null },
      },
    });

    await sending;

    // the turn that could stop it is gone, so the same request now answers for itself
    assert.partialDeepStrictEqual(coordinator.snapshot.requests, [
      { id: '907', title: 'echo child', replayed: true },
    ]);

    assert.equal(coordinator.snapshot.requests.length, 1);
    await coordinator.respond('907', { decision: 'cancel' });

    assert.deepEqual(await receipt(907), {
      id: 907,
      result: { decision: 'cancel' },
    });
  } finally {
    await close();
  }
});

test('a managed request Codex replays while resuming a thread shows once its answer can reach Codex', async () => {
  const { project, store, coordinator, written, emit, receipt, close } =
    await codexFixture();

  try {
    const saved = record('resumed', project, 'codex');

    saved.sessions.codex = {
      id: 'native-thread',
      model: 'model-a',
      hasHistory: true,
    };

    await (await store.create(saved)).close();
    await writeMarker(project, 'hold-open');

    const initializing = coordinator.initialize(project, {
      conversation: 'resumed',
    });

    await written('connect.json');

    assert.equal(
      JSON.parse(await readFile(join(project, 'connect.json'), 'utf8')).method,
      'thread/resume',
    );

    await emit({
      id: 905,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-0',
        itemId: 'replayed',
        startedAtMs: 1,
        kind: 'humanCommand',
        reason: 'Replayed from an earlier connection',
        command: 'echo replayed',
        cwd: project,
      },
    });

    assert.deepEqual(coordinator.snapshot.requests, []);
    await writeMarker(project, 'release-open');
    await initializing;

    assert.partialDeepStrictEqual(coordinator.snapshot.requests, [
      { id: '905', title: 'echo replayed', declineFirst: true, replayed: true },
    ]);

    await coordinator.respond('905', { decision: 'decline' });

    assert.deepEqual(await receipt(905), {
      id: 905,
      result: { decision: 'decline' },
    });
  } finally {
    await close();
  }
});

test('a replayed approval that arrives during a memory change waits for the change before it can be answered', async () => {
  const { project, coordinator, emit, receipt, close } = await codexFixture();

  try {
    await coordinator.initialize(project);

    const { settlement } = (
      coordinator as unknown as { link: { settlement: MemorySettlement } }
    ).link;

    const held = Promise.withResolvers<void>();
    const change = settlement.exclusive(() => held.promise);

    await emit({
      id: 912,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'older-turn',
        itemId: 'replayed',
        startedAtMs: 1,
        kind: 'humanCommand',
        command: 'echo replayed',
        cwd: project,
      },
    });

    await assert.rejects(
      coordinator.respond('912', { decision: 'accept' }),
      /memory change/,
    );

    assert.partialDeepStrictEqual(coordinator.snapshot.requests, [
      { id: '912', replayed: true },
    ]);

    held.resolve();
    await change;
    await coordinator.respond('912', { decision: 'decline' });

    assert.deepEqual(await receipt(912), {
      id: 912,
      result: { decision: 'decline' },
    });
  } finally {
    await close();
  }
});

for (const answer of ['cancel', 'stop'] as const)
  test(`a ${answer} while the first replayed approval is published ${answer === 'stop' ? 'leaves no later one to answer' : 'keeps the later one answerable'}`, async () => {
    const { project, store, coordinator, written, emit, receipt, close } =
      await codexFixture();

    try {
      const saved = record('resumed', project, 'codex');

      saved.sessions.codex = {
        id: 'native-thread',
        model: 'model-a',
        hasHistory: true,
      };

      await (await store.create(saved)).close();
      await writeMarker(project, 'hold-open');

      const initializing = coordinator.initialize(project, {
        conversation: 'resumed',
      });

      await written('connect.json');

      const replayed = (id: number, threadId = 'native-thread') => ({
        id,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId,
          turnId: `${threadId}-turn-0`,
          itemId: `replayed-${id}`,
          startedAtMs: 1,
          kind: 'humanCommand',
          command: `echo ${id}`,
          cwd: project,
        },
      });

      // Codex's cancel ends the first request's turn, so the later one asks from another
      await emit(replayed(905), replayed(906, 'child-thread'));
      const shown = new Set<string>();
      let cancelled = false;

      const stop = coordinator.subscribe(() => {
        for (const { id } of coordinator.snapshot.requests) shown.add(id);

        if (!cancelled && shown.has('905')) {
          cancelled = true;

          void (answer === 'stop'
            ? coordinator.interrupt()
            : coordinator.respond('905', { decision: 'cancel' }));
        }
      });

      const interrupted = {
        method: 'turn/completed',
        params: {
          threadId: 'native-thread',
          turn: {
            id: 'native-thread-turn-0',
            items: [],
            status: 'interrupted',
            error: null,
          },
        },
      };

      try {
        await writeMarker(project, 'release-open');

        // the answer resumed the native turn, and the connection settles once it ends
        if (answer === 'cancel') {
          assert.deepEqual(await receipt(905), {
            id: 905,
            result: { decision: 'cancel' },
          });

          // the native turn ends interrupted, which must not retire the later request
          await emit(interrupted);
        }

        await initializing.catch(() => undefined);
      } finally {
        stop();
      }

      assert.ok(cancelled);

      if (answer === 'stop')
        return assert.ok(!shown.has('906'), [...shown].join(', '));

      await coordinator.respond('906', { decision: 'decline' });

      assert.deepEqual(await receipt(906), {
        id: 906,
        result: { decision: 'decline' },
      });
    } finally {
      await close();
    }
  });

for (const ending of ['answer', 'resolve', 'exit'])
  test(`Codex requests remain answerable after coordinator settlement (${ending})`, async () => {
    const { project, coordinator, emit, receipt, close } = await codexFixture();

    try {
      await coordinator.initialize(project);
      const sending = coordinator.send('Start');

      await onChange(
        coordinator.subscribe,
        () =>
          coordinator.snapshot.requests.some((request) => request.id === '77'),
        'the main request',
      );

      await emit(
        {
          id: 902,
          method: 'item/fileChange/requestApproval',
          params: {
            threadId: 'child-thread',
            turnId: 'turn-1',
            itemId: 'child-patch',
            startedAtMs: 1,
            reason: 'Child approval',
            grantRoot: null,
          },
        },
        {
          id: 903,
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: 'native-thread',
            turnId: null,
            serverName: 'fixture-mcp',
            mode: 'form',
            _meta: null,
            message: 'Provide a label',
            requestedSchema: {
              type: 'object',
              properties: { label: { type: 'string' } },
              required: ['label'],
            },
          },
        },
        {
          method: 'turn/completed',
          params: {
            threadId: 'native-thread',
            turn: { id: 'turn-1', items: [], status: 'completed', error: null },
          },
        },
      );

      await within(sending, 3000, 'the settled turn');
      assert.equal(coordinator.snapshot.phase, 'idle');

      assert.deepEqual(
        coordinator.snapshot.requests.map((request) => request.id),
        ['902', '903'],
      );

      if (ending === 'exit') {
        await writeMarker(project, 'exit');
        await nativeExit(coordinator);
        assert.deepEqual(coordinator.snapshot.requests, []);
        await coordinator.respond('902', { decision: 'accept' });

        await coordinator.respond('903', {
          decision: 'accept',
          content: { label: 'late' },
        });

        for (const id of [902, 903])
          await assert.rejects(readFile(join(project, `response-${id}.json`)), {
            code: 'ENOENT',
          });
      } else {
        if (ending === 'resolve') {
          await emit({
            method: 'serverRequest/resolved',
            params: { threadId: 'child-thread', requestId: 902 },
          });

          assert.deepEqual(
            coordinator.snapshot.requests.map((request) => request.id),
            ['903'],
          );
        }

        await coordinator.respond('902', { decision: 'accept' });

        await coordinator.respond('903', {
          decision: 'accept',
          content: { label: 'accepted' },
        });

        assert.deepEqual(await receipt(903), {
          id: 903,
          result: {
            action: 'accept',
            content: { label: 'accepted' },
            _meta: null,
          },
        });

        if (ending === 'answer')
          assert.deepEqual(await receipt(902), {
            id: 902,
            result: { decision: 'accept' },
          });
        else
          await assert.rejects(readFile(join(project, 'response-902.json')), {
            code: 'ENOENT',
          });

        assert.deepEqual(coordinator.snapshot.requests, []);
      }
    } finally {
      await close();
    }
  });

test('a turn that ends never publishes its approval beside a surviving one marked replayed', async () => {
  const { project, coordinator, emit, receipt, close } = await codexFixture();

  try {
    await coordinator.initialize(project);
    const sending = coordinator.send('Start');

    await onChange(
      coordinator.subscribe,
      () =>
        coordinator.snapshot.requests.some((request) => request.id === '77'),
      'the main request',
    );

    const ask = (id: number, threadId: string, turnId: string) => ({
      id,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId,
        turnId,
        itemId: `item-${id}`,
        startedAtMs: 1,
        kind: 'humanCommand',
        command: `echo ${id}`,
        cwd: project,
      },
    });

    await emit({
      method: 'turn/started',
      params: {
        threadId: 'child-thread',
        turn: {
          id: 'child-turn',
          rootTurnId: 'turn-1',
          items: [],
          status: 'inProgress',
        },
      },
    });

    await emit(ask(910, 'native-thread', 'turn-1'));
    await emit(ask(911, 'child-thread', 'child-turn'));

    assert.equal(
      coordinator.snapshot.requests.find(({ id }) => id === '911')?.replayed,
      undefined,
    );

    const mixed: string[] = [];

    const stop = coordinator.subscribe(() => {
      const shown = coordinator.snapshot.requests;

      if (
        shown.some(({ id }) => id === '910') &&
        shown.some(({ id, replayed }) => id === '911' && replayed)
      )
        mixed.push(shown.map(({ id }) => id).join(','));
    });

    try {
      await emit({
        method: 'turn/completed',
        params: {
          threadId: 'native-thread',
          turn: { id: 'turn-1', items: [], status: 'completed', error: null },
        },
      });

      await within(sending, 3000, 'the settled turn');
    } finally {
      stop();
    }

    assert.deepEqual(mixed, []);

    assert.partialDeepStrictEqual(
      coordinator.snapshot.requests.filter(({ id }) => id === '911'),
      [{ id: '911', replayed: true }],
    );

    assert.ok(coordinator.snapshot.requests.every(({ id }) => id !== '910'));
    await coordinator.respond('911', { decision: 'decline' });

    assert.deepEqual(await receipt(911), {
      id: 911,
      result: { decision: 'decline' },
    });
  } finally {
    await close();
  }
});

test('answering retained questions resumes once and preserves the remaining questions', async () => {
  const { coordinator, a } = await unitFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let answering: Promise<void[]> | undefined;

  try {
    await coordinator.send('Start');
    const original = a.sessions[0]!;

    for (const id of ['first', 'second'])
      original.options.onEvent({ type: 'request', request: question(id) });

    await original.session.close();
    original.options.onEvent({ type: 'closed' });

    assert.deepEqual(coordinator.snapshot.requests, [
      question('first'),
      question('second'),
    ]);

    a.beforeConnect = holdConnect(entered, release);

    answering = Promise.all([
      coordinator.respond('first', response),
      coordinator.respond('first', response),
    ]);

    await within(entered.promise, 3000, 'the answer reconnect');
    assert.deepEqual(coordinator.snapshot.requests, [question('second')]);
    assert.deepEqual(turns(a), [['Start', undefined]]);
    release.resolve();
    await within(answering, 3000, 'the first answer');
    assert.deepEqual(coordinator.snapshot.requests, [question('second')]);
    const completed = coordinator.snapshot.completedTurn;
    assert.ok(completed);
    await coordinator.respond('second', secondResponse);
    assert.equal(a.sessions.length, 2);
    assert.equal(a.sessions[1]!.options.resume, original.session.info.id);

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      [answer, undefined],
      [secondAnswer, undefined],
    ]);

    assert.ok(
      a.inputs.every(({ session }) => session === original.session.info.id),
    );

    assert.deepEqual(a.responses, []);
    assert.deepEqual(coordinator.snapshot.requests, []);
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.error, undefined);
    assert.ok(coordinator.snapshot.completedTurn);
    assert.notEqual(coordinator.snapshot.completedTurn, completed);

    assert.deepEqual(
      coordinator.snapshot.items
        .filter((item) => item.kind === 'user')
        .map((item) => item.text),
      ['Start', answer, secondAnswer],
    );
  } finally {
    release.resolve();
    await coordinator.close();
    await answering;
  }
});

test('a failed reconnect keeps queued answers and unanswered questions', async () => {
  const { coordinator, a } = await unitFixture();

  try {
    await coordinator.send('Start');
    const original = a.sessions[0]!;

    for (const id of ['first', 'second'])
      original.options.onEvent({ type: 'request', request: question(id) });

    await original.session.close();
    original.options.onEvent({ type: 'closed' });
    a.failConnect = true;
    await coordinator.respond('first', response);
    assert.deepEqual(coordinator.snapshot.queue, [answer]);
    assert.deepEqual(coordinator.snapshot.requests, [question('second')]);
    assert.deepEqual(turns(a), [['Start', undefined]]);
    assert.equal(coordinator.snapshot.error, 'Destination unavailable');
    a.failConnect = false;
    await coordinator.respond('second', secondResponse);
    assert.equal(a.sessions.length, 2);
    assert.equal(a.sessions[1]!.options.resume, original.session.info.id);

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      [`${answer}\n${secondAnswer}`, undefined],
    ]);

    assert.equal(a.inputs[1]!.session, original.session.info.id);
    assert.deepEqual(a.responses, []);
    assert.deepEqual(coordinator.snapshot.queue, []);
    assert.deepEqual(coordinator.snapshot.requests, []);
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.error, undefined);
    assert.ok(coordinator.snapshot.completedTurn);

    assert.deepEqual(
      coordinator.snapshot.items
        .filter((item) => item.kind === 'user')
        .map((item) => item.text),
      ['Start', `${answer}\n${secondAnswer}`],
    );
  } finally {
    await coordinator.close();
  }
});

test('a model refused while disconnected keeps unanswered questions', async () => {
  const { coordinator, a } = await unitFixture();

  try {
    await coordinator.send('Start');
    const original = a.sessions[0]!;
    original.options.onEvent({ type: 'request', request: question('kept') });
    await original.session.close();
    original.options.onEvent({ type: 'closed' });
    a.invalidModel = 'a-typo';

    await assert.rejects(
      coordinator.selectModel({ agent: 'a', id: 'a-typo' }),
      /Unknown model/,
    );

    assert.deepEqual(coordinator.snapshot.requests, [question('kept')]);
  } finally {
    await coordinator.close();
  }
});

test('handoff discards retained questions from the previous agent', async () => {
  const { coordinator, a, b } = await unitFixture();

  try {
    await coordinator.send('Start');
    const original = a.sessions[0]!;
    original.options.onEvent({ type: 'request', request: question() });
    await original.session.close();
    original.options.onEvent({ type: 'closed' });
    assert.deepEqual(coordinator.snapshot.requests, [question()]);
    await coordinator.selectModel({ agent: 'b', id: 'b-model' });
    assert.equal(coordinator.snapshot.conversation!.agent, 'b');
    assert.deepEqual(coordinator.snapshot.requests, []);
    assert.equal(coordinator.snapshot.error, undefined);
    const delivered = [turns(a), turns(b)];
    await coordinator.respond('choice', response);
    assert.deepEqual([turns(a), turns(b)], delivered);
    assert.deepEqual(a.responses, []);
    assert.deepEqual(b.responses, []);
  } finally {
    await coordinator.close();
  }
});

for (const { failure, failConnect, id, error } of [
  {
    failure: 'fails to connect',
    failConnect: true,
    id: 'b-model',
    error: /Destination unavailable/,
  },
  {
    failure: 'refuses the model',
    failConnect: false,
    id: 'b-typo',
    error: /Unknown model/,
  },
])
  test(`a handoff whose destination ${failure} keeps the source's questions`, async () => {
    const { coordinator, a, b } = await unitFixture();

    try {
      await coordinator.send('Start');
      const original = a.sessions[0]!;
      original.options.onEvent({ type: 'request', request: question() });
      await original.session.close();
      original.options.onEvent({ type: 'closed' });
      b.failConnect = failConnect;
      b.invalidModel = 'b-typo';
      await assert.rejects(coordinator.selectModel({ agent: 'b', id }), error);
      assert.equal(coordinator.snapshot.conversation!.agent, 'a');
      assert.deepEqual(coordinator.snapshot.requests, [question()]);
      await coordinator.respond('choice', response);
      assert.deepEqual(turns(a).at(-1), [answer, undefined]);
      assert.deepEqual(turns(b), []);
    } finally {
      await coordinator.close();
    }
  });

for (const departure of ['conversation', 'handoff'])
  test(`a question arriving during close does not survive ${departure}`, async () => {
    const { coordinator, a, b } = await unitFixture();

    try {
      await coordinator.send('Start');
      const original = a.sessions[0]!;
      const close = original.session.close.bind(original.session);

      original.session.close = async () => {
        original.options.onEvent({
          type: 'request',
          request: question('late'),
        });

        await close();
        original.options.onEvent({ type: 'closed' });
      };

      if (departure === 'conversation') await coordinator.newConversation();
      else await coordinator.selectModel({ agent: 'b', id: 'b-model' });

      assert.deepEqual(coordinator.snapshot.requests, []);
      assert.equal(coordinator.snapshot.error, undefined);
      const delivered = [turns(a), turns(b)];
      await coordinator.respond('late', response);
      assert.deepEqual([turns(a), turns(b)], delivered);
      assert.deepEqual(a.responses, []);
      assert.deepEqual(b.responses, []);
    } finally {
      await coordinator.close();
    }
  });

test('an async question survives turn completion and its answer starts one normal turn', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the question turn');
    const { onEvent } = a.sessions.at(-1)!.options;
    onEvent({ type: 'request', request: question() });

    onEvent({
      type: 'request',
      request: { ...question('blocking'), replyAsPrompt: undefined },
    });

    gate.open();
    await sending;
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(coordinator.snapshot.requests, [question()]);

    await Promise.all([
      coordinator.respond('choice', response),
      coordinator.respond('choice', response),
    ]);

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      [answer, undefined],
    ]);

    assert.deepEqual(a.responses, []);
    assert.deepEqual(coordinator.snapshot.requests, []);

    assert.deepEqual(
      coordinator.snapshot.items
        .filter((item) => item.kind === 'user')
        .map((item) => item.text),
      ['Start', answer],
    );

    onEvent({ type: 'request', request: question('later') });
    await coordinator.interrupt();
    assert.deepEqual(coordinator.snapshot.requests, []);

    assert.deepEqual(turns(a), [
      ['Start', undefined],
      [answer, undefined],
    ]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

for (const refuseSteer of [false, true])
  test(`an async answer ${refuseSteer ? 'queues when steering is refused' : 'steers the active turn'}`, async () => {
    const { coordinator, a } = await unitFixture();
    const gate = new TurnGate();

    try {
      a.gate = gate;
      a.refuseSteer = refuseSteer;
      const sending = coordinator.send('Start');
      await within(gate.entered, 2000, 'the active turn');

      a.sessions
        .at(-1)!
        .options.onEvent({ type: 'request', request: question() });

      await coordinator.respond('choice', response);
      assert.deepEqual(coordinator.snapshot.requests, []);
      assert.deepEqual(a.responses, []);
      assert.deepEqual(a.steers, refuseSteer ? [] : [answer]);
      assert.deepEqual(coordinator.snapshot.queue, refuseSteer ? [answer] : []);
      assert.deepEqual(turns(a), [['Start', undefined]]);
      gate.open();
      await sending;

      assert.deepEqual(
        turns(a),
        refuseSteer
          ? [
              ['Start', undefined],
              [answer, undefined],
            ]
          : [['Start', undefined]],
      );

      assert.deepEqual(coordinator.snapshot.queue, []);

      assert.deepEqual(
        coordinator.snapshot.items
          .filter((item) => item.kind === 'user')
          .map((item) => item.text),
        ['Start', answer],
      );
    } finally {
      gate.open();
      await coordinator.close();
    }
  });

test('declining an async question leaves other questions open and cancelling interrupts without an answer', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the active turn');
    const { onEvent } = a.sessions.at(-1)!.options;

    for (const id of ['first', 'second', 'third'])
      onEvent({ type: 'request', request: question(id) });

    await coordinator.respond('first', { decision: 'decline' });

    assert.deepEqual(coordinator.snapshot.requests, [
      question('second'),
      question('third'),
    ]);

    assert.equal(coordinator.snapshot.phase, 'running');
    await coordinator.respond('second', { decision: 'cancel' });

    assert.equal(
      (await within(gate.result, 2000, 'the interrupted turn')).status,
      'interrupted',
    );

    await sending;
    assert.deepEqual(coordinator.snapshot.requests, []);
    assert.deepEqual(a.responses, []);
    assert.deepEqual(a.steers, []);
    assert.deepEqual(turns(a), [['Start', undefined]]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a new conversation discards the previous session questions and ignores their late answers', async () => {
  const { coordinator, a } = await unitFixture();

  try {
    a.sessions
      .at(-1)!
      .options.onEvent({ type: 'request', request: question() });

    const previous = coordinator.snapshot.conversation!.id;
    await coordinator.newConversation();
    assert.notEqual(coordinator.snapshot.conversation!.id, previous);
    assert.deepEqual(coordinator.snapshot.requests, []);
    await coordinator.respond('choice', response);
    assert.deepEqual(turns(a), []);
    assert.deepEqual(a.responses, []);
    assert.deepEqual(coordinator.snapshot.items, []);
  } finally {
    await coordinator.close();
  }
});

test('async questions arriving during cancellation are ignored until the next turn', async () => {
  const { coordinator, a } = await unitFixture();
  let gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the active turn');
    const { onEvent } = a.sessions.at(-1)!.options;
    const interrupting = coordinator.interrupt();
    onEvent({ type: 'request', request: question('late') });
    assert.deepEqual(coordinator.snapshot.requests, []);
    const blocking = { ...question('blocking'), replyAsPrompt: undefined };
    onEvent({ type: 'request', request: blocking });
    assert.deepEqual(coordinator.snapshot.requests, [blocking]);
    await interrupting;
    await sending;
    assert.deepEqual(coordinator.snapshot.requests, []);
    a.gate = gate = new TurnGate();
    const next = coordinator.send('Next');
    await within(gate.entered, 2000, 'the next turn');
    onEvent({ type: 'request', request: question('next') });
    assert.deepEqual(coordinator.snapshot.requests, [question('next')]);
    gate.open();
    await next;
  } finally {
    gate.open();
    await coordinator.close();
  }
});
