import assert from 'node:assert/strict';
import { once } from 'node:events';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  appendFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import type { CleanupWork } from '../../../src/core/cleanup-stops.js';
import type { SessionCoordination } from '../../../src/core/coordination/coordination.js';
import {
  publishedRef,
  watchUpstream,
} from '../../../src/core/repository/branch-upstream.js';
import {
  CheckoutUse,
  gitIn,
  lockCheckout,
  read,
} from '../../../src/core/repository/checkout-git.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import { runCommand } from '../../../src/core/repository/command.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import type {
  Repository,
  Run,
} from '../../../src/core/repository/repository.js';
import type { Snapshot } from '../../../src/core/snapshot.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { git } from '../../fixtures/git.js';
import {
  answering,
  write,
  branches,
  idle,
  merge,
  withGh,
  baseTrackingMerge,
  pullRequest,
  url,
} from '../../fixtures/merged.js';
import {
  configureGitEnvironment,
  execute,
} from '../../fixtures/merged-environment.js';
import { view } from '../../fixtures/repository.js';
import { eventLog } from '../../fixtures/within.js';

configureGitEnvironment();
const own = 'refs/remotes/origin/feat/x';
const tracks = "#7's branch feat/x now tracks origin/feat/x.";
const writeTracking = ['-e'];
const ownRead = ['rev-parse', '--verify', '--quiet', `${own}^{commit}`];
const gitDirRead = ['rev-parse', '--absolute-git-dir'];

/** `checkout` on `feat/x`, made from `origin/main` and still tracking it, with its head published. */
async function published() {
  const paths = await baseTrackingMerge();
  const repo = gitIn(paths.checkout);

  /** the checkout's status with open pull request 7 at its head, before `fields`. */
  const snapshot = async (
    fields: Partial<PullRequest> = {},
  ): Promise<Repository> => {
    const status = await read(repo);

    return {
      ...status,
      pullRequest: {
        ...pullRequest(status.commit!),
        url,
        state: 'OPEN',
        ...fields,
      },
    };
  };

  return { ...paths, repo, snapshot };
}

const upstream = (checkout: string, branch = 'feat/x') =>
  git(
    checkout,
    'for-each-ref',
    '--format=%(upstream:short)',
    `refs/heads/${branch}`,
  );

const commit = async (checkout: string) => {
  await git(checkout, 'commit', '--allow-empty', '-m', 'more');

  return git(checkout, 'rev-parse', 'HEAD');
};

/** an opener for `watchUpstream` that tells `began` of each Git call as it starts and logs each call once it settles. */
function recording(
  { signal }: TestContext,
  began: (args: string[]) => void = () => {},
) {
  const log = eventLog<string[]>();
  let count = 0;

  async function record<T>(args: string[], work: () => Promise<T>) {
    count++;
    began(args);

    try {
      return await work();
    } finally {
      log.record(args);
    }
  }

  const open: typeof gitIn = (...options) => {
    const git = gitIn(...options);

    return Object.assign(
      (...args: string[]) => record(args, () => git(...args)),
      { cwd: git.cwd, signal: git.signal },
    );
  };

  const run: Run = (command, args, options) =>
    record(args, () => {
      assert.equal(options.killSignal, 'SIGTERM');
      assert.equal(options.signal, undefined);
      assert.equal(options.release, signal);

      return runCommand(command, args, options);
    });

  /** the settled calls whose arguments start with `start`. */
  const settledCalls = (...start: string[]) =>
    log.events.filter((args) =>
      start.every((word, index) => args[index] === word),
    );

  return {
    open,
    run,
    settledCalls,
    /** how many calls have begun. */
    count: () => count,
    /** once `total` calls that start with `start` have settled. */
    settled: (total: number, ...start: string[]) =>
      log.received(() => settledCalls(...start).length >= total, signal),
  };
}

/** once the watcher schedules its idle retry, which follows an attempt that set nothing. */
function retried(t: TestContext) {
  const delays = eventLog<number | undefined>();
  const original = globalThis.setTimeout;

  const wrapper = ((handler: () => void, delay?: number) => {
    delays.record(delay);

    return original(handler, delay);
  }) as typeof setTimeout;

  globalThis.setTimeout = wrapper;

  // fake timers can be uninstalled first
  t.onTestFinished(() => {
    if (globalThis.setTimeout === wrapper) globalThis.setTimeout = original;
  });

  return () => delays.received((delay) => delay === 30_000, t.signal);
}

/** whether the hook admits a tool call from a Claude run that a notification started. its hold is gone once this resolves. */
async function admitted(checkout: string) {
  const use = new CheckoutUse(() => {});
  use.observe(checkout);
  const ready = await use.ready();

  // a turn's hold lets release wait for the shared lock to close
  if (ready) await use.enter(checkout);

  use.observe(undefined);
  await use.release();

  return ready;
}

function standIn(snapshot: Repository) {
  const listeners = new Set<() => void>();

  return {
    snapshot,
    async readPullRequestByUrl(selector: string) {
      assert.equal(selector, this.snapshot.pullRequest!.url);

      return this.snapshot.pullRequest!;
    },
    listeners,
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    publish(next: Repository) {
      this.snapshot = next;

      for (const listener of listeners) listener();
    },
  };
}

