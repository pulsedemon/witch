import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  isCopilot,
  readPublishedRefs,
  readReplyHtml,
  reviewCommitPushed,
} from '../../../src/core/review/github-reviews.js';
import type { Run } from '../../../src/core/repository/repository.js';
import {
  bot,
  comment,
  page,
  review,
  scriptedMetadata,
  scriptedPr,
  scriptedReviews,
  thread,
} from '../../fixtures/github-reviews.js';

test('published refs require a single metadata read', async () => {
  const base = 'c'.repeat(40);
  const calls: string[][] = [];

  const refs = await readPublishedRefs(
    scriptedPr,
    '/repo',
    new AbortController().signal,
    async (_cmd, args) => {
      calls.push(args);

      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                ...scriptedMetadata,
                baseRef: { target: { oid: base } },
              },
            },
          },
        }),
        stderr: '',
      };
    },
  );

  assert.equal(calls.length, 1);

  assert.doesNotMatch(
    calls[0]!.join(' '),
    /reviewThreads|reviewRequests|check-runs|rules\/branches/,
  );

  assert.deepEqual(refs, {
    pullRequest: { ...scriptedPr, commit: 'fresh-head' },
    baseCommit: base,
  });
});

test('receipt verification fetches the selected reply and identifies a concurrent edit', async () => {
  const reply = { id: 'reply-id', body: 'original' };

  const fetch = (body: string) =>
    readReplyHtml(
      scriptedPr,
      '/checkout',
      new AbortController().signal,
      reply,
      async (_command, args) => {
        assert.ok(args.includes('id=reply-id'));
        assert.match(args.join(' '), /node\(id:\$id\).*bodyHTML/);

        return {
          stdout: JSON.stringify({
            data: { node: { body, bodyHTML: '<p>original</p>' } },
          }),
        };
      },
    );

  assert.equal(await fetch('original'), '<p>original</p>');
  assert.equal(await fetch('edited'), undefined);
});

test('a missing reply is distinct from a failed GitHub request', async () => {
  const read = (type: string) =>
    readReplyHtml(
      scriptedPr,
      '/checkout',
      new AbortController().signal,
      { id: 'reply', body: 'original' },
      async () => {
        throw Object.assign(new Error('GraphQL request failed'), {
          stdout: JSON.stringify({
            data: { node: null },
            errors: [{ type, path: ['node'], message: 'query failed' }],
          }),
        });
      },
    );

  assert.equal(await read('NOT_FOUND'), undefined);
  await assert.rejects(read('FORBIDDEN'), /GraphQL request failed/);
});

test('submitted feedback survives removal of the request and preserves source relationships', async () => {
  const f = scriptedReviews();

  f.first.reviews.nodes.push({
    ...review('draft'),
    submittedAt: null,
    state: 'PENDING',
  });

  const result = await f.read();
  assert.equal(result.pullRequest.commit, 'fresh-head');
  assert.equal(result.viewer, 'owner');
  assert.equal(result.draft, false);

  assert.deepEqual(result.copilotRules, [
    { review_on_push: true, review_draft_pull_requests: false },
  ]);

  assert.deepEqual(result.requested, []);

  assert.deepEqual(
    result.reviews.map(({ id }) => id),
    ['review-1'],
  );

  assert.deepEqual(result.closingIssues, [
    'https://github.com/team/project/issues/4',
  ]);

  assert.deepEqual(
    result.threads.map(({ id, isResolved, isOutdated, comments }) => ({
      id,
      isResolved,
      isOutdated,
      comments: comments.map(({ id, pullRequestReview }) => [
        id,
        pullRequestReview?.id,
      ]),
    })),
    [
      {
        id: 'thread-1',
        isResolved: false,
        isOutdated: true,
        comments: [['comment-thread-1', 'review-1']],
      },
    ],
  );
});

test('a completed check does not hide a review that arrives on the next read', async () => {
  const f = scriptedReviews();
  f.first.reviews = page([]);
  f.first.reviewThreads = page([]);
  const before = await f.read();
  assert.equal(before.checks[0]!.status, 'completed');
  assert.deepEqual(before.reviews, []);
  f.first.reviews = page([review('delayed')]);

  assert.deepEqual(
    (await f.read()).reviews.map(({ id }) => id),
    ['delayed'],
  );
});

