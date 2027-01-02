import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants, watch } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { promisify } from 'node:util';
import type { Coordinator } from '../../../src/core/coordinator.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { quote } from '../../../src/shell.js';
import { fixture, notices } from '../../fixtures/coordinator.js';
import { within } from '../../fixtures/within.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import { git } from '../../fixtures/git.js';
import { psEach } from '../../fixtures/processes.js';
import { repositoryRead } from '../../fixtures/repository.js';
import {
  idle,
  mergedOrigin,
  pullRequest,
  refreshStep,
} from '../../fixtures/merged.js';

function refreshSteps(calls: string[][]) {
  return calls
    .filter(([tool]) => tool === 'pnpm')
    .map(([, ...args]) => refreshStep(args));
}

/** a cleanup attempt that leaves the merged branch and stops at the tracked edit a post-checkout hook leaves there. */
async function stopAtEdit(
  project: string,
  request: PullRequest,
  progress: MergeCleanup,
) {
  const hook = await git(
    project,
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'hooks/post-checkout',
  );

  await writeFile(
    hook,
    '#!/bin/sh\necho edit > added.txt\ngit add added.txt\n',
    { mode: 0o755 },
  );

  assert.equal(
    await cleanUpMerge(project, request, idle, { progress }),
    'edited',
  );

  await rm(hook);
}

/**
 * with `worktree`, the project is a linked worktree of `install`, a clone that holds `main`. with `slowReconcile`, the
 * first Git command of the reconcile after the interrupt holds until `interrupt` ends its deadline.
 */
