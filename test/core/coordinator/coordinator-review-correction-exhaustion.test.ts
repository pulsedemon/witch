import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { TurnResult } from '../../../src/agents/types.js';
import * as github from '../../../src/core/review/github-reviews.js';
import type { ReviewRequest } from '../../../src/core/review/review-host.js';
import {
  runRequestedReview,
  type ReviewContinuation,
} from '../../../src/core/review/review-continuation.js';
import * as binding from '../../../src/core/review/request-binding.js';
import { RuntimeSwitch } from '../../../src/core/runtime-switch.js';
import { TurnRunner } from '../../../src/core/turn-runner.js';
import { callControl } from '../../../src/persistence/control.js';
import { git as runGit } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { reading } from '../../fixtures/coordinator-exhaustion.js';
import { blockedWriter } from '../../fixtures/feedback-reviews.js';
import { git } from '../../fixtures/git.js';
import {
  blockedPrefix,
  checkPrefix,
  failing,
  setup as repair,
} from '../../fixtures/pr-repair.js';
import {
  setup,
  feedbackBatch,
  setupFeedback,
  setupRepair,
} from '../../fixtures/review-exhaustion.js';
import {
  follow,
  followUps,
  harness,
  reviewedDigests,
  settled,
  target,
} from '../../fixtures/review-harness.js';

const correction = 'Witch review:';
const usageStop = 'the correction turn ran out of usage';
const prepared = 'Correction report prepared for the refused turn';

/** Claude requests a review whose reviewers report one finding, then is refused for usage in the correction turn. */
async function refused(
  t: Parameters<typeof setup>[0],
  { blocking = true, memory = false } = {},
) {
  const h = await setup(t, memory);
  h.claude.exhaust = (prompt) => prompt.startsWith(correction);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking }] }
      : {};

  return h;
}

const reports = (input: { familiarReports?: readonly string[] }) =>
  (input.familiarReports ?? []).join('\n');

test('a refused blocker correction of a patch review continues on Codex through credits, and the fresh review settles the final contents', async (t) => {
  const h = await refused(t);
  await git(h.cwd, 'add', 'plan.md');
  await git(h.cwd, 'commit', '-qm', 'base');
  await h.setLines({ 15: 'changed' });
  await git(h.cwd, 'commit', '-qam', 'change line 15');

  h.codex.accountRead = async () => {
    const observedAt = Date.now();

    return {
      limits: [{ window: '7D', percent: 100, observedAt }],
      funding: {
        kind: 'credits',
        unlimited: false,
        available: true,
        observedAt,
      },
      creditBalance: { amount: '27', observedAt },
      creditAccess: { state: 'available', observedAt },
    };
  };

  const request = async () => {
    // the switch gives the destination a new control activation
    const reply = await callControl(await h.binding(), {
      kind: 'review',
      files: 'plan.md',
      outgoingPatch: await git(h.cwd, 'diff', 'HEAD^', 'HEAD'),
    });

    assert.equal(reply.kind === 'review' && reply.admitted, true);
  };

  let sourceCommit: string | undefined;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await request();

    if (prompt.startsWith(correction)) {
      await h.setLines({ 5: 'fixed by the source' });
      await git(h.cwd, 'commit', '-qam', 'source fix');
      sourceCommit = await git(h.cwd, 'rev-parse', 'HEAD');
      await h.setLines({ 6: 'partly fixed' });
    }
  };

  let handoff: { head: string; line: string; rounds: number } | undefined;

  h.codex.onSend = async () => {
    if (handoff) return;

    handoff = {
      head: await git(h.cwd, 'rev-parse', 'HEAD'),
      line: (await h.lines())[5]!,
      rounds: h.rounds.length,
    };

    await h.setLines({ 6: 'fixed by the destination' });
    await git(h.cwd, 'commit', '-qam', 'destination fix');
    await request();
  };

  await h.coordinator.send('Work');
  await when(h.coordinator, () => h.codex.inputs.length > 1);
  await settled(h);

  assert.deepEqual(handoff, {
    head: sourceCommit,
    line: 'partly fixed',
    rounds: 1,
  });

  assert.equal(h.correctionInputs().length, 1);
  assert.equal(followUps(h).length, 0);

  assert.deepEqual(
    h.codex.inputs.map((input) => input.purpose),
    ['review-continuation', 'review-continuation'],
  );

  const [first, fresh] = h.codex.inputs;
  const report = reports(first!);
  assert.ok(report.includes(usageStop));
  assert.ok(report.includes(prepared));
  assert.ok(report.includes(h.correctionReports()[0]!));

  assert.match(
    first!.prompt,
    /ran out of usage during this review's correction turn/,
  );

  assert.match(
    first!.prompt,
    /request a fresh \/review of the corrected contents/,
  );

  assert.ok(first!.prompt.includes(h.correctionPrompts()[0]!));
  assert.doesNotMatch(first!.prompt, /Do not rerun the completed review/);

  assert.ok(
    h
      .notices()
      .some((line) => /Continuing on codex.*usable credits/.test(line)),
  );

  assert.equal(h.rounds.length, 2);
  assert.match(reports(fresh!), /settled: round 1 found no blockers/);

  assert.deepEqual(reviewedDigests(fresh!.prompt, 'checkout'), {
    'plan.md': createHash('sha256')
      .update(await readFile(join(h.cwd, 'plan.md')))
      .digest('hex'),
  });
});

