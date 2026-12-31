import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  admit,
  observeReviews,
} from '../../../src/core/review/feedback-receipts.js';
import {
  continuationInstruction,
  deferredInstruction,
  type ReviewContinuation,
} from '../../../src/core/review/review-continuation.js';
import {
  parseDeclines,
  parseExpansion,
  parseRepairCorrection,
} from '../../../src/core/review/correction-replies.js';
import { repairContinuation } from '../../../src/core/repository/pr-repair.js';
import { branchStop } from '../../../src/core/review/review.js';
import { TurnGate } from '../../fixtures/agent.js';
import { when } from '../../fixtures/coordinator.js';
import { git } from '../../fixtures/git.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import { checkPrefix } from '../../fixtures/pr-repair.js';
import {
  feedbackBatch,
  setupRepair,
} from '../../fixtures/review-exhaustion.js';
import { pullRequest } from '../../fixtures/repository.js';
import {
  claudeRoute,
  followUps,
  harness,
  reported,
  requesting,
  resolved,
  settled,
  queueBehindReview,
} from '../../fixtures/review-harness.js';

const deferredHeading =
  /^Deferred from discovery to the final correction \(citations refer to the text discovery read\):\n- plan\.md:7: issue on line 7$/m;

const blockerAndSuggestion = {
  findings: [
    { line: 5, blocking: true },
    { line: 7, blocking: false },
  ],
};

async function deferring(t: Parameters<typeof harness>[0]) {
  const { h, gate } = await requesting(t, 'plan.md');
  h.corrections.push(() => h.setLines({ 5: 'fixed blocker' }));

  return { h, gate };
}

