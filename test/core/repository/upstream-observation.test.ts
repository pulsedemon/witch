import assert from 'node:assert/strict';
import { chmod, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import { runCommand } from '../../../src/core/repository/command.js';
import {
  cleanUpMerge,
  type MergeCleanup,
} from '../../../src/core/repository/merged.js';
import {
  pullRequestIdentity,
  type PullRequest,
} from '../../../src/core/repository/pull-requests.js';
import { restoredUpstream } from '../../../src/core/repository/registered-head.js';
import {
  parseStatus,
  RepositoryWatch,
  statusArgs,
} from '../../../src/core/repository/repository.js';
import {
  lockUpstreamObservation,
  observationsBusy,
  upstreamObservation,
  UpstreamObservations,
  upstreamUnseen,
} from '../../../src/core/repository/upstream-observation.js';
import { git } from '../../fixtures/git.js';
import { branches, idle, withGh } from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import {
  attempt,
  deferAfterWrite,
  opened,
  registered,
  request,
} from '../../fixtures/merged-registration.js';
import { view } from '../../fixtures/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

const answer = ({ nodeId, number, url, commit, base, state }: PullRequest) => ({
  stdout: view({
    id: nodeId,
    number,
    url,
    headRefOid: commit,
    baseRefName: base,
    state,
  }),
});

const marker = (checkout: string, pr: PullRequest) =>
  upstreamObservation(join(checkout, '.git'), pr)!;

const unrelated =
  'a'.repeat(64) + ' ' + 'b'.repeat(64) + ' 1000 ' + 'c'.repeat(64);

test.for(['absent', 'unrelated'])(
  'a restore between the %s proof and status never becomes a user sighting',
  async (kind, t) => {
    const state = await registered();
    const { checkout, tip, plan } = state;
    const pr = request(tip);

    if (kind === 'unrelated')
      await git(checkout, 'config', 'witch.mergeproof', unrelated);

    let merged = false;
    let progress: MergeCleanup | undefined;

    const watch = new RepositoryWatch(
      checkout,
      async (command, args, options) => {
        if (command === 'gh')
          return answer(merged ? pr : { ...pr, state: 'OPEN' });

        if (merged && !progress && args.includes('status'))
          progress = await deferAfterWrite(state);

        return runCommand(command, args, options);
      },
      undefined,
      { interval: 60_000 },
    );

    t.onTestFinished(() => watch.close());
    await watch.readPullRequest();
    assert.equal(watch.snapshot?.pullRequest?.state, 'OPEN');
    assert.equal(watch.snapshot?.upstream, undefined);
    merged = true;
    await watch.readPullRequest();
    assert.ok(progress);
    assert.equal(watch.snapshot?.pullRequest?.state, 'MERGED');
    assert.equal(watch.snapshot?.upstream, 'origin/feat/x');
    watch.close();
    assert.deepEqual(await watch.finishUpstreamObservations(), []);
    assert.ok(upstreamUnseen(marker(checkout, pr)));
    const result = await attempt(state, progress);
    assert.ok(typeof result === 'object' && result.cleaned);
    assert.deepEqual(await branches(checkout), ['main']);
    assert.equal(await exists(plan), false);
  },
);

test('a refresh during project validation replaces the tracked sample before a replacement OPEN answer', async (t) => {
  const { checkout, tip } = await registered('retained head');
  const first = request(tip);
  const next = request(tip, 8);
  await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
  let incoming = first;
  let validating = false;
  let refresh: Promise<void> | undefined;

  const watch: RepositoryWatch = new RepositoryWatch(
    checkout,
    async (command, args, options) => {
      if (command !== 'gh') return runCommand(command, args, options);

      validating = incoming === next && !refresh;

      return answer({ ...incoming, state: 'OPEN' });
    },
    async () => {
      if (validating) {
        validating = false;
        refresh = watch['refresh']();
      }

      return 'github.test/o/r';
    },
    { interval: 60_000 },
  );

  t.onTestFinished(() => watch.close());
  // hold project identity constant while the status read sees the unset.
  watch['configStamp'] = async () => '';
  await watch.readPullRequest();
  assert.ok(await exists(marker(checkout, first)));
  await git(checkout, 'branch', '--unset-upstream');
  incoming = next;
  await watch['fetchPullRequest']('feat/x');
  assert.ok(refresh);
  await refresh;
  assert.equal(watch.snapshot?.upstream, undefined);
  assert.equal(watch.snapshot?.pullRequest?.nodeId, next.nodeId);
  assert.ok(upstreamUnseen(marker(checkout, next)));
});

test('an uncertain sighting survives an unset and blocks fallback through confirmation', async () => {
  const state = await registered('retained head');
  const { checkout, tip, plan } = state;
  const pr = request(tip);
  const identity = pullRequestIdentity(pr)!;
  const peer = new UpstreamObservations(checkout, runCommand);
  const status = async () => parseStatus(await git(checkout, ...statusArgs));
  await git(checkout, 'config', 'witch.mergeproof', unrelated);
  await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
  const tracked = await status();
  await peer.sample(tracked, 1, { ...pr, state: 'OPEN' }, 'unknown');
  await peer.record(pr, 1, tracked);
  assert.ok(peer.observed(identity));
  assert.ok(upstreamUnseen(marker(checkout, pr)));
  await git(checkout, 'branch', '--unset-upstream');
  const unset = await status();

  assert.equal(
    await peer.sample(unset, 2, pr, await restoredUpstream(gitIn(checkout))),
    true,
  );

  assert.ok(peer.observed(identity));
  assert.ok(upstreamUnseen(marker(checkout, pr)));
  await peer.record(pr, 2, unset);
  assert.deepEqual(await peer.finish(), []);
  assert.ok(await exists(marker(checkout, pr)));
  const result = await attempt(state, opened());
  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
});

test.for(['restore only', 'unverified first restore', 'local release/feat/x'])(
  'two restores across a remote rename with %s',
  async (kind) => {
    const state = await registered('retained head');
    const { checkout, tip, root, plan } = state;
    const pr = request(tip, 8);
    const open = { ...pr, state: 'OPEN' as const };
    const peer = new UpstreamObservations(checkout, runCommand);
    const status = async () => parseStatus(await git(checkout, ...statusArgs));
    const proof = () => restoredUpstream(gitIn(checkout));
    const manual = kind === 'local release/feat/x';
    await deferAfterWrite(state);
    const first = await status();
    assert.equal(first.upstream, 'origin/feat/x');

    if (kind !== 'unverified first restore') {
      await peer.sample(first, 1, open, await proof());
      await peer.record(open, 1, first);
      assert.ok(upstreamUnseen(marker(checkout, pr)));
    }

    if (manual) {
      await git(checkout, 'branch', '--no-track', 'release/feat/x', 'main');
      await git(checkout, 'branch', '--set-upstream-to=release/feat/x');
    }

    const before =
      kind === 'unverified first restore' ? undefined : await proof();

    const sampled = await status();
    assert.equal(sampled.upstream, manual ? 'release/feat/x' : 'origin/feat/x');
    await git(checkout, 'branch', '--unset-upstream');
    await git(checkout, 'remote', 'rename', 'origin', 'upstream');
    const gh = state.gh.replace('number=7', 'number=8');
    const progress = await deferAfterWrite({ ...state, gh }, pr);

    await peer.sample(
      sampled,
      2,
      open,
      before ? { ...before, changed: true } : 'unknown',
    );

    await peer.record(open, 2, sampled);
    assert.ok(upstreamUnseen(marker(checkout, pr)));
    const next = await status();
    assert.equal(next.upstream, 'upstream/feat/x');
    await peer.sample(next, 3, pr, await proof());
    await peer.record(pr, 3, next);
    assert.deepEqual(await peer.finish(), []);
    assert.equal(await exists(marker(checkout, pr)), manual);

    const result = await withGh(root, gh, () =>
      cleanUpMerge(checkout, pr, idle, { progress }),
    );

    assert.ok(typeof result === 'object');
    assert.equal(result.cleaned, !manual);
    assert.equal(await exists(plan), manual);

    if (manual) {
      assert.match(result.text, /an upstream was observed/);
      assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
      assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
    } else assert.deepEqual(await branches(checkout), ['main']);
  },
);

test('shared observation locks exclude competitors through a read-only descriptor', async () => {
  const common = await scratch('shared-observation-');
  await chmod(common, 0o770);
  const file = join(common, 'observation');
  const lock = await lockUpstreamObservation(file);
  assert.ok(lock);

  try {
    assert.equal((await lock.stat()).mode & 0o777, 0o640);
    assert.equal(await observationsBusy([file]), true);
  } finally {
    await lock.close();
  }

  await chmod(file + '.lock', 0o400);
  const existing = await lockUpstreamObservation(file);
  assert.ok(existing);

  try {
    assert.equal(await lockUpstreamObservation(file), undefined);
  } finally {
    await existing.close();
  }

  assert.equal((await stat(file + '.lock')).mode & 0o777, 0o400);
});