test('a refused correction of non-blocking findings carries its report without a patch', async (t) => {
  const h = await refused(t, { blocking: false });
  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.codex.inputs.length, 1);
  const report = reports(h.codex.inputs[0]!);
  assert.ok(report.includes(usageStop));
  assert.ok(report.includes(h.correctionReports()[0]!));
  assert.match(h.correctionReports()[0]!, /Non-blocking:\n- plan\.md:5/);
  assert.equal(h.rounds.length, 1);
});

test('no eligible destination leaves the refused correction report on the source for the next prompt', async (t) => {
  const h = await refused(t);
  h.codex.accountRead = reading(100);
  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);

  assert.ok(
    h.notices().some((line) => line.includes('no other runtime can continue')),
  );

  h.claude.exhaust = undefined;
  await h.coordinator.send('Next');
  await settled(h);
  const delivered = h.claude.inputs.at(-1)!.familiarReports!;
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0]!.includes(usageStop));
  assert.ok(delivered[0]!.includes(h.correctionReports()[0]!));
  assert.equal(followUps(h).length, 0);
});

test('a second refusal ends the correction handoff on the destination', async (t) => {
  const h = await refused(t);
  h.codex.exhaust = () => true;
  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'codex');
  assert.equal(h.codex.inputs.length, 1);

  assert.ok(
    h.notices().some((line) => line.includes('codex is also out of usage')),
  );
});

test('a prompt queued during the refused correction runs on Codex ahead of the continuation', async (t) => {
  const h = await refused(t);
  h.claude.refuseSteer = true;
  const unowned: string[][] = [];

  h.coordinator.subscribe(() => {
    const { phase, queue, queueOwned } = h.coordinator.snapshot;

    if (phase === 'idle' && queue.includes('Queued') && !queueOwned)
      unowned.push([...queue]);
  });

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await h.request();

    if (prompt.startsWith(correction)) await h.coordinator.send('Queued');
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.deepEqual(unowned, []);

  assert.deepEqual(
    h.codex.inputs.map(({ prompt, purpose }) =>
      purpose === 'review-continuation' ? purpose : prompt,
    ),
    ['Queued', 'review-continuation'],
  );

  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
});

test('Escape at the idle after the refusal keeps the report and switches nothing', async (t) => {
  const h = await refused(t);
  h.claude.refuseSteer = true;
  let stopped = false;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await h.request();

    if (prompt.startsWith(correction)) await h.coordinator.send('Queued');
  };

  h.coordinator.subscribe(() => {
    if (
      stopped ||
      h.coordinator.snapshot.phase !== 'idle' ||
      !h.notices().some((line) => line.includes(usageStop))
    )
      return;

    stopped = true;
    void h.coordinator.interrupt();
  });

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(stopped, true);
  assert.equal(h.codex.inputs.length, 0);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
  assert.equal(h.coordinator.snapshot.queueOwned, false);
  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
});

test.for(['turn', 'compaction'] as const)(
  'Escape while the refused %s settles keeps the usage stop and the prepared report',
  async (stage, t) => {
    const h = await refused(t);

    const finish = TurnRunner.prototype as unknown as {
      finishActivity(activity: unknown, result: TurnResult): Promise<void>;
    };

    const original = finish.finishActivity;
    let stopped = false;

    vi.spyOn(finish, 'finishActivity').mockImplementation(async function (
      this: unknown,
      ...args
    ) {
      if (!stopped && args[1].status === 'failed' && args[1].exhausted) {
        stopped = true;
        void h.coordinator.interrupt();
      }

      return original.apply(this, args);
    });

    h.claude.onSend = async (prompt) => {
      if (prompt !== 'Work') return;

      await h.request();

      if (stage === 'compaction') {
        h.claude.exhaust = undefined;
        h.claude.turnUsage = { context: 98 };
        h.claude.exhaustCompaction = true;
      }
    };

    await h.coordinator.send('Work');
    await settled(h);
    assert.equal(stopped, true);
    assert.equal(h.codex.inputs.length, 0);
    h.claude.exhaust = undefined;
    await h.coordinator.send('Next');
    await settled(h);
    const delivered = reports(h.claude.inputs.at(-1)!);
    assert.ok(delivered.includes(usageStop));
    assert.ok(delivered.includes(prepared));
    assert.match(delivered, /Blocking:\n1\. plan\.md:5/);
  },
);

test('a checkout that leaves the requesting branch during the refused correction stops the switch', async (t) => {
  const h = await refused(t);

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await h.request();

    if (prompt.startsWith(correction))
      await git(h.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');

  assert.ok(
    h
      .notices()
      .some((line) => line.includes('the branch that requested the review')),
  );

  h.claude.exhaust = undefined;
  await h.coordinator.send('Next');
  await settled(h);
  assert.ok(reports(h.claude.inputs.at(-1)!).includes(usageStop));
});

function holdSwitchForMemory(h: Awaited<ReturnType<typeof setup>>) {
  const { session, options } = h.claude.sessions.at(-1)!;
  const close = session.close.bind(session);

  vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
    await writeFile(
      join(options.memoryDirectories[1]!, 'late.md'),
      'late note',
    );

    await close(stop);
  });
}

