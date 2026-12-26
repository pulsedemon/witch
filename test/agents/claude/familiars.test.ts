import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { test, vi } from 'vitest';
import { ClaudeCommands } from '../../../src/agents/claude/commands.js';
import {
  familiarActionSchema,
  familiarMarker,
} from '../../../src/agents/familiar-report.js';
import type { AgentEvent, TaskStatus } from '../../../src/agents/types.js';
import {
  receiptFile,
  reviewDirectory,
} from '../../../src/core/review/review-files.js';
import type { ReviewReceiptFile } from '../../../src/core/review/review-files.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import { until, within } from '../../fixtures/within.js';
import { scratch } from '../../fixtures/scratch.js';

function commands(root?: string) {
  const binding = {
    directory: root ? join(root, 'control', 'familiars') : '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const events: AgentEvent[] = [];
  const outputs = new Map<string, string>();
  const stopped: string[] = [];
  const backgrounded: string[] = [];

  const control = {
    getTaskOutput: async (id: string): Promise<unknown> => ({
      output: outputs.get(id) ?? '',
    }),
    backgroundTasks: async (toolUse: string) => {
      backgrounded.push(toolUse);

      return true;
    },
    stopTask: async (id: string) => {
      stopped.push(id);
    },
  };

  const owner = new ClaudeCommands(
    control,
    binding,
    () => 'session',
    (id) => id === 'parent',
    (e) => events.push(e),
  );

  const emit = (fields: object) =>
    owner.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      ...fields,
    } as SDKMessage);

  const start = (
    id = 'review',
    runId: string | null = '2',
    background = true,
  ) =>
    emit({
      subtype: 'task_started',
      task_id: id,
      ...(runId && { run_id: runId }),
      task_type: 'local_bash',
      parent_task_id: 'parent',
      tool_use_id: `toolu_${id}`,
      description: id,
      is_backgrounded: background,
    });

  const marker = familiarMarker({
    version: 1,
    conversation: binding.conversation,
    activation: binding.activation,
    run,
  });

  const register = async (
    runtime: 'claude' | 'codex' = 'codex',
    planReview = false,
  ) => {
    const scope = planReview && root ? await reviewDirectory(root) : undefined;

    return owner.report(
      {
        kind: 'familiar-register',
        run,
        name: 'review',
        runtime,
        ...(planReview && { planReview: true }),
      },
      Date.now() + 5000,
      scope
        ? { cwd: scope.path, identity: scope.identity, scratch: scope.path }
        : undefined,
    );
  };

  const update = (
    sequence: number,
    status: TaskStatus = 'running',
    report = status === 'completed' ? 'Full report' : undefined,
    receipt?: ReviewReceiptFile,
    effort?: string,
  ) =>
    owner.report(
      {
        kind: 'familiar-update',
        run,
        sequence,
        progress: {
          status,
          tools: 3,
          model: 'observed',
          ...(effort && { effort }),
          report,
          receiptFile: receipt,
          notices: ['MCP down'],
        },
      },
      Date.now() + 5000,
    );

  const familiars = () =>
    events.flatMap((e) => (e.type === 'subagent' ? [e.subagent] : []));

  outputs.set('review', marker);

  return {
    binding,
    run,
    events,
    outputs,
    stopped,
    backgrounded,
    control,
    owner,
    emit,
    start,
    marker,
    register,
    update,
    familiars,
  };
}

const completedReceipt = {
  status: 'completed',
  runtime: 'claude',
  model: 'observed',
  planSha256: 'a'.repeat(64),
  findings: [],
};

