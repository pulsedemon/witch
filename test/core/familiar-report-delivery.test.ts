import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  AgentSession,
  ReportDelivery,
  SendOptions,
  TurnResult,
} from '../../src/agents/types.js';
import { Attachments } from '../../src/core/attachments.js';
import type { Compaction } from '../../src/core/compaction.js';
import type { ConversationPauses } from '../../src/core/coordination/conversation-pauses.js';
import { PromptDelivery } from '../../src/core/prompt-delivery.js';
import type { MergeContinuation } from '../../src/core/repository/merge-continuation.js';
import type { PullRequestRepair } from '../../src/core/repository/pr-repair.js';
import type { FeedbackController } from '../../src/core/review/feedback-controller.js';
import type { RetainedReview } from '../../src/core/review/retained-review.js';
import { deferredInstruction } from '../../src/core/review/review-continuation.js';
import type { RuntimeSwitch } from '../../src/core/runtime-switch.js';
import type { AccountUsage } from '../../src/core/runtime/usage.js';
import type { SessionLink } from '../../src/core/session-link.js';
import { initialSnapshot, type Snapshot } from '../../src/core/snapshot.js';
import {
  applyDisplayUpdate,
  type ConversationRecord,
  type DisplayUpdate,
} from '../../src/core/state.js';
import { TurnRunner } from '../../src/core/turn-runner.js';
import type { Memory } from '../../src/memory/memory.js';
import type { Workspace } from '../../src/memory/workspace.js';
import type { ConversationStore } from '../../src/persistence/store.js';
import { TurnGate } from '../fixtures/agent.js';
import { when } from '../fixtures/coordinator.js';
import { claudeRoute, harness, settled } from '../fixtures/review-harness.js';
import { record } from '../fixtures/store.js';
import { within } from '../fixtures/within.js';

const report = 'The example uses @fixture-reference.';
const attributed = `File review from reader:\n${report}`;
const completed: TurnResult = { status: 'completed', text: '' };
const interrupted: TurnResult = { status: 'interrupted', text: '' };
const failed: TurnResult = { status: 'failed', text: '', error: 'Turn failed' };