test('a checkout that leaves the requesting branch during a memory decision stops the retried switch', async (t) => {
  const h = await setup(t, true);
  h.claude.exhaust = (prompt) => prompt.startsWith(correction);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : {};

  holdSwitchForMemory(h);
  await h.coordinator.send('Work');
  assert.equal(h.coordinator.snapshot.phase, 'recovery');
  await git(h.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  await h.coordinator.recoverMemory('accept');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');

  assert.ok(
    h
      .notices()
      .some((line) => line.includes('the branch that requested the review')),
  );
});

/** a review run through the coordinator with the callback that lets a refused correction continue elsewhere. */
function switching() {
  const outcome: string[] = [];
  const refusals: TurnResult[] = [];
  let deferredStops = 0;

  const request: ReviewRequest = {
    retain: (text) => outcome.push(text),
    finalCorrection: () => {},
    deferredStop: () => deferredStops++,
    correctionExhausted: (result) => refusals.push(result),
  };

  return {
    request,
    refusals,
    text: () => outcome.join('\n'),
    deferredStops: () => deferredStops,
  };
}

test('a refused mechanical correction keeps the failures it was sent', async (t) => {
  const h = await harness(t, {
    plan: `${['one', 'two \u2014 dash', ...target.slice(2)].join('\n')}\n`,
  });

  h.claude.exhaust = (prompt) => prompt.startsWith(correction);
  const { request, refusals, text } = switching();
  assert.equal(await h.coordinator.review('plan.md', request), false);
  assert.equal(refusals.length, 1);
  assert.equal(h.rounds.length, 0);
  assert.ok(text().includes(usageStop));
  assert.ok(text().includes(h.correctionReports()[0]!));
  assert.match(h.correctionReports()[0]!, /plan\.md:2/);
});

test('a refused final correction lists each deferred finding and excluded decline once and keeps the deferral rule', async (t) => {
  const h = await harness(t);
  await git(h.cwd, 'add', 'plan.md');
  await git(h.cwd, 'commit', '-qm', 'base');
  await h.setLines({ 15: 'changed' });
  await git(h.cwd, 'commit', '-qam', 'change line 15');
  const decision = 'The user chose to keep line 5.';
  const evidence = 'Only line 15 changed and it affects neither line.';

  const declined = [
    { blocker: 1, reason: `${decision} ${evidence}`, cause: true },
    { blocker: 2, reason: evidence, cause: true },
  ];

  h.claude.reply = (prompt) =>
    prompt.startsWith('Witch review: this round')
      ? `\`\`\`json\n${JSON.stringify({ declined })}\n\`\`\``
      : undefined;

  h.claude.exhaust = (prompt) =>
    prompt.startsWith("Witch review: this review's");

  h.state.outcome = (round, { runtime }) => {
    if (round === 1)
      return runtime === 'claude'
        ? { findings: [5, 7].map((line) => ({ line, blocking: true })) }
        : { findings: [{ line: 9, blocking: false }] };

    return {
      verdicts: [
        { blocker: 2, verdict: 'declined', evidence, causeOnly: true },
        runtime === 'claude'
          ? { blocker: 1, verdict: 'declined', evidence, causeOnly: true }
          : { blocker: 1, verdict: 'declined', evidence: decision },
      ],
    };
  };

  const { request, refusals, text, deferredStops } = switching();

  assert.equal(
    await h.coordinator.review('plan.md', {
      ...request,
      admittedHead: await git(h.cwd, 'rev-parse', 'HEAD'),
      outgoingPatch: await git(h.cwd, 'diff', 'HEAD^', 'HEAD'),
    }),
    false,
  );

  assert.equal(refusals.length, 1);
  assert.equal(deferredStops(), 1);
  const final = h.correctionReports()[1]!;
  assert.match(final, /Declines excluded from this correction/);
  assert.ok(text().includes(final));

  for (const once of [decision, 'issue on line 9', 'issue on line 7'])
    assert.equal(text().split(once).length - 1, 1, once);
});

type RefusedReview = Awaited<ReturnType<typeof refused>>;

async function typed(h: RefusedReview) {
  const release = h.coordinator.holdPromptDelivery();

  try {
    return await h.coordinator.review('plan.md');
  } finally {
    release();
  }
}

function queueDuringCorrection(h: RefusedReview) {
  h.claude.refuseSteer = true;

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(correction)) await h.coordinator.send('Queued');
  };
}

function checkOutcome(
  h: RefusedReview,
  input: RefusedReview['claude']['inputs'][number],
) {
  const report = reports(input);
  const original = h.correctionReports()[0]!;
  assert.ok(original);
  assert.ok(report.includes(usageStop));
  assert.ok(report.includes(original));

  for (const line of [usageStop, original]) {
    assert.ok(!input.prompt.includes(line));

    if (input.purpose !== 'review-continuation')
      assert.ok(!input.context?.includes(line));
  }
}