for (const [code, runId] of [
  [0, '2'],
  [1, '2'],
  [undefined, '2'],
  [0, null],
] as const) {
  test(`Claude confirms a staged review with an observed zero exit and run ID (exit ${code}, run ${runId})`, async () => {
    const root = await scratch('witch-review-exit-');
    const f = commands(root);
    f.start('review', runId);

    await until(
      'plan review registration',
      async () =>
        (await f.register('claude', true)).kind === 'familiar-registered',
    );

    await assert.rejects(
      f.update(0, 'completed'),
      /did not supply a completed receipt/,
    );

    const report = JSON.stringify(completedReceipt);
    const path = join(root, 'receipt.json');
    const file = await open(path, 'wx');

    const receipt = await (async () => {
      try {
        await file.writeFile(report);

        return await receiptFile(path, file);
      } finally {
        await file.close();
      }
    })();

    for (const change of [{ runtime: 'codex' }, { model: 'different' }])
      await assert.rejects(
        f.update(
          0,
          'completed',
          JSON.stringify({ ...completedReceipt, ...change }),
          receipt,
        ),
        /did not supply a completed receipt/,
      );

    await f.update(0, 'completed', report, receipt);
    assert.equal(f.familiars().at(-1)!.status, 'running');
    f.start('other');

    f.emit({
      subtype: 'task_notification',
      task_id: 'other',
      run_id: '2',
      status: 'completed',
      summary: 'Background command "other" completed (exit code 0)',
    });

    f.emit({
      ...reviewUpdate,
      patch: { status: 'completed' },
    });

    assert.equal(f.familiars().at(-1)!.status, 'running');

    if (code === 1)
      f.emit({
        ...reviewUpdate,
        patch: {
          status: 'failed',
          error: 'The native task reported a failure.',
        },
      });

    f.emit({
      subtype: 'task_notification',
      task_id: 'review',
      ...(runId && { run_id: runId }),
      status: code === 1 ? 'failed' : 'completed',
      summary:
        code === undefined
          ? 'review'
          : `Background command "review" completed (exit code ${code})`,
    });

    await until(
      'the carrying shell exit',
      () => f.familiars().at(-1)!.status !== 'running',
    );

    const confirmed = code === 0 && runId !== null;

    assert.equal(
      f.familiars().at(-1)!.status,
      confirmed ? 'completed' : 'failed',
    );

    const terminal = f.familiars().at(-1)!.report!;

    if (confirmed) assert.equal(terminal, report);
    else assert.match(terminal, /did not confirm a successful zero exit/);

    if (code === 1) {
      assert.match(terminal, /The native task reported a failure/);
      assert.match(terminal, /exit code 1/);
    }
  });
}

const reviewUpdate = {
  subtype: 'task_updated',
  task_id: 'review',
  run_id: '2',
};

const listedReview = {
  subtype: 'background_tasks_changed',
  tasks: [
    {
      task_id: 'review',
      run_id: '2',
      task_type: 'local_bash',
      description: 'review',
    },
  ],
};

/** a Claude plan review command whose wrapper staged a completed receipt. */
async function stagedReview(listed = false) {
  const root = await scratch('witch-review-exit-');
  const f = commands(root);
  f.start('review', '2');

  if (listed) f.emit(listedReview);

  assert.equal((await f.register('claude', true)).kind, 'familiar-registered');
  const receipt = JSON.stringify(completedReceipt);
  const path = join(root, 'receipt.json');
  const file = await open(path, 'wx');

  try {
    await file.writeFile(receipt);
    await f.update(0, 'completed', receipt, await receiptFile(path, file));
  } finally {
    await file.close();
  }

  return f;
}

const reviewNotification = { ...reviewUpdate, subtype: 'task_notification' };

const zeroExit = {
  ...reviewNotification,
  status: 'completed',
  summary: 'Background command "review" completed (exit code 0)',
};

for (const effort of ['high', undefined])
  test(`a confirmed plan review takes its effort from the staged completion (${effort ?? 'none'})`, async () => {
    const root = await scratch('witch-review-effort-');
    const f = commands(root);
    f.start('review', '2');

    assert.equal(
      (await f.register('claude', true)).kind,
      'familiar-registered',
    );

    await f.update(0, 'running', undefined, undefined, 'xhigh');
    assert.equal(f.familiars().at(-1)!.effort, 'xhigh');
    const path = join(root, 'receipt.json');
    const file = await open(path, 'wx');

    try {
      const receipt = JSON.stringify(completedReceipt);
      await file.writeFile(receipt);

      await f.update(
        1,
        'completed',
        receipt,
        await receiptFile(path, file),
        effort,
      );
    } finally {
      await file.close();
    }

    f.emit(zeroExit);

    await until(
      'the confirmed receipt',
      () => f.familiars().at(-1)!.status === 'completed',
    );

    assert.equal(f.familiars().at(-1)!.effort, effort);
  });

test('a dropped plan review protects the checkout until its zero exit and still verifies its receipt', async () => {
  const f = await stagedReview(true);
  f.emit({ subtype: 'background_tasks_changed', tasks: [] });
  assert.equal(f.owner.backgroundRunning(false), true);
  f.emit(zeroExit);
  assert.equal(f.familiars().at(-1)!.status, 'running');
  assert.equal(f.owner.backgroundRunning(false), false);

  await until(
    'the confirmed receipt',
    () => f.familiars().at(-1)!.status === 'completed',
  );
});

test('a plan review dropped from the background list fails when its exit notification never arrives', async () => {
  const f = await stagedReview(true);
  vi.useFakeTimers({ toFake: ['setTimeout'] });

  try {
    f.emit({ subtype: 'background_tasks_changed', tasks: [] });
    vi.advanceTimersByTime(9_999);
    assert.equal(f.familiars().at(-1)!.status, 'running');
    vi.advanceTimersByTime(1);
  } finally {
    vi.useRealTimers();
  }

  assert.equal(f.familiars().at(-1)!.status, 'failed');
  assert.match(f.familiars().at(-1)!.report!, /without reporting its exit/);
});

