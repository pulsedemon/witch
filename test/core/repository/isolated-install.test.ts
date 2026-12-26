import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test, vi } from 'vitest';
import {
  gitIn,
  lockCheckout,
} from '../../../src/core/repository/checkout-git.js';
import { runCommand } from '../../../src/core/repository/command.js';
import {
  refreshInstall,
  retryDue,
  retryRefresh,
} from '../../../src/core/repository/install-refresh.js';
import { restoreModules } from '../../../src/core/repository/install-swap.js';
import {
  archiveLegacyBackup,
  archivedBackupsNotice,
} from '../../../src/core/repository/isolated-install.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { git } from '../../fixtures/git.js';
import { merged, refreshStep, write } from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

vi.mock('node:fs/promises', { spy: true });
configureGitEnvironment();

/** a clone on `lockfile 2` whose `node_modules` holds `record` as pnpm's install record, or no record for null. */
async function installedFrom(record: string | null) {
  const { root, origin, other } = await merged(
    { 'pnpm-lock.yaml': 'lockfile 2\n' },
    ['node_modules/', 'dist.*/'],
  );

  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  await write(join(install, 'node_modules/marker'), 'old\n');

  if (record !== null)
    await write(join(install, 'node_modules/.pnpm/lock.yaml'), record);

  return { install, other };
}

/** hands each pnpm call to `pnpm` and runs any other command, the copy of `node_modules`, for real. */
function pnpmCalls(
  install: string,
  pnpm: (step: 'install' | 'build', cwd: string) => Promise<void> | void,
) {
  const calls: string[] = [];

  const run: Run = async (command, args, options) => {
    if (command !== 'pnpm') return runCommand(command, args, options);

    const step = refreshStep(args);

    calls.push(
      step === 'build'
        ? step
        : `${step} ${relative(install, options.cwd) || '.'}`,
    );

    await pnpm(step, options.cwd);

    return { stdout: '' };
  };

  return { calls, run };
}

const failedInstall = (stdout: string) =>
  Object.assign(new Error('Command failed: pnpm install --frozen-lockfile\n'), {
    stdout,
  });

const kept = async (install: string) => {
  assert.equal(
    await readFile(join(install, 'node_modules/marker'), 'utf8'),
    'old\n',
  );

  assert.equal(
    await readFile(join(install, 'node_modules/.pnpm/lock.yaml'), 'utf8'),
    'lockfile 1\n',
  );

  await assert.rejects(stat(join(install, 'dist.isolated')), {
    code: 'ENOENT',
  });
};

const archiveNames = async (install: string) =>
  (await readdir(install)).filter((name) => name.startsWith('dist.previous-'));