test('a typed review hands the refused correction to Codex once without requesting another review', async (t) => {
  const h = await refused(t);
  assert.equal(await typed(h), 'parked');
  await settled(h);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'codex');
  assert.equal(h.codex.inputs.length, 1);
  const input = h.codex.inputs[0]!;
  assert.equal(input.purpose, 'review-continuation');
  assert.match(input.prompt, /^Continue the \/review the user typed/);
  assert.ok(input.prompt.includes(h.correctionPrompts()[0]!));
  assert.match(input.prompt, /reply requirements no longer apply/);
  assert.match(input.prompt, /tell the user what you fixed and declined/);
  assert.match(input.prompt, /did not re-review the corrections/);

  assert.doesNotMatch(
    input.prompt,
    /request a fresh \/review|neither does any clause against starting a review/i,
  );

  assert.equal(h.rounds.length, 1);
  checkOutcome(h, input);
  await h.coordinator.send('Next');
  await settled(h);
  const next = h.codex.inputs.at(-1)!;
  assert.equal(next.prompt, 'Next');

  for (const line of [usageStop, h.correctionReports()[0]!]) {
    assert.ok(!next.context?.includes(line));
    assert.ok(!reports(next).includes(line));
  }
});

test('a prompt queued during a typed correction runs on the destination before the continuation', async (t) => {
  const h = await refused(t);
  queueDuringCorrection(h);
  await typed(h);
  await settled(h);
  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));

  assert.deepEqual(
    h.codex.inputs.map(({ prompt, purpose }) =>
      purpose === 'review-continuation' ? purpose : prompt,
    ),
    ['Queued', 'review-continuation'],
  );
});

test.for(['Escape', 'no destination'] as const)(
  'a typed refusal keeps the report and queued input on the source after %s',
  async (reason, t) => {
    const h = await refused(t);
    queueDuringCorrection(h);

    if (reason === 'no destination') h.codex.accountRead = reading(100);

    const release = h.coordinator.holdPromptDelivery();
    assert.equal(await h.coordinator.review('plan.md'), 'parked');

    if (reason === 'Escape') await h.coordinator.interrupt();

    release();
    await settled(h);
    assert.equal(h.codex.inputs.length, 0);
    assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
    assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
    assert.equal(h.coordinator.snapshot.queueOwned, false);
    assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
    h.claude.exhaust = undefined;
    await h.coordinator.send('Next');
    await settled(h);
    const next = h.claude.inputs.at(-1)!;
    assert.equal(next.prompt, 'Queued\nNext');
    checkOutcome(h, next);

    assert.match(
      next.context!,
      /Witch did not continue after the \/review the user typed/,
    );
  },
);

test('a typed refusal cannot replace a parked requested review', async (t) => {
  const h = await refused(t);
  const finding = h.state.outcome;
  let release!: () => void;
  h.state.outcome = () => ({});

  h.state.during = async () => {
    release = h.coordinator.holdPromptDelivery();
  };

  await h.coordinator.send('Work');
  await settled(h);
  h.state.during = undefined;
  h.state.outcome = (_, reviewer) => finding(1, reviewer);
  assert.equal(await h.coordinator.review('plan.md'), false);
  release();
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  h.claude.exhaust = undefined;
  await h.coordinator.send('Next');
  await settled(h);
  const next = h.claude.inputs.at(-1)!;
  assert.match(reports(next), /settled: round 1 found no blockers/);
  assert.ok(!reports(next).includes(h.correctionReports()[0]!));
  assert.match(next.context!, /round 1 did not complete/);
});

test('a busy typed review refuses before reading the checkout', async (t) => {
  const h = await refused(t);
  const read = vi.spyOn(binding, 'readRequestBinding');
  let refusal: unknown;

  h.claude.onSend = async () => {
    refusal = await h.coordinator
      .review('plan.md')
      .catch((error: unknown) => error);
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.match(String(refusal), /Stop the current operation first/);
  assert.equal(read.mock.calls.length, 0);
  assert.equal(h.rounds.length, 0);
});

test('an unrelated unfinished native run leaves a typed checkout read active', async (t) => {
  const h = await refused(t);
  const emit = h.claude.sessions.at(-1)!.options.onEvent;
  const read = binding.readRequestBinding;

  vi.spyOn(binding, 'readRequestBinding').mockImplementationOnce(
    (cwd, signal) => {
      emit({ type: 'running', running: true });
      emit({ type: 'running', running: false, run: 'unfinished' });

      return read(cwd, signal);
    },
  );

  assert.equal(await typed(h), 'parked');
  await settled(h);
  checkOutcome(h, h.codex.inputs[0]!);
});

test('Escape releases a typed review without waiting for the checkout read', async (t) => {
  const h = await refused(t);
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<binding.RequestBinding>();

  vi.spyOn(binding, 'readRequestBinding').mockImplementationOnce(
    (_, signal) => {
      entered.resolve(signal);

      return release.promise;
    },
  );

  const reviewing = typed(h);
  const signal = await entered.promise;
  const native = Promise.withResolvers<void>();
  const { session } = h.claude.sessions.at(-1)!;

  const interrupted = vi
    .spyOn(session, 'interrupt')
    .mockReturnValueOnce(native.promise);

  const stopping = h.coordinator.interrupt();

  try {
    assert.ok(signal.aborted);
    assert.equal(await reviewing, false);
    assert.equal(interrupted.mock.calls.length, 1);
    native.resolve();
    await stopping;
    assert.equal(h.rounds.length, 0);
    assert.equal(await typed(h), 'parked');
    await settled(h);

    assert.deepEqual(
      h.codex.inputs.map(({ purpose }) => purpose),
      ['review-continuation'],
    );
  } finally {
    native.resolve();
    release.reject(new Error('checkout cleanup failed'));
  }

  await when(h.coordinator, () =>
    h.notices().includes('Review HEAD cleanup failed: checkout cleanup failed'),
  );
});

test('an unread typed correction keeps its report through the exhausted source exit', async (t) => {
  const h = await refused(t);
  const { session, options } = h.claude.sessions.at(-1)!;
  const send = session.send.bind(session);

  vi.spyOn(session, 'send').mockImplementationOnce(async (...args) => {
    const result = await send(...args);
    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'exhausted', limit: result.limit });
    await session.close();

    return {
      ...result,
      inputUnread: true,
      limit: undefined,
      familiarReportDelivery: 'unread',
    };
  });

  const release = h.coordinator.holdPromptDelivery();
  const reviewing = h.coordinator.review('plan.md');

  await when(h.coordinator, () =>
    h.notices().some((line) => line.includes(usageStop)),
  );

  options.onEvent({ type: 'closed' });
  assert.equal(await reviewing, 'parked');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  release();
  await settled(h);

  assert.deepEqual(
    h.codex.inputs.map(({ purpose }) => purpose),
    ['review-continuation'],
  );

  checkOutcome(h, h.codex.inputs[0]!);
});