test('a plan review Claude lists again keeps waiting for its exit', async () => {
  const f = await stagedReview(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    f.emit({ subtype: 'background_tasks_changed', tasks: [] });
    vi.advanceTimersByTime(5_000);
    f.emit(listedReview);
    vi.advanceTimersByTime(20_000);
  } finally {
    vi.useRealTimers();
  }

  assert.equal(f.familiars().at(-1)!.status, 'running');
});

test('a contradiction as the confirmed receipt is published fails it', async () => {
  const f = await stagedReview();
  const push = f.events.push.bind(f.events);
  let contradicted = false;

  f.events.push = (...events) => {
    const length = push(...events);

    if (!contradicted && f.familiars().at(-1)?.status === 'completed') {
      contradicted = true;
      f.emit({ ...zeroExit, status: 'failed', summary: 'Late failure.' });
    }

    return length;
  };

  f.emit(zeroExit);
  await until('the contradiction', () => contradicted);
  assert.equal(f.familiars().at(-1)!.status, 'failed');
  assert.match(f.familiars().at(-1)!.report!, /Late failure/);
});

test('the first contradiction during receipt verification keeps its detail', async () => {
  const f = await stagedReview();
  f.emit(zeroExit);

  f.emit({
    ...reviewUpdate,
    patch: { status: 'failed', error: 'The native task reported a failure.' },
  });

  f.emit({ ...zeroExit, status: 'failed', summary: 'Generic failure.' });

  await until(
    'the failed receipt',
    () => f.familiars().at(-1)!.status === 'failed',
  );

  assert.match(f.familiars().at(-1)!.report!, /native task reported a failure/);
});

const nativeFailure = 'The native task reported a failure.';

for (const [when, record, report] of [
  [
    'during verification',
    {
      subtype: 'task_updated',
      patch: { status: 'failed', error: nativeFailure },
    },
    /The native task reported a failure/,
  ],
  [
    'during verification',
    { subtype: 'task_updated', patch: { status: 'failed' } },
    /Claude reported a failure/,
  ],
  [
    'during verification',
    { subtype: 'task_updated', patch: { status: 'failed', error: '' } },
    /Claude reported a failure/,
  ],
  [
    'after confirmation',
    {
      subtype: 'task_updated',
      patch: { status: 'failed', error: nativeFailure },
    },
    /The native task reported a failure/,
  ],
  [
    'during verification',
    { subtype: 'task_updated', patch: { status: 'killed' } },
    /Claude reported a failure/,
  ],
  [
    'after confirmation',
    { subtype: 'task_updated', patch: { status: 'killed' } },
    /Claude reported a failure/,
  ],
  [
    'after confirmation',
    {
      subtype: 'task_notification',
      status: 'stopped',
      summary: 'Background command "review" was stopped',
    },
    /was stopped/,
  ],
  [
    'during verification',
    {
      subtype: 'task_notification',
      status: 'completed',
      summary: 'Background command "review" completed (exit code 1)',
    },
    /exit code 1/,
  ],
  [
    'after stop',
    {
      subtype: 'task_updated',
      patch: { status: 'failed', error: nativeFailure },
    },
    /The native task reported a failure/,
  ],
] as const)
  test(`${JSON.stringify(record)} ${when} fails the plan review receipt`, async () => {
    const f = await stagedReview();
    f.emit(zeroExit);
    const row = () => f.familiars().at(-1)!.status;

    if (when !== 'during verification')
      await until('the confirmed receipt', () => row() === 'completed');

    if (when === 'after stop') await f.owner.stop();

    f.emit({ task_id: 'review', run_id: '2', ...record });
    await until('the failed receipt', () => row() === 'failed');
    assert.match(f.familiars().at(-1)!.report!, report);
  });

const failedExit = {
  ...reviewNotification,
  status: 'failed',
  summary: 'Background command "review" failed (exit code 7)',
};

const failedUpdate = { ...reviewUpdate, patch: { status: 'failed' } };

for (const [steps, native] of [
  [['failed', failedExit], /exit code 7/],
  [[failedExit, 'failed'], /exit code 7/],
  [[failedUpdate, 'stopped', failedExit], /exit code 7/],
  [[failedUpdate, 'stopped'], /Claude reported that the command failed\./],
] as const)
  test(`a plan review keeps both failures after ${steps.map((step) => (typeof step === 'string' ? `a ${step} report` : step.subtype)).join(', ')}`, async () => {
    const f = commands(await scratch('witch-review-exit-'));
    f.start();
    await f.register('claude', true);

    for (const step of steps)
      if (typeof step === 'string')
        await f.update(0, step, 'The wrapper gave up.');
      else f.emit(step);

    // closing settles a wait still open, which must not repeat the fallback
    await f.owner.close();
    const result = f.familiars().at(-1)!;
    const lines = result.report!.split('\n');
    assert.equal(result.status, 'failed');
    assert.equal(new Set(lines).size, lines.length);
    assert.match(result.report!, /The wrapper gave up\./);
    assert.match(result.report!, native);
  });