test('an install that fails in the copy leaves node_modules alone and names standalone pnpm', async () => {
  const { install } = await installedFrom('lockfile 1\n');

  const { calls, run } = pnpmCalls(install, () => {
    throw failedInstall(
      '.../node_modules/fs-ext install: sh: node-gyp: command not found\n ELIFECYCLE  Command failed.\n',
    );
  });

  await assert.rejects(refreshInstall(install, 'main', run), (error: Error) => {
    const prefix = `Witch's checkout at ${install} wasn't rebuilt: the install of its dependencies failed in a copy, so node_modules is unchanged. The pnpm on PATH can't run node-gyp`;
    assert.equal(error.message.slice(0, prefix.length), prefix);
    assert.match(error.message, /Put Corepack's pnpm ahead of it on PATH/);

    assert.match(
      error.message,
      /Command failed: pnpm install --frozen-lockfile/,
    );

    assert.match(error.message, / ELIFECYCLE {2}Command failed\./);

    return true;
  });

  assert.deepEqual(calls, ['install dist.isolated/source']);
  await kept(install);
  assert.equal(await retryDue(install), undefined);
});

test('an install that fails for another reason does not blame standalone pnpm', async () => {
  const { install } = await installedFrom('lockfile 1\n');

  const { run } = pnpmCalls(install, () => {
    throw failedInstall('ERR_PNPM_FETCH_404\n');
  });

  await assert.rejects(refreshInstall(install, 'main', run), (error: Error) => {
    assert.match(
      error.message,
      /failed in a copy, so node_modules is unchanged\. The next merge's refresh tries again\.\nCommand failed/,
    );

    assert.doesNotMatch(error.message, /standalone/);

    return true;
  });

  await kept(install);
});

test('a copy that fails before the install is reported as itself', async () => {
  const { install } = await installedFrom('lockfile 1\n');

  const run: Run = async () => {
    throw new Error('copy failed');
  };

  await assert.rejects(
    refreshInstall(install, 'main', run),
    new Error(`Witch's checkout at ${install} wasn't rebuilt: copy failed`),
  );

  await kept(install);
});

const files = await vi.importActual<{
  rename: typeof rename;
  lstat: typeof lstat;
  rm: typeof rm;
}>('node:fs/promises');

async function afterRename(
  destination: string,
  action: () => Promise<void> | void,
  check: () => Promise<void>,
) {
  await vi.mocked(rename).withImplementation(async (from, to) => {
    await files.rename(from, to);

    if (to === destination) await action();
  }, check);
}

test('a swap that fails after the old tree moved aside puts it back', async () => {
  const { install } = await installedFrom('lockfile 1\n');
  const { run } = pnpmCalls(install, () => undefined);

  await afterRename(
    join(install, 'dist.isolated/previous'),
    () =>
      rm(join(install, 'dist.isolated/source/node_modules'), {
        recursive: true,
      }),
    () =>
      assert.rejects(
        refreshInstall(install, 'main', run),
        /wasn't rebuilt: ENOENT.*rename/,
      ),
  );

  await kept(install);
});

test.for(['failed', 'stopped', 'timer'] as const)(
  'a %s swap keeps the old tree across retries when rollback fails',
  async (outcome) => {
    const controller = new AbortController();
    const { signal } = controller;
    const { install } = await installedFrom('lockfile 1\n');
    const previous = join(install, 'dist.isolated/previous');
    const { run } = pnpmCalls(install, () => undefined);
    const notices: string[] = [];
    const notice = (text: string) => notices.push(text);

    if (outcome === 'timer') {
      await git(install, 'switch', '-c', 'elsewhere');
      await refreshInstall(install, 'main', run);
      await git(install, 'switch', 'main');
    }

    await afterRename(
      previous,
      async () => {
        await write(
          join(install, 'node_modules/.pnpm/lock.yaml'),
          'lockfile 2\n',
        );

        if (outcome !== 'failed') controller.abort(new Error('stopped'));
      },
      async () => {
        if (outcome === 'timer') {
          const failure = await retryRefresh(install, 'main', signal, notice, {
            run,
          });

          assert.ok(failure);
          assert.deepEqual(notices, []);
          notice(failure);

          return;
        }

        const refresh = refreshInstall(install, 'main', run, {
          signal,
          notice,
        });

        if (outcome === 'stopped')
          await assert.rejects(refresh, (error) => error === signal.reason);
        else notice(await refresh);
      },
    );

    assert.equal(await retryDue(install), 'main');
    assert.equal(notices.length, 1);
    const modules = join(install, 'node_modules');
    const [swap, rollback, location, ...rest] = notices[0]!.split('\n');
    assert.deepEqual(rest, []);
    assert.ok(swap!.includes('the node_modules swap failed: '));

    assert.ok(
      swap!.endsWith(
        `rename '${join(install, 'dist.isolated/source/node_modules')}' -> '${modules}'`,
      ),
    );

    assert.match(rollback!, /^Rollback failed: /);
    assert.ok(rollback!.endsWith(`rename '${previous}' -> '${modules}'`));
    assert.equal(location, `The previous node_modules is at ${previous}.`);
    // an older build's retry deletes dist.install, and a start finds a live tree
    await rm(join(install, 'dist.install'), { recursive: true, force: true });
    await restoreModules(install);

    const retry = () =>
      retryRefresh(install, 'main', new AbortController().signal, notice, {
        run,
      });

    assert.ok((await retry())?.includes(previous));
    assert.equal(await retryDue(install), 'main');
    assert.equal(await readFile(join(previous, 'marker'), 'utf8'), 'old\n');

    if (outcome === 'failed') {
      await rename(previous, join(install, 'dist.saved'));
      assert.equal(await retry(), undefined);
      assert.match(notices.at(-1)!, /^Rebuilt Witch at /);
      assert.equal(await retryDue(install), undefined);
    }
  },
);

/** stops a swap right after the old tree moved aside, as a kill there would, and returns that tree's identity. */
async function stopBetweenRenames(install: string) {
  const original = await lstat(join(install, 'node_modules'), { bigint: true });
  const controller = new AbortController();
  const { signal } = controller;
  const { run } = pnpmCalls(install, () => undefined);

  await afterRename(
    join(install, 'dist.isolated/previous'),
    () => {
      controller.abort(new Error('stopped'));
      signal.throwIfAborted();
    },
    () =>
      assert.rejects(
        refreshInstall(install, 'main', run, { signal }),
        (error) => error === signal.reason,
      ),
  );

  await assert.rejects(lstat(join(install, 'node_modules')), {
    code: 'ENOENT',
  });

  assert.equal(await retryDue(install), 'main');

  return original;
}

const stops = [
  { name: 'a current swap', directory: 'dist.isolated', recorded: true },
  {
    name: 'an older swap with a record',
    directory: 'dist.install',
    recorded: true,
  },
  {
    name: 'an older swap without one',
    directory: 'dist.install',
    recorded: false,
  },
] as const;

for (const stop of stops)
  for (const startup of [true, false])
    test(`${startup ? 'a startup and then a retry restore' : 'a retry restores'} the old tree after ${stop.name} stops between renames`, async () => {
      const { install } = await installedFrom('lockfile 1\n');
      const original = await stopBetweenRenames(install);
      const modules = join(install, 'node_modules');

      if (stop.directory === 'dist.install') {
        const swap = join(install, stop.directory);
        await rename(join(install, 'dist.isolated'), swap);

        if (!stop.recorded) await rm(join(swap, 'staged-id'));
      }

      // the clone and the staged tree share the old marker and lockfile, so only the inode says which tree is live
      const liveIsOriginal = async () => {
        const live = await lstat(modules, { bigint: true });
        assert.equal(live.dev, original.dev);
        assert.equal(live.ino, original.ino);
      };

      if (startup) {
        await restoreModules(install);
        await liveIsOriginal();
      }

      const retry = pnpmCalls(install, async (step, cwd) => {
        if (step !== 'install') return;

        assert.equal(
          await readFile(join(cwd, 'node_modules/marker'), 'utf8'),
          'old\n',
        );

        if (cwd !== install) await liveIsOriginal();
      });

      assert.equal(
        await retryRefresh(
          install,
          'main',
          new AbortController().signal,
          () => undefined,
          { run: retry.run },
        ),
        undefined,
      );

      assert.deepEqual(retry.calls, [
        'install dist.isolated/source',
        'install .',
        'build',
      ]);

      assert.equal(await retryDue(install), undefined);

      for (const name of ['dist.install', 'dist.isolated'])
        await assert.rejects(lstat(join(install, name)), { code: 'ENOENT' });
    });

test.for(['dist.install', 'dist.isolated'] as const)(
  'a file left at %s does not block the live install',
  async (name) => {
    const { install } = await installedFrom('lockfile 2\n');
    const path = join(install, name);
    await write(path, 'leftover');
    const { calls, run } = pnpmCalls(install, () => undefined);
    await refreshInstall(install, 'main', run);
    assert.deepEqual(calls, ['install .', 'build']);
    await assert.rejects(lstat(path), { code: 'ENOENT' });
  },
);

test('a legacy swap with a live tree and no staged tree keeps its backup, rebuilds and names it', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  assert.equal(await archivedBackupsNotice(install), undefined);

  for (const marker of ['legacy one', 'legacy two']) {
    await write(join(install, 'dist.install/previous/marker'), marker);
    const { calls, run } = pnpmCalls(install, () => undefined);
    await refreshInstall(install, 'main', run);
    assert.deepEqual(calls, ['install .', 'build']);
  }

  const archives = await archiveNames(install);

  assert.deepEqual(
    (
      await Promise.all(
        archives.map((name) => readFile(join(install, name, 'marker'), 'utf8')),
      )
    ).sort(),
    ['legacy one', 'legacy two'],
  );

  // not a name archiveBackup makes: no UUID, and a UUID that isn't version 4
  const others = [
    'dist.previous-notes',
    'dist.previous-00000000-0000-0000-0000-000000000000',
  ];

  await write(join(install, others[0]!, 'marker'), 'mine');
  await write(join(install, others[1]!, 'marker'), 'mine');
  const notice = await archivedBackupsNotice(install);
  assert.ok(notice);

  for (const name of archives) assert.ok(notice.includes(join(install, name)));

  for (const name of others) assert.ok(!notice.includes(join(install, name)));
});