test('queued input waits for the typed switch to recheck the checkout after memory recovery', async (t) => {
  const h = await refused(t, { memory: true });
  holdSwitchForMemory(h);
  await typed(h);

  await when(
    h.coordinator,
    () =>
      h.coordinator.snapshot.phase === 'recovery' &&
      !h.coordinator.snapshot.automatic,
  );

  const check = binding.reviewCheckoutLost;

  vi.spyOn(binding, 'reviewCheckoutLost').mockImplementationOnce(
    async (...args) => {
      await h.coordinator.send('Queued');

      return check(...args);
    },
  );

  await h.coordinator.recoverMemory('accept');
  await settled(h);

  assert.deepEqual(
    h.codex.inputs.map(({ prompt, purpose }) =>
      purpose === 'review-continuation' ? purpose : prompt,
    ),
    ['Queued', 'review-continuation'],
  );

  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
});

test('an unfinished native run cancels the deferred switch and leaves queued input for the user', async (t) => {
  const h = await refused(t);
  queueDuringCorrection(h);
  const check = binding.reviewCheckoutLost;
  const emit = h.claude.sessions.at(-1)!.options.onEvent;

  vi.spyOn(binding, 'reviewCheckoutLost').mockImplementationOnce(
    async (...args) => {
      emit({ type: 'running', running: true });

      return check(...args);
    },
  );

  await typed(h);
  await settled(h);
  assert.equal(h.coordinator.snapshot.queueOwned, true);
  emit({ type: 'running', running: false, run: 'unfinished' });
  await settled(h);
  assert.equal(h.coordinator.snapshot.queueOwned, false);
  assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
  assert.equal(h.codex.inputs.length, 0);
  assert.ok(h.claude.inputs.every(({ prompt }) => prompt !== 'Queued'));
});

test.for(['native run', 'source reservation'] as const)(
  'a %s starting during the checkout check delays the typed switch',
  async (hold, t) => {
    const h = await refused(t);
    const check = binding.reviewCheckoutLost;
    let release!: () => void;

    vi.spyOn(binding, 'reviewCheckoutLost').mockImplementationOnce(
      async (...args) => {
        if (hold === 'source reservation')
          release = h.coordinator.reserveSource();
        else {
          const emit = h.claude.sessions.at(-1)!.options.onEvent;
          emit({ type: 'running', running: true });

          release = () =>
            emit({ type: 'running', running: false, run: 'completed' });
        }

        return check(...args);
      },
    );

    await typed(h);
    await settled(h);
    assert.equal(h.codex.inputs.length, 0);
    assert.equal(h.claude.sessions.at(-1)!.session.closed, false);
    release();
    await when(h.coordinator, () => h.codex.inputs.length > 0);
    await settled(h);

    assert.deepEqual(
      h.codex.inputs.map(({ purpose }) => purpose),
      ['review-continuation'],
    );
  },
);

test('a correction that fails without a usage refusal still drops the continuation', async (t) => {
  const h = await refused(t);
  h.claude.exhaust = undefined;

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await h.request();

    if (prompt.startsWith(correction)) h.claude.failNext = true;
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  assert.equal(followUps(h).length, 0);
  assert.ok(h.notices().some((line) => /round 1 did not complete/.test(line)));
});