test('an ordinary familiar cannot acquire plan-review scope on retry', async () => {
  const f = commands();
  f.start();

  await until(
    'ordinary registration',
    async () => (await f.register('claude')).kind === 'familiar-registered',
  );

  await assert.rejects(f.register('claude', true), /review mode changed/);
  await assert.rejects(f.register('codex'), /runtime changed/);
});

test('a plan review is refused at registration without admitted scope', async () => {
  const f = commands();
  f.start();

  await assert.rejects(
    f.register('claude', true),
    /did not authorize the plan review inputs/,
  );

  assert.deepEqual(f.familiars(), []);
});

test('a plan review cannot stage its first completion after native exit', async () => {
  const f = commands(await scratch('witch-review-exit-'));
  f.start();

  await until(
    'plan review registration',
    async () =>
      (await f.register('claude', true)).kind === 'familiar-registered',
  );

  f.emit({
    ...reviewNotification,
    status: 'completed',
  });

  await assert.rejects(
    f.update(0, 'completed', JSON.stringify(completedReceipt)),
    /familiar run has already ended/,
  );

  assert.equal(f.familiars().at(-1)!.status, 'failed');
});

test('a confirmed Claude exit settles its receipt before publishing connection closure', async () => {
  const f = await launcher('background');

  const binding = {
    directory: join(f.cwd, 'control', 'familiars'),
    conversation: 'owner',
    activation: randomUUID(),
  };

  const events: AgentEvent[] = [];

  const session = await f.connect({
    familiarBinding: binding,
    onEvent: (e) => events.push(e),
  });

  const child = f.children[0]!;

  const saw = (name: string) =>
    events.some((e) => e.type === 'skills' && e.skills[0]?.name === name);

  const emit = frameWriter(f.cwd, saw, child);
  const run = randomUUID();
  const report = JSON.stringify(completedReceipt);

  try {
    const turn = session.send('initial');
    await until('parent reply', () => saw('result-1'));

    await emit({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
    });

    assert.equal((await turn).status, 'completed');

    await writeFile(
      join(f.cwd, 'task-outputs.json'),
      JSON.stringify({
        review: familiarMarker({ version: 1, ...binding, run }),
      }),
    );

    await emit({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        {
          task_id: 'review',
          run_id: '1',
          task_type: 'local_bash',
          description: 'review',
        },
      ],
    });

    const scope = await reviewDirectory(f.cwd);

    assert.equal(
      (
        await session.familiar!.report(
          {
            kind: 'familiar-register',
            run,
            name: 'check',
            runtime: 'claude',
            planReview: true,
          },
          Date.now() + 5000,
          { cwd: scope.path, identity: scope.identity, scratch: scope.path },
        )
      ).kind,
      'familiar-registered',
    );

    const path = join(f.cwd, 'receipt.json');
    const file = await open(path, 'wx');
    const prototype = Object.getPrototypeOf(file) as FileHandle;

    const receipt = await (async () => {
      try {
        await file.writeFile(report);

        return await receiptFile(path, file);
      } finally {
        await file.close();
      }
    })();

    await session.familiar!.report(
      {
        kind: 'familiar-update',
        run,
        sequence: 0,
        progress: {
          status: 'completed',
          model: completedReceipt.model,
          tools: 0,
          report,
          receiptFile: receipt,
        },
      },
      Date.now() + 5000,
    );

    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = prototype.read;

    const read = vi
      .spyOn(prototype, 'read')
      .mockImplementationOnce(async function (
        this: FileHandle,
        ...args: Parameters<FileHandle['read']>
      ) {
        reading.resolve();
        await release.promise;

        return (await Reflect.apply(original, this, args)) as Awaited<
          ReturnType<FileHandle['read']>
        >;
      });

    try {
      await emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'review',
        run_id: '1',
        status: 'completed',
        summary: 'Background command "review" completed (exit code 0)',
      });

      await within(reading.promise, 1500, 'host receipt read');
      const closed = once(child, 'close');
      assert.equal(child.kill(), true);
      await closed;
      release.resolve();

      await until('native connection close', () =>
        events.some(({ type }) => type === 'closed'),
      );

      const verified = events.findIndex(
        (event) =>
          event.type === 'subagent' &&
          event.subagent.status === 'completed' &&
          event.subagent.report === report,
      );

      const closure = events.findIndex(({ type }) => type === 'closed');
      assert.ok(verified >= 0 && verified < closure);
    } finally {
      release.resolve();
      read.mockRestore();
    }
  } finally {
    await session.close();
  }
});