test("a start archives an older swap's backup beside the live tree before an older retry can delete it", async () => {
  const { install } = await installedFrom('lockfile 2\n');
  await write(join(install, 'dist.install/previous/marker'), 'legacy');
  await archiveLegacyBackup(install);
  // an older build's retry deletes dist.install
  await rm(join(install, 'dist.install'), { recursive: true, force: true });
  const [archive, ...others] = await archiveNames(install);
  assert.deepEqual(others, []);

  assert.equal(
    await readFile(join(install, archive!, 'marker'), 'utf8'),
    'legacy',
  );

  assert.ok(
    (await archivedBackupsNotice(install))?.includes(join(install, archive!)),
  );
});

test('a start leaves the backup to the next refresh while the checkout is locked', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  const legacy = join(install, 'dist.install/previous');
  await write(join(legacy, 'marker'), 'legacy');
  const lock = await lockCheckout(gitIn(install));
  assert.ok(lock);

  try {
    await archiveLegacyBackup(install);
    assert.equal(await readFile(join(legacy, 'marker'), 'utf8'), 'legacy');
    assert.deepEqual(await archiveNames(install), []);
  } finally {
    await lock.close();
  }

  await archiveLegacyBackup(install);
  const [archive, ...others] = await archiveNames(install);
  assert.deepEqual(others, []);

  assert.equal(
    await readFile(join(install, archive!, 'marker'), 'utf8'),
    'legacy',
  );
});