/** a coordinator stand-in: idle with a conversation open before `start`, and a cleaning operation that holds the phase as the real one does. */
function conversation({ signal }: TestContext, start: Partial<Snapshot> = {}) {
  const notices = eventLog<{ text: string; save?: boolean; warning?: true }>();
  const listeners = new Set<() => void>();
  const phases: string[] = [];
  const idle = eventLog<number>();
  const never = new AbortController().signal;

  const publish = (update: Partial<Snapshot>) => {
    if (update.phase) phases.push(update.phase);

    coordinator.snapshot = { ...coordinator.snapshot, ...update };

    for (const listener of listeners) listener();
  };

  const coordinator = {
    peerPaused: false,
    coordination: undefined as SessionCoordination | undefined,
    snapshot: {
      phase: 'idle',
      queue: [],
      conversation: { id: 'c' },
      ...start,
    } as unknown as Snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    notice: (text: string, options: { save?: boolean; warning?: true } = {}) =>
      notices.record({ text, ...options }),
    async cleaning<T>(
      work: CleanupWork<T>,
      cleaningTitle?: Snapshot['cleaningTitle'],
    ) {
      publish({ phase: 'cleaning', cleaningTitle });

      try {
        return await work(never, undefined as never, signal);
      } finally {
        publish({ phase: 'idle' });
        idle.record(phases.length);
      }
    },
  };

  return {
    coordinator,
    notices,
    listeners,
    /** every phase published since the start. */
    phases,
    settled: (n: number) =>
      idle.received(() => idle.events.length >= n, signal),
    publish,
    said: (text: string) =>
      notices.received((notice) => notice.text === text, signal),
  };
}

/** a real watch on `checkout` whose `gh pr view` answers `answer()` cut down to the fields the command names. */
function watching(
  t: TestContext,
  checkout: string,
  answer: () => object | undefined,
) {
  const watch = new RepositoryWatch(
    checkout,
    async (command, args, options) => {
      if (command !== 'gh') return runCommand(command, args, options);

      const fields = answer();

      if (
        fields &&
        args[0] === 'pr' &&
        args[1] === 'view' &&
        args.at(-2) === '--json'
      ) {
        const all = JSON.parse(view(fields)) as Record<string, unknown>;

        return {
          stdout: JSON.stringify(
            Object.fromEntries(
              args
                .at(-1)!
                .split(',')
                .map((name) => [name, all[name]]),
            ),
          ),
        };
      }

      throw Object.assign(new Error('no pull requests found'), { code: 1 });
    },
  );

  t.onTestFinished(() => watch.close());

  return watch;
}

const opened = (head: string, fields: object = {}) => ({
  number: 7,
  url,
  state: 'OPEN',
  headRefOid: head,
  baseRefName: 'main',
  statusCheckRollup: [
    {
      __typename: 'CheckRun',
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
    },
  ],
  ...fields,
});

test("a branch that still tracks its pull request's base gets its own remote branch", async () => {
  const { repo, snapshot } = await published();
  assert.equal(await publishedRef(repo, await snapshot()), own);
});

test('a branch that tracks nothing gets its own remote branch', async () => {
  const { checkout, repo, snapshot } = await published();
  await git(checkout, 'branch', '--unset-upstream');
  // a short name would resolve to this local branch first
  await git(checkout, 'branch', 'origin/feat/x', 'main');
  assert.equal(await publishedRef(repo, await snapshot()), own);
});

test.each(['its base', 'nothing'])(
  'a checkout with a second remote is left alone, its branch tracking %s',
  async (tracked) => {
    const { checkout, repo, snapshot } = await published();

    if (tracked === 'nothing')
      await git(checkout, 'branch', '--unset-upstream');

    // `git remote` lists it after origin, which would be bound if a second remote didn't end the decision
    await git(checkout, 'remote', 'add', 'zeta', 'git@github.test:o/r.git');
    assert.equal(await publishedRef(repo, await snapshot()), undefined);
  },
);

test("a head GitHub hasn't received leaves the branch alone", async () => {
  const { checkout, repo, snapshot, tip } = await published();
  const head = await commit(checkout);
  await git(checkout, 'push', 'origin', `${head}:refs/heads/feat/x`);

  assert.equal(
    await publishedRef(repo, await snapshot({ commit: tip })),
    undefined,
  );
});

test('a remote-tracking ref behind the head leaves the branch alone', async () => {
  const { checkout, repo, snapshot } = await published();
  await commit(checkout);
  assert.equal(await publishedRef(repo, await snapshot()), undefined);
});

test("a commit the snapshot doesn't show yet leaves the branch alone", async () => {
  const { checkout, repo, snapshot } = await published();
  const status = await snapshot();
  await commit(checkout);
  assert.equal(await publishedRef(repo, status), undefined);
});

test.each(['MERGED', 'CLOSED'] as const)(
  'a pull request that is %s leaves the branch alone',
  async (state) => {
    const { repo, snapshot } = await published();

    assert.equal(
      await publishedRef(repo, await snapshot({ state })),
      undefined,
    );
  },
);

test('a pull request from a fork leaves the branch alone', async () => {
  const { repo, snapshot } = await published();

  assert.equal(
    await publishedRef(repo, await snapshot({ fork: true })),
    undefined,
  );
});

test('a branch that tracks another remote branch keeps it', async () => {
  const { checkout, repo, snapshot } = await published();
  await git(checkout, 'push', 'origin', 'HEAD:refs/heads/elsewhere');
  await git(checkout, 'branch', '--set-upstream-to=origin/elsewhere');
  assert.equal(await publishedRef(repo, await snapshot()), undefined);
});