test('a Claude background command registers after the parent turn and closes only its native task', async () => {
  const events: AgentEvent[] = [];
  const f = await launcher('background');

  const binding = {
    directory: '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const session = await f.connect({
    familiarBinding: binding,
    onEvent: (e) => events.push(e),
  });

  const emit = frameWriter(
    f.cwd,
    (name) =>
      events.some((e) => e.type === 'skills' && e.skills[0]?.name === name),
    f.children[0]!,
  );

  const run = randomUUID();

  try {
    const turn = session.send('initial');

    await until('parent reply', () =>
      events.some(
        (e) => e.type === 'skills' && e.skills[0]?.name === 'result-1',
      ),
    );

    await emit({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
    });

    assert.equal((await turn).status, 'completed');

    await writeFile(
      join(f.cwd, 'task-outputs.json'),
      JSON.stringify({
        reviewer: familiarMarker({
          version: 1,
          conversation: binding.conversation,
          activation: binding.activation,
          run,
        }),
      }),
    );

    const tasks = [
      {
        task_id: 'reviewer',
        run_id: '1',
        task_type: 'local_bash',
        description: 'review',
      },
      {
        task_id: 'server',
        run_id: '1',
        task_type: 'local_bash',
        description: 'serve',
      },
    ];

    await emit({ type: 'system', subtype: 'background_tasks_changed', tasks });

    assert.equal(
      (
        await session.familiar!.report(
          { kind: 'familiar-register', run, name: 'check', runtime: 'codex' },
          Date.now() + 5000,
        )
      ).kind,
      'familiar-registered',
    );

    await session.familiar!.report(
      {
        kind: 'familiar-update',
        run,
        sequence: 0,
        progress: { status: 'running', model: 'gpt-6-astra', tools: 4 },
      },
      Date.now() + 5000,
    );

    await emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
    assert.equal(session.replied, false);

    const request = {
      id: 'native-approval',
      kind: 'approval' as const,
      title: 'Write file',
      detail: 'native approval',
    };

    assert.equal(
      (
        await session.familiar!.report(
          { kind: 'familiar-request', run, request },
          Date.now() + 5000,
        )
      ).kind,
      'familiar-request-pending',
    );

    const pending = events.find((event) => event.type === 'request');
    assert.ok(pending?.type === 'request');
    assert.equal(pending.request.survivesTurn, true);
    session.respond(pending.request.id, { decision: 'decline' });

    assert.deepEqual(
      await session.familiar!.report(
        { kind: 'familiar-request-poll', run, id: request.id },
        Date.now() + 5000,
      ),
      { kind: 'familiar-response', response: { decision: 'decline' } },
    );

    assert.deepEqual(
      events.flatMap((e) =>
        e.type === 'subagent'
          ? [[e.subagent.runtime, e.subagent.model, e.subagent.tools]]
          : [],
      ),
      [
        ['codex', undefined, 0],
        ['codex', 'gpt-6-astra', 4],
      ],
    );

    assert.equal(
      events.filter((e) => e.type === 'command' && e.command.familiars).length,
      1,
    );

    await session.close();

    const requests = (await jsonLines(join(f.cwd, 'wire.jsonl'))) as {
      request?: { subtype: string; task_id?: string };
    }[];

    assert.deepEqual(
      requests.flatMap((r) =>
        r.request?.subtype === 'stop_task' ? [r.request.task_id] : [],
      ),
      ['reviewer'],
    );

    await assert.rejects(
      session.familiar!.report(
        { kind: 'familiar-register', run, name: 'check', runtime: 'codex' },
        Date.now() + 5000,
      ),
      /unavailable/,
    );
  } finally {
    await session.close();
  }
});