function fixture(
  respond: () => Promise<TurnResult>,
  steerReport?: AgentSession['steerReport'],
) {
  const conversation: ConversationRecord = record(
    'conversation',
    '/project',
    'codex',
  );

  const reference = {
    id: 'native-session',
    model: 'fixture-model',
    hasHistory: false,
  };

  conversation.sessions.codex = reference;
  const inputs: { prompt: string; options?: SendOptions }[] = [];
  const notices: string[] = [];
  const noop = () => {};
  const no = () => false;
  const none = () => undefined;
  const done = () => Promise.resolve();
  let snapshot: Snapshot = { ...initialSnapshot([]), phase: 'idle' };
  let halted = false;
  let cancelled = false;

  const publish = (update: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...update };
  };

  const display = (row: DisplayUpdate) =>
    publish({ items: applyDisplayUpdate(snapshot.items, row) });

  const session = {
    closed: false,
    info: {
      ...reference,
      agent: conversation.agent,
      permissionMode: 'default',
    },
    usage: {},
    send: async (
      prompt: string,
      options?: SendOptions,
    ): Promise<TurnResult> => {
      const pending = options?.familiarReports;

      const familiarReports =
        typeof pending === 'function' ? await pending() : pending;

      if (familiarReports === false)
        return {
          status: 'interrupted',
          text: '',
          inputUnsent: true,
          familiarReportDelivery: 'unread',
        };

      inputs.push({
        prompt,
        options: {
          ...options,
          familiarReports: familiarReports?.length
            ? familiarReports
            : undefined,
        },
      });

      return respond();
    },
    steer: () => Promise.resolve(false),
    steerReport,
  } satisfies Pick<
    AgentSession,
    'closed' | 'info' | 'usage' | 'send' | 'steer' | 'steerReport'
  >;

  const link = {
    session,
    live: () => session,
    connect: () => Promise.resolve(session),
    onCompacted: () => noop,
    generation: 0,
  } as unknown as SessionLink;

  const scope = { global: 'global', project: 'project' };

  const memory = {
    scopePaths: () => Promise.resolve(scope),
    snapshot: () => Promise.resolve('Fixture memory.'),
  } satisfies Pick<Memory, 'scopePaths' | 'snapshot'>;

  const workspace = {
    root: '/project/memory',
    commit: done,
    isDirty: () => Promise.resolve(false),
  } satisfies Pick<Workspace, 'root' | 'commit' | 'isDirty'>;

  const files = {
    record: conversation,
    closed: false,
    flush: done,
  } as ConversationStore;

  const compaction = { pending: false } as Compaction;
  const watch = { ready: no, resume: noop, prompt: () => ({}) };
  const feedback = watch as unknown as FeedbackController;
  let activities = 0;

  const host = {
    snapshot: () => snapshot,
    files: () => files,
    record: () => conversation,
    current: () => conversation,
    cancelled: () => cancelled,
    halted: () => halted,
    publish,
    notice: (line: string) => notices.push(line),
    report: (error: unknown) => {
      throw error;
    },
    save: done,
    persist: noop,
    operate: async (operation: () => Promise<void>) => {
      halted = cancelled = false;
      publish({ phase: 'running' });

      try {
        await operation();
      } finally {
        publish({ phase: 'idle' });
      }
    },
  };

  const turns = new TurnRunner(
    {
      ...host,
      balance: (_, run) => run(),
      phasePending: () => false,
      conversation: host.record,
      workspace: () => workspace as unknown as Workspace,
      conflict: none,
      deliveryHeld: no,
      display,
      beginActivity: (kind) =>
        Promise.resolve({
          ownsWrites: () => true,
          activity: {
            id: String(++activities),
            agent: conversation.agent,
            kind,
            baseRevision: 'fixture-revision',
            startedAt: conversation.createdAt,
          },
          scope,
        }),
      steerQueued: done,
      prepareImages: (prompt) =>
        Promise.resolve(prompt.includes('[Image #1]') ? ['image-1.png'] : []),
      failed: (value) => (halted = value),
      acceptMemory: () => true,
    },
    memory as unknown as Memory,
    link,
    compaction,
    { context: none, others: noop } as unknown as AccountUsage,
    feedback,
  );

  const delivery = new PromptDelivery(
    {
      ...host,
      failed: noop,
      task: none,
      opening: no,
      stopAsked: no,
      closed: no,
      replied: no,
      userRow: () => noop,
      notice: noop,
      workspace: () => workspace as unknown as Workspace,
      reviews: {
        active: false,
        hold: undefined,
        request: noop,
        requested: undefined,
        takeRequest: () => undefined,
      },
      review: () => Promise.resolve(false),
    },
    new Attachments('/project'),
    link,
    turns,
    { beginStep: noop, stop: noop } as unknown as RuntimeSwitch,
    compaction,
    { resumeForPrompt: noop } as unknown as ConversationPauses,
    feedback,
    watch as unknown as PullRequestRepair,
    watch as unknown as MergeContinuation,
  );

  return {
    conversation,
    delivery,
    turns,
    inputs,
    notices,
    snapshot: host.snapshot,
    report: (
      checkTargets: RetainedReview['checkTargets'] = () =>
        Promise.resolve(undefined),
      name = 'reader',
      signal = new AbortController().signal,
    ) =>
      delivery.familiarReport(conversation, name, report, signal, {
        checkTargets,
        reportFile: `${name}.md`,
      }),
    pause: () => {
      delivery.automaticHeld = cancelled = true;
    },
  };
}

test('a completed report turn leaves the interrupted user turn a handoff continues, and announces its own completion', async () => {
  const results = [interrupted, completed];
  const f = fixture(() => Promise.resolve(results.shift()!));
  await f.delivery.send('Rename the column in [Image #1].');
  const userTurn = f.conversation.lastTurn;
  const row = f.snapshot().items.find(({ kind }) => kind === 'user');
  assert.ok(row);

  assert.deepEqual(userTurn, {
    id: '1',
    row: row.id,
    status: 'interrupted',
    images: ['image-1.png'],
  });

  await f.report();
  await f.delivery.drained;
  assert.deepEqual(f.inputs.at(-1)?.options?.familiarReports, [attributed]);
  assert.deepEqual(f.conversation.lastTurn, userTurn);
  assert.equal(f.snapshot().completedTurn, '2');
});

function deferredTag(options: SendOptions) {
  const { context } = options;
  assert.ok(context);
  assert.ok(context.includes(deferredInstruction));
  assert.ok(!context.includes(report));

  const scope =
    /only to review outcomes enclosed in <(deferred-review-[0-9a-f-]+)> and <\/\1>/.exec(
      context,
    );

  assert.ok(scope);

  return scope[1]!;
}

