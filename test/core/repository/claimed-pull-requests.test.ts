import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { ClaimedPullRequests } from '../../../src/core/repository/claimed-pull-requests.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import type { TaskClaim } from '../../../src/core/coordination/coordination-state.js';
import { observeReviews } from '../../../src/core/review/feedback-receipts.js';
import type { FeedbackState } from '../../../src/core/review/feedback-receipts.js';
import type { GitHubReviews } from '../../../src/core/review/github-reviews.js';
import { reviewSource } from '../../fixtures/github-reviews.js';

const url = (number: number, repository = 'team/project') =>
  `https://github.com/${repository}/pull/${number}`;

const pr = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({
  number,
  url: url(number),
  state: 'OPEN',
  branch: `feat/${number}`,
  commit: `${number}`.repeat(40).slice(0, 40),
  base: 'main',
  ...extra,
});

/** reviews of `pull` with one unresolved Copilot finding, or none. */
const reviews = (pull: PullRequest, finding = true): GitHubReviews => {
  const source = reviewSource();

  return {
    ...source,
    pullRequest: pull,
    threads: finding ? source.threads : [],
    reviews: finding ? source.reviews : [],
  };
};

function harness(references: string[]) {
  vi.useFakeTimers();
  const pulls = new Map<string, PullRequest | Error>();
  const sources = new Map<string, GitHubReviews | Error>();
  const saved = new Map<string, FeedbackState>();
  const notices: string[] = [];
  const reads: string[] = [];
  let repository: string | Error = 'team/project';
  let gate: Promise<void> = Promise.resolve();

  const state = {
    claim: {
      id: '00000000-0000-4000-8000-000000000001',
      owner: { conversation: 'conversation', project: 'project' },
      references,
      summary: 'work',
      createdAt: 0,
    } as TaskClaim | undefined,
    checkout: { branch: 'feat/1', url: url(1) } as {
      branch?: string;
      url?: string;
    },
  };

  const answer = <T>(value: T | Error | undefined, what: string): T => {
    if (value instanceof Error) throw value;

    if (value === undefined) throw new Error(`no ${what}`);

    return value;
  };

  const watch = new ClaimedPullRequests(
    {
      claim: () => state.claim,
      checkout: () => state.checkout,
      saved: (at) => saved.get(at),
      notice: (text) => notices.push(text),
    },
    {
      pullRequest: async (at) => {
        reads.push(at);
        await gate;

        return answer(pulls.get(at), at);
      },
      reviews: async (pull) =>
        answer(sources.get(pull.url) ?? reviews(pull, false), pull.url),
      repository: async () => answer(repository, 'repository'),
    },
  );

  const settle = () => vi.advanceTimersByTimeAsync(0);

  return {
    watch,
    pulls,
    sources,
    saved,
    notices,
    reads,
    state,
    settle,
    setRepository: (value: string | Error) => (repository = value),
    /** holds pull request reads until the returned release. */
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => (release = resolve));

      return () => {
        gate = Promise.resolve();
        release();
      };
    },
    /** the next scheduled poll, 90 s on. */
    poll: () => vi.advanceTimersByTimeAsync(90_000),
  };
}

const ref = (number: number, repository = 'team/project') =>
  `github:${repository}#${number}`;