test('native request IDs stay distinct between familiar runs and answers survive retries', async () => {
  const f = commands();
  f.start();
  await f.register();
  const other = randomUUID();
  f.start('other');

  f.outputs.set(
    'other',
    familiarMarker({
      version: 1,
      conversation: f.binding.conversation,
      activation: f.binding.activation,
      run: other,
    }),
  );

  await f.owner.report(
    { kind: 'familiar-register', run: other, name: 'other', runtime: 'codex' },
    Date.now() + 5000,
  );

  const request = {
    id: '7',
    kind: 'question' as const,
    title: 'Choose',
    detail: 'question',
    questions: [
      {
        id: 'answer',
        title: 'Choose',
        options: ['left', 'right'],
        multiple: false,
        secret: true,
      },
    ],
  };

  for (const run of [f.run, other]) {
    assert.equal(
      (
        await f.owner.report(
          { kind: 'familiar-request', run, request },
          Date.now() + 5000,
        )
      ).kind,
      'familiar-request-pending',
    );

    await f.owner.report(
      { kind: 'familiar-request', run, request },
      Date.now() + 5000,
    );
  }

  const requests = f.events.flatMap((e) =>
    e.type === 'request' ? [e.request] : [],
  );

  assert.equal(requests.length, 2);
  assert.notEqual(requests[0]!.id, requests[1]!.id);
  assert.deepEqual(requests[0]!.questions, request.questions);
  assert.equal(f.owner.respond('7', { decision: 'cancel' }), false);

  f.owner.respond(requests[1]!.id, {
    decision: 'accept',
    answers: { answer: ['right'] },
  });

  f.owner.respond(requests[0]!.id, { decision: 'decline' });
  f.owner.respond(requests[0]!.id, { decision: 'accept' });

  for (let count = 0; count < 2; count++) {
    assert.deepEqual(
      await f.owner.report(
        { kind: 'familiar-request-poll', run: f.run, id: '7' },
        Date.now() + 5000,
      ),
      { kind: 'familiar-response', response: { decision: 'decline' } },
    );

    assert.deepEqual(
      await f.owner.report(
        { kind: 'familiar-request-poll', run: other, id: '7' },
        Date.now() + 5000,
      ),
      {
        kind: 'familiar-response',
        response: { decision: 'accept', answers: { answer: ['right'] } },
      },
    );
  }

  await f.owner.report(
    { kind: 'familiar-request-resolved', run: f.run, id: '7' },
    Date.now() + 5000,
  );

  await f.owner.report(
    { kind: 'familiar-request-resolved', run: f.run, id: '7' },
    Date.now() + 5000,
  );

  assert.deepEqual(
    f.events.flatMap((e) => (e.type === 'request-resolved' ? [e.id] : [])),
    [requests[0]!.id],
  );

  await f.owner.close();

  assert.deepEqual(
    f.events.flatMap((e) => (e.type === 'request-resolved' ? [e.id] : [])),
    [requests[0]!.id, requests[1]!.id],
  );

  assert.equal(f.owner.respond(requests[1]!.id, { decision: 'cancel' }), false);
});

test('registration waits for backgrounding and a complete matching marker', async () => {
  const f = commands();
  assert.equal((await f.register()).kind, 'familiar-pending');
  f.start('review', '2', false);
  assert.equal((await f.register()).kind, 'familiar-pending');

  f.emit({
    ...reviewUpdate,
    patch: { is_backgrounded: true },
  });

  f.outputs.set('review', f.marker.trimEnd());
  assert.equal((await f.register()).kind, 'familiar-pending');
  f.outputs.set('review', f.marker);
  assert.equal((await f.register()).kind, 'familiar-registered');
  assert.equal((await f.register()).kind, 'familiar-registered');
  assert.equal(f.familiars().length, 1);
  assert.equal(f.familiars()[0]!.parent, 'parent');
  await f.owner.close();
});

test('a familiar in a foreground command is moved to the background and then registers', async () => {
  const f = commands();
  f.start('review', '2', false);
  f.start('other', '2', false);

  f.emit({
    subtype: 'task_started',
    task_id: 'bare',
    run_id: '2',
    task_type: 'local_bash',
    description: 'review',
    is_backgrounded: false,
  });

  f.outputs.set('bare', f.marker);

  f.outputs.set(
    'other',
    familiarMarker({
      version: 1,
      conversation: f.binding.conversation,
      activation: f.binding.activation,
      run: randomUUID(),
    }),
  );

  assert.equal((await f.register()).kind, 'familiar-pending');
  assert.deepEqual(f.backgrounded, ['toolu_review']);
  assert.equal(f.familiars().length, 0);

  f.emit({
    ...reviewUpdate,
    patch: { is_backgrounded: true },
  });

  assert.equal((await f.register()).kind, 'familiar-registered');
  assert.equal(f.familiars().length, 1);
  assert.equal(f.familiars()[0]!.status, 'running');
  assert.equal(f.familiars()[0]!.parent, 'parent');
  await f.owner.close();
});

test('a native task request that never answers rejects the registration at its deadline', async () => {
  for (const request of ['getTaskOutput', 'backgroundTasks'] as const) {
    const f = commands();
    f.start('review', '2', request === 'getTaskOutput');
    f.control[request] = () => new Promise<never>(() => {});

    await assert.rejects(
      f.owner.report(
        {
          kind: 'familiar-register',
          run: f.run,
          name: 'review',
          runtime: 'claude',
        },
        Date.now() + 200,
      ),
      /expired/,
    );

    assert.deepEqual(f.familiars(), []);
    await f.owner.close();
  }
});