test('only deferred outcomes in a mixed batch carry the tag named in trusted context', async () => {
  const f = fixture(async () => completed);
  const { id } = f.conversation;
  f.delivery.automaticHeld = true;
  const first = 'Outcome of /review a.ts:\nfirst deferred';
  const ordinary = 'Outcome of /review a.ts:\nordinary';
  const second = 'Outcome of /review b.ts:\nsecond deferred';
  await f.report(async () => 'has stale targets', 'stale');
  f.turns.reports.retain(id, { text: first, deferred: true });
  await f.report();
  f.turns.reports.retain(id, { text: ordinary });
  f.turns.reports.retain(id, { text: second, deferred: true });
  await f.delivery.send('Read current reports.');
  const options = f.inputs[0]!.options!;
  const tag = deferredTag(options);

  assert.doesNotMatch(
    options.context!,
    /Outcome of \/review|first deferred|second deferred/,
  );

  assert.deepEqual(options.familiarReports, [
    `<${tag}>\n${first}\n</${tag}>`,
    attributed,
    ordinary,
    `<${tag}>\n${second}\n</${tag}>`,
  ]);
});

test('the compaction hook and fallback steer restore the tag on the dispatched review outcome', async (t) => {
  const { coordinator, claude } = await harness(t);
  const turns = coordinator['turns'];
  const gate = new TurnGate();
  claude.gate = gate;

  turns.reports.retain(coordinator.snapshot.conversation!.id, {
    text: report,
    deferred: true,
  });

  const turn = coordinator.send('Read the review.');

  try {
    await gate.entered;
    const input = claude.inputs.at(-1)!;
    const tag = deferredTag(input);
    assert.deepEqual(input.familiarReports, [`<${tag}>\n${report}\n</${tag}>`]);
    const { options } = claude.sessions.at(-1)!;
    const restored = await claude.compactionReaders.at(-1)!();
    assert.equal(deferredTag({ context: restored }), tag);
    options.onEvent({ type: 'compacted' });
    assert.equal(claude.contextSteers.length, 0);
    options.onEvent({ type: 'compacted' });
    await turns.contextResent;
    assert.equal(claude.contextSteers.length, 1);
    assert.equal(deferredTag({ context: claude.contextSteers[0] }), tag);
  } finally {
    gate.open();
    await turn;
  }
});

test.for(['setup', 'unread'] as const)(
  'a deferred outcome keeps its instruction on every retry after an interrupted continuation (%s)',
  async (stage) => {
    const unread: TurnResult = {
      ...interrupted,
      familiarReportDelivery: 'unread',
    };

    const results = [unread, completed, completed];

    if (stage === 'unread') results.unshift(unread);

    const f = fixture(async () => results.shift()!);

    const running = f.turns.continueReview(
      { argument: 'a.ts', outcome: [report], deferred: true },
      { pending: () => false, inputWaiting: () => false, refused: assert.fail },
    );

    if (stage === 'setup') f.pause();

    await running;
    const sent = f.inputs.length;
    assert.equal(sent, stage === 'setup' ? 0 : 1);
    await f.delivery.send('Retry.');
    await f.delivery.drained;
    await f.delivery.send('After receipt.');
    const outcome = `Outcome of /review a.ts:\n${report}`;
    const attempts = f.inputs.slice(sent);
    assert.equal(attempts.length, 3);

    for (const { options } of attempts.slice(0, 2)) {
      const tag = deferredTag(options!);

      assert.deepEqual(options!.familiarReports, [
        `<${tag}>\n${outcome}\n</${tag}>`,
      ]);
    }

    const after = attempts[2]!.options!;
    assert.equal(after.familiarReports, undefined);
    assert.ok(!after.context?.includes(deferredInstruction));
    assert.ok(!after.context?.includes(report));
  },
);

