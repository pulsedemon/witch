import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import { when } from '../../fixtures/coordinator.js';
import { reply, setup } from '../../fixtures/feedback-reviews.js';
import {
  follow,
  followUps,
  requesting,
  settled,
} from '../../fixtures/review-harness.js';

type End = 'blocked' | 'settled' | 'failed';

type Requesting = Awaited<ReturnType<typeof requesting>>;

const limit =
  /\n\n3 \/review requests in a row have stopped on blockers for this branch, so Witch ends the review loop here\. [^\n]* Commit, then push without another review\./;

/** scripts one single-round review per entry of `ends`, each requested by the turn before it. */
function script({ h, binding }: Requesting, ends: End[]) {
  // an unapplied discovery blocker is a blocker stop, and a failed reviewer stops the review for another reason
  h.state.outcome = (round) =>
    ends[round - 1] === 'blocked'
      ? { findings: [{ line: 5, blocking: true }] }
      : ends[round - 1] === 'failed'
        ? { status: 'failed', code: 1 }
        : {};

  const correct = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (prompt.startsWith(follow) && h.rounds.length < ends.length)
      await callControl(binding, { kind: 'review', files: 'plan.md' });
    else await correct?.(prompt);
  };

  return async () => {
    await when(h.coordinator, () => followUps(h).length === ends.length);
    await settled(h);

    return followUps(h).map(({ prompt }) => limit.test(prompt));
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
    `${follow}, using its outcome in the attached report.`,
  );

  assert.match(
    third!.familiarReports!.join('\n'),
    /^Outcome of \/review plan\.md:\nWitch ran \/review plan\.md: the blockers were not applied · /,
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
  // the third stop overall would reach the limit had the count carried over
  const ended = await again(r, ['blocked', 'blocked', 'blocked', 'blocked']);
  await r.h.coordinator.send('Work');
  assert.deepEqual(await ended(), [false, false, false, false]);
});

test('a conversation switch after two blocker stops starts the count over', async (t) => {
  const r = await reviews(t, ['blocked', 'blocked']);
  await r.h.coordinator.newConversation();
  // the third stop overall would reach the limit had the count carried over
  const ended = await again(r, ['blocked', 'blocked', 'blocked', 'blocked']);
  await r.h.coordinator.send('Work');
  assert.deepEqual(await ended(), [false, false, false, false]);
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