test.for(['failed-check', 'blocked-merge'] as const)(
  'a %s repair with no other runtime keeps the correction on its source',
  async (kind, t) => {
    const s = await repair(t);
    const source = s.c.snapshot.conversation!.agent;
    s.x.coordination.router = async () => ({ kind: 'route', routes: [] });
    const resume = vi.spyOn(RuntimeSwitch.prototype, 'continueAfterExhaustion');
    await writeFile(join(s.cwd, 'plan.md'), 'one \u2014 two\n');
    const blocked = kind === 'blocked-merge';

    s.x.a.onSend = async (prompt) => {
      if (prompt.startsWith(blocked ? blockedPrefix : checkPrefix))
        await s.requestReview(false);
    };

    s.x.a.exhaust = (prompt) => prompt.startsWith(correction);
    s.observe(blocked ? s.blockedRead() : failing(s));
    await s.quiet();
    const notices = s.notices().join('\n');

    assert.ok(
      s.x.a.inputs.some(({ prompt }) => prompt.startsWith(correction)),
      notices,
    );

    assert.equal(s.c.snapshot.conversation!.agent, source);

    if (blocked) {
      assert.equal(resume.mock.calls.length, 0);
      assert.match(notices, /round 1 did not complete/);

      return;
    }

    assert.equal(resume.mock.calls.length, 1);
    assert.ok(notices.includes(usageStop), notices);
    assert.doesNotMatch(notices, /round 1 did not complete/);
    s.x.a.exhaust = undefined;
    await s.c.send('Next');
    await s.quiet();

    const retained = reports(
      s.x.a.inputs.find(({ prompt }) => prompt === 'Next')!,
    );

    assert.ok(retained.includes(prepared));
    assert.match(retained, /plan\.md:1/);
  },
);

async function offerCorrection(
  origin: Omit<binding.PendingCapture, 'read' | 'capture'>,
) {
  const continuation: ReviewContinuation = {
    argument: 'plan.md',
    outcome: [],
    binding: { cwd: '/project' },
  };

  const captured = { binding: continuation.binding, tip: 'tip' };
  const refusal: TurnResult = { status: 'failed', exhausted: true, text: '' };
  const switching = vi.fn();

  const result = await runRequestedReview(
    continuation,
    {
      agent: 'claude',
      ...(origin.expansion && { expandedBase: 'base' }),
    },
    {
      ...origin,
      read: Promise.resolve(captured),
      capture: new AbortController(),
    },
    captured,
    async ({ correctionExhausted }) => {
      correctionExhausted?.(refusal, {
        instruction: 'fix it',
        report: 'report',
      });

      return false;
    },
    switching,
  );

  return { continuation, result, refusal, switching };
}

test.for(['batch', 'conflict', 'successor'] as const)(
  'a %s review offers the correction handoff',
  async (owner) => {
    const { continuation, result, refusal, switching } = await offerCorrection(
      owner === 'conflict'
        ? { conflict: { published: 'published', head: 'tip' } }
        : {
            batch: feedbackBatch(),
            priorOutcome: owner === 'successor' ? 'Earlier outcome' : undefined,
          },
    );

    assert.equal(switching.mock.calls.length, 1);

    assert.deepEqual(continuation.handoff, {
      kind: 'correction',
      instruction: 'fix it',
    });

    assert.equal(result.exhausted, refusal);
  },
);

test('an expanded verification takes no correction handoff', async () => {
  const texts = { 'plan.md': 'reviewed' };

  const { continuation, result, switching } = await offerCorrection({
    batch: feedbackBatch(),
    expansion: {
      root: '/project',
      tip: 'discovery',
      corrected: texts,
      discovery: {
        texts,
        blockers: [
          {
            file: 'plan.md',
            line: 1,
            blocking: true,
            summary: 'missing document',
            correction: 'add guide.md',
          },
        ],
        declined: [],
      },
    },
  });

  assert.equal(switching.mock.calls.length, 0);
  assert.equal(continuation.handoff, undefined);
  assert.equal(result.exhausted, undefined);
});

async function feedbackCorrection(
  t: Parameters<typeof setupFeedback>[0],
  successor = false,
) {
  const h = await setupFeedback(t, successor);

  vi.spyOn(github, 'readGitHubReviews').mockImplementation(async () =>
    structuredClone(h.source),
  );

  const reviews = vi.spyOn(h.coordinator, 'review');

  h.claude.exhaust = (prompt) =>
    prompt.startsWith(successor ? follow : correction);

  h.state.outcome = (round, { runtime }) =>
    round === (successor ? 2 : 1) && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : {};

  h.claude.onSend = async (prompt) => {
    if (
      prompt.startsWith('Witch started this turn to handle review feedback')
    ) {
      await h.setLines({ 5: 'source change' });
      await h.commit('apply feedback');
      await h.request();
    } else if (successor && prompt.startsWith(follow)) await h.request();
  };

  return { ...h, reviews };
}

