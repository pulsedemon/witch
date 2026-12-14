import { marked } from 'marked';
import assert from 'node:assert/strict';
import { readGitHubReviews } from '../../src/core/review/github-reviews.js';
import type { GitHubReviews } from '../../src/core/review/github-reviews.js';
import type { Run } from '../../src/core/repository/repository.js';
import type { PullRequest } from '../../src/core/repository/pull-requests.js';

export const scriptedPr: PullRequest = {
  number: 12,
  url: 'https://github.com/team/project/pull/12',
  state: 'OPEN',
  branch: 'feat/reviews',
  commit: 'old-head',
  base: 'main',
};

export const bot = {
  __typename: 'Bot',
  login: 'copilot-pull-request-reviewer',
};

export const page = (nodes: unknown[], cursor: string | null = null) => ({
  nodes,
  pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
});

export const comment = (id: string, state = 'SUBMITTED') => ({
  id,
  body: `finding ${id}`,
  url: `${scriptedPr.url}#discussion_${id}`,
  author: bot,
  authorAssociation: 'NONE',
  createdAt: '2026-10-30T23:00:00Z',
  updatedAt: '2026-10-30T23:00:00Z',
  state,
  pullRequestReview: { id: 'review-1' },
});

export const review = (id: string) => ({
  id,
  body: `summary ${id}`,
  url: `${scriptedPr.url}#${id}`,
  author: bot,
  authorAssociation: 'NONE',
  state: 'COMMENTED',
  submittedAt: '2026-10-30T23:00:01Z',
  commit: { oid: 'fresh-head' },
});

export const thread = (
  id: string,
  comments = page([comment(`comment-${id}`)]),
) => ({
  id,
  isResolved: false,
  isOutdated: true,
  path: 'src/example.ts',
  line: null,
  comments,
});

export const scriptedMetadata = {
  id: 'pr-id',
  number: 12,
  url: scriptedPr.url,
  state: 'OPEN',
  headRefName: 'feat/reviews',
  headRefOid: 'fresh-head',
  baseRefName: 'main',
  isDraft: false,
};

/** answers the reader's `gh` calls from mutable data; `onRoot` sees each attempt's root query before it is answered. */
export function scriptedReviews() {
  const first = {
    ...scriptedMetadata,
    closingIssuesReferences: page([
      { url: 'https://github.com/team/project/issues/4' },
    ]),
    reviewRequests: page([]),
    reviews: page([review('review-1')]),
    comments: page([]),
    reviewThreads: page([thread('thread-1')]),
  };

  const tails = new Map<string, unknown>();
  const queries: string[] = [];
  let onRoot: (attempt: number) => void = () => {};
  let roots = 0;
  let final = { ...scriptedMetadata };

  let rules: unknown[][] = [
    [
      { type: 'deletion' },
      {
        type: 'copilot_code_review',
        parameters: {
          review_on_push: true,
          review_draft_pull_requests: false,
        },
      },
    ],
    [
      {
        type: 'pull_request',
        parameters: { required_approving_review_count: 0 },
      },
    ],
  ];

  let checks = [
    {
      check_runs: [
        {
          id: 7,
          name: 'copilot-pull-request-reviewer',
          status: 'completed',
          conclusion: 'success',
          head_sha: 'fresh-head',
        },
      ],
    },
  ];

  const run: Run = async (command, args, options) => {
    assert.equal(command, 'gh');
    assert.equal(options.cwd, '/checkout');
    assert.equal(options.timeout, 30_000);
    assert.ok(options.signal);
    assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
    let result: unknown;

    if (args.includes('graphql')) {
      const query = args.find((arg) => arg.startsWith('query='))!;
      queries.push(query);

      if (query.includes('repository(owner:')) {
        onRoot(++roots);
        assert.ok(args.includes('owner=team'));
        assert.ok(args.includes('name=project'));
        assert.ok(args.includes('number=12'));

        result = {
          data: {
            viewer: { login: 'owner' },
            repository: { pullRequest: first },
          },
        };
      } else if (args.some((arg) => arg.startsWith('cursor='))) {
        const id = args.find((arg) => arg.startsWith('id='))!.slice(3);
        const cursor = args.find((arg) => arg.startsWith('cursor='))!.slice(7);
        assert.ok(query.includes('after:$cursor'));
        result = tails.get(`${id}/${cursor}`);
        assert.ok(result, `unexpected page ${id}/${cursor}`);
      } else result = { data: { node: final } };
    } else if (args[3]!.startsWith('repos/team/project/rules/')) {
      assert.equal(
        args[3],
        `repos/team/project/rules/branches/${first.baseRefName}?per_page=100`,
      );

      assert.deepEqual(args.slice(4), ['--paginate', '--slurp']);
      result = rules;
    } else {
      assert.equal(
        args[3],
        `repos/team/project/commits/${first.headRefOid}/check-runs?per_page=100&filter=all`,
      );

      assert.deepEqual(args.slice(4), ['--paginate', '--slurp']);
      result = checks;
    }

    return { stdout: JSON.stringify(result) };
  };

  return {
    first,
    tails,
    queries,
    run,
    final(value: typeof final) {
      final = value;
    },
    checks(value: typeof checks) {
      checks = value;
    },
    rules(value: typeof rules) {
      rules = value;
    },
    onRoot(hook: typeof onRoot) {
      onRoot = hook;
    },
    read: () =>
      readGitHubReviews(
        scriptedPr,
        '/checkout',
        new AbortController().signal,
        run,
      ),
  };
}

export function reviewSource(): GitHubReviews {
  const url = 'https://github.com/team/project/pull/12';

  return {
    pullRequest: {
      number: 12,
      url,
      state: 'OPEN',
      branch: 'feat/reviews',
      commit: 'a'.repeat(40),
      base: 'main',
    },
    draft: false,
    copilotRules: [{ review_on_push: true, review_draft_pull_requests: false }],
    viewer: 'owner',
    closingIssues: ['https://github.com/team/project/issues/4'],
    requested: [],
    checks: [],
    reviews: [
      {
        id: 'review-1',
        body: 'Check the retry deadline.',
        url: `${url}#pullrequestreview-1`,
        author: bot,
        authorAssociation: 'NONE',
        state: 'COMMENTED',
        submittedAt: '2026-10-30T23:00:00Z',
        commit: { oid: 'a'.repeat(40) },
      },
    ],
    comments: [],
    threads: [
      {
        id: 'thread-1',
        isResolved: false,
        isOutdated: false,
        path: 'src/example.ts',
        line: 12,
        comments: [
          {
            id: 'comment-1',
            body: 'The retry crosses the deadline.',
            url: `${url}#discussion_r1`,
            author: bot,
            authorAssociation: 'NONE',
            createdAt: '2026-10-30T23:00:00Z',
            updatedAt: '2026-10-30T23:00:00Z',
            state: 'SUBMITTED',
            pullRequestReview: { id: 'review-1' },
          },
        ],
      },
    ],
  };
}

export const renderReply = async ({ body }: { body: string }) =>
  marked.parser(marked.lexer(body));