test('a start leaves a backup that a stopped refresh adopted into dist.isolated to the next refresh', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  const adopted = join(install, 'dist.isolated/previous');
  await write(join(adopted, 'marker'), 'adopted');
  await archiveLegacyBackup(install);
  assert.equal(await readFile(join(adopted, 'marker'), 'utf8'), 'adopted');
  assert.deepEqual(await archiveNames(install), []);
  const { calls, run } = pnpmCalls(install, () => undefined);
  await refreshInstall(install, 'main', run);
  assert.deepEqual(calls, ['install .', 'build']);
  const [archive, ...others] = await archiveNames(install);
  assert.deepEqual(others, []);

  assert.equal(
    await readFile(join(install, archive!, 'marker'), 'utf8'),
    'adopted',
  );
});

test('a start whose archive fails leaves the backup and releases the checkout', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  await write(join(install, 'dist.install/previous/marker'), 'legacy');

  vi.mocked(rename).mockImplementationOnce(async () => {
    throw new Error('read-only');
  });

  await assert.rejects(archiveLegacyBackup(install), /read-only/);

  assert.equal(
    await readFile(join(install, 'dist.install/previous/marker'), 'utf8'),
    'legacy',
  );

  const lock = await lockCheckout(gitIn(install));
  assert.ok(lock);
  await lock.close();
});

test('a start leaves a backup beside the live tree alone when its staged tree is still there', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  await write(join(install, 'dist.install/previous/marker'), 'ambiguous');

  await mkdir(join(install, 'dist.install/source/node_modules'), {
    recursive: true,
  });

  await archiveLegacyBackup(install);

  assert.equal(
    await readFile(join(install, 'dist.install/previous/marker'), 'utf8'),
    'ambiguous',
  );

  assert.equal(await archivedBackupsNotice(install), undefined);
});

