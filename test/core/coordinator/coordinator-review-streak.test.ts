import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import { deferredInstruction } from '../../../src/core/review/review-continuation.js';
import type { ReviewedTargets } from '../../../src/core/review/review-files.js';
import { file, merge, review } from '../../fixtures/conflict-review.js';
import { when } from '../../fixtures/coordinator.js';
import { reply, setup } from '../../fixtures/feedback-reviews.js';
import {
  blockedPrefix,
  checkPrefix,
  failing,
  setup as repairSetup,
} from '../../fixtures/pr-repair.js';
import {
  claudeRoute,
  follow,
  followUps,
  requesting,
  reviewedDigests,
  settled,
  target,
} from '../../fixtures/review-harness.js';

type End = 'blocked' | 'settled' | 'failed';

type Requesting = Awaited<ReturnType<typeof requesting>>;

const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

const stopRead: ReviewedTargets = {
  source: 'checkout',
  digests: { 'plan.md': 'a'.repeat(64) },
};

const limit =
  /Witch ends the review loop here\. [^\n]* push without another review[.:]/;

/** scripts one single-round review per entry of `ends`, each requested by the turn before it, counting from the reviews and continuations already run. */
function script({ h, binding }: Requesting, ends: End[]) {
  const ran = h.rounds.length;
  const continued = followUps(h).length;
  const end = (round: number) => ends[round - ran - 1];

  // an unapplied discovery blocker is a blocker stop, and a failed reviewer stops the review for another reason
  h.state.outcome = (round) =>
    end(round) === 'blocked'
      ? { findings: [{ line: 5, blocking: true }] }
      : end(round) === 'failed'
        ? { status: 'failed', code: 1 }
        : {};

  const correct = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(follow) && h.rounds.length - ran < ends.length) {
      await h.setLines({ 5: `revision ${h.rounds.length + 1}` });
      await callControl(binding, { kind: 'review', files: 'plan.md' });
    } else await correct?.(prompt);
  };

  return async () => {
    await when(
      h.coordinator,
      () => followUps(h).length - continued === ends.length,
    );

    await settled(h);

    return followUps(h)
      .slice(continued)
      .map(({ prompt }) => limit.test(prompt));
  };
}

/** a second `Work` turn after a clear or a switch, which need the fresh control binding. */
async function again(r: Requesting, ends: End[]) {
  const binding = await r.h.binding();
  const ended = script({ ...r, binding }, ends);
  const request = r.h.claude.onSend;

  r.h.claude.onSend = async (prompt) => {
    if (prompt === 'Work')
      await callControl(binding, { kind: 'review', files: 'plan.md' });
    else await request?.(prompt);
  };

  return ended;
}

/** has round `n` report `findings[n - 1]` blocking findings, keeping the script's outcome for a round with none. each of the two reviewers reports every finding, so a stop counts twice as many blockers as findings. */
function findingsPerRound({ h }: Requesting, findings: number[]) {
  const scripted = h.state.outcome;

  h.state.outcome = (round, reviewer) =>
    findings[round - 1]
      ? {
          findings: Array.from(
            { length: findings[round - 1]! },
            (_, index) => ({
              line: 5 + index,
              blocking: true,
            }),
          ),
        }
      : scripted(round, reviewer);
}

async function reviews(
  t: Parameters<typeof requesting>[0],
  ends: End[],
  findings?: number[],
) {
  const r = await requesting(t, 'plan.md');
  const ended = script(r, ends);

  if (findings) findingsPerRound(r, findings);

  r.gate.open();

  return { ...r, limits: await ended() };
}