test('a failed report turn holds the user queue and retries the unread report with the next submission', async () => {
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<TurnResult>();
  let first = true;

  const f = fixture(() => {
    if (!first) return Promise.resolve(completed);

    first = false;
    started.resolve();

    return finished.promise;
  });

  await f.report();
  const drained = f.delivery.drained;
  assert.ok(drained);
  await within(started.promise, 2000, 'the report turn');
  await f.delivery.send('Keep the existing names.');
  finished.resolve({ ...failed, inputUnsent: true });
  await drained;
  assert.equal(f.inputs.length, 1);
  assert.equal(f.inputs[0]?.options?.typed, undefined);
  assert.deepEqual(f.snapshot().queue, ['Keep the existing names.']);
  await f.delivery.send('Review @user-reference next.');

  assert.equal(
    f.inputs[1]?.prompt,
    'Keep the existing names.\nReview @user-reference next.',
  );

  assert.ok(!f.inputs[1]?.options?.context?.includes(report));
  assert.deepEqual(f.inputs[1]?.options?.familiarReports, [attributed]);
  assert.equal(f.inputs[1]?.options?.typed, true);
  await f.delivery.send('Finish.');
  assert.equal(f.inputs[2]?.options?.familiarReports, undefined);
});

test.each([
  { result: { ...interrupted, inputUnread: true }, retry: true, warn: false },
  { result: failed, retry: false, warn: true },
  { result: interrupted, retry: false, warn: true },
  {
    result: {
      ...failed,
      inputUnsent: true,
      familiarReportDelivery: 'consumed',
    },
    retry: false,
    warn: false,
  },
  {
    result: {
      ...failed,
      inputUnsent: true,
      familiarReportDelivery: 'unconfirmed',
    },
    retry: false,
    warn: true,
  },
] satisfies { result: TurnResult; retry: boolean; warn: boolean }[])(
  'a queued report follows its receipt ($result.status, delivery $result.familiarReportDelivery, unread $result.inputUnread)',
  async ({ result, retry, warn }) => {
    let first = true;

    const f = fixture(() => {
      const outcome = first ? result : completed;
      first = false;

      return Promise.resolve(outcome);
    });

    f.delivery.automaticHeld = true;
    await f.report();
    f.delivery.automaticHeld = false;
    await f.turns.perform('First request.', 'turn', {});
    await f.turns.perform('Next request.', 'turn', {});

    assert.deepEqual(
      f.inputs.map(({ options }) => options?.familiarReports),
      [[attributed], retry ? [attributed] : undefined],
    );

    assert.deepEqual(
      f.notices.filter((line) => line.startsWith('Could not confirm delivery')),
      warn
        ? [
            `Could not confirm delivery of the completed familiar reports.\n${attributed}`,
          ]
        : [],
    );
  },
);

async function pendingSteer(
  checkTargets?: RetainedReview['checkTargets'],
  signal?: AbortSignal,
) {
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<TurnResult>();
  const steered = Promise.withResolvers<string>();
  const receipt = Promise.withResolvers<ReportDelivery>();
  let first = true;

  const f = fixture(
    () => {
      if (!first) return Promise.resolve(completed);

      first = false;
      started.resolve();

      return finished.promise;
    },
    (text) => {
      steered.resolve(text);

      return receipt.promise;
    },
  );

  const active = f.delivery.send('Review the changes.');
  await within(started.promise, 2000, 'the active user turn');
  const reportDelivery = f.report(checkTargets, 'reader', signal);

  assert.equal(
    await within(steered.promise, 2000, 'the report steer'),
    attributed,
  );

  return { f, finished, receipt, reportDelivery, active };
}

test.each(['unread', 'unconfirmed', 'consumed'] as const)(
  'a live report receipt of %s settles after the user pauses delivery',
  async (outcome) => {
    let checks = 0;

    const { f, finished, receipt, reportDelivery, active } = await pendingSteer(
      async () => {
        checks++;

        return undefined;
      },
    );

    assert.equal(checks, 1);
    f.pause();
    finished.resolve(interrupted);
    await active;
    receipt.resolve(outcome);
    await reportDelivery;
    assert.equal(f.inputs.length, 1);
    assert.equal(f.delivery.drained, undefined);
    await f.delivery.send('Continue.');
    await f.delivery.send('Summarize.');
    assert.equal(checks, outcome === 'unread' ? 2 : 1);

    assert.deepEqual(
      f.inputs.map(({ prompt, options }) => [prompt, options?.familiarReports]),
      [
        ['Review the changes.', undefined],
        ['Continue.', outcome === 'unread' ? [attributed] : undefined],
        ['Summarize.', undefined],
      ],
    );

    assert.deepEqual(
      f.notices.filter((line) => line.startsWith('Could not confirm delivery')),
      outcome === 'unconfirmed'
        ? [
            `Could not confirm delivery of the file review from reader.\n${report}`,
          ]
        : [],
    );
  },
);