test('completed foreground tasks release their state while active tasks can still become familiars', async () => {
  const f = commands();
  f.start('active', '2', false);

  for (let index = 0; index < 1000; index++) {
    const id = `finished-${index}`;
    f.start(id, '2', false);

    f.emit({
      subtype: 'task_updated',
      task_id: id,
      run_id: '2',
      patch: { status: 'completed' },
    });
  }

  assert.equal(f.owner['entries'].size, 1);

  f.emit({
    subtype: 'task_updated',
    task_id: 'active',
    run_id: '2',
    patch: { is_backgrounded: true },
  });

  f.outputs.set('active', f.marker);
  assert.equal((await f.register()).kind, 'familiar-registered');
  assert.equal(f.familiars().at(-1)!.status, 'running');
  await f.owner.close();
  assert.equal(f.familiars().at(-1)!.status, 'stopped');
  assert.equal(f.owner['entries'].size, 0);
});

test('one background command registers each familiar whose marker appears in its output and names them all', async () => {
  const f = commands();
  const second = randomUUID();
  f.start();
  assert.equal((await f.register()).kind, 'familiar-registered');

  f.outputs.set(
    'review',
    f.marker +
      familiarMarker({
        version: 1,
        conversation: f.binding.conversation,
        activation: f.binding.activation,
        run: second,
      }) +
      f.marker,
  );

  assert.equal(
    (
      await f.owner.report(
        {
          kind: 'familiar-register',
          run: second,
          name: 'second review',
          runtime: 'claude',
        },
        Date.now() + 5000,
      )
    ).kind,
    'familiar-registered',
  );

  const named = f.familiars().map(({ id }) => id);
  await f.owner.close();
  assert.deepEqual(f.stopped, ['review']);

  assert.partialDeepStrictEqual(f.events.at(-1), {
    command: { status: 'stopped', familiars: named },
  });

  assert.deepEqual(
    f.familiars().map(({ name, status }) => [name, status]),
    [
      ['review', 'running'],
      ['second review', 'running'],
      ['review', 'stopped'],
      ['second review', 'stopped'],
    ],
  );
});

test('two native commands cannot claim the same reported run', async () => {
  const f = commands();
  f.start();
  f.start('other');
  f.outputs.set('other', f.marker);
  await assert.rejects(f.register(), /more than one command/);
  assert.deepEqual(f.familiars(), []);
  await f.owner.close();
});

test('a task end or expired deadline during an output read prevents admission', async () => {
  for (const change of ['end', 'failed', 'expire', 'connection']) {
    const f = commands();
    f.emit(listedReview);
    const output = Promise.withResolvers<unknown>();
    f.control.getTaskOutput = () => output.promise;
    const deadline = Date.now() + 10_000;

    const registering = f.owner.report(
      {
        kind: 'familiar-register',
        run: f.run,
        name: 'review',
        runtime: 'codex',
      },
      deadline,
    );

    const now =
      change === 'expire'
        ? vi.spyOn(Date, 'now').mockReturnValue(deadline + 1)
        : undefined;

    if (change === 'end') f.emit(zeroExit);

    if (change === 'failed') {
      f.emit({ subtype: 'background_tasks_changed', tasks: [] });
      f.emit({ ...reviewUpdate, patch: { status: 'failed' } });
    }

    if (change === 'connection') void f.owner.stop();

    output.resolve({ output: f.marker });

    try {
      if (change === 'end' || change === 'failed')
        assert.equal((await registering).kind, 'familiar-pending');
      else
        await assert.rejects(
          registering,
          change === 'expire' ? /deadline|expired/ : /unavailable/,
        );

      assert.deepEqual(f.familiars(), []);
    } finally {
      now?.mockRestore();
      await f.owner.close();
    }
  }
});

test('stale native runs and repeated progress cannot revive a completed familiar', async () => {
  const f = commands();
  f.start();
  await f.register();

  f.emit({
    subtype: 'task_notification',
    task_id: 'review',
    run_id: '1',
    status: 'stopped',
  });

  await f.update(0);
  await f.update(0, 'failed');
  await f.update(1, 'completed');

  f.emit({
    ...reviewNotification,
    status: 'completed',
  });

  f.start();

  assert.deepEqual(
    f.familiars().map((s) => s.status),
    ['running', 'running', 'completed'],
  );

  assert.equal(f.familiars().at(-1)!.report, 'Full report');
  assert.deepEqual(f.familiars().at(-1)!.notices, ['MCP down']);
  await assert.rejects(f.update(2), /already ended/);
  f.start('review', '3');
  f.outputs.set('review', '');
  await assert.rejects(f.update(3), /not registered/);
  await f.owner.close();
});

test('a missing exit stops an unfinished familiar and fails its command', async () => {
  const f = commands();
  f.emit(listedReview);
  await f.register();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    f.emit({ subtype: 'background_tasks_changed', tasks: [] });
    vi.advanceTimersByTime(10_000);
    assert.equal(f.familiars().at(-1)!.status, 'stopped');
    const end = f.events.at(-1)!;
    assert.equal(end.type, 'command');
    assert.equal(end.command.status, 'failed');
    assert.match(end.command.error!, /without reporting its exit/);
  } finally {
    vi.useRealTimers();
  }
});

