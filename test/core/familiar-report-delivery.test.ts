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
    send: (prompt: string, options?: SendOptions) => {
      inputs.push({ prompt, options });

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

  const files = { closed: false, flush: done } as ConversationStore;
  const compaction = { pending: false } as Compaction;
  const watch = { ready: no, resume: noop, context: none };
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
      conversation: host.record,
      workspace: () => workspace as unknown as Workspace,
      conflict: none,
      deliveryHeld: no,
      display,
      beginActivity: (kind) =>
        Promise.resolve({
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
      prepareImages: () => Promise.resolve([]),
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
      task: none,
      opening: no,
      closed: no,
      replied: no,
      userRow: noop,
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
    delivery,
    turns,
    inputs,
    notices,
    snapshot: host.snapshot,
    report: () =>
      delivery.familiarReport(
        conversation,
        'reader',
        report,
        new AbortController().signal,
        'File review',
      ),
    pause: () => {
      delivery.automaticHeld = cancelled = true;
    },
  };
}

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
  assert.deepEqual(f.snapshot().queue, ['Keep the existing names.']);
  await f.delivery.send('Review @user-reference next.');

  assert.equal(
    f.inputs[1]?.prompt,
    'Keep the existing names.\nReview @user-reference next.',
  );

  assert.ok(!f.inputs[1]?.options?.context?.includes(report));
  assert.deepEqual(f.inputs[1]?.options?.familiarReports, [attributed]);
  await f.delivery.send('Finish.');
  assert.equal(f.inputs[2]?.options?.familiarReports, undefined);
});

test.each([
  { result: { ...interrupted, inputUnread: true }, retry: true, warn: false },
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
  'a queued report follows its receipt when the input fails ($result.familiarReportDelivery, unread $result.inputUnread)',
  async ({ result, retry, warn }) => {
    let first = true;

    const f = fixture(() => {
      const outcome = first ? result : completed;
      first = false;

      return Promise.resolve(outcome);
    });

    f.turns.retainFamiliarReport(attributed);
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

test.each(['unread', 'unconfirmed', 'consumed'] as const)(
  'a live report receipt of %s settles after the user pauses delivery',
  async (outcome) => {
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
    const reportDelivery = f.report();

    assert.equal(
      await within(steered.promise, 2000, 'the report steer'),
      attributed,
    );

    f.pause();
    finished.resolve(interrupted);
    await active;
    receipt.resolve(outcome);
    await reportDelivery;
    assert.equal(f.inputs.length, 1);
    assert.equal(f.delivery.drained, undefined);
    await f.delivery.send('Continue.');
    await f.delivery.send('Summarize.');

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
