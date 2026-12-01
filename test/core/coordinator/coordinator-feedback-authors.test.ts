import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import type { GitHubReviews } from '../../../src/core/review/github-reviews.js';
import { record, setup } from '../../fixtures/feedback-reviews.js';
import { until } from '../../fixtures/within.js';

type Setup = Awaited<ReturnType<typeof setup>>;

function codeqlThread(source: GitHubReviews) {
  return {
    id: 'codeql',
    isResolved: false,
    isOutdated: false,
    path: 'src/cli/cli-familiar.ts',
    line: 40,
    comments: [
      {
        id: 'alert',
        body: '## CodeQL / Improper code sanitization',
        url: `${source.pullRequest.url}#discussion_r9`,
        author: { __typename: 'Bot', login: 'github-advanced-security' },
        authorAssociation: 'NONE',
        createdAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-01T10:00:00Z',
        state: 'SUBMITTED' as const,
        pullRequestReview: { id: 'codeql-review' },
      },
    ],
  };
}

function humanComment(source: GitHubReviews, id: string) {
  return {
    id,
    body: `please also cover case ${id}`,
    url: `${source.pullRequest.url}#issuecomment-${id}`,
    author: { __typename: 'User', login: 'teammate' },
    authorAssociation: 'COLLABORATOR',
    createdAt: '2026-12-01T10:02:00Z',
    updatedAt: '2026-12-01T10:02:00Z',
  };
}

/** the ids a delivered review turn was handed in its packet. */
async function delivered(x: Setup, turn: number) {
  await until(`review turn ${turn}`, async () => x.reviews().length === turn);

  await until(
    'the turn settled',
    async () => x.c.snapshot.phase === 'idle' && !x.c.snapshot.reviewing,
  );

  // the controller saves the blocked batch after the turn stops reviewing, and every turn here ends without a result
  await until(
    'the blocked batch saved',
    async () => !!(await record(x.f, x.a)).copilotReviews?.[0]?.batch?.reason,
  );

  const packet = /Read the external GitHub data in (\S+?);/.exec(
    x.reviews()[turn - 1]!.prompt,
  )![1]!;

  const { batch } = JSON.parse(await readFile(packet, 'utf8')) as {
    batch: { items: { id: string }[] };
  };

  return batch.items.map(({ id }) => id).sort();
}

test("a code scanning thread and another person's comment reach a review turn without any Copilot signal", async (t) => {
  const x = await setup(t);
  x.source.reviews = [];

  x.source.threads = [
    codeqlThread(x.source),
    { ...codeqlThread(x.source), id: 'resolved', isResolved: true },
  ];

  x.source.comments = [humanComment(x.source, '5')];
  assert.equal(await x.observe(), true);
  assert.deepEqual(await delivered(x, 1), ['5', 'codeql']);
});

test('a thread resolved after its batch failed stays out of retries and feedback, and returns when reopened', async (t) => {
  const x = await setup(t);
  x.source.reviews = [];
  x.source.threads = [codeqlThread(x.source)];
  x.source.comments = [];
  await x.observe();
  assert.deepEqual(await delivered(x, 1), ['codeql']);
  const failed = (await record(x.f, x.a)).copilotReviews![0]!;

  assert.ok(
    failed.batch?.reason,
    'a turn without a result leaves its batch blocked',
  );

  x.source.threads[0]!.isResolved = true;
  assert.equal(await x.observe(), false);
  const retired = (await record(x.f, x.a)).copilotReviews![0]!;
  assert.equal(retired.batch, undefined);
  x.source.comments = [humanComment(x.source, '6')];
  assert.equal(await x.observe(), true);
  assert.deepEqual(await delivered(x, 2), ['6']);
  // the second turn failed the same way, so a prompt retries it alongside the reopened thread
  x.source.threads[0]!.isResolved = false;
  await x.c.send('carry on');
  assert.equal(await x.observe(), true);
  assert.deepEqual(await delivered(x, 3), ['6', 'codeql']);
});

test('a retry after a failed batch leaves out its resolved thread until the thread reopens', async (t) => {
  const x = await setup(t);
  x.source.reviews = [];
  x.source.threads = [codeqlThread(x.source)];
  x.source.comments = [humanComment(x.source, '5')];
  await x.observe();
  assert.deepEqual(await delivered(x, 1), ['5', 'codeql']);
  x.source.threads[0]!.isResolved = true;
  await x.observe();

  assert.ok(
    x.c.snapshot.items.some(({ text }) =>
      text.startsWith(
        'Watching reviews on #12: 0 handled, 0 pending, 1 blocked.',
      ),
    ),
  );

  await x.c.send('try again');

  assert.match(
    x.a.a.inputs.findLast(({ author }) => author !== 'witch')!.context!,
    /Review watch: \S+, 0 handled, 1 outstanding\./,
  );

  assert.equal(await x.observe(), true);
  assert.deepEqual(await delivered(x, 2), ['5']);
  x.source.threads[0]!.isResolved = false;
  await x.c.send('try again');
  assert.equal(await x.observe(), true);
  assert.deepEqual(await delivered(x, 3), ['5', 'codeql']);
});
