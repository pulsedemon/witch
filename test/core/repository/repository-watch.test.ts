import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { watch as watchFiles } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test, vi } from 'vitest';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { advanceIdle } from '../../fixtures/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { eventually, until } from '../../fixtures/within.js';
import { identity } from '../../fixtures/git.js';

const execute = promisify(execFile);
// only macOS watches; Linux polls, as the polling tests in repository.test.ts cover
const watching = test.skipIf(process.platform !== 'darwin');

const git = (cwd: string, ...args: string[]) =>
  execute('git', [...identity, ...args], {
    cwd,
  });

/** waits until macOS has delivered the setup events under `root`, which it can still report to a watch opened just after; the sentinel sits outside the tree the test watches. */
async function flushed(root: string, signal: AbortSignal) {
  let seen = false;

  const canary = watchFiles(root, { recursive: true }, (_, name) => {
    if (name === 'sentinel') seen = true;
  });

  try {
    // FSEvents can drop an event under load, so each poll writes the sentinel again
    await eventually(signal, 'the setup events', async () => {
      if (!seen) await writeFile(join(root, 'sentinel'), '');

      return seen;
    });
  } finally {
    canary.close();
  }
}

async function workTree(): Promise<string> {
  const work = join(await scratch('witch-repository-watch-'), 'work');
  await git(dirname(work), 'init', '--quiet', '-b', 'main', work);
  await writeFile(join(work, 'tracked.txt'), 'a\n');
  await git(work, 'add', '.');
  await git(work, 'commit', '--quiet', '-m', 'first');

  return work;
}

/** the watch's own event listeners. tests call them instead of waiting on macOS, which can hold an event past the test timeout under load. */
const listeners = (watch: RepositoryWatch) =>
  watch['watchers']!.flatMap(
    (watcher) =>
      watcher.listeners('change') as ((event: string, name: string) => void)[],
  );

const notify = (watch: RepositoryWatch) => {
  for (const listener of listeners(watch)) listener('change', 'changed');
};

/** the directories each watch opened recursively, recorded from construction on. */
function recursiveRoots() {
  const open = vi.spyOn(
    RepositoryWatch.prototype as unknown as {
      open(directory: string, recursive: boolean): FSWatcher;
    },
    'open',
  );

  return () =>
    open.mock.calls
      .filter(([, recursive]) => recursive)
      .map(([directory]) => directory);
}

/** waits for a canary event, but not past 2 s, since macOS may drop a watch's events while another opens; `node:timers/promises` isn't faked, so the bound holds under a fake clock. */
const bounded = (arrived: Promise<void>) =>
  Promise.race([arrived, delay(2000, undefined, { ref: false })]);

/** delegates Git to `execFile` and refuses gh, counting status reads as they start and finish, and every Git call as it starts. */
function counting(hold?: (started: number) => Promise<void> | undefined) {
  const status = { started: 0, finished: 0, runs: 0 };

  const run: Run = async (command, args, options) => {
    if (command === 'gh') throw new Error('no pull requests found');

    status.runs++;
    const read = args.includes('status');
    const started = read ? ++status.started : 0;
    const { stdout } = await execute(command, args, options);

    if (read) {
      await hold?.(started);
      status.finished++;
    }

    return { stdout };
  };

  return { run, status };
}

/** the read the widened watch schedules once `rev-parse` answers; with `signal`, bounded only by the test timeout. */
const widened = (status: { finished: number }, signal?: AbortSignal) => {
  const read = () => status.finished >= 2;

  return signal
    ? eventually(signal, 'read after the watch widens', read)
    : until('read after the watch widens', read);
};

/** how many reads start over ten intervals of a faked `setInterval`, each read finishing before the next tick; a watch that polls starts one per tick. */
async function readsOverTicks(
  watch: RepositoryWatch,
  status: { started: number },
  interval: number,
  signal: AbortSignal,
) {
  const before = status.started;

  for (let tick = 0; tick < 10; tick++) {
    await vi.advanceTimersByTimeAsync(interval);
    await eventually(signal, 'the read to finish', () => !watch['refreshing']);
  }

  return status.started - before;
}

