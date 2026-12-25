import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import { deferredInstruction } from '../../../src/core/review/review-continuation.js';
import { when } from '../../fixtures/coordinator.js';
import { reply, setup } from '../../fixtures/feedback-reviews.js';
import {
  blockedPrefix,
  checkPrefix,
  failing,
  repairPrefix,
  setup as repairSetup,
} from '../../fixtures/pr-repair.js';
import {
  claudeRoute,
  follow,
  followUps,
  requesting,
  settled,
} from '../../fixtures/review-harness.js';

type End = 'blocked' | 'settled' | 'failed';

type Requesting = Awaited<ReturnType<typeof requesting>>;

const limit =
  /\n\n3 \/review requests for this (branch|repair) have stopped on blockers with no settled review between them, so Witch ends the review loop here\. [^\n]* push without another review[.:]/;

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
    if (prompt.startsWith(follow) && h.rounds.length - ran < ends.length)
      await callControl(binding, { kind: 'review', files: 'plan.md' });
    else await correct?.(prompt);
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

async function reviews(t: Parameters<typeof requesting>[0], ends: End[]) {
  const r = await requesting(t, 'plan.md');
  const ended = script(r, ends);
  r.gate.open();

  return { ...r, limits: await ended() };
}

test("the third blocker stop in a row carries the push instruction in Witch's own instruction, and a fourth request starts a fresh count", async (t) => {
  const { h, limits } = await reviews(t, [
    'blocked',
    'blocked',
    'blocked',
    'blocked',
  ]);

  assert.deepEqual(limits, [false, false, true, false]);
  const [first, , third] = followUps(h);

  assert.equal(
    first!.prompt,
    `${follow}, using its outcome in the attached report.\n\n${deferredInstruction}`,
  );

  assert.match(
    third!.familiarReports!.join('\n'),
    /^Outcome of \/review plan\.md:\nWitch ran \/review plan\.md: the blockers were not applied · /,
  );

  assert.match(third!.prompt, / for this branch have stopped /);

  assert.match(
    third!.prompt,
    / Commit, then push without another review\. This push needs no settled outcome and no match between the outgoing commits and what the last round read, /,
  );

  assert.match(
    third!.prompt,
    / still apply\. Name each finding you leave unresolved or decline in the pull request description for the follow-up audit\.$/,
  );

  assert.match(
    third!.prompt,
    /Leave deferred findings out of cleanup and in-place audit fixes\. At the loop limit, identify them separately for reporting and authorized issue tracking only\./,
  );

  assert.doesNotMatch(third!.familiarReports!.join('\n'), limit);
  assert.doesNotMatch(third!.prompt, /SHA-256/);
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
    request?.blockerStop?.();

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

test.for(['conflict', 'check'] as const)(
  "the third blocker stop of a %s repair's reviews ends its review loop with a push and a report in the reply",
  async (kind, t) => {
    const s = await repairSetup(t);
    const continuations: string[] = [];

    if (kind === 'check') await checkReviewWithSuggestion(s);
    else
      vi.spyOn(s.x.coordinator, 'review').mockImplementation(
        (_argument, request) => {
          request?.blockerStop?.();

          return Promise.resolve(false);
        },
      );

    s.x.a.onSend = async (prompt) => {
      if (prompt.startsWith(follow)) continuations.push(prompt);
      else if (
        !prompt.startsWith(kind === 'check' ? checkPrefix : repairPrefix)
      )
        return;

      if (continuations.length < 3) await s.requestReview(kind === 'conflict');
    };

    s.observe(kind === 'check' ? failing(s) : s.read());
    await s.afterAutomatic(() => continuations.length === 3);

    const rule =
      / When the review stopped on blockers and Witch's instruction above doesn't end the review loop, that outcome authorizes no push: fix or decline each outstanding blocker, commit any fixes and apply the push review rule to the resulting change\. End this turn once Witch admits a \/review that rule calls for, and where the rule sends the change to a spell review of the exact outgoing change, push only after that review\. /;

    const [first, second, third] = continuations as [string, string, string];

    for (const early of [first, second]) {
      assert.match(early, rule);
      assert.doesNotMatch(early, /ends the review loop here/);
    }

    assert.match(
      third,
      /\n\n3 \/review requests for this repair have stopped on blockers with no settled review between them, so Witch ends the review loop here\. [^\n]* The reviewer reports in that directory carry each finding's blocking flag and, when verification ran, its verdicts\. Together with the declines the review's correction turns recorded in their replies, [^\n]* Commit\. This loop end covers only the repair as this review read it, the fixes to its outstanding blockers and merges of the base without conflict edits\. When the outgoing change holds nothing else, push without another review: [^\n]* When it holds anything else within the repair, such as conflict resolutions from a later merge, [^.]*, as when you can't tell which blockers remain outstanding, this instruction ends no review loop for that push and grants it no exception: request a fresh review of the whole repair in the mode the push review rule selects before pushing, covering every file it edits, the fixes to outstanding blockers and all conflict resolutions included\. An outgoing commit outside the repair, such as one a queued prompt added, still stops this turn with the branch unpushed, as the repair's instruction below says\. [^\n]* List each finding you leave unresolved or decline in your reply with its reason\. [^\n]* link it in the reply\.\n\nWitch started this turn to finish the /,
    );

    for (const guard of [
      / its head commit is no longer [0-9a-f]{40} or its base branch is no longer main\. Push only the repair: /,
      /Witch's instruction above ends the review loop for this repair, within the scope it states\./,
      /Don't merge or edit the pull request, except to remove, before pushing, the Closes line of an issue the head you push no longer resolves, and don't release the task/,
    ])
      assert.match(third, guard);

    assert.doesNotMatch(third, /pull request description/);
    assert.equal(third.includes(deferredInstruction), kind === 'check');

    if (kind === 'check') {
      const outcome = s.x.a.inputs.find(({ prompt }) => prompt === third);

      assert.match(
        outcome!.familiarReports!.join('\n'),
        /Deferred from discovery[^\n]*\n- plan\.md:2: issue on line 2/,
      );

      assert.match(third, /reporting and authorized issue tracking only/);
    }

    assert.doesNotMatch(
      third,
      /the updated outgoing change|the resulting change/,
    );

    assert.match(
      third,
      /If Witch explicitly ends the review loop and its stated exception covers the entire push, follow that instruction without another review\. Otherwise, push only the exact reviewed repair and request fresh review of the whole repair after committing any later edits\./,
    );

    // a check repair aborts a conflicting merge, so only the conflict continuation says what later resolutions do to the loop end
    assert.equal(
      third.includes(
        ' A merge of main made after that review that adds conflict resolutions is outside that scope, so the push needs a fresh review of the whole repair in the mode the push review rule selects. ',
      ),
      kind === 'conflict',
    );
  },
);

test("blocker stops of a blocked-merge repair's reviews are not counted, since it pushes only its merges", async (t) => {
  const s = await repairSetup(t);
  const continuations: string[] = [];

  vi.spyOn(s.x.coordinator, 'review').mockImplementation(
    (_argument, request) => {
      request?.blockerStop?.();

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