test('a conflict, each failed check and unhandled feedback are reported at the read head, and a pull request with none is not', async (t) => {
  const h = harness([ref(2), ref(3), ref(4)]);
  t.onTestFinished(() => h.watch.close());
  h.pulls.set(url(2), pr(2, { mergeable: 'CONFLICTING' }));

  h.pulls.set(
    url(3),
    pr(3, {
      failed: [
        { name: 'verify', workflow: 'ci' },
        { name: 'deploy', status: true },
      ],
    }),
  );

  h.pulls.set(url(4), pr(4));
  h.sources.set(url(4), reviews(pr(4)));
  h.watch.update();
  await h.settle();

  assert.deepEqual(h.notices, [
    `Claimed pull request #2 at 2222222 has a conflict with main. Its branch feat/2 isn't checked out, so Witch handles it only once it is.`,
    `Claimed pull request #3 at 3333333 has failed check ci / verify; failed check deploy (commit status). Its branch feat/3 isn't checked out, so Witch handles it only once it is.`,
    `Claimed pull request #4 at 4444444 has 2 unhandled review findings. Its branch feat/4 isn't checked out, so Witch handles it only once it is.`,
  ]);

  assert.deepEqual(h.watch.context(), [
    `Your claimed pull request #2 (${url(2)}) at 2222222 has a conflict with main. Its branch feat/2 isn't checked out here, so Witch's feedback and repair handling doesn't act on it until it is.`,
    `Your claimed pull request #3 (${url(3)}) at 3333333 has failed check ci / verify; failed check deploy (commit status). Its branch feat/3 isn't checked out here, so Witch's feedback and repair handling doesn't act on it until it is.`,
    `Your claimed pull request #4 (${url(4)}) at 4444444 has 2 unhandled review findings. Its branch feat/4 isn't checked out here, so Witch's feedback and repair handling doesn't act on it until it is.`,
  ]);

  h.sources.set(url(4), reviews(pr(4), false));
  await h.poll();
  assert.equal(h.notices.length, 3);
  assert.equal(h.watch.context().length, 2);
});

test("only this repository's claimed pull requests off the checked-out branch are watched, and an issue reference gives no notice", async (t) => {
  const h = harness([
    ref(1),
    ref(5),
    ref(6, 'other/project'),
    'task:cleanup',
    ref(7),
  ]);

  t.onTestFinished(() => h.watch.close());

  h.pulls.set(
    url(5),
    Object.assign(new Error('failed'), {
      stderr:
        'GraphQL: Could not resolve to a PullRequest with the number of 5. (repository.pullRequest)',
    }),
  );

  h.pulls.set(url(7), pr(7, { branch: 'feat/1', mergeable: 'CONFLICTING' }));
  h.watch.update();
  await h.settle();
  assert.deepEqual(h.reads, [url(5), url(7)]);
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.watch.context(), []);
  // an issue isn't read again for the same claim
  await h.poll();
  assert.deepEqual(h.reads, [url(5), url(7), url(7)]);

  h.state.claim = {
    ...h.state.claim!,
    suggestion: { selection: h.state.claim!.id },
  };

  h.watch.update();
  await h.poll();
  assert.equal(h.reads.length, 3);
});

test('a failed repository lookup watches nothing and gives one notice', async (t) => {
  const h = harness([ref(2)]);
  t.onTestFinished(() => h.watch.close());
  h.pulls.set(url(2), pr(2, { mergeable: 'CONFLICTING' }));
  h.setRepository(new Error('gh: not logged in'));
  h.watch.update();
  await h.settle();
  await h.poll();
  assert.deepEqual(h.reads, []);

  assert.deepEqual(h.notices, [
    "Witch couldn't read this checkout's repository to report your claimed pull requests: gh: not logged in",
  ]);
});

test('a reference that leaves the claim stops being reported, and a read in flight when it left publishes nothing', async (t) => {
  const h = harness([ref(2), ref(3)]);
  t.onTestFinished(() => h.watch.close());
  h.pulls.set(url(2), pr(2, { mergeable: 'CONFLICTING' }));
  h.pulls.set(url(3), pr(3, { mergeable: 'CONFLICTING' }));
  h.watch.update();
  await h.settle();
  assert.equal(h.watch.context().length, 2);
  h.state.claim = { ...h.state.claim!, references: [ref(3)] };
  h.watch.update();

  assert.deepEqual(
    h.watch.context().map((line) => line.includes(url(3))),
    [true],
  );

  h.pulls.set(
    url(3),
    pr(3, { mergeable: 'CONFLICTING', commit: 'f'.repeat(40) }),
  );

  const release = h.hold();
  const before = h.notices.length;
  await h.poll();
  h.state.claim = { ...h.state.claim!, references: [ref(2)] };
  h.watch.update();
  release();
  await h.settle();
  assert.ok(h.watch.context().every((line) => !line.includes(url(3))));
  assert.ok(h.notices.slice(before).every((text) => !text.includes('#3 ')));
});