watching(
  'a quiet work tree runs no status reads between changes, and a change is read promptly',
  async (t) => {
    const work = await workTree();
    await flushed(dirname(work), t.signal);

    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'performance'],
    });

    const { run, status } = counting();
    const watch = new RepositoryWatch(work, run, undefined, { interval: 50 });
    t.onTestFinished(() => watch.close());
    await widened(status, t.signal);
    // a late setup event the flush missed is one change to read
    assert.ok((await readsOverTicks(watch, status, 50, t.signal)) <= 1);
    await writeFile(join(work, 'new.txt'), 'n\n');
    notify(watch);

    await eventually(
      t.signal,
      'untracked file',
      () => watch.snapshot?.untracked === 1,
    );
  },
);

watching(
  'a burst of changes reads at most once per interval and shows the final state',
  async (t) => {
    const work = await workTree();
    await flushed(dirname(work), t.signal);
    const finishes: number[] = [];

    const { run, status } = counting(() => {
      finishes.push(performance.now());

      return undefined;
    });

    const watch = new RepositoryWatch(work, run, undefined, { interval: 400 });
    t.onTestFinished(() => watch.close());
    await widened(status);
    const first = performance.now();
    const arrivals = new Map<string, () => void>();

    // each file waits for its own event, so the burst runs at the pace the events arrive
    const canary = watchFiles(work, { recursive: true }, (_, name) =>
      arrivals.get(name ?? '')?.(),
    );

    t.onTestFinished(() => canary.close());

    for (let index = 0; index < 30; index++) {
      const file = `burst-${index}.txt`;

      const arrived = new Promise<void>((resolve) =>
        arrivals.set(file, resolve),
      );

      await writeFile(join(work, file), 'x\n');
      await bounded(arrived);
    }

    await until('every burst file', () => watch.snapshot?.untracked === 30);
    // a read is counted as it finishes, a few milliseconds after it starts
    // reads start at least 400 ms apart, so no more than two finish in any 450 ms
    const early = finishes.filter((at) => at > first && at < first + 450);
    assert.ok(early.length <= 2, `${early.length} reads in 450 ms`);
  },
);

watching('a change during a read is read after it', async (t) => {
  const work = await workTree();
  await flushed(dirname(work), t.signal);

  const reading = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();

  const { run, status } = counting((started) => {
    if (started !== 2) return undefined;

    reading.resolve();

    return release.promise;
  });

  const watch = new RepositoryWatch(work, run, undefined, { interval: 50 });
  t.onTestFinished(() => watch.close());
  await reading.promise;
  await writeFile(join(work, 'during.txt'), 'd\n');
  notify(watch);
  assert.ok(watch['stale']);
  release.resolve();

  await eventually(
    t.signal,
    'change read after the held read',
    () => status.finished >= 2,
  );

  assert.equal(watch.snapshot?.untracked, 0);

  await eventually(
    t.signal,
    'change during the read',
    () => watch.snapshot?.untracked === 1,
  );
});

watching(
  'the pull request rereads 90 seconds after the last read without a status change',
  async (t) => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'Date'],
      now: 0,
    });

    const directory = join(await scratch('witch-repository-pr-'), 'tree');
    await mkdir(join(directory, '.git'), { recursive: true });
    await flushed(dirname(directory), t.signal);

    let statuses = 0,
      reads = 0;

    const watch = new RepositoryWatch(
      directory,
      async (command, args) => {
        if (command === 'gh') {
          reads++;

          return {
            stdout: JSON.stringify({
              number: 4,
              url: 'https://x.test/4',
              state: 'OPEN',
              statusCheckRollup: [],
              headRefName: 'main',
              headRefOid: 'a1b2c3',
              baseRefName: 'develop',
              mergeable: 'MERGEABLE',
            }),
          };
        }

        if (args.includes('rev-parse'))
          return {
            stdout: `${directory}\n${directory}/.git\n${directory}/.git\n`,
          };

        if (args.includes('status')) statuses++;

        return { stdout: '# branch.head main\n' };
      },
      undefined,
      { interval: 50 },
    );

    t.onTestFinished(() => watch.close());
    await until('first pull request read', () => reads === 1);
    await until('read after the watch widens', () => statuses === 2);
    await advanceIdle(85_000);
    assert.equal(reads, 1);
    vi.advanceTimersByTime(5000);
    await until('pull request reread', () => reads === 2);
    assert.equal(statuses, 2);
  },
);

