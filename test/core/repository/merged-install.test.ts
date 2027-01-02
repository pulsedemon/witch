import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  rename,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { quote } from '../../../src/shell.js';
import { runCommand } from '../../../src/core/repository/command.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import {
  refreshInstall,
  retryDue,
  type InstallProgress,
} from '../../../src/core/repository/install-refresh.js';
import * as staging from '../../../src/core/review/expanded-review.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { scratch } from '../../fixtures/scratch.js';
import {
  installed,
  pollAfterPublication,
} from '../../fixtures/install-refresh.js';
import { watchGuard } from '../../fixtures/lock-guard.js';
import {
  idle,
  merged,
  pullRequest,
  refreshStep,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { exists, within } from '../../fixtures/within.js';
import {
  configureGitEnvironment,
  execute,
} from '../../fixtures/merged-environment.js';

configureGitEnvironment();
const refreshCommands = ['install', 'build'];

test('the install pulls, installs and builds when clean on the base, and stays put otherwise', async () => {
  const { root, origin, other } = await merged({ 'a.txt': 'a\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  await git(other, 'commit', '--allow-empty', '-m', 'ahead');
  await git(other, 'push');
  const calls: string[][] = [];
  // the inodes of the lock descriptors each build holds, while they are open
  const held: number[][] = [];

  const run: Run = async (command, args, options) => {
    const { locks, checkout: guard, cwd, env, ...rest } = options;
    assert.equal(command, 'pnpm');

    if (args[2] === 'exec') {
      assert.equal(dirname(cwd), install);

      assert.equal(
        join(install, args[4]!),
        join(cwd, 'source/scripts/build.mjs'),
      );

      assert.equal(env?.pnpm_config_verify_deps_before_run, 'error');
      assert.equal(env?.npm_config_verify_deps_before_run, 'error');
      assert.deepEqual(rest, { timeout: 300_000, killSignal: 'SIGTERM' });
      assert.ok(guard?.input.writable);
      assert.equal(await exists(join(install, '.git/index.lock')), true);
    } else {
      assert.equal(cwd, install);
      assert.deepEqual(rest, { timeout: 300_000 });
    }

    calls.push(args);

    if (locks)
      held.push(
        await Promise.all(locks.map(async (lock) => (await lock.stat()).ino)),
      );

    return { stdout: '' };
  };

  const checkout = [
    (await stat(join(install, '.git'))).ino,
    (await stat(install)).ino,
  ];

  const head = await git(origin, 'rev-parse', 'main');
  const short = await git(origin, 'rev-parse', '--short', head);

  assert.equal(
    await refreshInstall(install, 'main', run),
    `Rebuilt Witch at ${short}, for its next start.`,
  );

  assert.equal(await git(install, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(calls.map(refreshStep), refreshCommands);
  const kept = `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt. Witch rebuilds it once it is clean on main.`;
  await writeFile(join(install, 'a.txt'), 'changed\n');
  assert.equal(await refreshInstall(install, 'main', run), kept);
  await git(install, 'checkout', '--', 'a.txt');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await refreshInstall(install, 'main', run), kept);
  assert.equal(calls.length, 2);
  assert.deepEqual(held, [checkout]);
  assert.equal(await git(install, 'rev-parse', 'HEAD'), head);
  await git(install, 'switch', 'main');

  assert.equal(
    await refreshInstall(install, 'main', run),
    `Rebuilt Witch at ${short}, for its next start.`,
  );

  assert.deepEqual(calls.slice(2).map(refreshStep), refreshCommands);
  assert.deepEqual(held, [checkout, checkout]);
});

test('a source edit after the checkout check stays local to the install', async () => {
  const { root, origin } = await merged({ 'src/cli.ts': 'verified' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const file = join(install, 'src/cli.ts');

  await writeFile(
    join(install, '.git/info/attributes'),
    'src/cli.ts filter=probe\n',
  );

  const marker = join(root, 'filtered');

  await git(
    install,
    'config',
    'filter.probe.smudge',
    `echo invoked >> ${quote(marker)}; cat`,
  );

  const stage = staging.stageCommit;

  vi.spyOn(staging, 'stageCommit').mockImplementationOnce(async (...args) => {
    // a size change lets git status skip the clean filter.
    await writeFile(file, 'modified');
    await utimes(file, 1, 1);
    await stage(...args);
  });

  let source: string | undefined;

  const result = await refreshInstall(
    install,
    'main',
    async (_, args, { cwd }) => {
      if (args[2] === 'exec') {
        const project = resolve(cwd, args[1]!);
        source = dirname(dirname(join(project, args[4]!)));
        const output = resolve(project, args[5]!);
        await mkdir(output);
        await copyFile(join(source, 'src/cli.ts'), join(output, 'cli.js'));
        await git(install, 'config', 'filter.probe.clean', 'false');
        await git(install, 'config', 'filter.probe.required', 'true');
      }

      return { stdout: '' };
    },
  );

  assert.match(result, /^Rebuilt Witch at /);

  assert.equal(
    await readFile(join(install, 'dist/cli.js'), 'utf8'),
    'verified',
  );

  await assert.rejects(
    git(install, 'status', '--porcelain=v2'),
    /clean filter.*failed/,
  );

  assert.equal(await readFile(file, 'utf8'), 'modified');
  await assert.rejects(stat(marker), { code: 'ENOENT' });
  assert.ok(source);
  await assert.rejects(stat(source), { code: 'ENOENT' });
});

test('the index guard removes the snapshot if its reader exits before the announcement', async (t) => {
  const { root, origin } = await merged();
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const lock = join(install, '.git/index.lock');
  const guard = watchGuard(install, (child) => child.spawnargs.includes(lock));
  t.onTestFinished(guard.close);
  await refreshInstall(install, 'main', async () => ({ stdout: '' }));
  await guard.exited();

  // replay the guard with no reader from the first write, without racing its startup.
  const { stdout } = await execute(
    '/usr/bin/perl',
    [
      '-e',
      `use Fcntl qw(F_SETFD);
open my $input, '<', '/dev/null' or die $!;
open my $report, '>&', STDOUT or die $!;
die 'unexpected descriptor' unless fileno($input) == 3 && fileno($report) == 4;
fcntl($_, F_SETFD, 0) or die $! for ($input, $report);
pipe(my $read, my $write) or die $!;
close $read;
open STDOUT, '>&', $write or die $!;
exec @ARGV or die $!;`,
      ...guard.child().spawnargs,
    ],
    { cwd: install, signal: t.signal },
  );

  assert.match(stdout, /^result 0$/m);

  assert.deepEqual(
    (await readdir(install)).filter((name) => name.startsWith('dist.source-')),
    [],
  );

  await assert.rejects(stat(lock), { code: 'ENOENT' });
});

async function pnpmProject(mode: 'standalone' | 'workspace' | 'patch' | 'bin') {
  const {
    packageManager,
    pnpm: { patchedDependencies },
  } = JSON.parse(
    await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
  ) as {
    packageManager: string;
    pnpm: { patchedDependencies: Record<string, string> };
  };

  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'refresh',
      private: true,
      packageManager,
      ...(mode === 'patch' && {
        pnpm: { patchedDependencies, allowUnusedPatches: true },
      }),
      ...(mode === 'bin' && { dependencies: { tool: 'file:./tool' } }),
    }),
    'scripts/build.mjs':
      "import {writeFileSync} from 'node:fs'; writeFileSync('compiled','yes');",
  };

  if (mode === 'bin') {
    files['tool/package.json'] = JSON.stringify({
      name: 'tool',
      version: '1.0.0',
      bin: { tool: 'cli.js' },
    });

    files['tool/cli.js'] = '#!/usr/bin/env node\n';
  }

  if (mode === 'workspace')
    files['pnpm-workspace.yaml'] =
      'packages:\n  - "."\nverifyDepsBeforeRun: install\n';

  if (mode === 'patch') {
    for (const patch of Object.values(patchedDependencies))
      files[patch] = await readFile(
        new URL('../../../' + patch, import.meta.url),
        'utf8',
      );
  }

  const project = await scratch('witch-pnpm-');
  const npmrc = 'offline=true\nauto-install-peers=true\n';
  await write(join(project, '.npmrc'), npmrc);

  for (const [path, text] of Object.entries(files))
    await write(join(project, path), text);

  await execute(
    'pnpm',
    ['install', '--lockfile-only', '--offline', '--no-frozen-lockfile'],
    { cwd: project },
  );

  files['pnpm-lock.yaml'] = await readFile(
    join(project, 'pnpm-lock.yaml'),
    'utf8',
  );

  const { root, origin } = await merged(files);
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  await writeFile(join(install, '.npmrc'), npmrc);
  // pnpm marks the local package's bin executable in the project's own tree
  await git(install, 'config', 'core.fileMode', 'false');

  return { install, patchedDependencies };
}

test('an unchanged Ink patch newer than the lockfile permits the build', async () => {
  const { install, patchedDependencies } = await pnpmProject('patch');
  const patch = join(install, Object.values(patchedDependencies)[0]!);
  const lock = join(install, 'pnpm-lock.yaml');

  const result = await refreshInstall(
    install,
    'main',
    async (command, args, options) => {
      const result = await runCommand(command, args, options);

      if (args[0] === 'install') {
        await utimes(lock, 1, 1);
        assert.ok((await stat(patch)).mtimeMs > (await stat(lock)).mtimeMs);
      }

      return result;
    },
  );

  assert.match(result, /^Rebuilt Witch at /);
  assert.equal(await readFile(join(install, 'compiled'), 'utf8'), 'yes');
});

test('a stale install is repeated in a copy before the checkout, and the build accepts the swapped tree', async () => {
  const { install } = await pnpmProject('patch');
  await execute('pnpm', ['install', '--frozen-lockfile'], { cwd: install });
  const lockfile = await readFile(join(install, 'pnpm-lock.yaml'), 'utf8');

  // pnpm keeps no record for a project without dependencies, so write one that differs
  await write(
    join(install, 'node_modules/.pnpm/lock.yaml'),
    `${lockfile}# older\n`,
  );

  const installs: string[] = [];

  const result = await refreshInstall(
    install,
    'main',
    async (command, args, options) => {
      const result = await runCommand(command, args, options);

      if (args[0] === 'install')
        installs.push(relative(install, options.cwd) || '.');

      return result;
    },
  );

  assert.match(result, /^Rebuilt Witch at /);
  assert.deepEqual(installs, ['dist.isolated/source', '.']);
  assert.equal(await readFile(join(install, 'compiled'), 'utf8'), 'yes');
});

test("the checkout's install repairs the bin shims the copy's install wrote into the copy", async () => {
  const { install } = await pnpmProject('bin');
  await execute('pnpm', ['install', '--frozen-lockfile'], { cwd: install });
  const lockfile = await readFile(join(install, 'pnpm-lock.yaml'), 'utf8');

  await write(
    join(install, 'node_modules/.pnpm/lock.yaml'),
    `${lockfile}# older\n`,
  );

  const shim = join(install, 'node_modules/.bin/tool');
  let swapped = '';

  const result = await refreshInstall(
    install,
    'main',
    async (command, args, options) => {
      if (args[0] === 'install' && options.cwd === install)
        swapped = await readFile(shim, 'utf8');

      return runCommand(command, args, options);
    },
  );

  assert.match(result, /^Rebuilt Witch at /);
  assert.match(swapped, /dist\.isolated/);
  assert.doesNotMatch(await readFile(shim, 'utf8'), /dist\.isolated/);
});

test('workspace install mode cannot reinstall missing dependency state before the build', async () => {
  const { install } = await pnpmProject('workspace');
  const state = join(install, 'node_modules/.pnpm-workspace-state-v1.json');

  await assert.rejects(
    refreshInstall(install, 'main', async (command, args, options) => {
      if (args[2] === 'exec')
        await rename(state, join(install, 'previous-state'));

      return runCommand(command, args, options);
    }),
    /ERR_PNPM_VERIFY_DEPS_BEFORE_RUN/,
  );

  await assert.rejects(stat(state), { code: 'ENOENT' });
  await assert.rejects(stat(join(install, 'compiled')), { code: 'ENOENT' });
});

test('pnpm checks the installed project configuration before compiling the snapshot', async () => {
  const { install } = await pnpmProject('standalone');
  const config = join(install, '.npmrc');
  let installed = false;

  await assert.rejects(
    refreshInstall(install, 'main', async (command, args, options) => {
      if (args[2] === 'exec') {
        assert.ok(installed);
        assert.equal(resolve(options.cwd, args[1]!), install);
        await writeFile(config, 'offline=true\nauto-install-peers=false\n');
      }

      const result = await runCommand(command, args, options);

      if (args[0] === 'install') installed = true;

      return result;
    }),
    /ERR_PNPM_VERIFY_DEPS_BEFORE_RUN.*autoInstallPeers/,
  );

  assert.ok(installed);
  await assert.rejects(stat(join(install, 'compiled')), { code: 'ENOENT' });
});

test('a busy install is skipped before fetching', async () => {
  const { root, origin } = await merged();
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const fetchMarker = join(root, 'fetches');
  const pack = join(root, 'upload-pack');

  await write(
    pack,
    `#!/bin/sh\nprintf 'fetch\\n' >> '${fetchMarker}'\nexec git upload-pack "$@"\n`,
  );

  await chmod(pack, 0o755);
  await git(install, 'config', 'remote.origin.uploadpack', pack);

  const lock = await openLocked(
    join(install, '.git'),
    constants.O_RDONLY | constants.O_NONBLOCK,
  );

  const calls: string[][] = [];

  try {
    const result = await within(
      refreshInstall(install, 'main', async (_, args) => {
        calls.push(args);

        return { stdout: '' };
      }),
      5000,
      'the busy install',
    );

    assert.equal(
      result,
      `Witch's checkout at ${install} is busy, so it wasn't rebuilt.`,
    );

    assert.deepEqual(calls, []);
    assert.equal(await exists(fetchMarker), false);
  } finally {
    await lock.close();
  }
});

test('an install stays locked through install and build, aliases share it, and another install can refresh', async () => {
  const { root, origin } = await merged();
  const install = join(root, 'install');
  const independent = join(root, 'independent');
  const alias = join(root, 'alias');
  await git(root, 'clone', origin, install);
  await git(root, 'clone', origin, independent);
  await symlink(install, alias);
  const head = await git(origin, 'rev-parse', 'main');
  const short = await git(install, 'rev-parse', '--short', head);
  const rebuilt = `Rebuilt Witch at ${short}, for its next start.`;
  const request = { ...pullRequest(head), branch: 'main' };

  const gates = {
    install: {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    },
    build: {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    },
  };

  const leaderCalls: string[][] = [];

  const refreshing = refreshInstall(install, 'main', async (_, args) => {
    leaderCalls.push(args);
    const gate = args[0] === 'install' ? gates.install : gates.build;
    gate.entered.resolve();
    await gate.release.promise;

    return { stdout: '' };
  });

  void refreshing.catch(() => {});
  const calls: string[][] = [];
  const contenders: Promise<string>[] = [];

  const run: Run = async (_, args) => {
    calls.push(args);

    return { stdout: '' };
  };

  try {
    for (const [stage, target] of [
      ['install', alias],
      ['build', install],
    ] as const) {
      await within(gates[stage].entered.promise, 5000, `the held ${stage}`);
      const waiting = Promise.withResolvers<void>();

      const contender = refreshInstall(target, 'main', run, {
        mergeCommit: head,
        notice: () => waiting.resolve(),
      });

      void contender.catch(() => {});
      contenders.push(contender);
      await within(waiting.promise, 5000, 'the waiting contender');
      assert.deepEqual(calls, []);
      assert.equal(await cleanUpMerge(install, request, idle), undefined);

      if (stage === 'install') {
        const independentCalls: string[][] = [];

        assert.equal(
          await within(
            refreshInstall(independent, 'main', async (_, args) => {
              independentCalls.push(args);

              return { stdout: '' };
            }),
            5000,
            'the independent install',
          ),
          rebuilt,
        );

        assert.equal(await git(independent, 'rev-parse', 'HEAD'), head);
        assert.deepEqual(independentCalls.map(refreshStep), refreshCommands);
      }

      gates[stage].release.resolve();
    }

    assert.equal(await refreshing, rebuilt);
    assert.deepEqual(await Promise.all(contenders), [rebuilt, rebuilt]);
    assert.deepEqual(leaderCalls.map(refreshStep), refreshCommands);

    assert.deepEqual(await cleanUpMerge(install, request, idle), {
      text: '#7 merged, but main is still on its remote, so it stays.',
      cleaned: false,
    });

    assert.equal(await refreshInstall(install, 'main', run), rebuilt);
    assert.deepEqual(calls.map(refreshStep), refreshCommands);
  } finally {
    gates.install.release.resolve();
    gates.build.release.resolve();
    await refreshing;
    await Promise.allSettled(contenders);
  }
});

test('a failed ref check reports the completed build and keeps the refresh pending', async () => {
  const { root, install, recorded } = await installed();
  const revision = await git(install, 'rev-parse', '--short', 'HEAD');
  const progress: InstallProgress = {};

  const result = await withGit(
    root,
    ['for-each-ref'],
    `
if (existsSync('built')) {
  console.error('ref check unavailable');
  process.exit(1);
}
`,
    () =>
      refreshInstall(
        install,
        'main',
        async (_, args) => {
          if (refreshStep(args) === 'build')
            await writeFile(join(install, 'built'), '');

          return { stdout: '' };
        },
        { progress },
      ),
  );

  assert.match(
    result,
    new RegExp(
      `Witch built ${revision}.*ref check unavailable.*unconfirmed`,
      's',
    ),
  );

  assert.equal(progress.built, undefined);
  assert.equal(progress.retrying, 'unconfirmed');
  assert.deepEqual(await recorded(), ['main']);
});

async function interruptedReport() {
  const fixture = await installed();
  const { install, recorded, run } = fixture;
  const revision = await git(install, 'rev-parse', '--short', 'HEAD');
  const progress: InstallProgress = {};
  const stop = new AbortController();

  await assert.rejects(
    refreshInstall(
      install,
      'main',
      async (...args) => {
        const result = await run(...args);

        if (args[1][2] === 'exec') stop.abort();

        return result;
      },
      { progress, signal: stop.signal },
    ),
    (error) => error === stop.signal.reason,
  );

  assert.equal(progress.built, true);
  assert.equal(progress.result, undefined);
  assert.deepEqual(await recorded(), ['main']);

  return { ...fixture, revision, progress };
}

test('a resumed report names the built revision when Git cannot read the upstream', async () => {
  const { root, install, recorded, calls, run, progress, revision } =
    await interruptedReport();

  const text = await withGit(
    root,
    ['--format=%(upstream:short)'],
    "console.error('upstream unavailable'); process.exit(1);",
    () => refreshInstall(install, 'main', run, { progress }),
  );

  assert.match(
    text,
    new RegExp(
      `Witch built ${revision}.*upstream unavailable.*unconfirmed.*will try again`,
      's',
    ),
  );

  assert.equal(progress.built, undefined);
  assert.equal(progress.retrying, 'unconfirmed');
  assert.deepEqual(calls, refreshCommands);
  assert.deepEqual(await recorded(), ['main']);
});

test.each(['before', 'during'])(
  'a newer build that finishes %s a resumed report leaves no retry due',
  async (when) => {
    const { install, other, recorded, calls, run, progress, revision } =
      await interruptedReport();

    await git(other, 'commit', '--allow-empty', '-m', 'newer merge');
    await git(other, 'push');
    const expected = await git(other, 'rev-parse', 'HEAD');
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    const newer = refreshInstall(install, 'main', async (...args) => {
      if (when === 'during' && args[1][2] === 'exec') {
        entered.resolve();
        await finish.promise;
      }

      return run(...args);
    });

    if (when === 'before') await newer;
    else {
      await Promise.race([
        entered.promise,
        newer.then(() => assert.fail('no build')),
      ]);

      pollAfterPublication(newer);
    }

    let joined = false;

    const resume = refreshInstall(install, 'main', run, {
      progress,
      notice: () => {
        joined = true;
        finish.resolve();
      },
    });

    try {
      assert.equal(
        await resume,
        `Witch built ${revision}, but the checkout changed. The build is unconfirmed.`,
      );
    } finally {
      finish.resolve();
      await newer;
    }

    assert.equal(joined, when === 'during');
    assert.equal(await git(install, 'rev-parse', 'HEAD'), expected);
    assert.deepEqual(calls, [...refreshCommands, ...refreshCommands]);
    assert.deepEqual(await recorded(), []);
    assert.equal(await retryDue(install), undefined);
  },
);

test('revision reporting holds the install lock and names the unconfirmed build when HEAD moves', async () => {
  const { root, origin, tip } = await merged();
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const head = await git(origin, 'rev-parse', '--short', 'main');
  const directory = join(install, '.git');
  const marker = join(root, 'revision-lock');
  const bin = join(root, 'bin');
  const realGit = (await execute('/usr/bin/which', ['git'])).stdout.trim();
  const previousPath = process.env.PATH;

  for (const failing of [true, false]) {
    const probe = [
      process.execPath,
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(
        new URL('../../fixtures/revision-lock.mts', import.meta.url),
      ),
      directory,
      marker,
      realGit,
      String(failing),
    ]
      .map(quote)
      .join(' ');

    // the lock probe expects HEAD. move it before the actual revision query.
    await write(
      join(bin, 'git'),
      `#!/bin/sh
[ "$1 $2" = 'rev-parse --short' ] || exec ${quote(realGit)} "$@"
${probe} rev-parse --short HEAD >/dev/null || exit $?
${quote(realGit)} update-ref HEAD ${tip} || exit $?
exec ${quote(realGit)} "$@"
`,
    );

    await chmod(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${previousPath}`;

    try {
      const result = refreshInstall(install, 'main', async () => ({
        stdout: '',
      }));

      if (failing)
        await assert.rejects(result, (error: unknown) => {
          assert.ok(error instanceof Error);

          assert.ok(
            error.message.startsWith(
              `Witch's checkout at ${install} wasn't rebuilt:`,
            ),
          );

          assert.match(error.message, /revision unavailable/);
          assert.equal((error.cause as { code: number }).code, 23);

          return true;
        });
      else {
        assert.equal(
          await result,
          `Witch built ${head}, but the checkout changed. The build is unconfirmed. Witch will try again.`,
        );

        assert.equal(await git(install, 'rev-parse', 'HEAD'), tip);
      }

      assert.equal(await readFile(marker, 'utf8'), 'EAGAIN');

      const lock = await openLocked(
        directory,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );

      await lock.close();
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  }
});

test('an install lock lookup failure keeps the install context', async () => {
  const install = await scratch('witch-invalid-install-');
  const calls: string[][] = [];

  await assert.rejects(
    refreshInstall(install, 'main', async (_, args) => {
      calls.push(args);

      return { stdout: '' };
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);

      assert.ok(
        error.message.startsWith(
          `Witch's checkout at ${install} wasn't rebuilt:`,
        ),
      );

      return true;
    },
  );

  assert.deepEqual(calls, []);
});

test('an install lock open failure keeps its cause and install context', async () => {
  const { root, origin } = await merged();
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const directory = join(install, '.git');
  const calls: string[][] = [];
  await chmod(directory, 0o111);

  try {
    await assert.rejects(
      refreshInstall(install, 'main', async (_, args) => {
        calls.push(args);

        return { stdout: '' };
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);

        assert.ok(
          error.message.startsWith(
            `Witch's checkout at ${install} wasn't rebuilt:`,
          ),
        );

        assert.equal((error.cause as NodeJS.ErrnoException).code, 'EACCES');

        return true;
      },
    );

    assert.deepEqual(calls, []);
  } finally {
    await chmod(directory, 0o755);
  }
});

test("a failed rebuild names the install and keeps tsc's errors", async () => {
  const { root, origin } = await merged();
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);

  const run = async (_: string, args: string[]) => {
    if (args[2] !== 'exec') return { stdout: '' };

    // as execFile rejects, with the command's stdout beside the message
    throw Object.assign(new Error('Command failed: pnpm build\n'), {
      stdout:
        "src/a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\n",
    });
  };

  await assert.rejects(refreshInstall(install, 'main', run), {
    message: `Witch's checkout at ${install} wasn't rebuilt: Command failed: pnpm build\nsrc/a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.`,
  });

  const timeout = Object.assign(
    new Error(
      'Timed out after 1500 ms: Command failed: pnpm build\nbuild stderr\n',
    ),
    { stdout: 'build stdout', killed: true },
  );

  await assert.rejects(
    refreshInstall(install, 'main', async (_, args) => {
      if (args[2] === 'exec') throw timeout;

      return { stdout: '' };
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);

      assert.equal(
        error.message,
        `Witch's checkout at ${install} wasn't rebuilt: Timed out after 1500 ms: Command failed: pnpm build\nbuild stderr\nbuild stdout`,
      );

      assert.equal(error.cause, timeout);

      return true;
    },
  );

  const short = await git(install, 'rev-parse', '--short', 'HEAD');
  const calls: string[][] = [];

  assert.equal(
    await refreshInstall(install, 'main', async (_, args) => {
      calls.push(args);

      return { stdout: '' };
    }),
    `Rebuilt Witch at ${short}, for its next start.`,
  );

  assert.deepEqual(calls.map(refreshStep), refreshCommands);
});

test("an edit made during the install's fetch keeps it from being pulled and built", async () => {
  const { root, origin, other } = await merged({ 'a.txt': 'a\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const head = await git(install, 'rev-parse', 'HEAD');
  await git(other, 'commit', '--allow-empty', '-m', 'ahead');
  await git(other, 'push');
  // runs in the fetch, as an edit from another terminal could
  const pack = join(root, 'upload-pack');

  await write(
    pack,
    `#!/bin/sh\necho edited > '${install}/a.txt'\nexec git upload-pack "$@"\n`,
  );

  await execute('chmod', ['+x', pack]);
  await git(install, 'config', 'remote.origin.uploadpack', pack);
  const calls: string[][] = [];

  const run = async (command: string, args: string[]) => {
    calls.push([command, ...args]);

    return { stdout: '' };
  };

  assert.equal(
    await refreshInstall(install, 'main', run),
    `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt. Witch rebuilds it once it is clean on main.`,
  );

  assert.deepEqual(calls, []);
  assert.equal(await git(install, 'rev-parse', 'HEAD'), head);
});

test('a branch switched to during the install fetch is left as it was and skips rebuilding', async () => {
  const { root, origin, other } = await merged();
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  await git(install, 'branch', '--track', 'elsewhere', 'origin/main');
  const before = await git(install, 'rev-parse', 'HEAD');
  await git(other, 'commit', '--allow-empty', '-m', 'ahead');
  await git(other, 'push');
  const pack = join(root, 'upload-pack');

  await write(
    pack,
    `#!/bin/sh\ngit -C ${quote(install)} switch -q elsewhere\nexec git upload-pack "$@"\n`,
  );

  await chmod(pack, 0o755);
  await git(install, 'config', 'remote.origin.uploadpack', pack);
  const calls: string[][] = [];

  const result = await refreshInstall(
    install,
    'main',
    async (command, args) => {
      calls.push([command, ...args]);

      return { stdout: '' };
    },
  );

  assert.equal(
    result,
    `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt. Witch rebuilds it once it is clean on main.`,
  );

  assert.deepEqual(calls, []);
  assert.equal(await git(install, 'branch', '--show-current'), 'elsewhere');

  for (const ref of ['HEAD', 'main'])
    assert.equal(await git(install, 'rev-parse', ref), before);
});

test("an ignored file the install's incoming commits would start tracking stops its rebuild before overwriting it", async () => {
  const { root, origin, other } = await merged({}, ['secret.txt']);
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const head = await git(install, 'rev-parse', 'HEAD');
  await writeFile(join(other, 'secret.txt'), 'theirs');
  await git(other, 'add', '-f', 'secret.txt');
  await git(other, 'commit', '-m', 'secret');
  await git(other, 'push');
  await writeFile(join(install, 'secret.txt'), 'mine');
  const calls: string[][] = [];

  const run = async (command: string, args: string[]) => {
    calls.push([command, ...args]);

    return { stdout: '' };
  };

  await assert.rejects(refreshInstall(install, 'main', run));
  assert.equal(await readFile(join(install, 'secret.txt'), 'utf8'), 'mine');
  assert.deepEqual(calls, []);
  assert.equal(await git(install, 'rev-parse', 'HEAD'), head);
});