async function interruptedCleanup(
  stage: string,
  register: RegisterCleanup,
  worktree = false,
  slowReconcile = false,
) {
  const { coordinator, root, project } = await fixture();
  let finish = () => coordinator.close();
  register(() => finish());
  const timeout = AbortSignal.timeout;
  const deadlines: AbortController[] = [];

  // a reconcile's 1 s deadline ends only when the test ends it, so none depends on how fast Git starts under load
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== 1000) return timeout(ms);

    deadlines.push(new AbortController());

    return deadlines.at(-1)!.signal;
  });

  register(() => deadline.mockRestore());

  const { origin, install, base, tip } = await mergedOrigin(
    root,
    project,
    worktree,
  );

  await git(project, 'branch', 'feat/y', 'main');
  await git(project, 'config', 'branch.feat/y.remote', 'origin');
  await git(project, 'config', 'branch.feat/y.merge', 'refs/heads/feat/y');
  const later = join(root, 'later');
  let expectedHead = tip;

  if (stage === 'advanced') {
    await git(root, 'clone', origin, later);
    await git(later, 'commit', '--allow-empty', '-m', 'later remote commit');
    expectedHead = await git(later, 'rev-parse', 'HEAD');
  }

  const previousPath = process.env.PATH;

  const realGit = (
    await promisify(execFile)('/usr/bin/which', ['git'])
  ).stdout.trim();

  const bin = join(root, 'bin');
  const ready = join(root, 'ready.json');
  const started = join(root, 'hooks-started');
  const closing = join(root, 'closing');
  const log = join(root, 'commands.argv');
  const hook = join(bin, 'intercept.cjs');
  await mkdir(bin);

  const marker = async (name: string) => {
    const path = join(root, name);
    await writeFile(path, '');
    const signalled = Promise.withResolvers<void>();
    void signalled.promise.catch(() => {});

    const watcher = watch(path, () => signalled.resolve()).on(
      'error',
      signalled.reject,
    );

    register(() => watcher.close());

    return { path, ready: signalled.promise };
  };

  const command = await marker('command-started');
  const reconcile = await marker('reconcile-started');

  await writeFile(
    hook,
    `const { spawn } = require('node:child_process');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const action = process.argv[2];
appendFileSync(${JSON.stringify(started)}, process.pid + '\\n');
// a hook ends with its test's directory, and fails once teardown starts, so a late reconcile can't hold close open
const hold = () => {
  const ended = () => {
    if (!existsSync(${JSON.stringify(root)})) process.exit();
    if (existsSync(${JSON.stringify(closing)})) process.exit(2);
  };
  ended();
  setInterval(ended, 1000);
};
if (action === 'reconcile') {
  writeFileSync(${JSON.stringify(reconcile.path)}, '1');
  hold();
  return;
}
// the build and ref transaction receive SIGTERM to release their locks
${stage === 'build' || stage === 'delete' || stage === 'prune' ? '' : "process.on('SIGTERM', () => {});"}
if (action === 'child') {
  writeFileSync(${JSON.stringify(ready)}, JSON.stringify([process.ppid, process.pid]));
  writeFileSync(${JSON.stringify(command.path)}, '1');
} else
  spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
hold();
`,
  );

  const script = `#!/bin/sh
tool=\${0##*/}
stage=${quote(stage)}
ready=${quote(ready)}
real_git=${quote(realGit)}

# count the NUL-separated fields so empty arguments are preserved
printf '%s\\000' "$(( $# + 1 ))" "$tool" "$@" >> ${quote(log)} || exit

# teardown has started: admit no more holds
if [ -e ${quote(closing)} ]; then
  [ "$tool" = pnpm ] && exit 0
  exec "$real_git" "$@"
fi

intercept() {
  exec ${quote(process.execPath)} ${quote(hook)} "$@"
}

has_arg() {
  needle=$1
  shift
  for arg do
    [ "$arg" != "$needle" ] || return 0
  done
  return 1
}

reconciling() {
  if [ "$stage" = install ]; then
    [ "$1" = rev-parse ] && [ "$2" = HEAD ]
  else
    { has_arg --no-optional-locks "$@" && has_arg status "$@"; } ||
      { [ "$stage" = delete ] && has_arg show-ref "$@" && has_arg --exists "$@"; }
  fi
}

hold_after() {
  case "$stage:$1" in
    switch:switch) return 0 ;;
    pull:*) has_arg merge "$@" ;;
    postmerge:hook) has_arg post-merge "$@" ;;
    delete:update-ref) [ "$2" = --stdin ] ;;
    prune:update-ref) [ "$3" = "witch: prune merged feat/y" ] ;;
    config:config) [ "$2" = --remove-section ] ;;
    report:rev-parse) [ "$2" = --short ] ;;
    *) return 1 ;;
  esac
}

if [ "$tool" = pnpm ]; then
  if [ ! -e "$ready" ] && [ "$1" = ${quote(stage === 'advanced' ? 'install' : stage === 'build' ? '--dir' : stage)} ]; then
    intercept hold
  fi
  exit 0
fi

if [ "$stage" = advanced ] && has_arg fetch "$@"; then
  counter=${quote(join(root, 'fetch-count'))}
  fetches=0
  if [ -e "$counter" ]; then read -r fetches < "$counter"; fi
  fetches=$((fetches + 1))
  printf '%s\\n' "$fetches" > "$counter" || exit
  if [ "$fetches" -eq 3 ]; then
    "$real_git" -C ${quote(later)} push origin main || exit 1
  fi
fi

if [ -e "$ready" ]; then
  if ${slowReconcile} && reconciling "$@"; then intercept reconcile; fi
elif [ "$stage" = fetch ] && has_arg fetch "$@"; then
  intercept hold
elif hold_after "$@"; then
  "$real_git" "$@" || exit $?
  intercept hold
fi

exec "$real_git" "$@"
`;

  for (const tool of ['git', 'pnpm'])
    await writeFile(join(bin, tool), script, { mode: 0o755 });

  process.env.PATH = `${bin}:${previousPath}`;
  let pids: number[] = [];

  /** kills live hooks whose pids are in the file when teardown reads it. */
  const killHooks = async () => {
    const recorded = await readFile(started, 'utf8').then(
      (text) => text.split('\n').filter(Boolean).map(Number),
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];

        throw error;
      },
    );

    for (const line of await psEach('pid=,command=', recorded)) {
      if (!line.includes(bin)) continue;

      try {
        process.kill(Number(line.trim().split(/\s+/)[0]), 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  };

  finish = async () => {
    const closingCoordinator = coordinator.close();
    void closingCoordinator.catch(() => {});

    try {
      try {
        await writeFile(closing, '');
      } finally {
        await killHooks();
      }
    } finally {
      try {
        await closingCoordinator;
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    }
  };

  const entered = async () => {
    const failure = Promise.withResolvers<never>();

    const check = () => {
      if (coordinator.snapshot.error)
        failure.reject(new Error(coordinator.snapshot.error));
    };

    const off = coordinator.subscribe(check);
    check();
    await Promise.race([command.ready, failure.promise]).finally(off);
    pids = JSON.parse(await readFile(ready, 'utf8')) as number[];
    assert.ok(pids.length);
  };

  return {
    coordinator,
    root,
    project,
    install,
    closing,
    hook,
    tip,
    base,
    expectedHead,
    entered,
    /** interrupts while the held reconcile runs, then ends its deadline as the timeout would. */
    interrupt: async () => {
      const interrupting = coordinator.interrupt();

      await Promise.race([
        reconcile.ready,
        interrupting.then(() =>
          assert.fail('interruption finished before reconciliation started'),
        ),
      ]);

      const heldDeadline = deadlines.at(-1);
      assert.ok(heldDeadline, 'the held reconcile requested no 1 s deadline');
      heldDeadline.abort(new DOMException('timed out', 'TimeoutError'));
      await interrupting;
    },
    stopped: async () =>
      assert.deepEqual(
        (await psEach('pid=,stat=', pids)).filter(
          (line) => !line.trim().split(/\s+/)[1]?.startsWith('Z'),
        ),
        [],
      ),
    commands: async () => {
      const fields = (await readFile(log, 'utf8')).split('\0');
      assert.equal(fields.pop(), '');
      const calls: string[][] = [];

      for (let i = 0; i < fields.length;) {
        const size = Number(fields[i++]);

        assert.ok(
          Number.isSafeInteger(size) && size > 0 && i + size <= fields.length,
        );

        calls.push(fields.slice(i, i + size));
        i += size;
      }

      return calls;
    },
  };
}

test('an admitted reconcile hook starting after the closing marker exits with a probe failure', async (t) => {
  const { closing, hook } = await interruptedCleanup('fetch', t.onTestFinished);
  await writeFile(closing, '');

  await assert.rejects(
    promisify(execFile)(process.execPath, [hook, 'reconcile'], {
      signal: t.signal,
      killSignal: 'SIGKILL',
    }),
    { code: 2 },
  );
});

test('a busy continuation after interrupted revision reporting waits without caching the skip or rebuilding', async (t) => {
  const { coordinator, install, tip, expectedHead, entered, commands } =
    await interruptedCleanup('report', t.onTestFinished, true);

  await git(install, 'config', 'core.abbrev', '12');
  const progress: MergeCleanup = {};
  const cleanup = coordinator.cleanUpMerge(pullRequest(tip), install, progress);
  void cleanup.catch(() => {});
  await entered();
  await coordinator.interrupt();
  assert.equal(await cleanup, 'interrupted');
  assert.equal(progress.install?.built, true);
  assert.equal(progress.install?.result, undefined);

  const lock = await openLocked(
    join(install, '.git'),
    constants.O_RDONLY | constants.O_NONBLOCK,
  );

  try {
    const before = notices(coordinator);

    assert.equal(
      await coordinator.cleanUpMerge(pullRequest(tip), install, progress),
      'retry',
    );

    assert.equal(progress.install?.result, undefined);
    assert.deepEqual(notices(coordinator), before);
    assert.match(progress.deferred!, /busy/);
  } finally {
    await lock.close();
  }

  assert.equal(
    await coordinator.cleanUpMerge(pullRequest(tip), install, progress),
    true,
  );

  assert.equal(
    notices(coordinator).at(-1),
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', expectedHead)}, for its next start.`,
  );

  assert.deepEqual(refreshSteps(await commands()), ['install', 'build']);
});

test.for(['shared', 'separate'])(
  'a resumed report names the unconfirmed revision after a switch in a %s install',
  async (kind, t) => {
    const { coordinator, install, expectedHead, tip, entered, commands } =
      await interruptedCleanup('report', t.onTestFinished, kind === 'separate');

    const revision = await git(install, 'rev-parse', '--short', expectedHead);

    const repository = {
      snapshot: repositoryRead({ pullRequest: pullRequest(tip) }),
      subscribe: () => () => {},
      unfollow: () => {},
    };

    const cleanup = coordinator.cleanUpMerge.bind(coordinator);
    const finished = Promise.withResolvers<void>();

    coordinator.cleanUpMerge = async (...args) => {
      try {
        const result = await cleanup(...args);

        if (result === 'interrupted') {
          await git(install, 'switch', '-c', 'other');
          await writeFile(join(install, 'edit'), 'keep');
          await git(install, 'add', 'edit');

          repository.snapshot = repositoryRead(
            kind === 'shared'
              ? { branch: 'other', staged: 1 }
              : { branch: 'HEAD' },
          );
        } else {
          assert.equal(result, true);
          finished.resolve();
        }

        return result;
      } catch (error) {
        finished.reject(error);

        throw error;
      }
    };

    t.onTestFinished(watchMerges(repository, coordinator, install));
    await entered();
    await coordinator.interrupt();
    await finished.promise;

    assert.equal(
      notices(coordinator).at(-1),
      `Witch built ${revision}, but the checkout changed. The build is unconfirmed. Witch will try again.`,
    );

    assert.deepEqual(refreshSteps(await commands()), ['install', 'build']);
    assert.equal(await git(install, 'branch', '--show-current'), 'other');
    assert.equal(await git(install, 'show', ':edit'), 'keep');

    assert.ok(
      (await readdir(join(install, '.git'))).some((name) =>
        name.startsWith('witch-refresh-pending.'),
      ),
    );
  },
);

function deletion([tool, command, option, extra]: string[]): boolean {
  return (
    tool === 'git' &&
    command === 'update-ref' &&
    (option === '--stdin' || extra === 'witch: prune merged feat/y')
  );
}

for (const [stage, worktree] of [
  ...[
    'fetch',
    'switch',
    'delete',
    'config',
    'pull',
    'prune',
    'install',
    'build',
    'advanced',
  ].map((stage) => [stage, false] as const),
  ['install', true] as const,
])
  test(`an interrupted ${stage === 'advanced' ? 'install after its own checkout update' : stage}${worktree ? " of a worktree's launcher" : ''} resumes cleanup without repeating completed deletion or checkout steps`, async (t) => {
    const {
      coordinator,
      project,
      install,
      tip,
      expectedHead,
      entered,
      stopped,
      commands,
    } = await interruptedCleanup(stage, t.onTestFinished, worktree);

    const repository = {
      snapshot: repositoryRead({ pullRequest: pullRequest(tip) }),
      subscribe: () => () => {},
      unfollow: () => {},
    };

    const results: Awaited<ReturnType<Coordinator['cleanUpMerge']>>[] = [];
    const cleanup = coordinator.cleanUpMerge.bind(coordinator);
    const completed = Promise.withResolvers<void>();
    void completed.promise.catch(() => {});

    coordinator.cleanUpMerge = async (...args) => {
      try {
        const result = await cleanup(...args);

        if (result === 'interrupted') await stopped();

        results.push(result);

        if (result === true) completed.resolve();

        return result;
      } catch (error) {
        completed.reject(error);

        throw error;
      }
    };

    const stop = watchMerges(repository, coordinator, install);
    t.onTestFinished(stop);
    await entered();
    repository.snapshot.branch = await git(project, 'branch', '--show-current');

    if (repository.snapshot.branch === 'main')
      delete repository.snapshot.pullRequest;

    await within(coordinator.interrupt(), 15_000, 'cleanup cancellation');
    await completed.promise;
    assert.deepEqual(results, ['interrupted', true]);
    assert.equal(coordinator.snapshot.error, undefined);

    assert.equal(
      await git(project, 'branch', '--show-current'),
      worktree ? '' : 'main',
    );

    assert.equal(await git(project, 'rev-parse', 'HEAD'), expectedHead);
    // the launcher, still on main, is pulled before its rebuild
    assert.equal(await git(install, 'rev-parse', 'HEAD'), expectedHead);

    assert.equal(
      await git(
        project,
        'for-each-ref',
        '--format=%(refname:short)',
        'refs/heads',
      ),
      'main',
    );

    const calls = await commands();

    assert.equal(
      calls.filter(([tool, name]) => tool === 'git' && name === 'switch')
        .length,
      1,
    );

    assert.equal(calls.filter(deletion).length, 2);

    assert.equal(
      calls.filter(
        ([tool, name, option]) =>
          tool === 'git' && name === 'update-ref' && option === '--no-deref',
      ).length,
      worktree ? 0 : 1,
    );

    assert.equal(
      calls.filter(
        ([tool, name, option]) =>
          tool === 'git' && name === 'config' && option === '--remove-section',
      ).length,
      2,
    );

    assert.deepEqual(
      refreshSteps(calls),
      stage === 'install' || stage === 'advanced'
        ? ['install', 'install', 'build']
        : stage === 'build'
          ? ['install', 'build', 'build']
          : ['install', 'build'],
    );
  });

for (const stage of ['delete', 'install'])
  test(`an interrupted ${stage} whose reconcile times out names what's left and doesn't resume`, async (t) => {
    const { coordinator, install, tip, entered, interrupt, stopped, commands } =
      await interruptedCleanup(stage, t.onTestFinished, false, true);

    const cleanup = vi.spyOn(coordinator, 'cleanUpMerge');

    const stop = watchMerges(
      {
        snapshot: repositoryRead({ pullRequest: pullRequest(tip) }),
        subscribe: () => () => {},
        unfollow: () => {},
      },
      coordinator,
      install,
    );

    try {
      await entered();
      await interrupt();
      assert.equal(await cleanup.mock.results[0]!.value, true);
      await stopped();
      assert.equal(cleanup.mock.calls.length, 1);
      assert.equal(coordinator.snapshot.error, undefined);
      assert.equal(coordinator.snapshot.phase, 'idle');

      assert.deepEqual(
        notices(coordinator),
        stage === 'delete'
          ? [
              'Merge cleanup interrupted.',
              "Witch couldn't confirm how far merge cleanup got, so it won't resume. Left to check: deleting feat/x with its config and plans, fast-forwarding main, pruning merged branches and whether Witch's checkout needs updating and rebuilding.",
            ]
          : [
              '#7 merged: switched to main and pulled, deleted branches feat/x and feat/y.',
              'Merge cleanup interrupted.',
              // the rebuild stays recorded for a running Witch to retry, so it isn't left to check
              "Witch couldn't confirm how far merge cleanup got, so it won't resume.",
            ],
      );

      const calls = await commands();
      assert.equal(calls.filter(deletion).length, stage === 'delete' ? 1 : 2);

      assert.deepEqual(
        refreshSteps(calls),
        stage === 'delete' ? [] : ['install'],
      );
    } finally {
      stop();
    }
  });

for (const branch of ['feat/y', 'main'])
  test(`an interrupted deletion off the merged branch on ${branch} whose check times out names what's left and doesn't resume`, async (t) => {
    const {
      coordinator,
      project,
      install,
      tip,
      entered,
      interrupt,
      stopped,
      commands,
    } = await interruptedCleanup('delete', t.onTestFinished, false, true);

    await git(project, 'switch', branch);
    const cleanup = vi.spyOn(coordinator, 'cleanUpMerge');

    const stop = watchMerges(
      {
        snapshot: repositoryRead({
          branch,
          followed: [pullRequest(tip)],
          followedProject: 'project',
        }),
        subscribe: () => () => {},
        unfollow: () => {},
      },
      coordinator,
      install,
    );

    try {
      await entered();
      await interrupt();
      assert.equal(await cleanup.mock.results[0]!.value, true);
      await stopped();
      assert.equal(cleanup.mock.calls.length, 1);
      assert.equal(coordinator.snapshot.error, undefined);

      assert.deepEqual(notices(coordinator), [
        'Merge cleanup interrupted.',
        `Witch couldn't confirm how far merge cleanup got, so it won't resume. Left to check: deleting feat/x with its config and plans${branch === 'main' ? ', fast-forwarding main' : ''} and whether Witch's checkout needs updating and rebuilding.`,
      ]);

      assert.equal(
        (await commands()).filter(
          ([tool, name]) => tool === 'git' && name === 'update-ref',
        ).length,
        1,
      );

      assert.equal(await git(project, 'branch', '--show-current'), branch);
    } finally {
      stop();
    }
  });

for (const changed of [
  'edit',
  'branch',
  'branch with an edit',
  'unborn branch',
  'commit',
  'recreated branch',
])
  test(`cleanup stays stopped when the checkout changes after cancellation (${changed})`, async (t) => {
    const { coordinator, project, tip, entered, stopped, commands } =
      await interruptedCleanup('install', t.onTestFinished);

    const progress: MergeCleanup = {};
    const request = pullRequest(tip);
    const first = coordinator.cleanUpMerge(request, project, progress);
    // observed from the start, so a failure before the interrupt fails the test rather than going unhandled
    void first.catch(() => {});
    await entered();
    await coordinator.interrupt();
    assert.equal(await first, 'interrupted');
    await stopped();

    if (changed === 'edit') {
      await writeFile(join(project, 'added.txt'), 'keep this');
      await git(project, 'add', 'added.txt');
    } else if (changed.startsWith('branch')) {
      await git(project, 'switch', '-c', 'feat/new');

      if (changed === 'branch with an edit') {
        await writeFile(join(project, 'added.txt'), 'keep this');
        await git(project, 'add', 'added.txt');
      }
    } else if (changed === 'unborn branch')
      await git(project, 'switch', '--orphan', 'feat/new');
    else if (changed === 'commit')
      await git(project, 'commit', '--allow-empty', '-m', 'new work');
    else await git(project, 'branch', 'feat/x');

    const before = await git(project, 'status', '--porcelain=v2', '--branch');

    assert.equal(
      await coordinator.cleanUpMerge(request, project, progress),
      changed === 'edit' ? 'edited' : 'changed',
    );

    assert.equal(
      await git(project, 'status', '--porcelain=v2', '--branch'),
      before,
    );

    if (changed === 'recreated branch')
      assert.equal(await git(project, 'rev-parse', 'feat/x'), tip);

    assert.equal(refreshSteps(await commands()).length, 1);
  });

for (const worktree of [false, true])
  test(`a cleanup that finished away from its switch resumes its interrupted install where it left the checkout${worktree ? " of a worktree's launcher" : ''}`, async (t) => {
    const { coordinator, project, install, tip, entered, stopped, commands } =
      await interruptedCleanup('install', t.onTestFinished, worktree);

    // a commit on an up-to-date main is ahead of its upstream, so the refresh has nothing to merge
    if (!worktree) await git(project, 'branch', '-f', 'main', 'origin/main');

    const progress: MergeCleanup = {};
    const request = pullRequest(tip);
    await stopAtEdit(project, request, progress);
    await git(project, 'commit', '-m', 'away from the switch');
    const left = await git(project, 'rev-parse', 'HEAD');
    const first = coordinator.cleanUpMerge(request, install, progress);
    // observed from the start, so a failure before the interrupt fails the test rather than going unhandled
    void first.catch(() => {});
    await entered();
    await coordinator.interrupt();
    assert.equal(await first, 'interrupted');
    await stopped();
    await git(project, 'commit', '--allow-empty', '-m', 'after cancellation');

    assert.equal(
      await coordinator.cleanUpMerge(request, install, progress),
      'changed',
    );

    assert.equal(refreshSteps(await commands()).length, 1);
    await git(project, 'reset', '--hard', left);

    assert.equal(
      await coordinator.cleanUpMerge(request, install, progress),
      true,
    );

    assert.deepEqual(refreshSteps(await commands()), [
      'install',
      'install',
      'build',
    ]);
  });

test('a cleanup that finished away from its switch resumes an install interrupted after it moved the checkout', async (t) => {
  const {
    coordinator,
    root,
    project,
    install,
    tip,
    entered,
    stopped,
    commands,
  } = await interruptedCleanup('postmerge', t.onTestFinished);

  const progress: MergeCleanup = {};
  const request = pullRequest(tip);
  await stopAtEdit(project, request, progress);
  await git(project, 'rm', '-f', 'added.txt');
  const peer = join(root, 'peer');

  await git(
    root,
    'clone',
    await git(project, 'remote', 'get-url', 'origin'),
    peer,
  );

  // main moves past the switch, so cleanup finishes off it, and the remote is a commit ahead of that for the refresh
  await git(peer, 'commit', '--allow-empty', '-m', 'main past the switch');
  await git(peer, 'push', 'origin', 'main');
  await git(project, 'pull', '--ff-only');
  await git(peer, 'commit', '--allow-empty', '-m', 'ahead of main');
  await git(peer, 'push', 'origin', 'main');
  const first = coordinator.cleanUpMerge(request, install, progress);
  // observed from the start, so a failure before the interrupt fails the test rather than going unhandled
  void first.catch(() => {});
  await entered();
  await coordinator.interrupt();
  assert.equal(await first, 'interrupted');
  await stopped();

  assert.equal(
    await coordinator.cleanUpMerge(request, install, progress),
    true,
  );

  assert.equal(
    await git(project, 'rev-parse', 'HEAD'),
    await git(peer, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(refreshSteps(await commands()), ['install', 'build']);
});

for (const restart of [false, true])
  test(`${restart ? 'restart' : 'close'} stops an in-flight cleanup install and its children`, async (t) => {
    const { coordinator, project, tip, entered, stopped, commands } =
      await interruptedCleanup('install', t.onTestFinished);

    const cleanup = coordinator.cleanUpMerge(pullRequest(tip), project);
    void cleanup.catch(() => {});
    await entered();
    await coordinator.close({ restart });
    assert.equal(await cleanup, 'interrupted');
    await stopped();
    assert.deepEqual(refreshSteps(await commands()), ['install']);
  });

for (const stage of ['delete', 'prune'])
  test(`cancellation checkpoints a completed ${stage} before queued work can recreate the same ref`, async (t) => {
    const { coordinator, project, tip, base, entered, stopped, commands } =
      await interruptedCleanup(stage, t.onTestFinished);

    const progress: MergeCleanup = {};
    const request = pullRequest(tip);
    const first = coordinator.cleanUpMerge(request, project, progress);
    // observed from the start, so a failure before the interrupt fails the test rather than going unhandled
    void first.catch(() => {});
    await entered();
    await coordinator.interrupt();
    assert.equal(await first, 'interrupted');
    await stopped();
    const name = stage === 'delete' ? 'feat/x' : 'feat/y';
    const head = stage === 'delete' ? tip : base;
    await git(project, 'branch', name, head);
    await git(project, 'config', `branch.${name}.remote`, 'origin');
    await git(project, 'config', `branch.${name}.merge`, `refs/heads/${name}`);

    assert.equal(
      await coordinator.cleanUpMerge(request, project, progress),
      true,
    );

    if (stage === 'delete')
      assert.equal(
        notices(coordinator).at(-1),
        '#7 merged: switched to main, but feat/x was recreated, so it stays.',
      );

    assert.equal(await git(project, 'rev-parse', name), head);

    assert.equal(
      await git(project, 'config', `branch.${name}.merge`),
      `refs/heads/${name}`,
    );

    assert.equal(
      (await commands()).filter(deletion).length,
      stage === 'delete' ? 1 : 2,
    );
  });
