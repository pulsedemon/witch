import assert from 'node:assert/strict';
import { test } from 'vitest';
import { watchClaimed } from '../../../src/core/repository/claimed-pull-requests.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import type { GitHubReviews } from '../../../src/core/review/github-reviews.js';
import { callControl } from '../../../src/persistence/control.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import { repositoryRead } from '../../fixtures/repository.js';

const url = (number: number) =>
  `https://github.com/team/project/pull/${number}`;

const pr = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({
  number,
  url: url(number),
  state: 'OPEN',
  branch: `feat/${number}`,
  commit: `${number}`.repeat(40),
  base: 'main',
  ...extra,
});

/** a repository watch whose checked-out branch and pull request reads the test sets. */
function repositoryStub(status: Repository, pulls: Map<string, PullRequest>) {
  const listeners = new Set<() => void>();

  const stub = {
    snapshot: status as Repository | undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    readPullRequestByUrl: async (at: string) => {
      const found = pulls.get(at);

      if (!found) throw new Error('no pull requests found for branch');

      return structuredClone(found);
    },
    checkOut(next: Repository) {
      stub.snapshot = next;

      for (const listener of listeners) listener();
    },
  };

  return stub;
}

test('one conversation claiming four open pull requests hears about feedback, a failed check and a conflict on the three it has not checked out', async (t) => {
  const register = orderedCleanup(t.onTestFinished);

  const f = await unitCoordinationFixture(register, async (references) => ({
    assigned: references,
  }));

  const a = await f.start('A');
  const c = a.coordinator;

  const claimed = await callControl(await a.binding(), {
    kind: 'claim',
    input: {
      reference: url(1),
      aliases: [url(2), url(3), url(4)],
      summary: 'stacked pull requests',
    },
  });

  assert.equal(claimed.kind, 'claimed', JSON.stringify(claimed));
  const claim = c.coordination!.snapshot.ownClaim!;

  const pulls = new Map([
    [url(1), pr(1)],
    [url(2), pr(2)],
    [url(3), pr(3, { failed: [{ name: 'verify', workflow: 'ci' }] })],
    [url(4), pr(4, { mergeable: 'CONFLICTING' })],
  ]);

  const reviews = (pull: PullRequest): GitHubReviews => {
    const source = { ...reviewSource(), pullRequest: pull };

    return pull.number === 2 ? source : { ...source, threads: [], reviews: [] };
  };

  const onBranch = (number: number) =>
    repositoryRead({ branch: `feat/${number}`, pullRequest: pr(number) });

  const repository = repositoryStub(onBranch(1), pulls);

  const start = () =>
    watchClaimed(repository, c, '/checkout', {
      reviews: async (pull) => reviews(pull),
      repository: async () => 'https://github.com/team/project',
    });

  let stop = start();
  register(() => stop());

  const notices = () =>
    c.snapshot.items.flatMap(({ text }) =>
      text.startsWith('Claimed pull request') ? [text] : [],
    );

  const reported = (number: number) =>
    notices().filter((text) =>
      text.startsWith(`Claimed pull request #${number} `),
    );

  await when(c, () => notices().length === 3);

  assert.deepEqual(notices(), [
    `Claimed pull request #2 at 2222222 has 2 unhandled review findings. Its branch feat/2 isn't checked out, so Witch handles it only once it is.`,
    `Claimed pull request #3 at 3333333 has failed check ci / verify. Its branch feat/3 isn't checked out, so Witch handles it only once it is.`,
    `Claimed pull request #4 at 4444444 has a conflict with main. Its branch feat/4 isn't checked out, so Witch handles it only once it is.`,
  ]);

  await c.send('what is pending?');
  const context = a.a.inputs.at(-1)!.context!;

  for (const number of [2, 3, 4])
    assert.match(
      context,
      new RegExp(
        `Your claimed pull request #${number} .*"url":"${url(number)}"`,
      ),
    );

  assert.doesNotMatch(context, /Your claimed pull request #1 /);
  // the existing watches own B once its branch is checked out, and A, left behind, is watched
  pulls.set(url(1), pr(1, { mergeable: 'CONFLICTING' }));
  repository.checkOut(onBranch(2));
  await when(c, () => reported(1).length === 1);
  assert.equal(reported(2).length, 1);
  await c.send('and now?');

  assert.doesNotMatch(
    a.a.inputs.at(-1)!.context!,
    /Your claimed pull request #2 /,
  );

  assert.match(a.a.inputs.at(-1)!.context!, /Your claimed pull request #1 /);
  // a new watch on the same state reports what is still open, from its reads alone
  stop();
  const before = notices().length;
  stop = start();
  await when(c, () => notices().length === before + 3);

  assert.deepEqual(
    notices()
      .slice(before)
      .map((text) => text.slice(0, 'Claimed pull request #N'.length)),
    [
      'Claimed pull request #1',
      'Claimed pull request #3',
      'Claimed pull request #4',
    ],
  );

  const released = await callControl(await a.binding(), {
    kind: 'release-references',
    claim: claim.id,
    references: [url(3)],
  });

  assert.equal(released.kind, 'references-released', JSON.stringify(released));

  pulls.set(
    url(3),
    pr(3, { commit: '9'.repeat(40), failed: [{ name: 'verify' }] }),
  );

  pulls.set(
    url(4),
    pr(4, { commit: '8'.repeat(40), mergeable: 'CONFLICTING' }),
  );

  // a new status read of the same branch reads every claimed pull request again
  repository.checkOut(repositoryRead({ branch: 'feat/2' }));
  await when(c, () => reported(4).length === 3);
  assert.equal(reported(3).length, 2);
  await c.send('after the release?');

  assert.doesNotMatch(
    a.a.inputs.at(-1)!.context!,
    /Your claimed pull request #3 /,
  );

  const ended = await callControl(await a.binding(), {
    kind: 'release',
    claim: claim.id,
  });

  assert.equal(ended.kind, 'released', JSON.stringify(ended));
  await c.send('after the whole claim?');
  assert.doesNotMatch(a.a.inputs.at(-1)!.context!, /Your claimed pull request/);
});