test('a refused correction of a feedback review continues the batch on Codex, which requests a fresh review of it', async (t) => {
  const h = await feedbackCorrection(t);

  const write = blockedWriter(
    async () => (await h.f.store.records()).records[0]!.copilotReviews![0]!,
  );

  let amended = '';

  h.codex.onSend = async (prompt) => {
    if (!prompt.startsWith(follow)) return;

    if (amended) return write('push unavailable');

    await h.setLines({ 5: 'corrected' });
    await h.at('commit', '-qa', '--amend', '--no-edit');
    amended = await h.at('rev-parse', 'HEAD');
    await h.request();
  };

  assert.equal(await h.coordinator.feedback.observe(h.source), true);
  await settled(h);

  assert.equal(
    h.coordinator.snapshot.conversation!.agent,
    'codex',
    h.notices().join('\n'),
  );

  const [first, fresh] = h.codex.inputs;

  assert.match(
    first!.prompt,
    /ran out of usage during this review's correction turn/,
  );

  assert.match(
    first!.prompt,
    /A discovery correction records this under "expand"/,
  );

  assert.doesNotMatch(
    first!.prompt,
    /make authorized fixes even outside the targets/,
  );

  assert.match(
    first!.prompt,
    /leave the batch unpushed and record the affected findings as blocked/,
  );

  assert.match(
    first!.prompt,
    /without pushing, posting fix replies or writing the result file/,
  );

  assert.match(
    first!.prompt,
    /The review-feedback turn this continues had this instruction:/,
  );

  assert.ok(
    first!.prompt.endsWith(
      'The refused correction turn had this instruction:\n' +
        h.correctionPrompts()[0],
    ),
  );

  assert.ok(reports(first!).includes(usageStop));
  assert.ok(reports(first!).includes(prepared));
  assert.ok(reports(first!).includes(h.correctionReports()[0]!));
  assert.doesNotMatch(h.notices().join('\n'), /round 1 did not complete/);

  const ids = h.reviews.mock.calls.map(
    ([, request]) => request?.feedback?.batch.id,
  );

  assert.ok(ids[0]);
  assert.deepEqual(ids, [ids[0], ids[0]]);
  assert.equal(h.rounds.length, 2);
  assert.match(reports(fresh!), /settled: round 1 found no blockers/);
  const { stdout } = await runGit('-C', h.cwd, 'show', amended + ':plan.md');

  assert.deepEqual(reviewedDigests(fresh!.prompt, 'commit'), {
    'plan.md': createHash('sha256').update(stdout).digest('hex'),
  });

  assert.equal(h.correctionInputs().length, 1);

  assert.ok(
    !h.codex.inputs.some((input) => input.prompt.startsWith(correction)),
  );
});

test("a refused correction of a check repair's review continues the repair on Codex", async (t) => {
  const h = await setupRepair(t);
  const plan = join(h.cwd, 'plan.md');
  await writeFile(plan, 'one \u2014 two\n');
  h.claude.exhaust = (prompt) => prompt.startsWith(correction);

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(checkPrefix)) await h.request();
  };

  h.codex.onSend = async () => {
    if (h.codex.inputs.length !== 1) return;

    await writeFile(plan, 'one, two\n');
    await h.commit('fix punctuation');
    await h.request();
  };

  h.observe();
  await settled(h);

  assert.equal(
    h.coordinator.snapshot.conversation!.agent,
    'codex',
    h.notices().join('\n'),
  );

  const [first, fresh] = h.codex.inputs;

  assert.match(
    first!.prompt,
    /ran out of usage during this review's correction turn/,
  );

  assert.match(first!.prompt, /apply the push review rule to the whole repair/);
  assert.match(first!.prompt, /make authorized fixes even outside the targets/);
  assert.doesNotMatch(first!.prompt, /posting fix replies/);
  assert.ok(reports(first!).includes(usageStop));
  assert.match(reports(first!), /plan\.md:1/);
  assert.match(reports(fresh!), /settled: round 1 found no blockers/);

  for (const input of [first, fresh])
    assert.ok(
      input!.prompt.includes(
        "Witch started this turn to finish the check repair on your existing task's pull request " +
          h.source.pullRequest.url,
      ),
    );

  assert.doesNotMatch(h.notices().join('\n'), /did not complete/);
});

test('a successor correction refused after memory recovery cannot switch back', async (t) => {
  const h = await feedbackCorrection(t, true);
  const { coordinator, codex } = h;
  holdSwitchForMemory(h);
  const switches = vi.spyOn(RuntimeSwitch.prototype, 'continueAfterExhaustion');
  codex.exhaust = (prompt) => prompt.startsWith(correction);
  assert.equal(await coordinator.feedback.observe(h.source), true);

  await when(
    coordinator,
    () =>
      coordinator.snapshot.phase === 'recovery' &&
      !coordinator.snapshot.automatic,
  );

  await coordinator.recoverMemory('accept');
  await settled(h);
  assert.equal(coordinator.snapshot.conversation!.agent, 'codex');

  assert.ok(
    codex.inputs[0]?.prompt.startsWith(correction),
    h.notices().join('\n'),
  );

  assert.deepEqual(
    switches.mock.calls.map(([, review]) => review?.phase),
    ['initial', 'resumed'],
  );

  assert.match(h.notices().join('\n'), /codex is also out of usage/);
  await coordinator.send('Next');
  await settled(h);

  const retained = reports(
    codex.inputs.find(({ prompt }) => prompt === 'Next')!,
  );

  assert.ok(retained.includes(prepared));
  assert.match(retained, /settled: round 1 found no blockers/);
});

test('a feedback batch revoked before the switch gets no continuation on Codex', async (t) => {
  const h = await feedbackCorrection(t);
  const resume = RuntimeSwitch.prototype.continueAfterExhaustion;

  const switching = vi
    .spyOn(RuntimeSwitch.prototype, 'continueAfterExhaustion')
    .mockImplementationOnce(function (this: RuntimeSwitch, ...args) {
      const closed = {
        ...h.repository,
        pullRequest: { ...h.source.pullRequest, state: 'CLOSED' as const },
      };

      h.coordination.updateRepository(closed);
      h.coordinator.feedback.updateRepository(closed);

      return resume.apply(this, args);
    });

  assert.equal(await h.coordinator.feedback.observe(h.source), true);
  await settled(h);
  assert.equal(switching.mock.calls.length, 1);
  assert.equal(h.codex.inputs.length, 0);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
  assert.equal(h.reviews.mock.calls.length, 1);
});