for (const dropped of [false, true])
  for (const status of ['completed', 'failed', 'failed update'])
    test(`a ${dropped ? 'dropped' : 'listed'} wrapper ending ${status} without a final report fails its familiar`, async () => {
      const f = commands();
      f.emit(listedReview);
      await f.register();

      if (dropped) f.emit({ subtype: 'background_tasks_changed', tasks: [] });

      assert.equal(f.familiars().at(-1)!.status, 'running');
      const update = status === 'failed update';

      const summary =
        status === 'failed'
          ? 'Review failed (exit code 2)'
          : 'Review completed';

      f.emit(
        update ? failedUpdate : { ...reviewNotification, status, summary },
      );

      // a failed update leaves the familiar listed until its exit
      assert.equal(f.familiars().at(-1)!.status, update ? 'running' : 'failed');

      if (status === 'failed')
        assert.partialDeepStrictEqual(f.events.at(-1), {
          command: { status, error: summary },
        });

      await f.owner.close();
    });

test("a familiar's own report after its stopped command replaces the stop mark once, and progress past the grace is refused", async () => {
  const f = commands();
  const clock = performance.now();
  const now = vi.spyOn(performance, 'now').mockReturnValue(clock);
  f.emit(listedReview);
  await f.register();

  f.emit({
    ...reviewNotification,
    status: 'stopped',
  });

  const stops = f.familiars().length;
  assert.equal(f.familiars().at(-1)!.status, 'stopped');
  now.mockReturnValue(clock + 9_999);
  assert.deepEqual(await f.update(0), { kind: 'familiar-updated' });
  assert.equal(f.familiars().length, stops);
  now.mockReturnValue(clock + 10_001);
  await assert.rejects(f.update(1), /already ended/);

  assert.deepEqual(
    await f.owner.report(
      { kind: 'familiar-request-resolved', run: f.run, id: 'question' },
      Date.now() + 5000,
    ),
    { kind: 'familiar-updated' },
  );

  assert.deepEqual(
    await f.owner.report(
      {
        kind: 'familiar-update',
        run: f.run,
        sequence: 1,
        progress: {
          status: 'stopped',
          report: 'Claude task stopped (SIGTERM).',
        },
      },
      Date.now() + 5000,
    ),
    { kind: 'familiar-updated' },
  );

  assert.equal(f.familiars().at(-1)!.status, 'stopped');
  assert.equal(f.familiars().at(-1)!.report, 'Claude task stopped (SIGTERM).');
  await assert.rejects(f.update(2, 'completed'), /already ended/);
  assert.equal(f.familiars().at(-1)!.report, 'Claude task stopped (SIGTERM).');
  now.mockRestore();
  await f.owner.close();
});

test("a familiar's reported effort reaches its entry through the control schema and a later snapshot without it clears it", async () => {
  const f = commands();
  f.start();
  assert.equal((await f.register('claude')).kind, 'familiar-registered');

  const update = (sequence: number, effort?: string) =>
    f.owner.report(
      familiarActionSchema.parse(
        JSON.parse(
          JSON.stringify({
            kind: 'familiar-update',
            run: f.run,
            sequence,
            progress: { status: 'running', model: 'claude-opus-5-5', effort },
          }),
        ),
      ),
      Date.now() + 5000,
    );

  await update(0, 'xhigh');
  assert.equal(f.familiars().at(-1)!.effort, 'xhigh');
  await update(1);
  assert.equal('effort' in f.familiars().at(-1)!, false);
  await f.owner.close();
});

test("a Claude session's Claude familiar registers under its own runtime", async () => {
  const f = commands();
  f.start();
  assert.equal((await f.register('claude')).kind, 'familiar-registered');
  assert.equal(f.familiars()[0]!.id, `claude-familiar/${f.run}`);
  assert.equal(f.familiars()[0]!.runtime, 'claude');
  await f.owner.close();
});

for (const finish of ['shutdown', 'timeout'])
  test(`a dropped plan review keeps its failure summary after ${finish}`, async () => {
    const f = await stagedReview(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      f.emit({ subtype: 'background_tasks_changed', tasks: [] });
      f.emit({ ...reviewUpdate, patch: { status: 'failed' } });
      await assert.rejects(f.register('claude', true), /already ended/);

      if (finish === 'timeout') vi.advanceTimersByTime(10000);

      await f.owner.stop();
      const failed = f.familiars().at(-1)!;
      assert.equal(failed.status, 'failed');
      f.emit(failedExit);
      const updated = f.familiars().at(-1)!;
      assert.equal(updated.id, failed.id);
      assert.equal(updated.status, 'failed');
      assert.match(updated.report!, /exit code 7/);
      assert.doesNotMatch(updated.report!, /without giving a reason/);
    } finally {
      vi.useRealTimers();
    }
  });