test('a requested review fixes a discovery suggestion only in the final correction after a clean verification', async (t) => {
  const { h, gate } = await deferring(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? blockerAndSuggestion
        : {}
      : resolved('line 5 now uses the intended value');

  h.corrections.push(() => h.setLines({ 7: 'fixed suggestion' }));
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  const [discovery, final] = h.correctionReports();
  assert.equal(h.correctionReports().length, 2);
  assert.doesNotMatch(discovery!, /line 7/);

  assert.match(
    h.correctionPrompts()[0]!,
    /Make no edit for anything but the blockers/,
  );

  assert.match(final!, deferredHeading);

  assert.match(
    h.correctionPrompts()[1]!,
    /^Witch review: this review's reviewers/,
  );

  assert.equal((await h.lines())[6], 'fixed suggestion');
  assert.ok(!followUps(h)[0]!.prompt.includes(deferredInstruction));
  assert.doesNotMatch(reported(h), deferredHeading);

  assert.match(
    followUps(h)[0]!.prompt,
    /fixes a non-blocking finding the final correction received\. Checked target SHA-256 digests by checkout-relative path: \{"plan\.md":"[0-9a-f]{64}"\}/,
  );
});

test('a verification stop keeps the deferred suggestion and tells the agent to leave it unedited', async (t) => {
  const { h, gate } = await deferring(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? blockerAndSuggestion
        : {}
      : {
          ...resolved('line 5 now uses the intended value'),
          ...(runtime === 'claude' && {
            findings: [{ line: 3, blocking: true }],
          }),
        };

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.correctionPrompts().length, 1);
  const { prompt, familiarReports } = followUps(h)[0]!;
  assert.ok(prompt.includes(deferredInstruction));

  assert.match(
    prompt,
    /numbered discovery blockers and declines in round-2-brief\.md/,
  );

  assert.match(familiarReports!.join('\n'), deferredHeading);
});

test('a verification routing refusal retains the withheld suggestion once', async (t) => {
  const { h, gate } = await deferring(t);
  h.state.routes = (round) => (round === 1 ? [claudeRoute] : []);
  h.state.outcome = () => blockerAndSuggestion;
  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  const outcome = reported(h);
  assert.match(outcome, /no reviewer was routed/);
  assert.match(outcome, deferredHeading);
  assert.equal(outcome.match(/issue on line 7/g)?.length, 1);
  assert.ok(followUps(h)[0]!.prompt.includes(deferredInstruction));
});

test.for([true, false])(
  'an interrupted discovery correction defers suggestions only when there were blockers (blockers %s)',
  async (blocking, t) => {
    const { h, gate } = await requesting(t, 'plan.md');
    h.state.routes = () => [claudeRoute];

    h.state.outcome = () =>
      blocking
        ? blockerAndSuggestion
        : { findings: [{ line: 7, blocking: false }] };

    h.corrections.push(async () => {
      h.claude.interruptNext = true;
    });

    gate.open();
    await when(h.coordinator, () => followUps(h).length > 0);
    await settled(h);
    assert.match(reported(h), /round 1 did not complete/);

    assert.equal(
      followUps(h)[0]!.prompt.includes(deferredInstruction),
      blocking,
    );

    assert.equal(deferredHeading.test(reported(h)), blocking);
  },
);

test('only a literal true cause marker in a deferring patch review records a claim', () => {
  const blockers = [5, 7, 9].map((line) => ({
    file: 'plan.md',
    line,
    blocking: true,
    summary: `issue on line ${line}`,
    correction: `fix line ${line}`,
  }));

  const declined = [
    { blocker: 1, reason: 'user decision', cause: false },
    { blocker: 2, reason: 'unchanged behavior', cause: true },
    { blocker: 3, reason: 'already fixed', cause: 'true' },
  ];

  const reply = `\`\`\`json\n${JSON.stringify({ fixed: [], declined, screened: {} })}\n\`\`\``;

  const plain = [
    { finding: blockers[0], reason: 'user decision' },
    { finding: blockers[1], reason: 'unchanged behavior' },
    { finding: blockers[2], reason: 'already fixed' },
  ];

  assert.deepEqual(parseDeclines(reply, blockers, true), [
    plain[0],
    { ...plain[1], cause: true },
    plain[2],
  ]);

  assert.deepEqual(parseDeclines(reply, blockers), plain);
  const texts = { 'plan.md': 'unchanged\n'.repeat(9) };
  assert.deepEqual(parseRepairCorrection(reply, blockers, texts, texts), plain);
  const reason = 'the fix also needs guide.md';

  const expansion = {
    declined: [declined[0]],
    expand: [{ blocker: 3, reason, cause: 'true' }],
  };

  assert.deepEqual(
    parseExpansion(
      `\`\`\`json\n${JSON.stringify(expansion)}\n\`\`\``,
      blockers,
    ),
    [{ finding: blockers[2], reason }],
  );
});

async function patchReview(t: Parameters<typeof harness>[0]) {
  const h = await harness(t);
  await git(h.cwd, 'add', 'plan.md');
  await git(h.cwd, 'commit', '-qm', 'base');
  await h.setLines({ 15: 'changed' });
  await git(h.cwd, 'commit', '-qam', 'change line 15');
  const outcome: string[] = [];

  const request = {
    admittedHead: await git(h.cwd, 'rev-parse', 'HEAD'),
    outgoingPatch: await git(h.cwd, 'diff', 'HEAD^', 'HEAD'),
    retain: (text: string) => outcome.push(text),
    finalCorrection: () => {},
  };

  return { h, request, outcome };
}

test('a duplicate discovery suggestion cannot reopen a decision beside a confirmed cause decline', async (t) => {
  const { h, request, outcome } = await patchReview(t);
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

  h.state.outcome = (round, { runtime }) => {
    if (round === 1)
      return runtime === 'claude'
        ? { findings: [5, 7].map((line) => ({ line, blocking: true })) }
        : { findings: [{ line: 5, blocking: false }] };

    return {
      verdicts: [
        { blocker: 2, verdict: 'declined', evidence, causeOnly: true },
        runtime === 'claude'
          ? { blocker: 1, verdict: 'declined', evidence, causeOnly: true }
          : { blocker: 1, verdict: 'declined', evidence: decision },
      ],
    };
  };

  assert.equal(await h.coordinator.review('plan.md', request), true);
  const { brief } = h.rounds[1]!;
  assert.ok(brief.includes(`Declined (claimed cause only): ${decision}`));
  assert.match(brief, /Omit the field if a user decision/);

  const [eligible, excluded] = h
    .correctionReports()[1]!
    .split('Declines excluded from this correction');

  assert.match(eligible!, deferredHeading);
  assert.doesNotMatch(eligible!, /issue on line 5|The user chose/);
  assert.match(excluded!, /issue on line 5/);
  assert.ok(excluded!.includes(decision));
  const prompt = h.correctionPrompts()[1]!;
  assert.match(prompt, /same defect.*different wording or a shifted citation/);
  assert.ok(!prompt.includes(decision));
  assert.match(outcome.join('\n'), /2 declined · 1 non-blocking finding sent/);
});

test('a verification suggestion on the same line survives only if it describes a different defect', async (t) => {
  const { h, request } = await patchReview(t);
  const reason = 'The user chose to keep line 5.';
  const declined = [{ blocker: 1, reason }];
  const summary = 'a separate typo in the second sentence';
  h.state.routes = () => [claudeRoute];
  h.claude.reply = () => `\`\`\`json\n${JSON.stringify({ declined })}\n\`\`\``;

  h.state.outcome = (round) =>
    round === 1
      ? { findings: [{ line: 5, blocking: true }] }
      : {
          verdicts: [{ blocker: 1, verdict: 'declined', evidence: reason }],
          findings: [
            { line: 5, blocking: false },
            { line: 5, blocking: false, summary },
          ],
        };

  assert.equal(await h.coordinator.review('plan.md', request), true);

  const [eligible, excluded] = h
    .correctionReports()[1]!
    .split('Declines excluded from this correction');

  assert.ok(eligible!.includes(summary));
  assert.doesNotMatch(eligible!, /issue on line 5|Deferred from discovery/);
  assert.ok(excluded!.includes(reason));
  assert.match(h.correctionPrompts()[1]!, /same defect.*make no edit/);
});

test.for(['rejected', 'failed', 'refused', 'new blocker'] as const)(
  'a stopped review defers a cause decline only after unanimous verification (%s)',
  async (stop, t) => {
    const { h, request, outcome } = await patchReview(t);
    const reason = 'The change to line 15 does not affect line 5.';
    const declined = [{ blocker: 1, reason, cause: true }];

    h.claude.reply = () =>
      `\`\`\`json\n${JSON.stringify({ declined })}\n\`\`\``;

    if (stop === 'refused')
      h.state.routes = (round) => (round === 1 ? [claudeRoute] : []);

    h.state.outcome = (round, { runtime }) => {
      if (round === 1) return runtime === 'claude' ? blockerAndSuggestion : {};

      if (runtime === 'codex' && stop === 'failed')
        return { status: 'failed', report: 'verifier failed' };

      if (runtime === 'codex' && stop === 'rejected')
        return {
          verdicts: [
            {
              blocker: 1,
              verdict: 'blocking',
              evidence: 'Line 15 affects line 5.',
            },
          ],
        };

      return {
        verdicts: [
          {
            blocker: 1,
            verdict: 'declined',
            evidence: reason,
            causeOnly: true,
          },
        ],
        ...(runtime === 'claude' &&
          stop === 'new blocker' && {
            findings: [{ line: 12, blocking: true }],
          }),
      };
    };

    assert.equal(await h.coordinator.review('plan.md', request), false);
    const report = outcome.join('\n');
    assert.match(report, deferredHeading);
    const deferred = report.slice(report.indexOf('Deferred from discovery'));

    if (stop === 'new blocker') {
      assert.match(report, /issue on line 12/);

      assert.ok(
        deferred.includes(
          `Declined as not caused by the outgoing change: ${reason}`,
        ),
      );
    } else {
      const reasons = {
        rejected: /Verification for blocker 1: Line 15 affects line 5/,
        failed: /verifier failed/,
        refused: /no reviewer was routed/,
      };

      assert.match(report, reasons[stop]);
      assert.equal(report.match(/1\. plan\.md:5: issue on line 5/g)?.length, 1);
      assert.ok(report.includes(`Declined (claimed cause only): ${reason}`));
      assert.doesNotMatch(deferred, /issue on line 5|Declined as not caused/);
    }
  },
);

test('an earlier decline on cause leaves a verified repeat eligible for the final correction', async (t) => {
  const { h, request } = await patchReview(t);
  h.state.routes = () => [claudeRoute];
  h.state.outcome = () => ({ findings: [{ line: 7, blocking: false }] });

  const declined =
    'plan.md:7: issue on line 7. Declined because only line 15 changed and has no effect on line 7.';

  const done = await h.coordinator.review('plan.md', { ...request, declined });
  assert.equal(done, true);
  const { brief } = h.rounds[0]!;
  assert.ok(brief.includes(declined));

  assert.match(
    brief,
    /If a decline stands on cause alone, recheck the defect in the current targets and report it as non-blocking if it still exists/,
  );

  const correction = h.correctionReports()[0]!;
  assert.ok(correction.includes(declined));
  assert.match(correction, /Non-blocking:\n- plan\.md:7: issue on line 7/);

  assert.match(
    h.correctionPrompts()[0]!,
    /If the reason holds on cause alone, handle the repeated finding as non-blocking in the final correction/,
  );
});

test('neither a stray cause marker without a patch nor a duplicate suggestion reopens a user decision', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  const reason = 'the user decided to keep line 5';
  const decline = { declined: [{ blocker: 1, reason, cause: true }] };

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? { findings: [{ line: 5, blocking: runtime === 'claude' }] }
      : { verdicts: [{ blocker: 1, verdict: 'declined', evidence: reason }] };

  h.claude.reply = (prompt) =>
    prompt.startsWith('Witch review:')
      ? `\`\`\`json\n${JSON.stringify(decline)}\n\`\`\``
      : undefined;

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);

  assert.match(
    reported(h),
    /settled: round 2 .*1 declined · 0 non-blocking findings sent/,
  );

  assert.doesNotMatch(h.rounds[1]!.brief, /claimed cause only|causeOnly/);
  assert.equal(h.correctionReports().length, 1);
});

