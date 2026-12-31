import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { Snapshot } from '../../../src/core/snapshot.js';
import { runCommand } from '../../../src/core/repository/command.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { view } from '../../fixtures/repository.js';
import { branches, freshMerged, idle, merge } from '../../fixtures/merged.js';

configureGitEnvironment();

test('a merge that lands with the checkout on the base is cleaned up through the watch', async (t) => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  const { checkout, other, tip } = await freshMerged();
  let state = 'OPEN';

  const answer = () =>
    view({
      number: 7,
      url: 'https://x.test/7',
      state,
      headRefOid: tip,
      baseRefName: 'main',
      statusCheckRollup: [],
    });

  const watch = new RepositoryWatch(
    checkout,
    async (command, args, options) => {
      if (command !== 'gh') return runCommand(command, args, options);

      const selector = args[2] === '--json' ? undefined : args[2];

      // the pull request answers by URL, for the checked-out branch, and by name only while open
      if (
        selector === 'https://x.test/7' ||
        (selector === undefined &&
          (await git(checkout, 'branch', '--show-current')) === 'feat/x') ||
        (selector === 'feat/x' && state === 'OPEN')
      )
        return { stdout: answer() };

      throw Object.assign(new Error('no pull requests found'), { code: 1 });
    },
    undefined,
    { interval: 50 },
  );

  t.onTestFinished(() => watch.close());
  const merged = Promise.withResolvers<void>();
  const unfollowed = Promise.withResolvers<void>();

  const cleaned =
    Promise.withResolvers<Awaited<ReturnType<typeof cleanUpMerge>>>();

  const coordinator = {
    snapshot: {
      phase: 'running',
      queue: [],
      conversation: { id: 'c', cwd: checkout },
    } as unknown as Snapshot,
    publish: () => {},
  };

  t.onTestFinished(
    watch.subscribe(() => {
      if (watch.snapshot?.followed?.[0]?.state === 'MERGED') merged.resolve();

      if (coordinator.snapshot.phase === 'idle' && !watch.snapshot?.followed)
        unfollowed.resolve();
    }),
  );

  const stop = watchMerges(watch, {
    peerPaused: false,
    get snapshot() {
      return coordinator.snapshot;
    },
    subscribe: (listener) => {
      coordinator.publish = listener;

      return () => {};
    },
    notice: () => {},
    installNotice: () => assert.fail('no install to report'),
    cleaning: async () => assert.fail('no install to retry'),
    cleanUpMerge: async (pullRequest, _install, progress = {}) => {
      coordinator.snapshot = { ...coordinator.snapshot, phase: 'cleaning' };
      coordinator.publish();

      try {
        const running = cleanUpMerge(checkout, pullRequest, idle, {
          progress,
        });

        cleaned.resolve(running);
        const result = await running;

        return typeof result === 'object' ? true : (result ?? false);
      } finally {
        coordinator.snapshot = { ...coordinator.snapshot, phase: 'idle' };
        coordinator.publish();
      }
    },
  });

  t.onTestFinished(stop);
  await watch.readPullRequest();
  assert.equal(watch.snapshot?.pullRequest?.branch, 'feat/x');
  await git(checkout, 'switch', 'main');
  await watch.readPullRequest();
  assert.equal(watch.snapshot?.branch, 'main');
  assert.equal(watch.snapshot?.followed?.[0]?.branch, 'feat/x');
  await merge(other, 'feat/x');
  state = 'MERGED';
  vi.setSystemTime(Date.now() + 90_000);
  vi.advanceTimersByTime(50);
  await merged.promise;
  await watch.readPullRequest();
  coordinator.snapshot = { ...coordinator.snapshot, phase: 'idle' };
  coordinator.publish();
  const result = await cleaned.promise;

  assert.equal(
    typeof result === 'object' && result.cleaned,
    true,
    `cleanup returned ${JSON.stringify(result)}`,
  );

  await unfollowed.promise;
  assert.equal(watch.snapshot?.followed, undefined);
  assert.deepEqual(await branches(checkout), ['main']);

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'HEAD'),
  );
});