test('every root page and nested thread-comment page reaches the snapshot', async () => {
  const f = scriptedReviews();
  f.first.closingIssuesReferences.pageInfo = page([], 'issues-next').pageInfo;
  f.first.reviewRequests.pageInfo = page([], 'requests-next').pageInfo;
  f.first.reviews.pageInfo = page([], 'reviews-next').pageInfo;
  f.first.comments.pageInfo = page([], 'comments-next').pageInfo;

  f.first.reviewThreads = page(
    [thread('thread-1', page([comment('first')], 'nested-next'))],
    'threads-next',
  );

  const continuations = [
    [
      'issues-next',
      'closingIssuesReferences',
      [{ url: 'https://github.com/team/project/issues/5' }],
    ],
    ['requests-next', 'reviewRequests', [{ requestedReviewer: bot }]],
    ['reviews-next', 'reviews', [review('review-2')]],
    ['comments-next', 'comments', [comment('issue-comment')]],
    ['threads-next', 'reviewThreads', [thread('thread-2')]],
  ] as const;

  for (const [cursor, field, nodes] of continuations)
    f.tails.set(`pr-id/${cursor}`, {
      data: { node: { [field]: page([...nodes]) } },
    });

  f.tails.set('thread-1/nested-next', {
    data: { node: { comments: page([comment('second', 'PENDING')]) } },
  });

  const result = await f.read();

  assert.deepEqual(
    result.closingIssues.map((url) => url.split('/').at(-1)),
    ['4', '5'],
  );

  assert.deepEqual(result.requested, [{ requestedReviewer: bot }]);

  assert.deepEqual(
    result.reviews.map(({ id }) => id),
    ['review-1', 'review-2'],
  );

  assert.deepEqual(
    result.comments.map(({ id }) => id),
    ['issue-comment'],
  );

  assert.deepEqual(
    result.threads.map(({ id, comments }) => [
      id,
      comments.map(({ id }) => id),
    ]),
    [
      ['thread-1', ['first', 'second']],
      ['thread-2', ['comment-thread-2']],
    ],
  );

  assert.deepEqual(
    result.threads[0]!.comments.map(({ state }) => state),
    ['SUBMITTED', 'PENDING'],
  );

  assert.ok(f.queries.every((query) => !query.includes('bodyHTML')));

  // the stub answers any selection, so the queries themselves must ask for publication state
  for (const query of [
    f.queries.find((query) => query.includes('repository(owner:'))!,
    f.queries.find((query) => query.includes('on PullRequestReviewThread'))!,
  ])
    assert.ok(query.includes('state pullRequestReview { id }'));
});

test('a failed nested page refuses an incomplete snapshot', async () => {
  const f = scriptedReviews();

  f.first.reviewThreads = page([
    thread('thread-1', page([comment('first')], 'next')),
  ]);

  f.tails.set('thread-1/next', {
    data: { node: null },
    errors: [{ message: 'permission lost' }],
  });

  await assert.rejects(f.read(), /permission lost/);
});

test.each(['null', 'repeat'])(
  'an unfinished cursor cannot masquerade as complete: %s',
  async (kind) => {
    const f = scriptedReviews();

    f.first.comments.pageInfo = {
      hasNextPage: true,
      endCursor: kind === 'null' ? null : 'next',
    };

    f.tails.set('pr-id/next', {
      data: { node: { comments: page([comment('later')], 'next') } },
    });

    await assert.rejects(f.read(), /Incomplete GitHub comments pagination/);
  },
);

test('a push during collection is read again from the new head', async () => {
  const f = scriptedReviews();
  f.final({ ...scriptedMetadata, headRefOid: 'pushed-head' });

  f.onRoot((attempt) => {
    if (attempt !== 2) return;

    f.first.headRefOid = 'pushed-head';
    f.first.reviews = page([review('after-push')]);

    f.checks([
      {
        check_runs: [
          {
            id: 9,
            name: 'copilot-pull-request-reviewer',
            status: 'completed',
            conclusion: 'success',
            head_sha: 'pushed-head',
          },
        ],
      },
    ]);
  });

  const result = await f.read();
  assert.equal(result.pullRequest.commit, 'pushed-head');

  assert.deepEqual(
    result.reviews.map(({ id }) => id),
    ['after-push'],
  );

  assert.deepEqual(
    result.checks.map(({ id }) => id),
    [9],
  );
});

