import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants, promises as files } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { NativeStop } from '../../../src/agents/shutdown.js';
import { runCommand } from '../../../src/core/repository/command.js';
import { tryOpenLocked } from '../../../src/persistence/lock.js';
import { quote } from '../../../src/shell.js';
import {
  type InstallProgress,
  refreshInstall,
  retryDue,
  retryRefresh,
} from '../../../src/core/repository/install-refresh.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { merged } from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import {
  guardExit,
  killMembers,
  memberScript,
} from '../../fixtures/lock-guard.js';
import { within, written } from '../../fixtures/within.js';

configureGitEnvironment();

async function installed() {
  const { root, origin, other } = await merged({ 'a.txt': 'a\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const calls: string[] = [];

  const run: Run = async (_, args) => {
    calls.push(args[0]!);

    return { stdout: '' };
  };

  const recorded = async () => {
    const directory = join(install, '.git');

    const names = (await readdir(directory)).filter((name) =>
      name.startsWith('witch-refresh-pending.'),
    );

    return Promise.all(
      names.map(
        async (name) =>
          (await readFile(join(directory, name), 'utf8')).split('\n')[0],
      ),
    ).then((bases) => bases.sort());
  };

  const rebuilt = async () =>
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`;

  return { origin, other, install, calls, run, recorded, rebuilt };
}

const skipped = (install: string, base = 'main') =>
  `Witch's checkout at ${install} isn't clean on ${base}, so it wasn't rebuilt. Witch rebuilds it once it is clean on ${base}.`;

test('a skipped refresh is recorded, comes due once the checkout is clean on its base, and a retry that builds clears it', async () => {
  const { install, calls, run, recorded, rebuilt } = await installed();
  assert.equal(await retryDue(install), undefined);
  await writeFile(join(install, 'a.txt'), 'changed\n');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined, 'a changed checkout');
  await git(install, 'checkout', '--', 'a.txt');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await retryDue(install), undefined, 'off the base');
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
  assert.deepEqual(calls, []);
  const posted: string[] = [];
  const { signal } = new AbortController();

  assert.equal(
    await retryRefresh(install, 'main', signal, (text) => posted.push(text), {
      run,
    }),
    undefined,
  );

  assert.deepEqual(posted, [await rebuilt()]);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
  assert.equal(await retryDue(install), undefined);
});

test('a retry that finds the checkout changed again posts nothing and stays recorded', async () => {
  const { install, calls, run, recorded } = await installed();
  await writeFile(join(install, 'a.txt'), 'changed\n');
  await refreshInstall(install, 'main', run);
  const posted: string[] = [];
  const { signal } = new AbortController();

  assert.equal(
    await retryRefresh(install, 'main', signal, (text) => posted.push(text), {
      run,
    }),
    undefined,
  );

  assert.deepEqual(posted, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
});

test('without a record the probe runs no git command', async () => {
  const root = await scratch('witch-retry-probe-');
  // not a repository, so any git command there fails
  await mkdir(join(root, '.git'));
  assert.equal(await retryDue(root), undefined);
  await writeFile(join(root, '.git', 'witch-refresh-pending.0.tmp'), 'partial');
  assert.equal(await retryDue(root), undefined);
  await writeFile(join(root, '.git', 'witch-refresh-pending.0'), 'main');
  await assert.rejects(retryDue(root));
});

test('the next request cleans up only interrupted writes for its base', async () => {
  const { install, run } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  const directory = join(install, '.git');

  const pending = (await readdir(directory)).find((name) =>
    name.startsWith('witch-refresh-pending.'),
  );

  assert.ok(pending);
  const abandoned = join(directory, `${pending}.${randomUUID()}.tmp`);
  const unrelated = join(directory, `${pending}.note.tmp`);
  await writeFile(abandoned, 'partial');
  await writeFile(unrelated, 'keep');
  await refreshInstall(install, 'release', run);
  assert.equal(await readFile(abandoned, 'utf8'), 'partial');
  await refreshInstall(install, 'main', run);
  await assert.rejects(readFile(abandoned), { code: 'ENOENT' });
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
});

test('the retry uses the configured Git directory with or without a local .git entry', async (t) => {
  const { install, run, calls } = await installed();
  const directory = join(install, '..', 'admin');
  const local = join(install, '.git');
  await rename(local, directory);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  vi.stubEnv('GIT_DIR', directory);
  vi.stubEnv('GIT_WORK_TREE', install);
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
  await mkdir(local);
  assert.equal(await retryDue(install), 'main');
  await retried(install, run);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await readdir(local), []);
  assert.equal(await retryDue(install), undefined);
});

test('the locked refresh distinguishes a clean filtered file from an actual edit', async () => {
  const { install, run, calls, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  const marker = join(install, '.git', 'filtered');

  await writeFile(
    join(install, '.git/info/attributes'),
    'a.txt filter=probe\n',
  );

  await git(
    install,
    'config',
    'filter.probe.clean',
    `echo ran > ${quote(marker)} && tr A a`,
  );

  const file = join(install, 'a.txt');
  // keep the size and change the timestamp so git checks the contents
  await writeFile(file, 'b\n');
  await utimes(file, 100000, 100000);
  assert.equal(await retryDue(install), 'main');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await retried(install, run);
  assert.equal(await readFile(marker, 'utf8'), 'ran\n');
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
  await writeFile(file, 'A\n');
  await utimes(file, 200000, 200000);
  assert.equal(await retryDue(install), 'main');
  await retried(install, run);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('each base keeps its own record, and a build clears only the base it built', async () => {
  const { install, run, recorded, rebuilt } = await installed();
  await git(install, 'push', 'origin', 'main:release');
  await git(install, 'fetch');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));

  assert.equal(
    await refreshInstall(install, 'release', run),
    skipped(install, 'release'),
  );

  assert.deepEqual(await recorded(), ['main', 'release']);
  await git(install, 'switch', 'release');
  assert.equal(await retryDue(install), 'release');
  assert.equal(await refreshInstall(install, 'release', run), await rebuilt());
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined);
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
});

test("a refresh that joins another base's rebuild keeps its own base recorded", async () => {
  const { install, recorded, rebuilt } = await installed();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const building = refreshInstall(install, 'main', async () => {
    entered.resolve();
    await release.promise;

    return { stdout: '' };
  });

  await entered.promise;
  const waiting = Promise.withResolvers<void>();

  const joining = refreshInstall(
    install,
    'release',
    () => Promise.reject(new Error('the joiner ran its own build')),
    { notice: () => waiting.resolve() },
  );

  await within(waiting.promise, 5000, "the joiner's waiting notice");
  release.resolve();
  assert.equal(await building, await rebuilt());
  assert.equal(await joining, await rebuilt());
  assert.deepEqual(await recorded(), ['release']);
});

test('a retry whose build fails after its install returns the failure, posts nothing and is not recorded again', async () => {
  const { install, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');

  await refreshInstall(install, 'main', () =>
    Promise.reject(new Error('unused')),
  );

  await git(install, 'switch', 'main');
  const posted: string[] = [];

  assert.equal(
    await retryRefresh(
      install,
      'main',
      new AbortController().signal,
      (text) => posted.push(text),
      {
        run: (_, args) =>
          args[0] === 'build'
            ? Promise.reject(new Error('Command failed: pnpm build'))
            : Promise.resolve({ stdout: '' }),
      },
    ),
    `Witch's checkout at ${install} wasn't rebuilt: Command failed: pnpm build`,
  );

  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), []);
});