watching("a linked worktree's staged change is read", async (t) => {
  const work = await workTree();
  const linked = join(dirname(work), 'linked');
  await git(work, 'worktree', 'add', '--quiet', linked);
  const roots = recursiveRoots();
  const { run, status } = counting();
  const watch = new RepositoryWatch(linked, run, undefined, { interval: 50 });
  t.onTestFinished(() => watch.close());
  await widened(status, t.signal);
  // the index lives in the main repository's Git dir, outside the worktree
  assert.ok(roots().includes(await realpath(linked)));
  assert.ok(roots().includes(await realpath(join(work, '.git'))));
  await writeFile(join(linked, 'tracked.txt'), 'changed\n');
  notify(watch);

  await eventually(
    t.signal,
    'modified file',
    () => watch.snapshot?.modified === 1,
  );

  await git(linked, 'add', 'tracked.txt');
  notify(watch);
  await eventually(t.signal, 'staged file', () => watch.snapshot?.staged === 1);
});

watching('a plain directory that becomes a repository gains Git', async (t) => {
  const directory = await scratch('witch-repository-plain-');
  const initialized = await scratch('witch-repository-initialized-');
  await git(initialized, 'init', '--quiet', '-b', 'main');
  const { run, status } = counting();

  const watch = new RepositoryWatch(directory, run, undefined, {
    interval: 50,
  });

  t.onTestFinished(() => watch.close());
  await eventually(t.signal, 'first read', () => status.started >= 1);
  await eventually(t.signal, 'the read ends', () => !watch['refreshing']);
  assert.equal(watch.snapshot, undefined);
  // a top-level event must arrive with a usable repository; later writes inside .git need the minute retry
  await rename(join(initialized, '.git'), join(directory, '.git'));
  notify(watch);

  await eventually(
    t.signal,
    'Git after init',
    () => watch.snapshot?.branch === 'main',
  );
});

watching(
  'a directory whose parent becomes a repository gains Git at the minute retry',
  async (t) => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'performance'],
    });

    const parent = await scratch('witch-repository-parent-');
    const directory = join(parent, 'sub');
    await mkdir(directory);
    await flushed(parent, t.signal);

    let failures = 0,
      runs = 0;

    const watch = new RepositoryWatch(
      directory,
      async (command, args, options) => {
        if (command === 'gh') throw new Error('no pull requests found');

        runs++;

        try {
          return await execute(command, args, options);
        } catch (error) {
          failures++;

          throw error;
        }
      },
      undefined,
      { interval: 50 },
    );

    t.onTestFinished(() => watch.close());
    await until('failed first read', () => failures === 1);
    // the watch sees nothing above its directory
    await git(parent, 'init', '--quiet', '-b', 'main');
    const before = runs;
    await vi.advanceTimersByTimeAsync(59_000);
    assert.equal(runs, before);
    assert.equal(watch.snapshot, undefined);
    await vi.advanceTimersByTimeAsync(1000);
    await until('Git after the retry', () => watch.snapshot?.branch === 'main');
  },
);

watching(
  'a change whose event is lost is read a minute after the last read',
  async (t) => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'performance'],
    });

    const work = await workTree();
    const { run, status } = counting();
    const watch = new RepositoryWatch(work, run, undefined, { interval: 50 });
    t.onTestFinished(() => watch.close());
    await widened(status);

    // FSEvents can drop an event under load without flagging it
    for (const watcher of watch['watchers']!)
      watcher.removeAllListeners('change');

    // a read the setup's late events scheduled would see the change
    await until(
      'no read pending',
      () => watch['scheduled'] === undefined && !watch['refreshing'],
    );

    await writeFile(join(work, 'lost.txt'), 'l\n');
    const before = status.runs;
    await vi.advanceTimersByTimeAsync(59_000);
    assert.equal(status.runs, before);
    assert.equal(watch.snapshot?.untracked, 0);
    await vi.advanceTimersByTimeAsync(1000);
    await until('lost change', () => watch.snapshot?.untracked === 1);
  },
);