test('a branch that tracks a local branch keeps it', async () => {
  const { checkout, repo, snapshot } = await published();
  await git(checkout, 'branch', '--set-upstream-to=main');
  assert.equal(await publishedRef(repo, await snapshot()), undefined);
});

test.each([
  ['a remote and no merge setting', 'remote', 'origin'],
  ['an empty remote setting', 'remote', ''],
  ['an empty merge setting', 'merge', ''],
])('a branch with %s keeps it', async (_, name, value) => {
  const { checkout, repo, snapshot } = await published();
  await git(checkout, 'branch', '--unset-upstream');
  await git(checkout, 'config', `branch.feat/x.${name}`, value);
  const status = await snapshot();
  // Git reports no upstream for any of them, so only the setting itself can keep the branch
  assert.equal(status.upstream, undefined);
  assert.equal(await publishedRef(repo, status), undefined);
});

test.each(['its base', 'nothing'])(
  "a branch tracking %s on a remote that isn't the pull request's repository is left alone",
  async (tracked) => {
    const { checkout, repo, snapshot } = await published();

    if (tracked === 'nothing')
      await git(checkout, 'branch', '--unset-upstream');

    assert.equal(
      await publishedRef(
        repo,
        await snapshot({ url: 'https://github.test/o/other/pull/7' }),
      ),
      undefined,
    );
  },
);

test('a fetch mapping other than the default leaves the branch alone', async () => {
  const { checkout, repo, snapshot } = await published();
  await git(checkout, 'branch', '--unset-upstream');
  await git(checkout, 'push', 'origin', 'HEAD:refs/heads/elsewhere');

  // the ref still holds the head, and now maps another remote branch
  await git(
    checkout,
    'config',
    'remote.origin.fetch',
    '+refs/heads/elsewhere:refs/remotes/origin/feat/x',
  );

  assert.equal(await publishedRef(repo, await snapshot()), undefined);
});

test('a second push destination outside the pr repository leaves tracking alone', async () => {
  const { checkout, repo, snapshot } = await published();

  await git(
    checkout,
    'remote',
    'set-url',
    '--add',
    '--push',
    'origin',
    'git@github.test:o/r.git',
  );

  await git(
    checkout,
    'remote',
    'set-url',
    '--add',
    '--push',
    'origin',
    'git@github.test:fork/r.git',
  );

  assert.equal(await publishedRef(repo, await snapshot()), undefined);
});

for (const change of ['merged', 'new head']) {
  test(`a stale open snapshot leaves tracking alone when the locked pr read reports ${change}`, async (t) => {
    const { checkout, repo, snapshot } = await published();
    const repository = standIn(await snapshot());
    const { coordinator, notices, phases } = conversation(t);
    const deferred = retried(t);
    let locked = false;

    repository.readPullRequestByUrl = async (selector) => {
      assert.equal(selector, url);
      // another Witch's merge cleanup can't record base tracking during the read
      const other = await lockCheckout(repo);
      locked = !other;
      await other?.close();
      const pr = repository.snapshot.pullRequest!;

      return change === 'merged'
        ? { ...pr, state: 'MERGED' }
        : { ...pr, commit: 'a'.repeat(40) };
    };

    t.onTestFinished(watchUpstream(repository, coordinator, checkout));
    await deferred();
    assert.equal(locked, true);
    assert.equal(await upstream(checkout), 'origin/main');
    assert.deepEqual(notices.events, []);
    assert.deepEqual(phases, []);
  });
}

test('a work tree a native run holds defers without reading the pr', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, notices, phases } = conversation(t);
  const deferred = retried(t);
  const use = new CheckoutUse(() => {});
  let reads = 0;
  use.observe(checkout);
  assert.equal(await use.ready(), true);

  t.onTestFinished(async () => {
    await use.enter(checkout);
    use.observe(undefined);
    await use.release();
  });

  repository.readPullRequestByUrl = async () => {
    reads++;

    return repository.snapshot.pullRequest!;
  };

  t.onTestFinished(watchUpstream(repository, coordinator, checkout));
  await deferred();
  assert.equal(reads, 0);
  assert.equal(await upstream(checkout), 'origin/main');
  assert.deepEqual(notices.events, []);
  assert.deepEqual(phases, []);
});

test("a native tool call isn't refused while the pr read is pending", async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, said } = conversation(t);
  const read = repository.readPullRequestByUrl.bind(repository);
  let ready: boolean | undefined;

  repository.readPullRequestByUrl = async (selector) => {
    ready = await admitted(checkout);

    return read(selector);
  };

  t.onTestFinished(watchUpstream(repository, coordinator, checkout));
  await said(tracks);
  assert.equal(ready, true);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test("a native tool call isn't refused once the write ends, while the operation settles", async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, said } = conversation(t);
  const cleaning = coordinator.cleaning;
  let ready: boolean | undefined;

  coordinator.cleaning = (work, title) =>
    cleaning(async (...context) => {
      const outcome = await work(...context);
      // the coordinator settles memory here, still in the phase, and can wait on a native run
      ready = await admitted(checkout);

      return outcome;
    }, title);

  t.onTestFinished(watchUpstream(repository, coordinator, checkout));
  await said(tracks);
  assert.equal(ready, true);
});