test('an unapplied-blockers stop keeps the deferred suggestion and tells the agent to leave it unedited', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude' ? blockerAndSuggestion : {};

  gate.open();
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(h.rounds.length, 1);
  const { prompt, familiarReports } = followUps(h)[0]!;
  assert.ok(prompt.includes(deferredInstruction));
  assert.match(familiarReports!.join('\n'), deferredHeading);
});

function retainedOutcome(h: Awaited<ReturnType<typeof harness>>) {
  const input = h.claude.inputs.find(({ familiarReports }) =>
    familiarReports?.join('\n').includes('Outcome of /review plan.md'),
  );

  assert.ok(input?.context);
  assert.ok(input.context.includes(deferredInstruction));
  assert.doesNotMatch(input.context, /Outcome of \/review|issue on line 7/);

  return input.familiarReports!.join('\n');
}

test('leaving the requesting branch keeps the instruction with the stopped review report', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  h.state.routes = () => [claudeRoute];
  h.state.outcome = () => blockerAndSuggestion;

  h.corrections.push(async () => {
    await git(h.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  });

  gate.open();

  await when(
    h.coordinator,
    () =>
      !!h.notice(
        'Witch stopped /review plan.md before its continuation: the checkout left',
      ),
  );

  await settled(h);
  assert.equal(followUps(h).length, 0);
  assert.match(retainedOutcome(h), deferredHeading);
});