test('a start leaves the backup of an older swap that published for the next refresh to remove', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  const { ino } = await lstat(join(install, 'node_modules'), { bigint: true });
  await write(join(install, 'dist.install/previous/marker'), 'published');
  await write(join(install, 'dist.install/staged-id'), String(ino));
  await archiveLegacyBackup(install);

  assert.equal(
    await readFile(join(install, 'dist.install/previous/marker'), 'utf8'),
    'published',
  );

  assert.deepEqual(await archiveNames(install), []);
});

test('a start leaves a file named previous alone beside the live tree', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  await write(join(install, 'dist.install/previous'), 'mine');
  await archiveLegacyBackup(install);

  assert.equal(
    await readFile(join(install, 'dist.install/previous'), 'utf8'),
    'mine',
  );

  assert.equal(await archivedBackupsNotice(install), undefined);
});

test('a refresh archives a file named previous beside the live tree and goes on', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  await write(join(install, 'dist.install/previous'), 'mine');
  const { calls, run } = pnpmCalls(install, () => undefined);
  await refreshInstall(install, 'main', run);
  assert.deepEqual(calls, ['install .', 'build']);
  const [archive, ...others] = await archiveNames(install);
  assert.deepEqual(others, []);
  assert.equal(await readFile(join(install, archive!), 'utf8'), 'mine');

  assert.ok(
    (await archivedBackupsNotice(install))?.includes(join(install, archive!)),
  );
});

test('a refresh whose archive fails reports it and keeps the backup', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  const adopted = join(install, 'dist.isolated/previous');
  await write(join(install, 'dist.install/previous/marker'), 'legacy');
  const { run } = pnpmCalls(install, () => undefined);

  await vi.mocked(rename).withImplementation(
    async (from, to) => {
      if (from === adopted) throw new Error('read-only');

      return files.rename(from, to);
    },
    () => assert.rejects(refreshInstall(install, 'main', run), /read-only/),
  );

  assert.equal(await readFile(join(adopted, 'marker'), 'utf8'), 'legacy');
  assert.deepEqual(await archiveNames(install), []);
});

test.for(['absent', 'abandoned'] as const)(
  "an older swap's ambiguous backup is kept out of older retries when dist.isolated is %s",
  async (isolated) => {
    const { install } = await installedFrom('lockfile 2\n');
    await write(join(install, 'dist.install/previous/marker'), 'ambiguous');
    await write(join(install, 'dist.install/staged-id'), '1');

    if (isolated === 'abandoned')
      await write(join(install, 'dist.isolated/source/marker'), 'abandoned');

    const { run } = pnpmCalls(install, () => undefined);
    const text = await refreshInstall(install, 'main', run);
    const retained = join(install, 'dist.isolated/previous');
    assert.ok(text.includes(retained));
    assert.equal(await retryDue(install), 'main');
    // an older build's retry deletes dist.install
    await rm(join(install, 'dist.install'), { recursive: true, force: true });
    assert.equal(await readFile(join(retained, 'marker'), 'utf8'), 'ambiguous');

    await assert.rejects(stat(join(install, 'dist.isolated/source')), {
      code: 'ENOENT',
    });
  },
);

test('a refresh leaves both backups in place and reports the older one when dist.isolated holds a backup', async () => {
  const { install } = await installedFrom('lockfile 2\n');
  const older = join(install, 'dist.install/previous');
  const newer = join(install, 'dist.isolated/previous');
  await write(join(older, 'marker'), 'ambiguous');
  await write(join(install, 'dist.install/staged-id'), '1');
  await write(join(newer, 'marker'), 'newer');
  const { run } = pnpmCalls(install, () => undefined);
  const text = await refreshInstall(install, 'main', run);
  assert.ok(text.includes(older));
  assert.equal(await retryDue(install), 'main');
  assert.equal(await readFile(join(newer, 'marker'), 'utf8'), 'newer');
  assert.equal(await readFile(join(older, 'marker'), 'utf8'), 'ambiguous');
});