test("the third blocker stop in a row carries the push instruction in Witch's own instruction, and a fourth request starts a fresh count whose stop gives the resume notice", async (t) => {
  const { h, limits } = await reviews(
    t,
    ['blocked', 'blocked', 'blocked', 'blocked'],
    [3, 2, 1],
  );

  assert.deepEqual(limits, [false, false, true, false]);
  const [first, , third] = followUps(h);

  assert.equal(
    first!.prompt,
    `${follow}, using its outcome in the attached report.\n\n${deferredInstruction}\n\nThis review stopped on blockers and authorizes no push. Resume the original task. The correction turn's reply format and ban on starting a review no longer apply. Unless the instructions below call for a split, fix or decline each outstanding blocker within the original authorization. For an authorized push, verify and commit any fixes, then apply the push review rule to the resulting change. If that rule requires a /review, end the turn once Witch admits it. If blocked, report why and how to resume.`,
  );

  assert.match(
    third!.familiarReports!.join('\n'),
    /^Outcome of \/review plan\.md:\nWitch ran \/review plan\.md: the blockers were not applied · /,
  );

  assert.match(
    third!.prompt,
    /\n\n3 \/review requests have stopped on blockers with no settled review between them, so Witch ends the review loop here\. Before editing, verify and preserve [^\n]*raw checkout bytes, including uncommitted corrections[^\n]*CRLF comparison[^\n]*Fix each blocker[^\n]*final outgoing change differs from it only by those fixes\./,
  );

  assert.match(
    third!.prompt,
    /Push only where it authorizes a push, and then only the changes the last round reviewed and fixes made at this stop to its outstanding blockers qualify for a push without another review\./,
  );

  assert.match(
    third!.prompt,
    /If any other edit lacks coverage, including an earlier correction outside the targets, or you cannot establish coverage, request a fresh review of the whole outgoing change in the mode the push review rule selects before pushing\./,
  );

  assert.match(
    third!.prompt,
    / still apply to any push\. Report each finding you leave unresolved or decline in your reply with its reason, and name it in the pull request description for the follow-up audit only where the task authorizes updating that description\.\n\nMissing or mismatched evidence requires a fresh review before any push\./,
  );

  assert.match(
    third!.prompt,
    /Leave deferred findings out of cleanup and in-place audit fixes\. At the loop limit, identify them separately for reporting and authorized issue tracking only\./,
  );

  assert.doesNotMatch(third!.familiarReports!.join('\n'), limit);
  const reviewed = Buffer.from(`${target.with(4, 'revision 3').join('\n')}\n`);
  assert.equal((await h.lines())[4], 'revision 4');

  assert.deepEqual(reviewedDigests(third!.prompt, 'checkout'), {
    'plan.md': sha256(reviewed),
  });

  // only the fourth stop is short of the limit with no review pending
  assert.deepEqual(
    h
      .notices()
      .filter((text) => text.startsWith('Review stopped on blockers.')),
    [
      'Review stopped on blockers. No further /review is pending. If work remains and the follow-up gave no next step, ask Witch to resume from the blocker report.',
    ],
  );
});

test('a blocker stop with no fewer blockers than the stop before it tells the continuation to step back from per-blocker fixes', async (t) => {
  const { h } = await reviews(
    t,
    ['blocked', 'blocked', 'settled', 'blocked', 'blocked'],
    [1, 2, 0, 2, 1],
  );

  const prompts = followUps(h).map(({ prompt }) => prompt);

  assert.deepEqual(
    prompts.map((prompt) =>
      prompt.includes('at the previous blocker stop of this review loop'),
    ),
    [false, true, false, false, false],
  );

  const stall =
    "\n\nThis review stopped on 4 blockers, no fewer than the 2 Witch counted at the previous blocker stop of this review loop. Those counts alone do not show whether fixing each blocker in turn is converging: a defect two reviewers each report as a new finding counts as two blockers, while a numbered discovery blocker counts once however many verdicts leave it unresolved. Before editing, check whether it is: compare this review's blockers with the blockers of this change's earlier reviews and with the fixes made for them, counting findings that report one defect as one finding. Group a new blocker with an earlier fix attempt only when the evidence ties it to what that attempt did, such as a correction that moved faulty state and a blocker that shows the same defect at its new place; a blocker that only cites text a correction wrote is a separate finding. If you cannot identify the earlier blockers and fixes, handle this review's blockers as usual. If you can, take the first of these that applies. When two or more distinct findings or fix attempts across these reviews trace to one design cause in code the change already modifies, and that cause still accounts for one of this review's blockers, refactor that design as your rule on repeated review findings directs, instead of patching each finding, and handle the blockers that do not trace to it as usual. Otherwise, when this review's blockers fall in separate parts of the change that each need their own design, make no edit, request no review and leave the commits unpushed: propose to the user how to split the change. Otherwise handle the blockers as usual.";

  assert.equal(prompts[1]!.slice(-stall.length), stall);
});