watching(
  'a read the minute timer starts drops a change read still waiting',
  async (t) => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'performance'],
    });

    const work = await workTree();
    await flushed(dirname(work), t.signal);
    const { run, status } = counting();
    const watch = new RepositoryWatch(work, run, undefined, { interval: 50 });
    t.onTestFinished(() => watch.close());
    await widened(status);

    await until(
      'no read pending',
      () => watch['scheduled'] === undefined && !watch['refreshing'],
    );

    vi.advanceTimersByTime(59_975);
    // an event just before the minute waits the 100 ms debounce
    watch['changed']();
    assert.notEqual(watch['scheduled'], undefined);
    const reads = status.started;
    vi.advanceTimersByTime(25);
    assert.equal(watch['scheduled'], undefined);
    await until('minute read', () => status.started === reads + 1);
  },
);

watching(
  'a watch opened in a subdirectory reads changes elsewhere in the work tree',
  async (t) => {
    const work = await workTree();
    await mkdir(join(work, 'src'));
    await writeFile(join(work, 'src', 'keep.txt'), 'k\n');
    await git(work, 'add', '.');
    await git(work, 'commit', '--quiet', '-m', 'src');
    const roots = recursiveRoots();
    const { run, status } = counting();

    const watch = new RepositoryWatch(join(work, 'src'), run, undefined, {
      interval: 50,
    });

    t.onTestFinished(() => watch.close());
    await widened(status, t.signal);
    assert.deepEqual(roots(), [await realpath(work)]);
    await writeFile(join(work, 'other.txt'), 'o\n');
    notify(watch);

    await eventually(
      t.signal,
      'change outside the cwd',
      () => watch.snapshot?.untracked === 1,
    );
  },
);

watching(
  'a failed read is retried without a change, but a plain directory waits for the minute retry',
  async (t) => {
    const directory = await scratch('witch-repository-retry-');
    await mkdir(join(directory, '.git'));
    const plain = join(await scratch('witch-repository-plain-'), 'tree');
    await mkdir(plain);
    await flushed(dirname(plain), t.signal);
    let statuses = 0;

    const watch = new RepositoryWatch(
      directory,
      async (command, args) => {
        if (command === 'gh') throw new Error('no pull requests found');

        if (args.includes('rev-parse'))
          return {
            stdout: `${directory}\n${directory}/.git\n${directory}/.git\n`,
          };

        if (args.includes('status') && ++statuses === 1)
          throw Object.assign(new Error('git timed out'), {
            killed: true,
            code: null,
          });

        return { stdout: '# branch.head main\n' };
      },
      undefined,
      { interval: 50 },
    );

    t.onTestFinished(() => watch.close());
    await until('retried read', () => watch.snapshot?.branch === 'main');
    const reads = { started: 0 };

    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'performance'],
    });

    const outside = new RepositoryWatch(
      plain,
      async () => {
        reads.started++;

        throw Object.assign(new Error('not a git repository'), { code: 128 });
      },
      undefined,
      { interval: 50 },
    );

    t.onTestFinished(() => outside.close());
    await until('first read outside a repository', () => reads.started >= 1);
    await until('the first read to finish', () => !outside['refreshing']);
    // a late setup event the flush missed is one change to read
    assert.ok((await readsOverTicks(outside, reads, 50, t.signal)) <= 1);
  },
);