test('an interrupted retry returns nothing, posts nothing and stays recorded', async () => {
  const { install, run, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const posted: string[] = [];

  const retry = retryRefresh(
    install,
    'main',
    abort.signal,
    (text) => posted.push(text),
    {
      run: () => {
        entered.resolve();

        return new Promise((_, reject) =>
          abort.signal.addEventListener('abort', () =>
            reject(abort.signal.reason as Error),
          ),
        );
      },
    },
  );

  await entered.promise;
  abort.abort();
  assert.equal(await retry, undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), 'main');
});

const retried = (install: string, run: Run, posted: string[] = []) =>
  retryRefresh(
    install,
    'main',
    new AbortController().signal,
    (text) => posted.push(text),
    { run },
  );

test('a retry of a record another Witch already settled runs nothing and records nothing', async () => {
  const { install, calls, run, recorded } = await installed();
  const posted: string[] = [];
  assert.equal(await retried(install, run, posted), undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), []);
});

test('a retry whose fetch fails stays recorded, and one whose fast-forward fails does not', async () => {
  const { origin, other, install, calls, run, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  await git(install, 'remote', 'set-url', 'origin', join(install, 'absent'));

  assert.match(
    (await retried(install, run)) ?? '',
    /^Witch's checkout at .* wasn't rebuilt:/,
  );

  assert.deepEqual(await recorded(), ['main']);
  await git(install, 'remote', 'set-url', 'origin', origin);
  // a local commit the base doesn't have, beside one it gained, so the checkout can't fast-forward
  await git(install, 'commit', '--allow-empty', '-m', 'local');
  await git(other, 'commit', '--allow-empty', '-m', 'remote');
  await git(other, 'push');

  assert.match(
    (await retried(install, run)) ?? '',
    /^Witch's checkout at .* wasn't rebuilt:/,
  );

  assert.deepEqual(await recorded(), []);
  assert.deepEqual(calls, []);
});

test('a refresh stopped before it starts is still recorded', async () => {
  const { install, run, recorded } = await installed();
  const abort = new AbortController();
  abort.abort();

  await assert.rejects(
    refreshInstall(install, 'main', run, { signal: abort.signal }),
    (error) => error === abort.signal.reason,
  );

  assert.deepEqual(await recorded(), ['main']);
});

test('a resumed refresh whose record another Witch settled reports that without building', async () => {
  const { install, calls, run, recorded } = await installed();
  const progress: InstallProgress = { recorded: true };
  const text = await refreshInstall(install, 'main', run, { progress });

  assert.equal(
    text,
    `The recorded rebuild of Witch's checkout at ${install} was already attempted.`,
  );

  assert.deepEqual(progress, { recorded: true, result: text });
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), []);
});

