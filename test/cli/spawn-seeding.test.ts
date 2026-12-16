import assert from 'node:assert/strict';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { Run } from '../../src/core/repository/repository.js';
import { spawnWorktrees } from '../../src/cli/spawn.js';
import { git } from '../fixtures/git.js';
import { checkout, recording } from '../fixtures/spawn.js';
import { exists } from '../fixtures/within.js';

const live = async () => false;

/** the main checkout's post-checkout hook, which git runs in each worktree it adds. */
async function hook(main: string, script: string) {
  const file = join(main, '.git', 'hooks', 'post-checkout');
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
}

/** an ignored file the upstream's rules ignore too, so a seeded worktree keeps its copy. */
async function ignoredEnv(main: string) {
  await writeFile(join(main, '.gitignore'), '.env.local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await writeFile(join(main, '.env.local'), 'local');
}

const isAdd = (args: string[]) => args[0] === 'worktree' && args[1] === 'add';

test('a file the post-checkout hook wrote survives the cleanup, which still removes a copy', async () => {
  const { main, slot } = await checkout();
  // ignored only by the launcher's uncommitted .gitignore
  await writeFile(join(main, '.gitignore'), 'secret\n');
  await writeFile(join(main, 'secret'), 'token');
  await hook(main, 'echo made > hook-made.txt');

  const [spawned] = (
    await spawnWorktrees(main, 1, { run: recording().run, live })
  ).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: secret",
  );

  assert.equal(await exists(join(slot(1), 'hook-made.txt')), true);
  assert.equal(await exists(join(slot(1), 'secret')), false);
});

test('a copy that lands behind a symlink the upstream tracks is removed under the path git lists', async () => {
  const { root, origin, main, slot } = await checkout();
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked.txt'), '');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await writeFile(join(main, '.gitignore'), '*.env\n');
  await writeFile(join(main, 'config', 'secret.env'), 'token');
  // the upstream turns config into a symlink to a directory it tracks
  const other = join(root, 'other');
  await git(root, 'clone', origin, other);
  await git(other, 'rm', '-rq', 'config');
  await mkdir(join(other, 'real'));
  await writeFile(join(other, 'real', 'tracked.txt'), '');
  await symlink('real', join(other, 'config'));
  await git(other, 'add', '.');
  await git(other, 'commit', '-m', 'link config');
  await git(other, 'push');

  const [spawned] = (
    await spawnWorktrees(main, 1, { run: recording().run, live })
  ).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: real/secret.env",
  );

  assert.equal(await git(slot(1), 'status', '--porcelain'), '');
});

test('a copy inside a repository the hook cloned is removed, and the repository stays', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'vendor/\n');
  await mkdir(join(main, 'vendor', 'lib'), { recursive: true });
  await writeFile(join(main, 'vendor', 'lib', 'secret.env'), 'token');

  // git exports its own repository to a hook
  await hook(
    main,
    'env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git init -q vendor/lib && echo own > vendor/lib/own.js',
  );

  const [spawned] = (
    await spawnWorktrees(main, 1, { run: recording().run, live })
  ).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: vendor/lib/secret.env",
  );

  assert.equal(await exists(join(slot(1), 'vendor', 'lib', 'own.js')), true);
  assert.equal(await exists(join(slot(1), 'vendor', 'lib', '.git')), true);
});

test("what a directory copy got through before failing is removed when the worktree doesn't ignore it", async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'tools/\n');
  await mkdir(join(main, 'tools'));
  await writeFile(join(main, 'tools', 'a.txt'), '');
  await writeFile(join(main, 'tools', 'locked'), '');
  await chmod(join(main, 'tools', 'locked'), 0o000);

  const [spawned] = (
    await spawnWorktrees(main, 1, { run: recording().run, live })
  ).slots;

  assert.match(
    spawned!.error!,
    /^copy failed: cp: .*Permission denied, removed copies the worktree doesn't ignore: tools\/a\.txt$/,
  );

  assert.equal(await exists(join(slot(1), 'tools', 'a.txt')), false);
});

