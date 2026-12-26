import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';

const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../../', import.meta.url));
const installer = join(repository, 'scripts/install.ts');

const killedSwap = fileURLToPath(
  new URL('../fixtures/killed-swap.ts', import.meta.url),
);

/** a copy of the compiled CLI beside a node_modules the test can move, whose packages are links into the repository's. */
async function checkout() {
  const root = await scratch('witch-startup-restore-');
  const directory = join(root, 'checkout');
  const modules = join(directory, 'node_modules');

  await cp(dirname(await compiledCli()), join(directory, 'dist'), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
  });

  // a lockfile that differs from pnpm's record makes the install stale
  await writeFile(join(directory, 'pnpm-lock.yaml'), 'lockfile 2\n');
  await mkdir(join(modules, '.pnpm'), { recursive: true });
  await writeFile(join(modules, '.pnpm/lock.yaml'), 'lockfile 1\n');

  // a link to the repository's .pnpm would let the swap write through it
  for (const name of await readdir(join(repository, 'node_modules')))
    if (!name.startsWith('.'))
      await symlink(
        join(repository, 'node_modules', name),
        join(modules, name),
      );

  const launcher = join(root, 'bin', 'witch');

  await execute(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), installer, launcher],
    { cwd: directory },
  );

  const home = join(root, 'home');
  await mkdir(home);

  const start = () =>
    execute(launcher, ['--help'], {
      cwd: root,
      env: { ...process.env, HOME: home },
    });

  return { root, directory, modules, start };
}

test('a launcher starts after a swap is killed between its renames and puts node_modules back', async () => {
  const { root, directory, modules, start } = await checkout();
  const original = await lstat(modules, { bigint: true });
  const held = join(root, 'held');
  // nothing outside the checkout can supply the packages, so the next start has to
  await rename(modules, held);

  await assert.rejects(start(), (error: { stderr: string }) =>
    error.stderr.includes("Cannot find package 'zod'"),
  );

  await rename(held, modules);

  await assert.rejects(
    execute(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), killedSwap, directory],
      { cwd: root },
    ),
    (error: { signal: string }) => error.signal === 'SIGKILL',
  );

  await assert.rejects(lstat(modules), { code: 'ENOENT' });

  assert.ok(
    (await lstat(join(directory, 'dist.isolated/previous'))).isDirectory(),
  );

  assert.match((await start()).stdout, /^Usage: witch /);
  const restored = await lstat(modules, { bigint: true });
  assert.equal(restored.dev, original.dev);
  assert.equal(restored.ino, original.ino);
});