test('a start whose rename loses to another start that restored first still resolves', async () => {
  const { install } = await installedFrom('lockfile 1\n');
  await stopBetweenRenames(install);

  // the other start's rename lands first, so this start's finds the backup gone
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    await files.rename(from, to);

    return files.rename(from, to);
  });

  await restoreModules(install);

  assert.equal(
    await readFile(join(install, 'node_modules/marker'), 'utf8'),
    'old\n',
  );
});

test('failed backup removal keeps the publication record until cleanup succeeds', async () => {
  const { install } = await installedFrom('lockfile 1\n');
  const previous = join(install, 'dist.isolated/previous');

  const { run } = pnpmCalls(install, (_, cwd) =>
    write(join(cwd, 'node_modules/.pnpm/lock.yaml'), 'lockfile 2\n'),
  );

  await vi.mocked(rm).withImplementation(
    async (path, options) => {
      if (path === previous && (await stat(previous).catch(() => undefined)))
        throw new Error('busy backup');

      await files.rm(path, options);
    },
    async () => {
      await refreshInstall(install, 'main', run);
      await assert.rejects(refreshInstall(install, 'main', run), /busy backup/);
      assert.equal(await readFile(join(previous, 'marker'), 'utf8'), 'old\n');
      const live = await lstat(join(install, 'node_modules'), { bigint: true });

      assert.equal(
        await readFile(join(install, 'dist.isolated/staged-id'), 'utf8'),
        String(live.ino),
      );
    },
  );

  const retry = pnpmCalls(install, () => undefined);
  await refreshInstall(install, 'main', retry.run);
  assert.deepEqual(retry.calls, ['install .', 'build']);
  await assert.rejects(stat(previous), { code: 'ENOENT' });

  assert.deepEqual(
    (await readdir(install)).filter((name) =>
      name.startsWith('dist.previous-'),
    ),
    [],
  );
});

test('a stop after publication lets the retry finish the live install and build after a remount', async () => {
  const { install } = await installedFrom('lockfile 1\n');
  const controller = new AbortController();
  const { signal } = controller;

  const { run } = pnpmCalls(install, (_, cwd) =>
    write(join(cwd, 'node_modules/.pnpm/lock.yaml'), 'lockfile 2\n'),
  );

  await afterRename(
    join(install, 'node_modules'),
    () => controller.abort(new Error('stopped')),
    () =>
      assert.rejects(
        refreshInstall(install, 'main', run, { signal }),
        (error) => error === signal.reason,
      ),
  );

  assert.equal(
    await readFile(join(install, 'dist.isolated/previous/marker'), 'utf8'),
    'old\n',
  );

  assert.equal(await retryDue(install), 'main');
  const retry = pnpmCalls(install, () => undefined);
  const notices: string[] = [];

  await vi.mocked(lstat).withImplementation(
    async (path, options) => {
      const entry = await files.lstat(path, options);

      if (
        path === join(install, 'node_modules') ||
        path === join(install, 'dist.isolated/previous')
      )
        entry.dev++;

      return entry;
    },
    async () => {
      assert.equal(
        await retryRefresh(
          install,
          'main',
          new AbortController().signal,
          (text) => notices.push(text),
          { run: retry.run },
        ),
        undefined,
      );
    },
  );

  assert.deepEqual(retry.calls, ['install .', 'build']);
  assert.match(notices.at(-1)!, /^Rebuilt Witch at /);
  assert.equal(await retryDue(install), undefined);
});

test('a stop during backup lookup keeps the pending refresh and the backup', async () => {
  const { install } = await installedFrom('lockfile 1\n');
  const previous = join(install, 'dist.isolated/previous');
  await write(join(previous, 'marker'), 'backup');
  const controller = new AbortController();
  const { signal } = controller;
  const { run } = pnpmCalls(install, () => undefined);

  await vi.mocked(lstat).withImplementation(
    (path, options) => {
      const lookup = files.lstat(path, options);

      if (path === previous) controller.abort(new Error('stopped'));

      return lookup;
    },
    () =>
      assert.rejects(
        refreshInstall(install, 'main', run, { signal }),
        (error) => error === signal.reason,
      ),
  );

  assert.equal(await retryDue(install), 'main');
  assert.equal(await readFile(join(previous, 'marker'), 'utf8'), 'backup');
});