test('a native run that starts and ends during the pr read discards it, and the next read sets tracking', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, publish, said } = conversation(t);
  const read = repository.readPullRequestByUrl.bind(repository);
  let reads = 0;

  repository.readPullRequestByUrl = async (selector) => {
    // a run that a notification started, which could have closed the pr
    if (!reads++) {
      publish({ nativeRunning: true });
      publish({ nativeRunning: false });
    }

    return read(selector);
  };

  t.onTestFinished(watchUpstream(repository, coordinator, checkout));
  await said(tracks);
  assert.equal(reads, 2);
});

for (const cause of ['a new snapshot', 'a turn']) {
  test(`${cause} stops the pr read in flight, and the next check finds the Git directory lock free`, async (t) => {
    const { checkout, snapshot } = await published();
    const repository = standIn(await snapshot());
    const { coordinator, publish, said } = conversation(t);
    const read = repository.readPullRequestByUrl.bind(repository);
    let reads = 0;
    // no idle retry comes, so only a lock the stopped read gave back lets the next check write
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    t.onTestFinished(() => {
      vi.useRealTimers();
    });

    repository.readPullRequestByUrl = async (
      selector: string,
      signal?: AbortSignal,
    ) => {
      if (reads++) return read(selector);

      assert.ok(signal);
      const stopped = once(signal, 'abort');

      if (cause === 'a turn') publish({ phase: 'running' });
      else repository.publish(await snapshot());

      await stopped;

      if (cause === 'a turn') publish({ phase: 'idle' });

      signal.throwIfAborted();

      throw new Error('expected the stopped read to throw');
    };

    t.onTestFinished(watchUpstream(repository, coordinator, checkout));
    await said(tracks);
    assert.equal(reads, 2);
  });
}

test('a branch made from the remote base and published by commit ID tracks its own remote branch once its pull request opens', async (t) => {
  const { checkout, origin, repo } = await published();
  await git(checkout, 'branch', 'kept', 'origin/main');
  const head = await commit(checkout);
  await git(checkout, 'push', 'origin', `${head}:refs/heads/feat/x`);
  const base = await git(origin, 'rev-parse', 'refs/heads/main');
  let open = false;
  const watch = watching(t, checkout, () => (open ? opened(head) : undefined));
  const { coordinator, notices, phases, said } = conversation(t);
  t.onTestFinished(watchUpstream(watch, coordinator, checkout));
  await watch.readPullRequest();
  await tick();
  assert.equal(watch.snapshot?.pullRequestAbsent, true);
  assert.equal(await upstream(checkout), 'origin/main');
  assert.deepEqual(notices.events, []);
  open = true;
  await watch.readPullRequest();
  await said(tracks);
  assert.deepEqual(notices.events, [{ text: tracks, save: false }]);
  assert.deepEqual(phases, ['cleaning', 'idle']);
  const { upstream: tracked, ahead, behind } = await read(repo);

  assert.deepEqual(
    { tracked, ahead, behind },
    { tracked: 'origin/feat/x', ahead: 0, behind: 0 },
  );

  const next = await commit(checkout);
  await git(checkout, 'push');
  assert.equal(await git(origin, 'rev-parse', 'refs/heads/feat/x'), next);
  assert.equal(await git(origin, 'rev-parse', 'refs/heads/main'), base);
  assert.equal(await upstream(checkout, 'kept'), 'origin/main');
});

test("a pull request from a fork leaves the branch's tracking alone", async (t) => {
  const { checkout, tip } = await published();

  const watch = watching(t, checkout, () =>
    opened(tip, { isCrossRepository: true }),
  );

  const { coordinator, notices } = conversation(t);
  const calls = recording(t);
  t.onTestFinished(watchUpstream(watch, coordinator, checkout, calls));
  await watch.readPullRequest();
  await tick();
  assert.equal(watch.snapshot?.pullRequest?.fork, true);
  assert.equal(calls.count(), 0);
  assert.equal(await upstream(checkout), 'origin/main');
  assert.deepEqual(notices.events, []);
});

test('the write is a cleaning operation, and a branch that fails the Git tests starts none', async (t) => {
  const { checkout, snapshot } = await published();
  await git(checkout, 'remote', 'add', 'zeta', 'git@github.test:o/r.git');
  const repository = standIn(await snapshot());
  const { coordinator, phases, said } = conversation(t);
  const during: string[] = [];

  const calls = recording(t, (args) => {
    if (writeTracking.every((word, i) => args[i] === word))
      during.push(
        coordinator.snapshot.phase,
        coordinator.snapshot.cleaningTitle ?? '',
      );
  });

  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await calls.settled(1, 'remote');
  await tick();
  assert.deepEqual(phases, []);
  await git(checkout, 'remote', 'remove', 'zeta');
  repository.publish(await snapshot());
  await said(tracks);
  assert.deepEqual(during, ['cleaning', 'setting upstream']);
  assert.deepEqual(phases, ['cleaning', 'idle']);
});

test('while a turn runs no Git command starts, and the check runs once the conversation is idle', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, publish, said } = conversation(t, { phase: 'running' });
  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await tick();
  assert.equal(calls.count(), 0);
  publish({ phase: 'idle' });
  await said(tracks);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test('a turn that starts during the reads gets no write beside it, and the check runs again once it ends', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, phases, publish, said } = conversation(t);
  let began = false;

  const calls = recording(t, (args) => {
    if (began || args[3] !== ownRead[3]) return;

    began = true;
    publish({ phase: 'running' });
  });

  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await calls.settled(1, ...ownRead);
  await tick();
  assert.equal(calls.settledCalls(...writeTracking).length, 0);
  assert.equal(await upstream(checkout), 'origin/main');
  publish({ phase: 'idle' });
  await said(tracks);
  assert.equal(calls.settledCalls(...ownRead).length, 3);
  assert.deepEqual(phases, ['running', 'idle', 'cleaning', 'idle']);
});