test("a directory git can't read while checking the copies is reported, and nothing is copied where spawn can't look", async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'locked/\n');
  await mkdir(join(main, 'locked'));
  await writeFile(join(main, 'locked', 'secret.env'), 'token');
  await hook(main, 'mkdir locked && chmod 000 locked');
  const { run, tabs } = recording();

  try {
    const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;

    assert.match(
      spawned!.error!,
      /^EACCES: permission denied, lstat .*, copies the worktree doesn't ignore may remain: warning: could not open directory 'locked\/': Permission denied$/,
    );

    assert.deepEqual(tabs(), [[slot(1)]]);
  } finally {
    await chmod(join(slot(1), 'locked'), 0o755);
  }
});

test('a warning from a pass that removes a copy is still reported when the next pass is silent', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'secret\n');
  await writeFile(join(main, 'secret'), 'token');
  const { run: recorded } = recording();
  let scans = 0;

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    return options.cwd === slot(1) && args[0] === 'ls-files' && !scans++
      ? { ...result, stderr: "warning: could not open directory 'out/'\n" }
      : result;
  };

  const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: secret, copies the worktree doesn't ignore may remain: warning: could not open directory 'out/'",
  );
});

test('a worktree whose post-checkout hook failed is seeded by the spawn that added it', async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  await hook(main, 'echo "hook says no" >&2; exit 3');
  const { run, tabs } = recording();
  const [failed] = (await spawnWorktrees(main, 1, { run, live })).slots;
  assert.match(failed!.error!, /git worktree add .*hook says no$/);
  assert.equal(failed!.created, true);
  assert.equal(await exists(join(slot(1), '.env.local')), true);
  assert.deepEqual(tabs(), [[slot(1)]]);

  assert.deepEqual((await spawnWorktrees(main, 1, { run, live })).slots, [
    { path: slot(1), slot: true, created: false, opened: true },
  ]);
});

test('a worktree left by an add that timed out is not seeded or opened, since its hook may still run', async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  const { run: recorded, tabs } = recording();

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (isAdd(args))
      throw Object.assign(new Error('Timed out after 60000 ms'), {
        code: null,
        killed: true,
        signal: 'SIGKILL',
      });

    return result;
  };

  const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;
  assert.equal(spawned!.error, 'Timed out after 60000 ms');
  assert.equal(spawned!.slot, false);
  assert.equal(await exists(join(slot(1), '.env.local')), false);
  assert.deepEqual(tabs(), []);
});

test("a worktree another command adds at a slot's path after spawn's first listing is reused, not seeded", async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  const { run: recorded, tabs } = recording();
  let adds = 0;

  const run: Run = async (command, args, options) => {
    if (isAdd(args)) adds++;

    const result = await recorded(command, args, options);

    // spawn fetches after its first listing
    if (args[0] === 'fetch')
      await git(main, 'worktree', 'add', '--detach', slot(1));

    return result;
  };

  assert.deepEqual((await spawnWorktrees(main, 1, { run, live })).slots, [
    { path: slot(1), slot: true, created: false, opened: true },
  ]);

  assert.equal(adds, 0);
  assert.equal(await exists(join(slot(1), '.env.local')), false);
  assert.deepEqual(tabs(), [[slot(1)]]);
});

test('a worktree listing that fails before an add costs that slot alone', async () => {
  const { main, slot } = await checkout();
  const { run: recorded, tabs } = recording();
  let listings = 0;

  const run: Run = (command, args, options) =>
    args[0] === 'worktree' && args[1] === 'list' && ++listings === 2
      ? Promise.reject(new Error('fatal: cannot list'))
      : recorded(command, args, options);

  const [failed, created] = (await spawnWorktrees(main, 2, { run, live }))
    .slots;

  assert.deepEqual(failed, {
    path: slot(1),
    slot: false,
    created: false,
    opened: false,
    error: 'fatal: cannot list',
  });

  assert.equal(created!.created, true);
  assert.deepEqual(tabs(), [[slot(2)]]);
});