test('Escape while a stopped review waits behind a queued prompt still instructs the session by its report', async (t) => {
  const { h, gate } = await requesting(t, 'plan.md');
  const later = new TurnGate();

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude' ? blockerAndSuggestion : {};

  h.state.during = () => {
    h.claude.gate = later;

    return queueBehindReview(h, 'during')();
  };

  gate.open();
  await later.entered;
  await h.coordinator.interrupt();
  later.open();
  await settled(h);
  await h.coordinator.send('next');
  await settled(h);
  assert.equal(followUps(h).length, 0);
  assert.match(retainedOutcome(h), deferredHeading);
});

test('/clear dropping a parked deferred continuation still instructs the session by its report', async (t) => {
  const h = await harness(t);

  const { delivery } = h.coordinator as unknown as {
    delivery: { continuing?: ReviewContinuation };
  };

  delivery.continuing = { argument: 'plan.md', outcome: [], deferred: true };
  await h.coordinator.clear();
  await settled(h);
  retainedOutcome(h);
});

test('a typed review still sends a discovery suggestion to the blockers correction', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? blockerAndSuggestion
      : round === 2
        ? resolved('line 5 now uses the intended value')
        : {};

  h.corrections.push(() => h.setLines({ 5: 'fixed blocker', 7: 'fixed' }));
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(h.correctionReports().length, 1);

  assert.match(
    h.correctionReports()[0]!,
    /Non-blocking:\n- plan\.md:7: issue on line 7/,
  );
});