test.each(['unread', 'unconfirmed'] as const)(
  'clear discards a late %s receipt and keeps the next report for the same conversation',
  async (outcome) => {
    const source = new AbortController();

    const { f, finished, receipt, reportDelivery, active } = await pendingSteer(
      undefined,
      source.signal,
    );

    finished.resolve(completed);
    await active;
    source.abort();
    f.turns.forget('conversation');
    f.delivery.automaticHeld = true;
    await f.report(undefined, 'new reader');
    receipt.resolve(outcome);
    await reportDelivery;
    await f.delivery.send('After clear.');

    assert.deepEqual(f.inputs.at(-1)?.options?.familiarReports, [
      `File review from new reader:\n${report}`,
    ]);

    assert.deepEqual(
      f.notices.filter((text) => text.includes('reader')),
      ['File review received from new reader'],
    );
  },
);

test('Escape during verification keeps the unsent user request with its unread report', async () => {
  const f = fixture(async () => completed);
  const checking = Promise.withResolvers<void>();
  let attempts = 0;
  f.delivery.automaticHeld = true;

  await f.report(async (signal) => {
    if (++attempts === 1) {
      checking.resolve();

      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }

    return undefined;
  });

  const dispatch = f.delivery.send('Carry this request.');
  await within(checking.promise, 2000, 'dispatch checking the targets');
  f.pause();
  await dispatch;
  assert.equal(f.inputs.length, 0);
  assert.deepEqual(f.snapshot().queue, ['Carry this request.']);
  await f.delivery.send('Resume now.');
  assert.equal(attempts, 2);

  assert.deepEqual(
    f.inputs.map(({ prompt, options }) => [prompt, options?.familiarReports]),
    [['Carry this request.\nResume now.', [attributed]]],
  );
});

test('a report arriving during verification gets checked and delivered in the next batch', async () => {
  const f = fixture(async () => completed);
  const checking = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const checks: string[] = [];
  f.delivery.automaticHeld = true;

  await f.report(async () => {
    checks.push('first');
    checking.resolve();
    await resume.promise;

    return undefined;
  }, 'first');

  const dispatch = f.delivery.send('Read the reports.');

  try {
    await within(checking.promise, 2000, 'first target check');

    await f.report(async () => {
      checks.push('second');

      return undefined;
    }, 'second');
  } finally {
    resume.resolve();
  }

  await dispatch;
  await f.delivery.send('Read any later report.');
  assert.deepEqual(checks, ['first', 'second']);

  assert.deepEqual(
    f.inputs.map(({ options }) => options?.familiarReports).filter(Boolean),
    [
      [`File review from first:\n${report}`],
      [`File review from second:\n${report}`],
    ],
  );
});

test('a later review changing an earlier target drops only the stale report', async () => {
  const f = fixture(async () => completed);
  let changed = false;
  f.delivery.automaticHeld = true;

  await f.report(
    async () => async () => (changed ? 'has a replaced target' : undefined),
    'first',
  );

  await f.report(async () => {
    changed = true;

    return undefined;
  }, 'second');

  await f.delivery.send('Read current reports.');

  assert.deepEqual(f.inputs.at(-1)?.options?.familiarReports, [
    `File review from second:\n${report}`,
  ]);

  assert.ok(
    f.notices.includes(
      'Review stopped: first has a replaced target · report first.md',
    ),
  );
});

test('a batched retry checks shared targets once and keeps changed reports out of native input', async () => {
  const f = fixture(async () => ({
    ...failed,
    familiarReportDelivery: 'unread',
  }));

  let checks = 0;

  const check = async () =>
    ++checks === 1 ? undefined : 'has a report from before the targets changed';

  f.delivery.automaticHeld = true;
  await f.report(check, 'first');
  await f.report(check, 'second');
  assert.equal(checks, 0);
  await f.delivery.send('Read the reports.');
  assert.equal(checks, 1);
  await f.delivery.send('Retry after the edit.');
  assert.equal(checks, 2);

  assert.deepEqual(
    f.inputs.map(({ options }) => options?.familiarReports),
    [
      [
        `File review from first:\n${report}`,
        `File review from second:\n${report}`,
      ],
      undefined,
    ],
  );

  assert.deepEqual(
    f.notices.filter((text) => text.startsWith('Review stopped:')),
    [
      'Review stopped: first has a report from before the targets changed · report first.md',
      'Review stopped: second has a report from before the targets changed · report second.md',
    ],
  );
});