test('blocked feedback is reported, and a batch waiting for a retry says so', async (t) => {
  const h = harness([ref(4)]);
  t.onTestFinished(() => h.watch.close());
  const pull = pr(4);
  h.pulls.set(url(4), pull);
  h.sources.set(url(4), reviews(pull));
  const observed = observeReviews(undefined, reviews(pull));

  h.saved.set(url(4), {
    ...observed,
    items: observed.items.map((item) => ({ ...item, status: 'blocked' })),
    batch: {
      id: '00000000-0000-4000-8000-000000000002',
      claim: '00000000-0000-4000-8000-000000000001',
      owner: 'conversation',
      pullRequest: pull,
      items: [],
      packet: 'packet.md',
      result: 'result.json',
    },
  });

  h.watch.update();
  await h.settle();

  assert.deepEqual(h.notices, [
    `Claimed pull request #4 at 4444444 has 2 unhandled review findings, waiting for a retry on its branch. Its branch feat/4 isn't checked out, so Witch handles it only once it is.`,
  ]);
});

test('an event that clears and returns at the same head is reported again while another event stays', async (t) => {
  const h = harness([ref(3)]);
  t.onTestFinished(() => h.watch.close());

  const failing = pr(3, {
    mergeable: 'CONFLICTING',
    failed: [{ name: 'verify' }],
  });

  h.pulls.set(url(3), failing);
  h.watch.update();
  await h.settle();
  await h.poll();
  assert.equal(h.notices.length, 1);
  h.pulls.set(url(3), { ...failing, failed: undefined });
  await h.poll();
  assert.equal(h.notices.length, 1);
  h.pulls.set(url(3), failing);
  await h.poll();
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1]!, /a conflict with main; failed check verify/);
});

test('reviews at another head or a failed reviews read keep the conflict and check events and the last feedback at that head', async (t) => {
  const h = harness([ref(4)]);
  t.onTestFinished(() => h.watch.close());
  const pull = pr(4, { failed: [{ name: 'verify' }] });
  h.pulls.set(url(4), pull);
  h.sources.set(url(4), reviews(pull));
  h.watch.update();
  await h.settle();

  assert.match(
    h.watch.context()[0]!,
    /failed check verify; 2 unhandled review findings/,
  );

  h.sources.set(url(4), reviews({ ...pull, commit: 'e'.repeat(40) }, false));
  await h.poll();

  assert.match(
    h.watch.context()[0]!,
    /failed check verify; 2 unhandled review findings/,
  );

  h.sources.set(url(4), new Error('graphql timeout'));
  await h.poll();

  assert.match(
    h.watch.context()[0]!,
    /failed check verify; 2 unhandled review findings/,
  );

  assert.equal(h.notices.length, 1);
  const moved = { ...pull, commit: 'd'.repeat(40) };
  h.pulls.set(url(4), moved);
  await h.poll();
  assert.match(h.watch.context()[0]!, /at ddddddd has failed check verify\./);
});

test('a failed read keeps the previous results and notices once per distinct failure', async (t) => {
  const h = harness([ref(2)]);
  t.onTestFinished(() => h.watch.close());
  h.pulls.set(url(2), pr(2, { mergeable: 'CONFLICTING' }));
  h.watch.update();
  await h.settle();
  h.pulls.set(url(2), new Error('HTTP 502'));
  await h.poll();
  await h.poll();
  h.pulls.set(url(2), new Error('HTTP 503'));
  await h.poll();
  assert.equal(h.watch.context().length, 1);

  assert.deepEqual(h.notices.slice(1), [
    `Witch couldn't read ${url(2)}: HTTP 502`,
    `Witch couldn't read ${url(2)}: HTTP 503`,
  ]);
});

test('reporting feedback leaves the saved review state unchanged', async (t) => {
  const h = harness([ref(4)]);
  t.onTestFinished(() => h.watch.close());
  const pull = pr(4);
  h.pulls.set(url(4), pull);
  h.sources.set(url(4), reviews(pull));
  const saved = { pullRequest: pull, items: [] } as FeedbackState;
  h.saved.set(url(4), saved);
  const before = structuredClone(saved);
  h.watch.update();
  await h.settle();
  assert.equal(h.notices.length, 1);
  assert.deepEqual(saved, before);
});
