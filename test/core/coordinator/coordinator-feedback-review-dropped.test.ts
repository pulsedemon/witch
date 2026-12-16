import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import * as checkoutGit from '../../../src/core/repository/checkout-git.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { reply, setup } from '../../fixtures/feedback-reviews.js';
import { until } from '../../fixtures/within.js';

const feedbackTurn = 'Witch started this turn to handle review feedback';
const followUp = 'Continue the task that requested /review,';
const lost = 'its review handling lost its branch or task';

/**
 * a feedback batch whose turn requests its pre-push /review when `request` says so, and then publishes a read a moved
 * commit dropped, answering the batch's pull request changed by `answer`.
 */
async function dropping(
  t: TestContext,
  answer: Partial<PullRequest> = {},
  request = true,
) {
  const x = await setup(t);
  const review = vi.spyOn(x.c, 'review').mockResolvedValue(true);

  const view = {
    ...x.repository,
    commit: 'c2',
    pullRequest: undefined,
    pullRequestDropped: { ...x.repository.pullRequest!, ...answer },
  };

  x.a.a.onSend = async (prompt) => {
    if (prompt.startsWith(followUp)) await reply(x.f, x.a, x.source);

    if (!prompt.startsWith(feedbackTurn)) return;

    if (request) await x.a.coordination.requestReview!('plan.md');

    x.a.coordination.updateRepository(view);
    x.c.feedback.updateRepository(view);
  };

  await x.observe();

  await until(
    'the batch settles',
    () =>
      x.c.snapshot.phase === 'idle' &&
      !x.c.snapshot.automatic &&
      !x.c.snapshot.reviewing,
  );

  return {
    x,
    review,
    notices: x.c.snapshot.items.map(({ text }) => text),
    continuation: x.a.a.inputs.find(({ prompt }) =>
      prompt.startsWith(followUp),
    ),
    url: x.source.pullRequest.url,
  };
}

test('a feedback continuation on a dropped read reaches native input with its review watch', async (t) => {
  const r = await dropping(t);
  assert.equal(r.review.mock.calls.length, 1, r.notices.join('\n'));
  assert.ok(r.continuation, r.notices.join('\n'));
  assert.ok(r.continuation.context?.includes(`Review watch: ${r.url}`));
});

test('a feedback batch with a waiting review runs it on a dropped read that answered another base', async (t) => {
  const r = await dropping(t, { base: 'release' });
  assert.equal(r.review.mock.calls.length, 1, r.notices.join('\n'));
  assert.ok(r.continuation);
});

test.for([
  ['another pull request', { url: 'https://github.com/o/r/pull/99' }],
  ['a closed pull request', { state: 'CLOSED' }],
] as [string, Partial<PullRequest>][])(
  'a dropped read that answered %s revokes a feedback batch whose review waits',
  async ([, answer], t) => {
    const r = await dropping(t, answer);
    assert.equal(r.review.mock.calls.length, 0);
    assert.ok(r.notices.some((text) => text.includes(lost)));
  },
);

test('a dropped read that answered a closed pull request leaves a feedback turn that requested no review running', async (t) => {
  const r = await dropping(t, { state: 'CLOSED' }, false);

  assert.ok(
    !r.notices.some((text) => text.startsWith('Review handling stopped')),
    r.notices.join('\n'),
  );
});

test('a turn gets no review watch for a pull request its kept read reports closed', async (t) => {
  const { x } = await dropping(t);

  for (const [state, watched] of [
    ['OPEN', true],
    ['CLOSED', false],
  ] as const) {
    const view = {
      ...x.repository,
      pullRequest: { ...x.repository.pullRequest!, state },
    };

    x.a.coordination.updateRepository(view);
    x.c.feedback.updateRepository(view);
    await x.c.send(`while ${state}`);

    await until(
      'the turn',
      () =>
        x.c.snapshot.phase === 'idle' &&
        x.a.a.inputs.at(-1)?.prompt === `while ${state}`,
    );

    assert.equal(
      !!x.a.a.inputs.at(-1)!.context?.includes('Review watch:'),
      watched,
      state,
    );
  }
});

test('a feedback continuation stops when a failed read replaces its pull request during its final checkout check', async (t) => {
  const x = await setup(t);
  const review = vi.spyOn(x.c, 'review').mockResolvedValue(true);
  const reviews = x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const gitIn = checkoutGit.gitIn;
  let checks = 0;
  let guarded = false;

  x.a.a.onSend = async (prompt) => {
    if (prompt.startsWith(feedbackTurn))
      await x.a.coordination.requestReview!('plan.md');
  };

  // after the review, delivery's recheck comes first and the continuation turn's own check second
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    const owned = await owns(...args);

    if (review.mock.calls.length && ++checks === 2) guarded = true;

    return owned;
  });

  vi.spyOn(checkoutGit, 'gitIn').mockImplementation((...args) => {
    if (guarded) {
      guarded = false;

      const view = {
        ...x.repository,
        pullRequest: undefined,
        pullRequestFailure: 'HTTP 502',
      };

      x.a.coordination.updateRepository(view);
      x.c.feedback.updateRepository(view);
    }

    return gitIn(...args);
  });

  await x.observe();

  const stops = () =>
    x.c.snapshot.items
      .map(({ text }) => text)
      .filter((text) => text.startsWith('Witch stopped /review'));

  await until('the stop', () => stops().length > 0);

  assert.deepEqual(stops(), [
    'Witch stopped /review plan.md before its continuation: this checkout has no confirmed pull request and its last refresh reported an error',
  ]);

  assert.ok(!x.a.a.inputs.some(({ prompt }) => prompt.startsWith(followUp)));
});