test("while Witch's automatic work runs at idle no Git command starts, and the check runs once it ends", async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, publish, said } = conversation(t, { automatic: true });
  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await tick();
  assert.equal(calls.count(), 0);
  publish({ automatic: false });
  await said(tracks);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test('automatic work that starts during the reads gets no write beside it, and the check runs again once it ends', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, phases, publish, said } = conversation(t);
  let began = false;

  const calls = recording(t, (args) => {
    if (began || args[3] !== ownRead[3]) return;

    began = true;
    publish({ automatic: true });
  });

  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await calls.settled(1, ...ownRead);
  await tick();
  assert.equal(calls.settledCalls(...writeTracking).length, 0);
  assert.deepEqual(phases, []);
  publish({ automatic: false });
  await said(tracks);
  assert.equal(calls.settledCalls(...ownRead).length, 3);
  assert.deepEqual(phases, ['cleaning', 'idle']);
});

test('reads that a turn overtook count for nothing, so a ref its fetch publishes is set once it ends', async (t) => {
  const { checkout, snapshot } = await published();
  const head = await commit(checkout);
  const repository = standIn(await snapshot());
  const { coordinator, publish, said } = conversation(t);
  let began = false;

  const calls = recording(t, (args) => {
    if (began || args[3] !== ownRead[3]) return;

    began = true;
    publish({ phase: 'running' });
  });

  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  // the first check found the ref behind the head while the turn ran
  await calls.settled(1, ...ownRead);
  await git(checkout, 'push', 'origin', `${head}:refs/heads/feat/x`);
  publish({ phase: 'idle' });
  await said(tracks);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test('a ref that a fetch publishes without changing the snapshot is set after the next turn', async (t) => {
  const { checkout, snapshot } = await published();
  const head = await commit(checkout);
  const repository = standIn(await snapshot());
  const { coordinator, publish, said } = conversation(t);
  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await calls.settled(1, ...ownRead);
  await git(checkout, 'push', 'origin', `${head}:refs/heads/feat/x`);
  publish({ phase: 'running' });
  publish({ phase: 'idle' });
  await said(tracks);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test('with no conversation open no Git command starts', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());

  const { coordinator, publish, said } = conversation(t, {
    conversation: undefined,
  });

  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await tick();
  assert.equal(calls.count(), 0);
  publish({ conversation: { id: 'c' } } as Partial<Snapshot>);
  await said(tracks);
});

test('a pause read that the coordinator publishes nothing for starts the check', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, said } = conversation(t);
  const updates = new Set<() => void>();
  let read = false;

  coordinator.coordination = {
    events: { pauses: () => (read ? [] : undefined) },
    subscribe(listener: () => void) {
      updates.add(listener);

      return () => {
        updates.delete(listener);
      };
    },
  } as unknown as SessionCoordination;

  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await tick();
  assert.equal(calls.count(), 0);
  read = true;

  for (const update of updates) update();

  await said(tracks);
});

for (const change of ['branch', 'tracking', 'commit'])
  test(`a change to the ${change} after the probe prevents the write`, async (t) => {
    const { checkout, snapshot } = await published();
    const repository = standIn(await snapshot());
    const { coordinator, settled, notices } = conversation(t);
    const calls = recording(t);
    const cleaning = coordinator.cleaning;

    coordinator.cleaning = async (work, title) => {
      if (change === 'branch') await git(checkout, 'switch', '-c', 'other');
      else if (change === 'tracking')
        await git(checkout, 'branch', '--set-upstream-to=main');
      else await commit(checkout);

      return cleaning(work, title);
    };

    t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
    await settled(1);
    assert.equal(calls.settledCalls(...writeTracking).length, 0);

    assert.equal(
      await upstream(checkout),
      change === 'tracking' ? 'main' : 'origin/main',
    );

    assert.deepEqual(notices.events, []);
  });

test('a checkout locked by merge cleanup defers the write until the next idle retry', async (t) => {
  const { checkout, repo, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, said } = conversation(t);
  const lock = await lockCheckout(repo);
  assert.ok(lock);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  const deferred = retried(t);

  try {
    t.onTestFinished(watchUpstream(repository, coordinator, checkout));
    await deferred();
    assert.equal(await upstream(checkout), 'origin/main');
  } finally {
    await lock.close();
  }

  await tick();
  vi.advanceTimersByTime(30_000);
  await said(tracks);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test('stopping the watcher aborts the probe before it can start another read', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, phases, notices } = conversation(t);
  const calls = recording(t, () => stop());
  const stop = watchUpstream(repository, coordinator, checkout, calls);
  await calls.settled(1, 'remote');
  await tick();
  assert.equal(calls.count(), 1);
  assert.deepEqual(phases, []);
  assert.deepEqual(notices.events, []);
});