test('an advancing base tip does not restart feedback collection', async () => {
  const f = scriptedReviews();
  const baseCommit = 'b'.repeat(40);
  Object.assign(f.first, { baseRef: { target: { oid: 'a'.repeat(40) } } });

  const latest = {
    ...scriptedMetadata,
    baseRef: { target: { oid: baseCommit } },
  };

  f.final(latest);
  let reads = 0;

  f.onRoot((attempt) => {
    reads = attempt;
  });

  assert.equal((await f.read()).baseCommit, baseCommit);
  assert.equal(reads, 1);
});

test('a retarget during collection reads the rules of the new base', async () => {
  const f = scriptedReviews();
  f.final({ ...scriptedMetadata, baseRefName: 'release' });

  f.onRoot((attempt) => {
    if (attempt !== 2) return;

    f.first.baseRefName = 'release';

    f.rules([
      [
        {
          type: 'copilot_code_review',
          parameters: {
            review_on_push: false,
            review_draft_pull_requests: true,
          },
        },
      ],
    ]);
  });

  const result = await f.read();
  assert.equal(result.pullRequest.base, 'release');

  assert.deepEqual(result.copilotRules, [
    { review_on_push: false, review_draft_pull_requests: true },
  ]);
});

test('a draft marked ready during collection reads the requests made for it', async () => {
  const f = scriptedReviews();
  f.first.isDraft = true;
  f.final({ ...scriptedMetadata, isDraft: false });

  f.onRoot((attempt) => {
    if (attempt !== 2) return;

    f.first.isDraft = false;
    f.first.reviewRequests = page([{ requestedReviewer: bot }]);
  });

  const result = await f.read();
  assert.equal(result.draft, false);
  assert.deepEqual(result.requested, [{ requestedReviewer: bot }]);
});

test('a pull request that keeps changing past the attempt bound rejects mixed-revision feedback', async () => {
  const f = scriptedReviews();
  f.final({ ...scriptedMetadata, headRefOid: 'another-head' });
  await assert.rejects(f.read(), /changed while its reviews/);

  assert.equal(
    f.queries.filter((query) => query.includes('repository(owner:')).length,
    3,
  );
});

test('a check from another commit cannot establish this heads progress', async () => {
  const f = scriptedReviews();

  f.checks([
    {
      check_runs: [
        {
          id: 8,
          name: 'copilot-pull-request-reviewer',
          status: 'completed',
          conclusion: 'success',
          head_sha: 'wrong-head',
        },
      ],
    },
  ]);

  await assert.rejects(f.read(), /checks for another/);
});

test('only the Copilot Bot identity qualifies', () => {
  assert.equal(isCopilot(bot), true);
  assert.equal(isCopilot({ ...bot, __typename: 'User' }), false);
  assert.equal(isCopilot({ ...bot, login: 'Copilot' }), false);
  assert.equal(isCopilot(null), false);
});

test('pushed commit verification treats a commit GitHub lacks as unpushed and rethrows other failures', async () => {
  const failing =
    (stderr: string): Run =>
    async () => {
      throw Object.assign(new Error('Command failed: gh api'), { stderr });
    };

  const verify = (run: Run) =>
    reviewCommitPushed(
      scriptedPr,
      'fix-sha',
      '/checkout',
      new AbortController().signal,
      run,
    );

  assert.equal(await verify(failing('gh: Not Found (HTTP 404)\n')), false);

  await assert.rejects(
    verify(failing('gh: Server Error (HTTP 502)\n')),
    /Command failed/,
  );
});

test.each([
  ['identical', 0, true],
  ['ahead', 0, true],
  ['behind', 2, false],
  ['diverged', 1, false],
] as const)(
  'pushed commit verification interprets %s relative to the PR head',
  async (status, behind_by, expected) => {
    const run: Run = async (_command, args) => {
      assert.equal(args[3], 'repos/team/project/compare/fix-sha...old-head');

      return { stdout: JSON.stringify({ status, behind_by }) };
    };

    assert.equal(
      await reviewCommitPushed(
        scriptedPr,
        'fix-sha',
        '/checkout',
        new AbortController().signal,
        run,
      ),
      expected,
    );
  },
);