test('the stop that reaches the limit with no fewer blockers than the stop before it pushes what the review read, leaving its blockers to follow-ups', async (t) => {
  const { h, limits } = await reviews(
    t,
    ['blocked', 'blocked', 'blocked'],
    [3, 1, 2],
  );

  assert.deepEqual(limits, [false, false, true]);

  const end =
    "\n\n3 /review requests have stopped on blockers with no settled review between them, so Witch ends the review loop here. This review stopped on 4 blockers, no fewer than the 2 Witch counted at the previous blocker stop of this review loop. Under the push review rule's exception for a loop Witch ends, decline each outstanding blocker from this review instead of fixing it, as listed in the attached report or the reports directory it names. The reviewer reports in that directory carry each finding's blocking flag and, when verification ran, its verdicts. Together with the declines the review's correction turns recorded in their replies, they tell this review's outstanding blockers from its other findings. Make no edit. Where the task authorizes a commit, commit any target edits this review left uncommitted, or keep the existing commit when it already holds the targets as this review read them. Where it authorizes a push, push without another review: that push needs no settled outcome, but the push review rule applies to it as if this review's last round had settled the review, with the reviewed target digests below and the staged commit below when one is named, its exact-change spell requirements included. Any change that round did not read, such as one a queued prompt made or the removal of a target it read, needs a fresh review in the mode that rule selects before pushing. Report each blocker you decline in your reply, and name it in the pull request description where the task authorizes updating that description. Keep those blockers out of this task's work, exempt from in-place fixes under the cleanup, audit and bug rules and from a refactor under your rule on repeated review findings even when they share a design cause, and track each one that verifies against current code only as your follow-up rules direct, their destinations and filing authority included: where they have you file, match an existing open or closed issue or file one, and link it where you report that blocker.";

  const digests = { 'plan.md': sha256(await readFile(join(h.cwd, 'plan.md'))) };

  assert.equal(
    followUps(h)[2]!.prompt,
    `${follow}, using its outcome in the attached report.\n\n${deferredInstruction}${end}\n\nBefore pushing under this review, verify the outgoing Git blobs against the applicable digests under the push review rule. Missing or mismatched evidence requires a fresh review before any push. Reviewed target SHA-256 digests by checkout-relative path (checkout): ${JSON.stringify(digests)}`,
  );
});

test('a stalled loop end after verification carries the digests of the targets its verification read', async (t) => {
  const { h, binding, gate } = await requesting(t, 'plan.md');

  // each discovery reports one blocker. the first correction leaves it unapplied and both verifiers of the second leave it unresolved, so each stop counts 1
  h.state.outcome = (round, { runtime }) =>
    round < 3
      ? runtime === 'claude'
        ? { findings: [{ line: 5, blocking: true }] }
        : {}
      : {
          verdicts: [
            {
              blocker: 1,
              verdict: 'blocking',
              evidence: 'line 5 is still wrong',
            },
          ],
        };

  h.corrections[1] = () => h.setLines({ 5: 'the fix' });
  const correct = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(follow) && h.rounds.length === 1)
      await callControl(binding, { kind: 'review', files: 'plan.md' });
    else await correct?.(prompt);
  };

  gate.open();
  await when(h.coordinator, () => followUps(h).length === 2);
  await settled(h);
  assert.equal(h.rounds.length, 3);
  const plan = await readFile(join(h.cwd, 'plan.md'));
  // the second discovery read the plan before the fix, so only what verification read matches
  assert.match(plan.toString(), /the fix/);
  const { prompt } = followUps(h)[1]!;

  assert.match(
    prompt,
    /This review stopped on 1 blocker, no fewer than the 1 Witch counted/,
  );

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    'plan.md': sha256(plan),
  });
});