test.for(['correction', 'follow-up'] as const)(
  'the fresh repair review cannot switch back during its %s after memory recovery',
  async (stage, t) => {
    const h = await setupRepair(t, true);
    const { coordinator, claude, codex } = h;
    holdSwitchForMemory(h);

    const switches = vi.spyOn(
      RuntimeSwitch.prototype,
      'continueAfterExhaustion',
    );

    await h.setLines({ 5: 'one \u2014 two' });
    claude.exhaust = (prompt) => prompt.startsWith(correction);

    claude.onSend = async (prompt) => {
      if (prompt.startsWith(checkPrefix)) await h.request();
    };

    if (stage === 'correction')
      h.state.outcome = (_, { runtime }) =>
        runtime === 'claude' ? { findings: [{ line: 7, blocking: true }] } : {};

    codex.onSend = async (prompt) => {
      if (!prompt.startsWith(follow) || codex.inputs.length !== 1) return;

      await h.setLines({ 5: 'one, two' });
      await h.commit('fix punctuation');
      await h.request();
    };

    codex.exhaust = (prompt) =>
      codex.inputs.length === 2 &&
      prompt.startsWith(stage === 'correction' ? correction : follow);

    h.observe();

    await when(
      coordinator,
      () =>
        coordinator.snapshot.phase === 'recovery' &&
        !coordinator.snapshot.automatic,
    );

    await coordinator.recoverMemory('accept');
    await settled(h);
    assert.ok(reports(codex.inputs[0]!).includes(prepared));

    assert.match(
      reports(codex.inputs[1]!),
      stage === 'correction'
        ? /plan\.md:7/
        : /settled: round 1 found no blockers/,
    );

    assert.deepEqual(
      switches.mock.calls.map(([, review]) => review?.phase),
      ['initial', 'resumed'],
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.match(h.notices().join('\n'), /codex is also out of usage/);
  },
);

test('a repair review requested before the follow-up runs out shares its switch through recovery', async (t) => {
  const h = await setupRepair(t, true);
  const { coordinator, claude, codex } = h;
  holdSwitchForMemory(h);
  const switches = vi.spyOn(RuntimeSwitch.prototype, 'continueAfterExhaustion');

  claude.onSend = async (prompt) => {
    if (prompt.startsWith(checkPrefix)) {
      await h.setLines({ 5: 'repair' });
      await h.commit('repair');
      await h.request();
    } else if (prompt.startsWith(follow)) {
      await h.setLines({ 6: 'follow-up' });
      await h.at('commit', '-qa', '--amend', '--no-edit');
      await h.request();
    }
  };

  h.state.outcome = (round, { runtime }) =>
    round === 2 && runtime === 'claude'
      ? { findings: [{ line: 6, blocking: true }] }
      : {};

  codex.exhaust = (prompt) => prompt.startsWith(correction);
  h.observe();

  await when(
    coordinator,
    () =>
      coordinator.snapshot.phase === 'recovery' &&
      !coordinator.snapshot.automatic,
  );

  assert.equal(h.rounds.length, 1);
  await coordinator.recoverMemory('accept');
  await settled(h);
  assert.match(codex.inputs[0]!.prompt, /Another review is already pending/);
  assert.match(reports(codex.inputs[1]!), /plan\.md:6/);

  assert.deepEqual(
    switches.mock.calls.map(([, review]) => review?.phase),
    ['initial', 'resumed'],
  );

  assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
  assert.match(h.notices().join('\n'), /codex is also out of usage/);
});

test.for(['review', 'dispatch'] as const)(
  'a receipt written during fresh feedback %s prevents a second continuation',
  async (stage, t) => {
    const h = await feedbackCorrection(t);

    const saved = async () =>
      (await h.f.store.records()).records[0]!.copilotReviews![0]!;

    const write = blockedWriter(saved);

    h.codex.onSend = async (prompt) => {
      if (!prompt.startsWith(follow) || h.codex.inputs.length !== 1) return;

      await h.setLines({ 5: 'corrected' });
      await h.at('commit', '-qa', '--amend', '--no-edit');
      await h.request();
    };

    h.state.during = async () => {
      if (h.rounds.length !== 2) return;

      if (stage === 'review') return write('late receipt');

      const { session } = h.codex.sessions.at(-1)!;
      const send = session.send.bind(session);

      vi.spyOn(session, 'send').mockImplementationOnce(
        async (prompt, input) => {
          await write('late receipt');

          return send(prompt, input);
        },
      );
    };

    assert.equal(await h.coordinator.feedback.observe(h.source), true);
    await settled(h);
    assert.equal(h.rounds.length, 2);

    assert.equal(
      h.codex.inputs.filter(({ purpose }) => purpose === 'pr-review').length,
      1,
    );

    const { items } = await saved();
    assert.ok(items.length);

    assert.ok(
      items.every(({ receipts }) =>
        receipts.some(
          (r) => r.disposition === 'blocked' && r.reason === 'late receipt',
        ),
      ),
    );
  },
);
