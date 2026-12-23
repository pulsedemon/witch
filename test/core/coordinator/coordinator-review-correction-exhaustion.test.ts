import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { TurnResult } from '../../../src/agents/types.js';
import type { ReviewRequest } from '../../../src/core/review/review-host.js';
import {
  runRequestedReview,
  type ReviewContinuation,
} from '../../../src/core/review/review-continuation.js';
import type { PendingCapture } from '../../../src/core/review/request-binding.js';
import { RuntimeSwitch } from '../../../src/core/runtime-switch.js';
import { TurnRunner } from '../../../src/core/turn-runner.js';
import { callControl } from '../../../src/persistence/control.js';
import { when } from '../../fixtures/coordinator.js';
import { reading } from '../../fixtures/coordinator-exhaustion.js';
import { git } from '../../fixtures/git.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import {
  checkPrefix,
  failing,
  setup as repair,
} from '../../fixtures/pr-repair.js';
import { setup } from '../../fixtures/review-exhaustion.js';
import {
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
async function refused(t: Parameters<typeof setup>[0], blocking = true) {
  const h = await setup(t);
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
  const h = await refused(t, false);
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

test('a checkout that leaves the requesting branch during a memory decision stops the retried switch', async (t) => {
  const h = await setup(t, true);
  h.claude.exhaust = (prompt) => prompt.startsWith(correction);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : {};

  const { session, options } = h.claude.sessions.at(-1)!;
  const close = session.close.bind(session);

  vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
    await writeFile(
      join(options.memoryDirectories[1]!, 'late.md'),
      'late note',
    );

    await close(stop);
  });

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
    plan: `${['one', 'two — dash', ...target.slice(2)].join('\n')}\n`,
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

test('a typed review whose correction is refused stops without a switch', async (t) => {
  const h = await refused(t);
  assert.equal(await h.coordinator.review('plan.md'), false);
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
  assert.ok(h.notices().some((line) => /round 1 did not complete/.test(line)));
});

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

test('a failed-check repair stops without switching when its correction runs out of usage', async (t) => {
  const s = await repair(t);
  s.x.coordination.router = async () => ({ kind: 'route', routes: [] });
  const resume = vi.spyOn(RuntimeSwitch.prototype, 'continueAfterExhaustion');
  await writeFile(join(s.cwd, 'plan.md'), 'one \u2014 two\n');

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(checkPrefix)) await s.requestReview(false);
  };

  s.x.a.exhaust = (prompt) => prompt.startsWith(correction);
  s.observe(failing(s));
  await s.quiet();

  assert.ok(
    s.x.a.inputs.some(({ prompt }) => prompt.startsWith(correction)),
    s.notices().join('\n'),
  );

  assert.ok(s.notices().includes('Usage limit reached'));

  assert.ok(
    s.notices().some((line) => line?.includes('round 1 did not complete')),
  );

  assert.equal(resume.mock.calls.length, 0);
});

test.for(['batch', 'conflict'] as const)(
  'a %s review takes no correction handoff',
  async (owner) => {
    const continuation: ReviewContinuation = {
      argument: 'plan.md',
      outcome: [],
      binding: { cwd: '/project' },
    };

    const pending = {
      ...(owner === 'batch' && {
        batch: { pullRequest: reviewSource().pullRequest },
      }),
      ...(owner === 'conflict' && { conflict: { head: 'tip' } }),
    } as unknown as PendingCapture;

    let offered: ReviewRequest | undefined;

    await runRequestedReview(
      continuation,
      {},
      pending,
      { binding: continuation.binding, tip: 'tip' } as Awaited<
        PendingCapture['read']
      >,
      async (options) => {
        offered = options;

        return false;
      },
      () => {},
    );

    assert.ok(offered);
    assert.equal(offered.correctionExhausted, undefined);
  },
);
