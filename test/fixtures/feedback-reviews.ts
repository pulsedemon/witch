import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { TestContext } from 'vitest';
import { NativeStopTimeout } from '../../src/agents/shutdown.js';
import * as checkoutGit from '../../src/core/repository/checkout-git.js';
import * as github from '../../src/core/review/github-reviews.js';
import type { GitHubReviews } from '../../src/core/review/github-reviews.js';
import type {
  FeedbackState,
  ReviewBatch,
  ReviewResult,
} from '../../src/core/review/feedback-receipts.js';
import { conversationRecordSchema } from '../../src/core/state.js';
import { orderedCleanup } from './cleanup.js';
import {
  unitCoordinationFixture,
  git,
  signalControlWrites,
} from './coordination.js';
import { renderReply, reviewSource } from './github-reviews.js';
import { scratch } from './scratch.js';
import { when } from './coordinator.js';
import { repositoryRead } from './repository.js';
import type { Fixture, Client } from './coordinator-peer-requests.js';

export async function record(f: Fixture, client: Client) {
  return conversationRecordSchema.parse(
    JSON.parse(
      await readFile(
        join(
          f.store.root,
          'conversations',
          client.coordinator.snapshot.conversation!.id,
          'state.json',
        ),
        'utf8',
      ),
    ),
  );
}

export async function setup(t: TestContext, subdirectory = '') {
  const register = orderedCleanup(t.onTestFinished);
  const source = reviewSource();

  vi.spyOn(github, 'readGitHubReviews').mockImplementation(async (pr) => {
    assert.equal(pr.url, source.pullRequest.url);

    return structuredClone(source);
  });

  vi.spyOn(github, 'readReplyHtml').mockImplementation(
    (_pr, _cwd, _signal, reply) => renderReply(reply),
  );

  vi.spyOn(github, 'readPublishedRefs').mockImplementation(async () => ({
    pullRequest: structuredClone(source.pullRequest),
    baseCommit: source.baseCommit,
  }));

  vi.spyOn(github, 'reviewCommitPushed').mockImplementation(
    async (pr, commit) =>
      pr.commit === 'b'.repeat(40) && commit === 'b'.repeat(40),
  );

  const f = await unitCoordinationFixture(register, async (references) => ({
    assigned: references,
  }));

  const packets = await scratch('witch-review-packets-');
  vi.stubEnv('TMPDIR', packets);

  register(() => {
    vi.unstubAllEnvs();
  });

  if (subdirectory) await mkdir(join(f.root, 'A', subdirectory));

  const a = await f.start(join('A', subdirectory));
  signalControlWrites(a.coordination);
  const c = a.coordinator;
  const cwd = c.snapshot.conversation!.cwd;
  await git('-C', cwd, 'config', '--local', 'user.name', 'fixture');

  await git(
    '-C',
    cwd,
    'config',
    '--local',
    'user.email',
    'fixture@example.invalid',
  );

  await git('-C', cwd, 'symbolic-ref', 'HEAD', 'refs/heads/feat/reviews');
  await git('-C', cwd, 'commit', '--allow-empty', '-m', 'feedback fixture');

  const repository = repositoryRead({
    branch: 'feat/reviews',
    pullRequest: { ...source.pullRequest },
    pullRequestProject: (await f.memory.scopePaths(cwd)).project,
  });

  a.coordination.updateRepository(repository);
  c.feedback.updateRepository(repository);
  const claimed = await a.claim(source.closingIssues[0]!);
  assert.equal(claimed.kind, 'claimed', JSON.stringify(claimed));
  const observe = () => c.feedback.observe(structuredClone(source));
  const reviews = () => a.a.inputs.filter(({ author }) => author === 'witch');

  const allHandled = (state?: FeedbackState) =>
    !!state?.items.every(({ status }) => status === 'handled');

  const handled = async () => {
    await when(
      c,
      () =>
        c.snapshot.phase === 'idle' &&
        !c.snapshot.reviewing &&
        !c.snapshot.automatic &&
        allHandled(c.feedback.context()?.state),
    );

    assert.ok(allHandled((await record(f, a)).copilotReviews?.[0]));
  };

  return { f, a, c, source, repository, observe, reviews, handled, cwd };
}

export async function reply(
  f: Fixture,
  client: Client,
  source: GitHubReviews,
  commit = 'b'.repeat(40),
  result?: string,
) {
  const saved = await record(f, client);

  const state = saved.copilotReviews!.find(
    ({ pullRequest }) => pullRequest.url === source.pullRequest.url,
  )!;

  const batch = state.batch!;
  assert.ok(batch, 'the admission receipt was saved before native input');

  // the native agent takes its item ids, versions and links from the packet
  const packet = JSON.parse(await readFile(batch.packet, 'utf8')) as {
    batch: ReviewBatch;
  };

  assert.deepEqual({ ...packet.batch, result: batch.result }, batch);
  const items: ReviewResult['items'] = [];

  for (const expected of batch.items) {
    const item = state.items.find(({ id }) => id === expected.id)!;

    if (item.kind === 'review') {
      const threads = (expected.links ?? []).map(({ id }) => id);

      items.push({
        ...expected,
        disposition: 'covered',
        threads,
        reason: threads.length
          ? 'the inline findings cover the summary'
          : 'the summary has no inline findings',
      });

      continue;
    }

    const thread = source.threads.find(({ id }) => id === item.id)!;
    const id = `response-${item.id}`;
    let url = thread.comments.find((comment) => comment.id === id)?.url;

    if (!url) {
      url = `${source.pullRequest.url}#discussion_r${nextAnchor(source)}`;

      thread.comments.push({
        id,
        url,
        body: `fixed in https://github.com/team/project/commit/${commit}`,
        author: { __typename: 'User', login: 'owner' },
        authorAssociation: 'OWNER',
        createdAt: '2026-10-30T23:01:00Z',
        updatedAt: '2026-10-30T23:01:00Z',
        state: 'SUBMITTED',
        pullRequestReview: null,
      });
    }

    source.pullRequest.commit = commit;

    items.push({
      ...expected,
      disposition: 'fixed',
      reply: url,
      commit,
    });
  }

  await writeFile(
    result ?? batch.result,
    JSON.stringify({ batch: batch.id, items }),
  );
}