test('a lockfile change installs on a clone in a copy and swaps it in once the install succeeds', async () => {
  const { install, other } = await installedFrom('lockfile 1\n');
  await write(join(other, 'pnpm-lock.yaml'), 'lockfile 3\n');
  await git(other, 'commit', '-am', 'lockfile');
  await git(other, 'push', 'origin', 'main');
  await write(join(install, 'dist.install/leftover'), 'killed\n');
  await write(join(install, 'dist.isolated/leftover'), 'killed\n');
  await mkdir(join(install, 'node_modules/.pnpm/pkg'), { recursive: true });
  await symlink('.pnpm/pkg', join(install, 'node_modules/link'));
  const modules = join(install, 'node_modules');

  const { calls, run } = pnpmCalls(install, async (step, cwd) => {
    if (step === 'build') return;

    if (cwd === install) {
      assert.equal(await readFile(join(modules, 'new'), 'utf8'), 'new\n');

      return;
    }

    const copy = join(cwd, 'node_modules');
    assert.equal(cwd, join(install, 'dist.isolated/source'));

    assert.equal(
      await readFile(join(cwd, 'pnpm-lock.yaml'), 'utf8'),
      'lockfile 3\n',
    );

    assert.equal(await readFile(join(copy, 'marker'), 'utf8'), 'old\n');
    assert.equal(await readlink(join(copy, 'link')), '.pnpm/pkg');

    for (const name of ['dist.install', 'dist.isolated'])
      await assert.rejects(stat(join(install, name, 'leftover')), {
        code: 'ENOENT',
      });

    await assert.rejects(stat(join(modules, 'new')), { code: 'ENOENT' });
    await write(join(copy, 'new'), 'new\n');
    await write(join(copy, '.pnpm/lock.yaml'), 'lockfile 3\n');
  });

  assert.match(
    await refreshInstall(install, 'main', run),
    /^Rebuilt Witch at /,
  );

  assert.deepEqual(calls, [
    'install dist.isolated/source',
    'install .',
    'build',
  ]);

  assert.equal(await readFile(join(modules, 'new'), 'utf8'), 'new\n');

  assert.equal(
    await readFile(join(modules, '.pnpm/lock.yaml'), 'utf8'),
    'lockfile 3\n',
  );

  await assert.rejects(stat(join(install, 'dist.isolated')), {
    code: 'ENOENT',
  });
});

for (const [name, record] of [
  ['equals the lockfile', 'lockfile 2\n'],
  ['is missing', null],
] as const)
  test(`a node_modules whose record ${name} installs in place`, async () => {
    const { install } = await installedFrom(record);
    const { calls, run } = pnpmCalls(install, () => undefined);

    assert.match(
      await refreshInstall(install, 'main', run),
      /^Rebuilt Witch at /,
    );

    assert.deepEqual(calls, ['install .', 'build']);
  });

test('a stop during the install in the copy stays a stop, and the retry installs again', async () => {
  const { install } = await installedFrom('lockfile 1\n');
  const controller = new AbortController();
  const reason = new Error('stopped');

  const stopping = pnpmCalls(install, () => {
    controller.abort(reason);

    throw new Error('Command failed: pnpm install --frozen-lockfile\n');
  });

  await assert.rejects(
    refreshInstall(install, 'main', stopping.run, {
      signal: controller.signal,
    }),
    (error) => error === reason,
  );

  assert.equal(await retryDue(install), 'main');

  assert.equal(
    await readFile(join(install, 'node_modules/marker'), 'utf8'),
    'old\n',
  );

  const retry = pnpmCalls(install, () => undefined);

  assert.match(
    await refreshInstall(install, 'main', retry.run),
    /^Rebuilt Witch at /,
  );

  assert.deepEqual(retry.calls, [
    'install dist.isolated/source',
    'install .',
    'build',
  ]);

  await assert.rejects(stat(join(install, 'dist.isolated')), {
    code: 'ENOENT',
  });
});