test('a verification stop counts a numbered blocker both reviewers leave unresolved once and each new blocker, but not a resolved one', async (t) => {
  const { h, binding, gate } = await requesting(t, 'plan.md');

  // the first review's correction leaves its one discovery blocker unapplied. the second review's discovery reports two: its verifiers resolve the first, leave the second unresolved and report a new one each
  h.state.outcome = (round, { runtime }) => {
    if (round < 3)
      return runtime === 'claude'
        ? {
            findings: (round === 1 ? [5] : [5, 6]).map((line) => ({
              line,
              blocking: true,
            })),
          }
        : {};

    return {
      verdicts: [
        { blocker: 1, verdict: 'resolved', evidence: 'line 5 is fixed' },
        {
          blocker: 2,
          verdict: 'blocking',
          evidence: 'line 6 is still wrong',
        },
      ],
      findings: [{ line: runtime === 'claude' ? 12 : 13, blocking: true }],
    };
  };

  h.corrections[1] = () => h.setLines({ 5: 'a fix', 6: 'a fix' });
  const correct = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(follow) && h.rounds.length === 1)
      await callControl(binding, { kind: 'review', files: 'plan.md' });
    else await correct?.(prompt);
  };

  gate.open();
  await when(h.coordinator, () => followUps(h).length === 2);
  await settled(h);
  const [first, second] = followUps(h);
  assert.equal(h.rounds.length, 3);

  assert.match(
    first!.prompt,
    /This review stopped on blockers and authorizes no push/,
  );

  assert.doesNotMatch(
    first!.prompt,
    /at the previous blocker stop of this review loop/,
  );

  assert.match(
    second!.prompt,
    /\n\nThis \/review stopped on blockers, so Witch ends the review loop here\. This review stopped on 3 blockers, no fewer than the 1 Witch counted at the previous blocker stop of this review loop\. /,
  );

  // the first stop had a review pending and the second ended the loop
  assert.deepEqual(
    h
      .notices()
      .filter((text) => text.startsWith('Review stopped on blockers.')),
    [],
  );
});

test('a review stopped for a failed reviewer neither counts nor starts the count over, and authorizes no push', async (t) => {
  const { limits } = await reviews(t, [
    'blocked',
    'failed',
    'blocked',
    'failed',
    'blocked',
  ]);

  assert.deepEqual(limits, [false, false, false, false, true]);
});

test('a refused correction plan review keeps the blockers without counting toward the loop limit', async (t) => {
  const r = await requesting(t, 'plan.md');
  const ended = script(r, ['blocked', 'blocked', 'blocked', 'blocked']);
  findingsPerRound(r, [3, 2, 2, 1]);

  r.h.claude.reply = (prompt) => {
    if (!prompt.startsWith('Witch review:')) return;

    if (r.h.rounds.length === 1)
      return 'I considered this reply:\n```\nPlan review refused by the hold\n```\n```json\n{"declined":[]}\n```';

    if (r.h.rounds.length === 2) return 'Plan review refused by the hold';
  };

  r.gate.open();
  assert.deepEqual(await ended(), [false, false, false, true]);
  const refused = followUps(r.h)[1]!;
  const report = refused.familiarReports!.join('\n');
  assert.match(report, /the review hold refused a required plan review/);

  assert.match(
    refused.prompt,
    /This stop authorizes no push\. Complete the required plan review now that the hold has ended\./,
  );

  assert.match(report, /Discovery blockers.*\n1\. plan\.md:5: issue on line 5/);
});

test('a settled review after two blocker stops starts the count over', async (t) => {
  const { limits } = await reviews(t, [
    'blocked',
    'blocked',
    'settled',
    'blocked',
    'blocked',
  ]);

  assert.deepEqual(limits, [false, false, false, false, false]);
});

test('/clear after two blocker stops starts the count over', async (t) => {
  const r = await reviews(t, ['blocked', 'blocked']);
  await r.h.coordinator.clear();
  // the first new stop would reach the limit had the count carried over
  const ended = await again(r, ['blocked', 'blocked', 'blocked', 'blocked']);
  await r.h.coordinator.send('Work');
  assert.deepEqual(await ended(), [false, false, true, false]);
});