test('a failed write warns once, and an idle retry succeeds without a new snapshot', async (t) => {
  const { checkout, snapshot } = await published();
  const lock = join(checkout, '.git/config.lock');
  await writeFile(lock, '');
  const repository = standIn(await snapshot());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  const { coordinator, notices, said, settled } = conversation(t);
  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await notices.received(({ warning }) => !!warning, t.signal);
  const attempted = calls.count();
  await tick();
  // the operation's own return to idle starts no retry of the snapshot that failed
  assert.equal(calls.count(), attempted);
  vi.advanceTimersByTime(30_000);
  await settled(2);
  await tick();
  await rm(lock);
  vi.advanceTimersByTime(30_000);
  await said(tracks);
  assert.equal(notices.events.length, 2);
  const [warning, success] = notices.events;
  assert.match(warning!.text, /^Couldn't set feat\/x's upstream for #7: /);

  assert.deepEqual(warning, {
    text: warning!.text,
    save: false,
    warning: true,
  });

  assert.deepEqual(success, { text: tracks, save: false });
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

for (const reason of [
  'a replaced snapshot',
  'a turn that starts and ends during the reads',
])
  test(`${reason} invalidates the check before it locks the Git directory, reads the pr or writes`, async (t) => {
    const { checkout, snapshot } = await published();
    const first = await snapshot();
    const repository = standIn(first);
    const { coordinator, said, publish } = conversation(t);
    const read = vi.spyOn(repository, 'readPullRequestByUrl');
    let replaced = false;

    const calls = recording(t, (args) => {
      if (replaced || args[3] !== ownRead[3]) return;

      replaced = true;

      if (reason === 'a replaced snapshot') repository.publish({ ...first });
      else {
        publish({ phase: 'running' });
        publish({ phase: 'idle' });
      }
    });

    t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
    await said(tracks);
    assert.equal(calls.settledCalls(...ownRead).length, 3);
    assert.equal(calls.settledCalls(...writeTracking).length, 1);
    // the invalidated check never went for the Git directory lock, which merge cleanup would have found held
    assert.equal(calls.settledCalls(...gitDirRead).length, 1);
    assert.equal(read.mock.calls.length, 1);
  });

test('a Git opener that fails as the write starts leaves the checkout unlocked', async (t) => {
  const { checkout, repo, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, said } = conversation(t);
  let opens = 0;

  const open: typeof gitIn = (...options) => {
    // the watcher opens Git for its reads first, then for the write
    if (opens++) throw new Error('no Git');

    return gitIn(...options);
  };

  t.onTestFinished(watchUpstream(repository, coordinator, checkout, { open }));
  await said("Couldn't set feat/x's upstream for #7: no Git");
  const lock = await lockCheckout(repo);
  assert.ok(lock);
  await lock.close();
});

test('once the upstream is set, a snapshot that shows it starts no Git command', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, said } = conversation(t);
  const calls = recording(t);
  t.onTestFinished(watchUpstream(repository, coordinator, checkout, calls));
  await said(tracks);
  const shown = await snapshot();
  assert.equal(shown.upstream, 'origin/feat/x');
  const before = calls.count();
  repository.publish(shown);
  await tick();
  assert.equal(calls.count(), before);
});

test('after the stop function runs, the write in flight finishes and no other check starts', async (t) => {
  const { checkout, snapshot } = await published();
  const first = await snapshot();
  const repository = standIn(first);
  const { coordinator, listeners, said } = conversation(t);
  let atWrite: number | undefined;

  const calls = recording(t, (args) => {
    if (!writeTracking.every((word, i) => args[i] === word)) return;

    atWrite = calls.count();
    repository.publish({ ...first });
    stop();
  });

  const stop = watchUpstream(repository, coordinator, checkout, calls);
  await said(tracks);
  await tick();
  // a check of the snapshot published during the write would begin with `git remote`
  assert.ok(atWrite);
  assert.equal(calls.count(), atWrite + 1);

  assert.equal(
    calls.settledCalls('for-each-ref', '--format=%(upstream)').length,
    1,
  );

  assert.equal(repository.listeners.size + listeners.size, 0);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

test('cleanup keeps a retained branch with an open pr into another base', async () => {
  const { checkout, other, root, tip } = await baseTrackingMerge();
  await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');

  for (const name of ['pending', 'done']) {
    await git(checkout, 'push', 'origin', `main:refs/heads/${name}`);
    await git(checkout, 'branch', '--track', name, `origin/${name}`);
  }

  await merge(other, 'feat/x', true);

  const script = `case "$*" in
 "api --hostname github.test --method GET repos/o/r/pulls -f state=open -f head=o:feat/x --paginate --slurp") echo '[[]]' ;;
 "api --hostname github.test --method GET repos/o/r/pulls -f state=open -f head=o:pending --paginate --slurp") echo '[[{"head":{"ref":"pending","repo":{"full_name":"fork/r"}}}],[{"head":{"ref":"pending","repo":{"full_name":"o/r"}}}]]' ;;
 "api --hostname github.test --method GET repos/o/r/pulls -f state=open -f head=o:done --paginate --slurp") echo '[[{"head":{"ref":"done","repo":{"full_name":"fork/r"}}}]]' ;;
 *) ${answering('false\nmain\nfalse\n')} ;;
esac`;

  const result = await withGh(root, script, () =>
    cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
  );

  assert.deepEqual(result, {
    cleaned: true,
    text: '#7 merged: switched to main and pulled, deleted branches feat/x and done.',
  });

  assert.deepEqual(await branches(checkout), ['main', 'pending']);
  assert.equal(await upstream(checkout, 'pending'), 'origin/pending');
});

test('an included base merge setting stays in its own file', async () => {
  const { checkout, repo, snapshot, root } = await published();
  const included = join(root, 'included');
  await git(checkout, 'config', '--unset', 'branch.feat/x.merge');

  await git(
    checkout,
    'config',
    '--file',
    included,
    'branch.feat/x.merge',
    'refs/heads/main',
  );

  await git(checkout, 'config', 'include.path', included);
  const status = await snapshot();
  assert.equal(status.upstream, 'origin/main');
  assert.equal(await publishedRef(repo, status), undefined);
});

test('an alias at the same tip introduced during the locked read prevents tracking', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, settled, notices } = conversation(t);

  repository.readPullRequestByUrl = async () => {
    await git(checkout, 'update-ref', 'refs/remotes/origin/other', 'HEAD');
    await git(checkout, 'symbolic-ref', own, 'refs/remotes/origin/other');

    return repository.snapshot.pullRequest!;
  };

  t.onTestFinished(watchUpstream(repository, coordinator, checkout));
  await settled(1);
  assert.equal(await upstream(checkout), 'origin/main');
  assert.deepEqual(notices.events, []);
});

test('tracking accepts non-UTF-8 bytes in unrelated Git settings', async (t) => {
  const { checkout, snapshot } = await published();

  await appendFile(
    join(checkout, '.git/config'),
    Buffer.from('\n[user]\nname = Ren\xe9\n', 'latin1'),
  );

  const { coordinator, settled } = conversation(t);

  t.onTestFinished(
    watchUpstream(standIn(await snapshot()), coordinator, checkout),
  );

  await settled(1);
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

for (const start of ['base', 'none'])
  test(`tracking from ${start} preserves an explicit pull mode`, async (t) => {
    const { checkout, snapshot } = await published();

    if (start === 'none') await git(checkout, 'branch', '--unset-upstream');

    await git(checkout, 'config', 'branch.autoSetupRebase', 'always');
    await git(checkout, 'config', 'branch.feat/x.rebase', 'false');
    const { coordinator, said } = conversation(t);

    t.onTestFinished(
      watchUpstream(standIn(await snapshot()), coordinator, checkout),
    );

    await said(tracks);
    assert.equal(await upstream(checkout), 'origin/feat/x');

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.rebase'),
      'false',
    );
  });

test('a pending compaction gets the idle phase before upstream work', async (t) => {
  const { checkout, snapshot } = await published();

  const { coordinator, publish, said } = conversation(t, {
    pendingCompaction: true,
  });

  const calls = recording(t);

  t.onTestFinished(
    watchUpstream(standIn(await snapshot()), coordinator, checkout, calls),
  );

  await tick();
  assert.equal(calls.count(), 0);
  publish({ pendingCompaction: false });
  await said(tracks);
});

test('stopping the watcher during the locked pr read defers silently', async (t) => {
  const { checkout, snapshot } = await published();
  const repository = standIn(await snapshot());
  const { coordinator, notices, phases } = conversation(t);
  const gitDir = await git(checkout, 'rev-parse', '--absolute-git-dir');
  const released = Promise.withResolvers<FileHandle>();
  let stop = () => {};

  repository.readPullRequestByUrl = async (
    _selector: string,
    signal?: AbortSignal,
  ) => {
    const read = execute(process.execPath, ['-e', 'process.stdin.resume()'], {
      signal,
    });

    // opens once the attempt lets go of the Git directory lock it holds now
    void openLocked(gitDir, constants.O_RDONLY).then(
      released.resolve,
      released.reject,
    );

    stop();
    await read;

    throw new Error('expected execFile to reject');
  };

  stop = watchUpstream(repository, coordinator, checkout);
  t.onTestFinished(stop);
  await (await released.promise).close();
  assert.deepEqual(notices.events, []);
  assert.deepEqual(phases, []);
  assert.equal(await upstream(checkout), 'origin/main');
});

test('a command that leaves the base effective gets no success notice', async (t) => {
  const { checkout, snapshot } = await published();
  const { coordinator, notices, settled } = conversation(t);

  t.onTestFinished(
    watchUpstream(standIn(await snapshot()), coordinator, checkout, {
      run: async () => ({ stdout: '' }),
    }),
  );

  await settled(1);
  await tick();
  assert.deepEqual(notices.events, []);
});

test('first setup preserves a config symlink and a trailing continuation', async (t) => {
  const { checkout, snapshot } = await published();
  await git(checkout, 'branch', '--unset-upstream');
  const config = join(checkout, '.git/config');
  await rename(config, config + '.real');
  await symlink('config.real', config);
  await appendFile(config, '\n[probe]\nvalue = kept\\');
  const { coordinator, said } = conversation(t);

  t.onTestFinished(
    watchUpstream(standIn(await snapshot()), coordinator, checkout),
  );

  await said(tracks);
  assert.equal(await readlink(config), 'config.real');
  assert.equal(await git(checkout, 'config', 'probe.value'), 'kept');
  assert.equal(await upstream(checkout), 'origin/feat/x');
});

for (const source of ['local', 'included'])
  test(`a later ${source} tracking edit wins before the worker locks the config`, async (t) => {
    const { checkout, snapshot } = await published();
    const include = join(checkout, '.git/other');

    if (source === 'included') {
      await git(checkout, 'branch', '--unset-upstream');
      await writeFile(include, '');
      await git(checkout, 'config', 'include.path', include);
    }

    const { coordinator, settled, notices } = conversation(t);

    const run: Run = async (...args) => {
      if (source === 'included')
        await writeFile(include, '[branch "feat/x"]\nremote = another\n');
      else
        await git(
          checkout,
          'config',
          'branch.feat/x.merge',
          'refs/heads/release',
        );

      return runCommand(...args);
    };

    t.onTestFinished(
      watchUpstream(standIn(await snapshot()), coordinator, checkout, { run }),
    );

    await settled(1);
    assert.deepEqual(notices.events, []);

    await assert.rejects(stat(join(checkout, '.git/config.lock')), {
      code: 'ENOENT',
    });

    if (source === 'included') {
      assert.equal(
        await git(checkout, 'config', '--get-all', 'branch.feat/x.remote'),
        'another',
      );

      assert.equal(await upstream(checkout), '');
    } else
      assert.equal(
        await git(checkout, 'config', '--get-all', 'branch.feat/x.merge'),
        'refs/heads/release',
      );
  });

for (const change of [
  'push URL',
  'fetch mapping',
  'branch',
  'local tip',
  'remote tip',
  'alias',
])
  test(`a changed ${change} at worker launch prevents tracking`, async (t) => {
    const { checkout, snapshot } = await published();
    const include = join(checkout, '.git/other');
    await writeFile(include, '');
    await git(checkout, 'config', 'include.path', include);
    const { coordinator, settled, notices } = conversation(t);
    let ran = false;

    const run: Run = async (...args) => {
      if (change === 'push URL')
        await writeFile(
          include,
          '[remote "origin"]\npushurl = git@github.test:other/r.git\n',
        );
      else if (change === 'fetch mapping')
        await writeFile(
          include,
          '[remote "origin"]\nfetch = +refs/heads/main:refs/remotes/origin/feat/x\n',
        );
      else if (change === 'branch')
        await git(checkout, 'switch', '-c', 'other');
      else if (change === 'local tip') await commit(checkout);
      else if (change === 'remote tip')
        await git(checkout, 'update-ref', own, 'main');
      else await git(checkout, 'symbolic-ref', own, 'refs/heads/feat/x');

      ran = true;

      return runCommand(...args);
    };

    t.onTestFinished(
      watchUpstream(standIn(await snapshot()), coordinator, checkout, { run }),
    );

    await settled(1);
    assert.equal(ran, true);
    assert.equal(await upstream(checkout), 'origin/main');
    assert.deepEqual(notices.events, []);
  });

for (const elsewhere of [false, true])
  test(`cleanup preserves a shared head and its plan${elsewhere ? ' after leaving the branch' : ''}`, async () => {
    const { checkout, other, root, tip } = await baseTrackingMerge();
    await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    await write(plan, 'git switch -c feat/x\n');

    if (elsewhere) await git(checkout, 'switch', 'main');

    await merge(other, 'feat/x', true);

    const script = `case "$*" in
 "api --hostname github.test --method GET repos/o/r/pulls -f state=open -f head=o:feat/x --paginate --slurp") echo '[[{"head":{"ref":"feat/x","repo":{"full_name":"o/r"}}}]]' ;;
 *) ${answering('false\nmain\nfalse\n')} ;;
esac`;

    const result = await withGh(root, script, () =>
      cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
    );

    assert.deepEqual(result, {
      cleaned: false,
      text: '#7 merged, but feat/x still heads an open pull request, so it stays.',
    });

    assert.equal(
      await git(checkout, 'branch', '--show-current'),
      elsewhere ? 'main' : 'feat/x',
    );

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    await stat(plan);
  });

for (const mode of ['retry', 'resumed', 'advanced', 'advanced elsewhere'])
  test(`retained head cleanup protects the branch and plan when ${mode}`, async () => {
    const { checkout, other, root, tip } = await baseTrackingMerge();
    await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    await write(plan, 'git switch -c feat/x\n');
    await merge(other, 'feat/x', true);

    if (mode === 'resumed' || mode === 'advanced elsewhere')
      await git(checkout, 'switch', 'main');

    const progress =
      mode === 'resumed'
        ? {
            moved: true,
            switchHead: await git(checkout, 'rev-parse', 'HEAD'),
            remote: {
              name: 'origin',
              url: await git(checkout, 'remote', 'get-url', 'origin'),
            },
            retained: { upstream: own, tip },
          }
        : {};

    const action =
      mode === 'retry'
        ? 'exit 1'
        : mode === 'resumed'
          ? `echo '[[{"head":{"ref":"feat/x","repo":{"full_name":"o/r"}}}]]'`
          : `git update-ref ${own} main && echo '[[]]'`;

    const script = `case "$*" in
 *"head=o:feat/x "*) ${action} ;;
 *) ${answering('false\nmain\nfalse\n')} ;;
esac`;

    const cleanup = withGh(root, script, () =>
      cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle, { progress }),
    );

    if (mode === 'retry') assert.equal(await cleanup, 'retry');
    else if (mode === 'resumed')
      assert.deepEqual(await cleanup, {
        cleaned: false,
        text: '#7 merged: switched to main, but feat/x still heads an open pull request, so it stays.',
      });
    else await assert.rejects(cleanup, /refs\/remotes\/origin\/feat\/x/);

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    await stat(plan);
  });