export function receiptPath(prompt: string, previous?: string): string {
  const path = /Write the result to (.+) as JSON matching this schema/.exec(
    prompt,
  )?.[1];

  assert.ok(path);
  assert.notEqual(path, previous);

  return path;
}

export function blockedWriter(save: () => Promise<{ batch?: ReviewBatch }>) {
  return async (reason: string, result?: string, retry = false) => {
    const { batch } = await save();
    assert.ok(batch);

    await writeFile(
      result ?? batch.result,
      JSON.stringify({
        batch: batch.id,
        items: batch.items.map(({ id, version }) => ({
          id,
          version,
          disposition: 'blocked',
          reason,
          retry,
        })),
      }),
    );
  };
}

/** the streamed Git read and its process close can both report the elapsed stop deadline. */
export function isCleanupTimeout(error: unknown): boolean {
  return (
    error instanceof NativeStopTimeout ||
    (error instanceof AggregateError &&
      error.errors.length > 0 &&
      error.errors.every(
        (failure: unknown) => failure instanceof NativeStopTimeout,
      ))
  );
}

/** the last reply anchor allocated per source and pull request, so a deleted reply's anchor is never reused. */
const allocated = new WeakMap<GitHubReviews, Map<string, number>>();

/** a GitHub-style numeric reply anchor this pull request has never used, above the findings' own. */
function nextAnchor(source: GitHubReviews): number {
  const pullRequests = allocated.get(source) ?? new Map<string, number>();
  allocated.set(source, pullRequests);

  const used = source.threads.flatMap(({ comments }) =>
    comments.map(({ url }) =>
      Number(/#discussion_r(\d+)$/.exec(url)?.[1] ?? 0),
    ),
  );

  const next =
    Math.max(8999, pullRequests.get(source.pullRequest.url) ?? 0, ...used) + 1;

  pullRequests.set(source.pullRequest.url, next);

  return next;
}

export function autoReply(
  f: Fixture,
  client: Client,
  source: GitHubReviews,
  enabled = () => true,
) {
  const agent =
    client.coordinator.snapshot.conversation!.agent === 'b'
      ? client.b
      : client.a;

  const session = agent.sessions.at(-1)!.session;
  const send = session.send;

  vi.spyOn(session, 'send').mockImplementation(async (prompt, options) => {
    if (
      options?.purpose === 'pr-review' &&
      prompt.startsWith('Witch started this turn to handle review feedback') &&
      enabled()
    )
      await reply(f, client, source);

    return send(prompt, options);
  });
}

export function reviewGit(
  read: (
    cwd: string,
    signal: AbortSignal | undefined,
    ...args: string[]
  ) => Promise<string>,
) {
  return (cwd: string, signal?: AbortSignal) =>
    Object.assign((...args: string[]) => read(cwd, signal, ...args), {
      cwd,
      signal,
    });
}

export function closeAtPreflight(
  x: Awaited<ReturnType<typeof setup>>,
  after: boolean,
) {
  const close = async () => {
    const closed = structuredClone(x.source);
    closed.pullRequest.state = 'CLOSED';
    await x.c.feedback.observe(closed);
  };

  if (after) {
    const { delivery } = x.c as unknown as {
      delivery: {
        checkReviewBinding(continuation?: unknown): Promise<string | undefined>;
      };
    };

    const check = delivery.checkReviewBinding.bind(delivery);

    vi.spyOn(delivery, 'checkReviewBinding').mockImplementationOnce(
      async (continuation) => {
        const result = await check(continuation);
        assert.equal(result, undefined);
        await close();

        return result;
      },
    );
  } else
    vi.mocked(github.readPublishedRefs).mockImplementationOnce(async () => {
      const stale = structuredClone(x.source);
      await close();

      return { pullRequest: stale.pullRequest, baseCommit: stale.baseCommit };
    });
}

export function stallHeadRead(
  preflight: Pick<PromiseWithResolvers<AbortSignal>, 'resolve'>,
  cleanup: Promise<never>,
) {
  const gitIn = checkoutGit.gitIn;

  const mock = vi.spyOn(checkoutGit, 'gitIn').mockImplementation(
    reviewGit(async (cwd, signal, ...args) => {
      if (
        args[0] !== '--no-replace-objects' ||
        args[1] !== 'rev-parse' ||
        args.at(-1) !== 'HEAD'
      )
        return gitIn(cwd, signal, 'C')(...args);

      mock.mockRestore();
      assert.ok(signal);
      preflight.resolve(signal);

      return cleanup;
    }),
  );
}