test('a conversation switch after two blocker stops starts the count over', async (t) => {
  const r = await reviews(t, ['blocked', 'blocked']);
  await r.h.coordinator.newConversation();
  // the first new stop would reach the limit had the count carried over
  const ended = await again(r, ['blocked', 'blocked', 'blocked', 'blocked']);
  await r.h.coordinator.send('Work');
  assert.deepEqual(await ended(), [false, false, true, false]);
});

test('blocker stops of reviews in a feedback batch are not counted', async (t) => {
  const x = await setup(t);
  const continuations: string[] = [];

  vi.spyOn(x.c, 'review').mockImplementation((_argument, request) => {
    request?.blockerStop?.(1, stopRead, false);

    return Promise.resolve(false);
  });

  x.a.a.onSend = async (prompt) => {
    if (prompt.startsWith(follow)) continuations.push(prompt);

    if (continuations.length === 3) await reply(x.f, x.a, x.source);
    else await x.a.coordination.requestReview!('plan.md');
  };

  await x.observe();
  await when(x.c, () => continuations.length === 3);

  assert.deepEqual(
    continuations.map((prompt) => limit.test(prompt)),
    [false, false, false],
  );
});

async function checkReviewWithSuggestion(
  s: Awaited<ReturnType<typeof repairSetup>>,
) {
  await writeFile(join(s.cwd, 'plan.md'), 'one\ntwo\n');

  s.x.coordination.router = async () => ({
    kind: 'route',
    routes: [claudeRoute],
  });

  const findings = [true, false].map((blocking, index) => ({
    file: 'plan.md',
    line: index + 1,
    blocking,
    summary: `issue on line ${index + 1}`,
    correction: `fix line ${index + 1}`,
  }));

  s.c.reviewers.run = async () => [
    {
      code: 0,
      status: 'completed',
      model: claudeRoute.model,
      report: `\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\``,
    },
  ];
}

test('the third blocker stop tells an ordinary check repair when to push and what to report', async (t) => {
  const s = await repairSetup(t);
  const continuations: string[] = [];
  await checkReviewWithSuggestion(s);

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(follow)) continuations.push(prompt);
    else if (!prompt.startsWith(checkPrefix)) return;

    if (continuations.length < 3) await s.requestReview(false);
  };

  s.observe(failing(s));
  await s.afterAutomatic(() => continuations.length === 3);

  const rule =
    / When the review stopped on blockers and Witch's instruction above doesn't end the review loop, that outcome authorizes no push: fix or decline each outstanding blocker, commit any fixes and apply the push review rule to the resulting change\. End this turn once Witch admits a \/review that rule calls for, and where the rule sends the change to a spell review of the exact outgoing change, push only after that review\. /;

  const [first, second, third] = continuations as [string, string, string];

  for (const early of [first, second]) {
    assert.match(early, rule);

    assert.doesNotMatch(
      early,
      /ends the review loop here|at the previous blocker stop of this review loop/,
    );
  }

  assert.match(
    third,
    /\n\n3 \/review requests for this repair have stopped on blockers with no settled review between them, so Witch ends the review loop here\. [^\n]* The reviewer reports in that directory carry each finding's blocking flag and, when verification ran, its verdicts\. Together with the declines the review's correction turns recorded in their replies, [^\n]* Commit\. This loop end covers only the repair as this review read it, the fixes to its outstanding blockers and later merges that bring in only changes inherited from the base\. When the outgoing change holds nothing else, push without another review: [^\n]* Commit blocker fixes separately from later base merges\. Any conflict resolution or other edit during such a merge requires fresh review of the whole repair, even if it fixes an outstanding blocker\. When it holds anything else within the repair, including any edit made during a later merge, even in a file that merged cleanly, [^.]*, as when you can't tell which blockers remain outstanding, this instruction ends no review loop for that push and grants it no exception: request a fresh review of the whole repair in the mode the push review rule selects before pushing, covering every file it edits, including all blocker fixes and conflict resolutions\. An outgoing commit outside the repair, such as one a queued prompt added, still stops this turn with the branch unpushed, as the repair's instruction below says\. [^\n]* List each finding you leave unresolved or decline in your reply with its reason\. [^\n]* link it in the reply\.\n\nWitch started this turn to finish the /,
  );

  for (const guard of [
    / its head commit is no longer [0-9a-f]{40} or its base branch is no longer main\. Push only the repair: /,
    /Witch's instruction above ends the review loop for this repair, within the scope it states\./,
    /Don't merge or edit the pull request/,
  ])
    assert.match(third, guard);

  assert.doesNotMatch(third, /pull request description/);
  assert.ok(third.includes(deferredInstruction));
  const outcome = s.x.a.inputs.find(({ prompt }) => prompt === third);

  assert.match(
    outcome!.familiarReports!.join('\n'),
    /Deferred from discovery[^\n]*\n- plan\.md:2: issue on line 2/,
  );

  assert.match(third, /reporting and authorized issue tracking only/);

  assert.doesNotMatch(
    third,
    /the updated outgoing change|the resulting change/,
  );
});