test('feedback discovery sends the suggestion with a blocker that needs more targets', async (t) => {
  const h = await harness(t);
  const source = reviewSource();

  await git(
    h.cwd,
    'symbolic-ref',
    'HEAD',
    `refs/heads/${source.pullRequest.branch}`,
  );

  await git(h.cwd, 'add', 'plan.md');
  await git(h.cwd, 'commit', '-qm', 'review input');
  const tip = await git(h.cwd, 'rev-parse', 'HEAD');
  source.pullRequest.commit = tip;
  const state = observeReviews(undefined, source);
  h.state.routes = () => [claudeRoute];
  h.state.outcome = () => blockerAndSuggestion;
  const reason = 'The blocker needs a matching change to guide.md.';
  const reply = { declined: [], expand: [{ blocker: 1, reason }] };
  h.claude.reply = () => `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``;
  let expanded: string | undefined;

  const done = await h.coordinator.review('plan.md', {
    retain: () => {},
    finalCorrection: () =>
      assert.fail('expected expansion before final correction'),
    feedback: {
      batch: {
        id: randomUUID(),
        claim: randomUUID(),
        owner: h.coordinator.snapshot.conversation!.id,
        pullRequest: source.pullRequest,
        items: admit(state, state.items, source),
        packet: join(h.f.root, 'packet.json'),
        result: join(h.f.root, 'result.json'),
      },
      tip,
      handOff: (expansion) => (expanded = expansion.tip),
    },
  });

  assert.equal(done, false);
  assert.equal(expanded, tip);

  assert.match(
    h.correctionReports()[0]!,
    /Non-blocking:\n- plan\.md:7: issue on line 7/,
  );
});

test('the loop limit keeps the leave-unedited instruction beside its own', () => {
  const instruction = continuationInstruction(
    { argument: 'plan.md', outcome: [], deferred: true, limit: true },
    { pending: false },
  );

  assert.ok(instruction.includes(deferredInstruction));
  assert.match(instruction, /Witch ends the review loop here/);
});

test('a pending review suppresses the loop exception while keeping the deferral rule', () => {
  const instruction = continuationInstruction(
    { argument: 'plan.md', outcome: [], deferred: true, limit: true },
    { pending: true },
  );

  assert.ok(instruction.includes(deferredInstruction));
  assert.match(instruction, /Leave its changes unpushed/);
  assert.doesNotMatch(instruction, /push without another review/);
});

const repair = {
  owner: 'conversation',
  claim: randomUUID(),
  pullRequest: pullRequest(),
};

test('a pending review keeps the branch warning for the repair it continues', () => {
  const continuation = { argument: 'plan.md', outcome: [] };

  assert.ok(
    continuationInstruction(continuation, { repair, pending: true }).includes(
      branchStop,
    ),
  );

  assert.ok(
    !continuationInstruction(continuation, { pending: true }).includes(
      branchStop,
    ),
  );
});

const refusedCorrection: ReviewContinuation = {
  argument: 'plan.md',
  outcome: [],
  handoff: { kind: 'correction', instruction: 'REFUSED TURN' },
};

test('an interrupted merge correction needs fresh coverage and a pending review grants none', () => {
  const interrupted = {
    ...refusedCorrection,
    mergeReview: { published: 'published', head: 'tip' },
  };

  const text = continuationInstruction(interrupted, { repair, pending: false });

  assert.match(
    text,
    /stopped before its screening reply.*obtain fresh coverage/,
  );

  assert.match(text, /First run gh pr view/);

  assert.doesNotMatch(
    text,
    /fix or decline each outstanding blocker|Staged commit/,
  );

  assert.ok(text.endsWith('REFUSED TURN'));

  const waiting = continuationInstruction(interrupted, {
    repair,
    pending: true,
  });

  assert.doesNotMatch(
    waiting,
    /REFUSED TURN|obtain fresh coverage|Staged commit/,
  );

  assert.match(waiting, /Another review is already pending/);
});

test.for(['review', 'repair'] as const)(
  'a %s continuation quotes the refused correction only when it can act on it',
  (owner) => {
    const binding =
      owner === 'review'
        ? { review: feedbackBatch() }
        : { repair: { ...repair, failed: [{ name: 'verify' }] } };

    const instruction = continuationInstruction(refusedCorrection, {
      ...binding,
      pending: false,
    });

    assert.ok(
      instruction.endsWith(
        'The refused correction turn had this instruction:\nREFUSED TURN',
      ),
    );

    assert.match(instruction, /That stopped review authorizes no push/);

    if (owner === 'repair') {
      assert.match(
        instruction,
        /First run the live gh pr view check in the repair instruction below\. Stop unless it passes\. Only then check the working files and commits\. Then carry out/,
      );

      assert.ok(
        instruction.includes(
          `First run gh pr view ${repair.pullRequest.url} --json state,headRefOid,baseRefName`,
        ),
      );
    }

    assert.equal(
      instruction.includes(
        'leave the batch unpushed and record the affected findings as blocked',
      ),
      owner === 'review',
    );

    assert.equal(
      instruction.includes(
        'Override any instruction to defer those fixes to the continuation or decline them solely because they fall outside the targets',
      ),
      owner === 'repair',
    );

    assert.match(
      instruction,
      owner === 'review'
        ? /unless a Witch-authored instruction continues it after a usage refusal/
        : /a correction turn's usage refusal that Witch's instruction above continues/,
    );

    const pending = continuationInstruction(refusedCorrection, {
      ...binding,
      pending: true,
    });

    assert.doesNotMatch(
      pending,
      /REFUSED TURN|commit them and apply the push review rule/,
    );
  },
);

test('a blocked merge still stops on an incomplete review', () => {
  const instruction = repairContinuation({ ...repair, blocked: true });
  assert.match(instruction, /a refused or incomplete review/);
  assert.doesNotMatch(instruction, /usage refusal/);
});

test('a pending or ordinary review keeps the deferral rule without the repair exception', () => {
  const check = {
    ...repair,
    failed: [{ name: 'verify', url: 'https://example.test/check' }],
  };

  const instruction = (
    options: Parameters<typeof continuationInstruction>[1],
  ) =>
    continuationInstruction({ ...refusedCorrection, deferred: true }, options);

  for (const prompt of [
    instruction({ repair: check, pending: true }),
    instruction({ pending: false }),
  ]) {
    assert.ok(prompt.includes(deferredInstruction));
    assert.doesNotMatch(prompt, /under its Non-blocking section/);
  }
});

test.for(['discovery', 'final'] as const)(
  'a refused %s check repair correction keeps the deferred suggestion tied to the quoted instruction',
  async (stage, t) => {
    const h = await setupRepair(t);
    const final = stage === 'final';

    h.state.outcome = (round, { runtime }) =>
      round === 1
        ? runtime === 'claude'
          ? blockerAndSuggestion
          : {}
        : resolved('line 5 fixed');

    h.claude.onSend = async (prompt) => {
      if (prompt.startsWith(checkPrefix)) await h.request();

      if (final && prompt.startsWith('Witch review: this round'))
        await h.setLines({ 5: 'fixed blocker' });
    };

    h.claude.exhaust = (prompt) =>
      prompt.startsWith('Witch review:') &&
      h.correctionInputs().length === (final ? 2 : 1);

    h.observe();
    await settled(h);
    const { prompt, familiarReports } = h.codex.inputs[0]!;
    assert.match(familiarReports!.join('\n'), deferredHeading);
    assert.ok(prompt.includes(deferredInstruction));

    assert.match(
      prompt,
      /Treat only findings the quoted instruction directs you to handle under its Non-blocking section as received by a final correction/,
    );

    assert.doesNotMatch(
      prompt,
      /The refused turn's report is a final correction/,
    );

    const quoted = h.correctionPrompts().at(-1)!;
    assert.ok(prompt.endsWith(quoted));
    assert.equal(quoted.includes('\nNon-blocking.'), final);

    assert.equal(
      h.correctionReports().at(-1)!.includes('issue on line 7'),
      final,
    );

    if (!final) {
      assert.match(quoted, /Make no edit for anything but the blockers/);

      assert.match(
        prompt,
        /A blockers-only or mechanical correction leaves the separately deferred findings unedited/,
      );
    }
  },
);
