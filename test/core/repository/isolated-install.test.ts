import assert from 'node:assert/strict';
import { mkdir, readFile, readlink, rm, stat, symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'vitest';
import { runCommand } from '../../../src/core/repository/command.js';
import {
  refreshInstall,
  retryDue,
} from '../../../src/core/repository/install-refresh.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { git } from '../../fixtures/git.js';
import { merged, refreshStep, write } from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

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

  await assert.rejects(stat(join(install, 'dist.install')), { code: 'ENOENT' });
};

test('an install that fails in the copy leaves node_modules alone and names standalone pnpm', async () => {
  const { install } = await installedFrom('lockfile 1\n');

  const { calls, run } = pnpmCalls(install, () => {
    throw failedInstall(
      '.../node_modules/fs-ext install: sh: node-gyp: command not found\n ELIFECYCLE  Command failed.\n',
    );
  });

  await assert.rejects(refreshInstall(install, 'main', run), (error: Error) => {
    assert.match(
      error.message,
      new RegExp(
        `^Witch's checkout at ${install} wasn't rebuilt: the install of its dependencies failed in a copy, so node_modules is unchanged\\. The pnpm on PATH can't run node-gyp`,
      ),
    );

    assert.match(error.message, /Put Corepack's pnpm ahead of it on PATH/);

    assert.match(
      error.message,
      /Command failed: pnpm install --frozen-lockfile/,
    );

    assert.match(error.message, / ELIFECYCLE {2}Command failed\./);

    return true;
  });

  assert.deepEqual(calls, ['install dist.install/source']);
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

test('a swap that fails after the old tree moved aside puts it back', async () => {
  const { install } = await installedFrom('lockfile 1\n');

  const { run } = pnpmCalls(install, (step, cwd) =>
    step === 'install'
      ? rm(join(cwd, 'node_modules'), { recursive: true })
      : undefined,
  );

  await assert.rejects(
    refreshInstall(install, 'main', run),
    /wasn't rebuilt: ENOENT.*rename/,
  );

  await kept(install);
});

test('a lockfile change installs on a clone in a copy and swaps it in once the install succeeds', async () => {
  const { install, other } = await installedFrom('lockfile 1\n');
  await write(join(other, 'pnpm-lock.yaml'), 'lockfile 3\n');
  await git(other, 'commit', '-am', 'lockfile');
  await git(other, 'push', 'origin', 'main');
  await write(join(install, 'dist.install/leftover'), 'killed\n');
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
    assert.equal(cwd, join(install, 'dist.install/source'));

    assert.equal(
      await readFile(join(cwd, 'pnpm-lock.yaml'), 'utf8'),
      'lockfile 3\n',
    );

    assert.equal(await readFile(join(copy, 'marker'), 'utf8'), 'old\n');
    assert.equal(await readlink(join(copy, 'link')), '.pnpm/pkg');

    await assert.rejects(stat(join(install, 'dist.install/leftover')), {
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
    'install dist.install/source',
    'install .',
    'build',
  ]);

  assert.equal(await readFile(join(modules, 'new'), 'utf8'), 'new\n');

  assert.equal(
    await readFile(join(modules, '.pnpm/lock.yaml'), 'utf8'),
    'lockfile 3\n',
  );

  await assert.rejects(stat(join(install, 'dist.install')), { code: 'ENOENT' });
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
    'install dist.install/source',
    'install .',
    'build',
  ]);

  await assert.rejects(stat(join(install, 'dist.install')), { code: 'ENOENT' });
});