test('a settled manual merge clears two ordinary blocker stops and their earlier findings', async (t) => {
  const m = await merge(t);
  const { s } = m;

  const pullRequest = s.pullRequest({
    commit: m.published,
    base: 'base',
    mergeable: 'MERGEABLE',
  });

  s.c.repair.setLive({
    onBase: async (_, commit) => commit === m.base,
    readPullRequestByUrl: async () => pullRequest,
    refreshPullRequest: () => {},
  });

  const earlier: (string | undefined)[] = [];

  const ordinary = async () => {
    const stub = vi
      .spyOn(s.x.coordinator, 'review')
      .mockImplementation(async (_, request) => {
        earlier.push(request?.earlier?.section());

        request?.earlier?.blocked(
          1,
          [
            {
              file,
              line: 1,
              blocking: true,
              summary: 'old finding',
              correction: 'correct it',
            },
          ],
          [],
        );

        request?.blockerStop?.(1, stopRead, false);

        return false;
      });

    s.x.a.inputs.length = 0;

    s.x.a.onSend = async (prompt) => {
      if (prompt === 'ordinary') await s.x.coordination.requestReview!(file);
    };

    await s.c.send('ordinary');

    await s.afterAutomatic(() =>
      s.x.a.inputs.some(({ prompt }) => prompt.startsWith(follow)),
    );

    stub.mockRestore();

    return s.x.a.inputs.find(({ prompt }) => prompt.startsWith(follow))!.prompt;
  };

  await ordinary();
  assert.match(await ordinary(), /previous blocker stop/);
  s.x.a.inputs.length = 0;

  const { prompt, rounds } = await review({ ...m, prefix: 'Work' }, () => ({
    findings: [],
  }));

  assert.match(prompt, /The merge review settled/);
  assert.doesNotMatch(rounds[0]!.brief, /old finding/);

  assert.doesNotMatch(
    await ordinary(),
    /ends the review loop|previous blocker stop/,
  );

  assert.equal(earlier[0], undefined);
  assert.match(earlier[1]!, /old finding/);
  assert.equal(earlier[2], undefined);
});

test("blocker stops of a blocked-merge repair's reviews are not counted, since it pushes only its merges", async (t) => {
  const s = await repairSetup(t);
  const continuations: string[] = [];

  vi.spyOn(s.x.coordinator, 'review').mockImplementation(
    (_argument, request) => {
      request?.blockerStop?.(1, stopRead, false);

      return Promise.resolve(false);
    },
  );

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(follow)) continuations.push(prompt);
    else if (!prompt.startsWith(blockedPrefix)) return;

    if (continuations.length < 3)
      await s.x.coordination.requestReview!('plan.md');
  };

  s.observe(s.blockedRead());
  await s.afterAutomatic(() => continuations.length === 3);

  assert.deepEqual(
    continuations.map(
      (prompt) =>
        prompt.includes('to finish the blocked merge repair on ') &&
        !/ends the review loop/.test(prompt),
    ),
    [true, true, true],
  );
});