test.for(['send', 'clear', 'reopen'] as const)(
  'a paused report survives an internal /review until %s',
  async (action, t) => {
    const h = await harness(t);
    const held = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    const originalReport = 'First review.\n```json\n{"findings":[]}\n```';
    h.state.routes = () => [claudeRoute];
    h.state.hold = held.promise;
    h.state.during = async () => dispatched.resolve();

    h.state.outcome = (round) =>
      round === 2
        ? { findings: [{ line: 1, blocking: false }] }
        : { report: originalReport };

    const reviewing = h.coordinator.review('plan.md');

    try {
      await dispatched.promise;
      await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
      await h.coordinator.interrupt();
      await reviewing;
      held.resolve();
      const reviewer = h.rounds[0]!.reviewers[0]!;

      await when(h.coordinator, () =>
        h.notices().includes(`File review received from ${reviewer.name}`),
      );

      await h.coordinator.review('plan.md');

      assert.ok(
        h.codex.inputs.some(({ prompt }) => prompt.includes('Witch review')),
      );

      assert.ok(
        h.codex.inputs.every(
          ({ familiarReports }) =>
            !familiarReports?.some((text) => text.includes(originalReport)),
        ),
      );

      if (action === 'clear') await h.coordinator.clear();

      if (action === 'reopen') {
        const id = h.coordinator.snapshot.conversation!.id;
        await h.coordinator.newConversation();
        await h.coordinator.send('Work in the other conversation.');
        await h.coordinator.selectConversation(id);
        const release = h.coordinator.holdPromptDelivery();
        const nextRound = h.rounds.length + 1;

        h.state.outcome = (round) =>
          round === nextRound
            ? { findings: [{ line: 2, blocking: false }] }
            : { findings: [] };

        h.state.during = async () => {
          h.state.during = undefined;
          await h.coordinator.send('Next user prompt.');
        };

        try {
          await h.coordinator.review('plan.md');
          assert.deepEqual(h.coordinator.snapshot.queue, ['Next user prompt.']);

          assert.ok(
            h.codex.inputs.every(
              ({ familiarReports }) =>
                !familiarReports?.some((text) => text.includes(originalReport)),
            ),
          );
        } finally {
          release();
        }

        await settled(h);
        assert.equal(h.codex.inputs.at(-1)?.prompt, 'Next user prompt.');
      } else await h.coordinator.send('Next user prompt.');

      const expected = `File review from ${reviewer.name}:\n${originalReport}`;

      assert.deepEqual(
        h.codex.inputs.at(-1)?.familiarReports,
        action === 'clear' ? undefined : [expected],
      );
    } finally {
      held.resolve();
      await reviewing;
    }
  },
);

test('a /review request is refused while a finished review waits to continue with expanded targets', async () => {
  let refusal: unknown;

  const f = fixture(() => {
    const parked = f.delivery as unknown as { continuing?: object };
    parked.continuing = { argument: 'b.ts', outcome: [], expansion: {} };

    try {
      void f.delivery.requestReview('a.ts');
    } catch (error) {
      refusal = error;
    }

    parked.continuing = undefined;

    return Promise.resolve(completed);
  });

  await f.delivery.send('work');
  await f.delivery.drained;
  assert.match(String(refusal), /waits to continue with expanded targets/);
});

test('a parked continuation leaves its binding unjudged while a prompt is queued', async () => {
  const f = fixture(() => Promise.resolve(completed));
  const continuation = { argument: 'a.ts', outcome: [] };

  const parked = f.delivery as unknown as {
    continuing?: object;
    checkReviewBinding(): Promise<string | undefined>;

    continueReview(continuation: object): Promise<boolean>;
  };

  parked.continuing = continuation;
  let checks = 0;

  parked.checkReviewBinding = () => {
    checks++;
    // a prompt queued during the check, before a lost binding is acted on
    Object.assign(f.snapshot(), { queue: [{ id: '1', text: 'restore' }] });

    return Promise.resolve('the branch changed');
  };

  assert.equal(await parked.continueReview(continuation), false);
  assert.equal(parked.continuing, continuation);
  assert.equal(await parked.continueReview(continuation), false);
  assert.equal(checks, 1);
});