test('an untracked base stays pending without repeated fetches until it has an upstream', async () => {
  const { install, calls, run, recorded } = await installed();
  await git(install, 'branch', '--unset-upstream');

  assert.match(
    await refreshInstall(install, 'main', run),
    /once main has an upstream/,
  );

  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined);
  await git(install, 'config', 'branch.main.remote', 'origin');
  await git(install, 'config', 'branch.main.merge', 'refs/heads/gone');
  assert.equal(await retryDue(install), undefined, 'configured but missing');

  assert.match(
    await refreshInstall(install, 'main', run),
    /once main has an upstream commit/,
  );

  assert.deepEqual(await recorded(), ['main']);
  await git(install, 'branch', '--set-upstream-to', 'origin/main');
  assert.equal(await retryDue(install), 'main');
  await retried(install, run);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('a turn starting during the fetch prevents both the fast-forward and the build', async () => {
  const { install, other, run, calls } = await installed();
  const before = await git(install, 'rev-parse', 'HEAD');
  await git(other, 'commit', '--allow-empty', '-m', 'ahead');
  await git(other, 'push');
  const ahead = await git(other, 'rev-parse', 'HEAD');

  const text = await refreshInstall(install, 'main', run, {
    held: async () =>
      (await git(install, 'rev-parse', 'origin/main')) === ahead
        ? 'peer active'
        : undefined,
  });

  assert.match(text, /peer active/);
  assert.equal(await git(install, 'rev-parse', 'origin/main'), ahead);
  assert.equal(await git(install, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(calls, []);
  assert.equal(await retryDue(install), 'main');
});

test.each(['branch', 'url', 'source ref'])(
  'an upstream %s change during the peer check requires a fresh fetch',
  async (change) => {
    const { install, other, run, calls, recorded } = await installed();
    const before = await git(install, 'rev-parse', 'HEAD');
    await git(other, 'push', 'origin', 'HEAD:alternate');
    await git(other, 'commit', '--allow-empty', '-m', 'old upstream');
    await git(other, 'push');
    const old = await git(other, 'rev-parse', 'HEAD');
    let changed = false;

    const text = await refreshInstall(install, 'main', run, {
      held: async () => {
        if ((await git(install, 'rev-parse', 'origin/main')) !== old)
          return undefined;

        if (change === 'branch')
          await git(install, 'branch', '--set-upstream-to', 'origin/alternate');
        else if (change === 'source ref') {
          await git(
            install,
            'config',
            'branch.main.merge',
            'refs/heads/alternate',
          );

          await git(
            install,
            'config',
            'remote.origin.fetch',
            '+refs/heads/alternate:refs/remotes/origin/main',
          );

          assert.equal(
            await git(
              install,
              'rev-parse',
              '--symbolic-full-name',
              '@{upstream}',
            ),
            'refs/remotes/origin/main',
          );
        } else await git(install, 'remote', 'set-url', 'origin', other);

        changed = true;

        return undefined;
      },
    });

    assert.ok(changed);
    assert.match(text, /upstream of main changed/);
    assert.equal(await git(install, 'rev-parse', 'HEAD'), before);
    assert.deepEqual(calls, []);
    assert.deepEqual(await recorded(), ['main']);
    await git(other, 'commit', '--allow-empty', '-m', 'new upstream');

    if (change !== 'url') await git(other, 'push', 'origin', 'HEAD:alternate');

    await retried(install, run);

    assert.equal(
      await git(install, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'HEAD'),
    );

    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test.each(['install', 'revision notice'])(
  'an interrupted %s cannot settle a different upstream on resume',
  async (stage) => {
    const { install, other, run, calls, recorded, rebuilt } = await installed();
    await git(other, 'push', 'origin', 'HEAD:release');
    const progress: InstallProgress = {};
    const abort = new AbortController();

    await assert.rejects(
      refreshInstall(
        install,
        'main',
        async (_, args) => {
          if (stage === 'install') {
            assert.equal(args[0], 'install');
            abort.abort();

            throw abort.signal.reason;
          }

          if (args[0] === 'build') abort.abort();

          return { stdout: '' };
        },
        { progress, signal: abort.signal },
      ),
      (error) => error === abort.signal.reason,
    );

    assert.equal(progress.checkout?.done, true);
    await git(install, 'branch', '--set-upstream-to', 'origin/release');
    await git(other, 'commit', '--allow-empty', '-m', 'new release');
    await git(other, 'push', 'origin', 'HEAD:release');
    const result = await refreshInstall(install, 'main', run, { progress });

    if (stage === 'install') assert.match(result, /upstream of main changed/);
    else {
      assert.equal(result, await rebuilt());
      assert.equal(progress.result, result);
    }

    assert.deepEqual(calls, []);
    assert.deepEqual(await recorded(), ['main']);
    await retried(install, run);

    assert.equal(
      await git(install, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'HEAD'),
    );

    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test('a build cannot settle a newer request stopped before admission', async () => {
  const { install, other, run, calls, recorded, rebuilt } = await installed();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const leader = refreshInstall(install, 'main', async (_, args) => {
    if (args[0] === 'build') {
      entered.resolve();
      await finish.promise;
    }

    return { stdout: '' };
  });

  const progress = {};

  try {
    await within(entered.promise, 5000, 'the older build');
    await git(other, 'commit', '--allow-empty', '-m', 'second merge');
    await git(other, 'push');
    const signal = AbortSignal.abort();

    await assert.rejects(
      refreshInstall(install, 'main', run, { progress, signal }),
      (error) => error === signal.reason,
    );
  } finally {
    finish.resolve();
    await leader;
  }

  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), 'main');

  assert.equal(
    await refreshInstall(install, 'main', run, { progress }),
    await rebuilt(),
  );

  assert.equal(
    await git(install, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('resuming after the fast-forward cannot consume a request for a later merge', async () => {
  const { install, other, run, recorded } = await installed();
  const progress: InstallProgress = {};
  const abort = new AbortController();
  const first = await git(install, 'rev-parse', 'HEAD');

  await assert.rejects(
    refreshInstall(
      install,
      'main',
      async () => {
        abort.abort();

        throw abort.signal.reason;
      },
      { progress, signal: abort.signal },
    ),
    (error) => error === abort.signal.reason,
  );

  await git(other, 'commit', '--allow-empty', '-m', 'later merge');
  await git(other, 'push');
  const signal = AbortSignal.abort();

  await assert.rejects(
    refreshInstall(install, 'main', run, { signal }),
    (error) => error === signal.reason,
  );

  await refreshInstall(install, 'main', run, { progress });
  assert.equal(await git(install, 'rev-parse', 'HEAD'), first);
  assert.deepEqual(await recorded(), ['main']);
  await retried(install, run);

  assert.equal(
    await git(install, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(await recorded(), []);
});

test('a fresh request waiting for a previous build to publish stays recorded if its own attempt skips', async () => {
  const { install, run, calls, recorded } = await installed();
  const cleared = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { rm } = files;
  const directory = join(install, '.git');
  const pending = join(directory, 'witch-refresh-pending.');
  let locked = false;

  const clearing = vi
    .spyOn(files, 'rm')
    .mockImplementation(async (file, options) => {
      await rm(file, options);

      if (String(file).startsWith(pending)) {
        const lock = await tryOpenLocked(
          join(directory, 'witch-rebuild.lock'),
          constants.O_RDWR,
        );

        locked = !lock;
        await lock?.close();
        cleared.resolve();
        await resume.promise;
      }
    });

  syncBuiltinESMExports();
  const leader = refreshInstall(install, 'main', async () => ({ stdout: '' }));
  let next: Promise<string> | undefined;

  try {
    await within(cleared.promise, 5000, 'the previous record being cleared');

    assert.equal(
      locked,
      true,
      'no caller can join after the record is cleared',
    );

    assert.deepEqual(await recorded(), []);
    await git(install, 'switch', '-c', 'elsewhere');
    next = refreshInstall(install, 'main', run);
    resume.resolve();
    await leader;
    assert.equal(await next, skipped(install));
    assert.deepEqual(calls, []);
    assert.deepEqual(await recorded(), ['main']);
  } finally {
    resume.resolve();
    clearing.mockRestore();
    syncBuiltinESMExports();
    await Promise.allSettled([leader, next]);
  }
});

test("a close during the build returns at its deadline, stays recorded, and leaves the checkout locked until the build's member exits", async ({
  signal,
}) => {
  const { install, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');

  await refreshInstall(install, 'main', async () =>
    assert.fail('off the base'),
  );

  await git(install, 'switch', 'main');
  const cwd = await scratch('witch-refresh-member-');
  const log = join(cwd, 'log');
  await writeFile(log, '');
  const guard = await guardExit(cwd);

  onTestFinished(async () => {
    await killMembers(log);
    await guard.writer.close().catch(() => {});
  });

  const stop = new AbortController();
  const close = new AbortController();
  const posted: string[] = [];

  const retry = retryRefresh(
    install,
    'main',
    stop.signal,
    (text) => posted.push(text),
    {
      closing: close.signal,
      run: async (_, args, options) =>
        args[0] === 'build'
          ? runCommand('sh', ['-c', memberScript(log)], {
              ...options,
              locks: [...options.locks!, guard.writer],
            })
          : { stdout: '' },
    },
  );

  const lines = async () => (await readFile(log, 'utf8')).split('\n');

  await written(
    log,
    async () => (await lines()).some((line) => line.startsWith('member ')),
    signal,
  );

  const member = Number(
    (await lines()).find((line) => line.startsWith('member '))!.slice(7),
  );

  close.abort(new NativeStop({ deadline: performance.now() }));
  stop.abort();
  assert.equal(await retry, undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), ['main']);

  const checkout = await tryOpenLocked(
    join(install, '.git'),
    constants.O_RDONLY,
  );

  assert.equal(checkout, undefined, 'the guard still holds the checkout');
  process.kill(member, 'SIGKILL');
  await guard.exited();
  assert.equal(await retryDue(install), 'main');
  const free = await tryOpenLocked(join(install, '.git'), constants.O_RDONLY);
  assert.notEqual(free, undefined);
  await free!.close();
});