watching('a closed watch reads nothing more', async (t) => {
  const work = await workTree();

  // a pending read would block the next change's read, so each close is checked alone
  for (const pending of [true, false]) {
    const { run, status } = counting();
    const watch = new RepositoryWatch(work, run, undefined, { interval: 50 });
    t.onTestFinished(() => watch.close());
    await widened(status, t.signal);
    // the fake clock holds the debounce, so a read a late event schedules starts when the test advances it
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    if (pending) {
      // a read in progress would mark the change stale instead of scheduling one
      await eventually(t.signal, 'no read running', () => !watch['refreshing']);
      notify(watch);
      assert.notEqual(watch['scheduled'], undefined);
    }

    const late = listeners(watch);
    const reads = status.runs;
    watch.close();

    // an event macOS delivers after the close
    for (const listener of late) listener('change', 'late.txt');

    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    assert.equal(status.runs, reads);
  }
});

watching('a watch whose watcher fails polls', async (t) => {
  const work = await workTree();
  const { run, status } = counting();
  const watch = new RepositoryWatch(work, run, undefined, { interval: 50 });
  t.onTestFinished(() => watch.close());
  await widened(status);
  watch['watchers']![0]!.emit('error', new Error('watch failed'));
  await until('reads with no change', () => status.finished >= 5);
});

watching(
  'a watch that cannot widen polls, since its top-level watch misses changes below it',
  async (t) => {
    const directory = await scratch('witch-repository-widen-');

    // Git fails to answer, or answers a root that cannot be watched
    for (const root of [undefined, join(directory, 'gone')]) {
      let statuses = 0;

      const watch = new RepositoryWatch(
        directory,
        async (command, args) => {
          if (command === 'gh') throw new Error('no pull requests found');

          if (args.includes('rev-parse')) {
            if (!root) throw new Error('rev-parse failed');

            return { stdout: `${root}\n` };
          }

          if (args.includes('status')) statuses++;

          return { stdout: '# branch.head main\n' };
        },
        undefined,
        { interval: 50 },
      );

      t.onTestFinished(() => watch.close());
      await until('reads with no change', () => statuses >= 4);
    }
  },
);

watching(
  'pushing an already observed local commit refreshes the conflict before the normal GitHub poll',
  async (t) => {
    const work = await workTree();
    const remote = join(dirname(work), 'remote.git');
    await git(dirname(work), 'init', '--bare', '--quiet', '-b', 'main', remote);
    await git(work, 'remote', 'add', 'origin', remote);
    await git(work, 'push', '--quiet', '-u', 'origin', 'HEAD');
    const a = (await git(work, 'rev-parse', 'HEAD')).stdout.trim();

    const watch = new RepositoryWatch(
      work,
      async (command, args, options) => {
        if (command !== 'gh') return execute(command, args, options);

        if (args[0] === 'api') return { stdout: `${a}\n` };

        const head = (
          await git(remote, 'rev-parse', 'refs/heads/main')
        ).stdout.trim();

        return {
          stdout: JSON.stringify({
            number: 7,
            url: 'https://github.com/o/r/pull/7',
            state: 'OPEN',
            headRefName: 'main',
            headRefOid: head,
            baseRefName: 'develop',
            mergeable: head === a ? 'CONFLICTING' : 'MERGEABLE',
            statusCheckRollup: [],
          }),
        };
      },
      undefined,
      { interval: 50 },
    );

    t.onTestFinished(() => watch.close());

    await eventually(
      t.signal,
      'original conflict',
      () => !!watch.snapshot?.conflict,
    );

    await git(work, 'commit', '--allow-empty', '--quiet', '-m', 'resolution');
    notify(watch);
    const b = (await git(work, 'rev-parse', 'HEAD')).stdout.trim();

    await eventually(
      t.signal,
      'local commit observed',
      () => watch.snapshot?.commit === b && watch.snapshot.ahead === 1,
    );

    await git(work, 'push', '--quiet');
    notify(watch);

    await eventually(
      t.signal,
      'pushed resolution',
      () =>
        watch.snapshot?.pullRequest?.commit === b &&
        watch.snapshot.conflict === undefined,
    );

    assert.equal(watch.snapshot?.pullRequest?.mergeable, 'MERGEABLE');
    assert.equal(watch.snapshot?.ahead, 0);
  },
);
