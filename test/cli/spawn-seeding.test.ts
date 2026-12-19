import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { Run } from '../../src/core/repository/repository.js';
import { spawnWorktrees } from '../../src/cli/spawn.js';
import { git } from '../fixtures/git.js';
import { checkout, recording } from '../fixtures/spawn.js';
import { exists } from '../fixtures/within.js';

const live = async () => false;

/** the main checkout's post-checkout hook, which git runs in each worktree it adds, in a directory no global hooks path replaces. */
async function hook(main: string, script: string) {
  const hooks = join(main, '.git', 'fixture-hooks');
  await mkdir(hooks, { recursive: true });
  await git(main, 'config', 'core.hooksPath', hooks);
  const file = join(hooks, 'post-checkout');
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

test('a copy inside a repository the hook initialized is removed, and the repository stays', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'vendor/\n');
  await mkdir(join(main, 'vendor', 'lib'), { recursive: true });
  await writeFile(join(main, 'vendor', 'lib', 'secret.env'), 'token');
  await hook(main, 'git init -q vendor/lib && echo own > vendor/lib/own.js');

  const [spawned] = (
    await spawnWorktrees(main, 1, { run: recording().run, live })
  ).slots;

  assert.equal(
    spawned!.error,
    "removed copies the worktree doesn't ignore: vendor/lib/secret.env",
  );

  assert.equal(
    await exists(join(slot(1), 'vendor', 'lib', 'secret.env')),
    false,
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

test("nothing is copied where spawn can't look, and a directory of the hook's that git can't read is no error of the copies", async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  await writeFile(join(main, '.gitignore'), '.env.local\nlocked/\n');
  await mkdir(join(main, 'locked'));
  await writeFile(join(main, 'locked', 'secret.env'), 'token');
  await hook(main, 'mkdir locked && chmod 000 locked');

  try {
    const [spawned] = (
      await spawnWorktrees(main, 1, { run: recording().run, live })
    ).slots;

    assert.match(spawned!.error!, /^EACCES: permission denied, lstat [^,]*$/);
  } finally {
    await chmod(join(slot(1), 'locked'), 0o755);
  }
});

test("a directory of the hook's that git can't read, with every copy outside it, leaves the slot without an error", async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  await hook(main, 'mkdir locked && chmod 000 locked');

  try {
    assert.deepEqual(
      (await spawnWorktrees(main, 1, { run: recording().run, live })).slots,
      [{ path: slot(1), slot: true, created: true, opened: true }],
    );

    assert.equal(await exists(join(slot(1), '.env.local')), true);
  } finally {
    await chmod(join(slot(1), 'locked'), 0o755);
  }
});

test("a copy in a directory git can't read is reported as one that may remain", async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'a.bin'), 'secret');
  // writable and searchable, so the copy lands, but git can't list it
  await hook(main, 'mkdir out && chmod 300 out');
  const { run, tabs } = recording();

  try {
    const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;

    assert.equal(
      spawned!.error,
      "copies the worktree doesn't ignore may remain: warning: could not open directory 'out/': Permission denied",
    );

    assert.deepEqual(tabs(), [[slot(1)]]);
  } finally {
    await chmod(join(slot(1), 'out'), 0o755);
  }
});

test('a copy whose name the main checkout holds decomposed is removed under the name git lists', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'e\u0301.env'), 'token');
  // the directory exists in the worktree, so seed reads the names inside it from the main checkout's directory
  await hook(main, 'mkdir out && echo own > out/own.txt');

  const [spawned] = (
    await spawnWorktrees(main, 1, { run: recording().run, live })
  ).slots;

  assert.equal(
    spawned!.error!.normalize('NFC'),
    "removed copies the worktree doesn't ignore: out/\u00e9.env",
  );

  assert.deepEqual(await readdir(join(slot(1), 'out')), ['own.txt']);
});

test('a copy that cannot be removed is reported, and the others are still removed', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'held/\nsecret\n');
  await mkdir(join(main, 'held'));
  await writeFile(join(main, 'held', 'a.txt'), '');
  await chmod(join(main, 'held'), 0o555);
  await writeFile(join(main, 'secret'), 'token');

  try {
    const [spawned] = (
      await spawnWorktrees(main, 1, { run: recording().run, live })
    ).slots;

    assert.match(
      spawned!.error!,
      /^removed copies the worktree doesn't ignore: secret, copies the worktree doesn't ignore may remain: EACCES: permission denied, .*held\/a\.txt'$/,
    );

    assert.equal(await exists(join(slot(1), 'secret')), false);
  } finally {
    await chmod(join(main, 'held'), 0o755);
    await chmod(join(slot(1), 'held'), 0o755);
  }
});

test('a decomposed copy inside a repository the hook initialized is removed', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'vendor/\n');
  await mkdir(join(main, 'vendor', 'lib'), { recursive: true });
  await writeFile(join(main, 'vendor', 'lib', 'é.env'), 'token');
  await hook(main, 'git init -q vendor/lib && echo own > vendor/lib/own.js');
  await spawnWorktrees(main, 1, { run: recording().run, live });

  assert.deepEqual((await readdir(join(slot(1), 'vendor', 'lib'))).sort(), [
    '.git',
    'own.js',
  ]);
});

test('a warning from a pass that removes a copy is still reported when the next pass is silent', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\nsecret\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'a.bin'), 'secret');
  await writeFile(join(main, 'secret'), 'token');
  await hook(main, 'mkdir out && chmod 300 out');
  const { run: recorded } = recording();
  let scans = 0;

  // as when the removed copy was a .gitignore, and an upstream rule covers the directory again
  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    return options.cwd === slot(1) && args[0] === 'ls-files' && scans++
      ? { ...result, stderr: '' }
      : result;
  };

  try {
    const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;

    assert.equal(
      spawned!.error,
      "removed copies the worktree doesn't ignore: secret, copies the worktree doesn't ignore may remain: warning: could not open directory 'out/': Permission denied",
    );

    assert.equal(scans, 2);
  } finally {
    await chmod(join(slot(1), 'out'), 0o755);
  }
});

test('a path in a copy that git lists and no file answers to is reported, and the cleanup ends', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'a.bin'), 'secret');
  const { run: recorded } = recording();

  // as for a name git's output can't carry, which addresses no file
  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    return options.cwd === slot(1) && args[0] === 'ls-files'
      ? { ...result, stdout: 'out/ghost\0' }
      : result;
  };

  const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;

  assert.equal(
    spawned!.error,
    "copies the worktree doesn't ignore may remain: git lists out/ghost, which names no file",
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

test('a worktree whose failing hook moved HEAD off the upstream commit is not seeded or opened', async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  const earlier = await git(main, 'rev-parse', 'HEAD~1');

  // without hooks, or the checkout would run this one again
  await hook(
    main,
    'git -c core.hooksPath=/dev/null checkout -q --detach HEAD~1; exit 3',
  );

  const { run, tabs } = recording();
  const [spawned] = (await spawnWorktrees(main, 1, { run, live })).slots;
  assert.match(spawned!.error!, /git worktree add /);
  assert.equal(await git(slot(1), 'rev-parse', 'HEAD'), earlier);
  assert.equal(spawned!.slot, false);
  assert.equal(await exists(join(slot(1), '.env.local')), false);
  assert.deepEqual(tabs(), []);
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

test("a worktree another command adds at a slot's path after spawn's first listing is left alone, since it may not be ready", async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  const { run: recorded, installs, tabs } = recording();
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
    {
      path: slot(1),
      slot: false,
      created: false,
      opened: false,
      error:
        'another command added a worktree here; spawn again once it is ready',
    },
  ]);

  assert.equal(adds, 0);
  assert.equal(await exists(join(slot(1), '.env.local')), false);
  assert.deepEqual(installs(), []);
  assert.deepEqual(tabs(), []);
});

test('a copy whose name unicode normalization would respell is still removed', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  // the angstrom sign, which NFC turns into another letter and macOS git lists unchanged
  await writeFile(join(main, 'out', 'Å.env'), 'token');
  await hook(main, 'mkdir out && echo own > out/own.txt');
  await spawnWorktrees(main, 1, { run: recording().run, live });
  assert.deepEqual(await readdir(join(slot(1), 'out')), ['own.txt']);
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

test('an upstream commit that cannot be resolved costs only the slots that need a new worktree', async () => {
  const { main, slot } = await checkout();
  const { run: recorded, tabs } = recording();
  await spawnWorktrees(main, 1, { run: recorded, live: async () => true });

  const run: Run = (command, args, options) =>
    args[0] === 'rev-parse' && args[1]?.endsWith('^{commit}')
      ? Promise.reject(
          Object.assign(new Error('fatal: bad revision'), { code: 128 }),
        )
      : recorded(command, args, options);

  const [reused, failed] = (await spawnWorktrees(main, 2, { run, live })).slots;

  assert.deepEqual(reused, {
    path: slot(1),
    slot: true,
    created: false,
    opened: true,
  });

  assert.deepEqual(failed, {
    path: slot(2),
    slot: false,
    created: false,
    opened: false,
    error: 'fatal: bad revision',
  });

  assert.deepEqual(tabs(), [[slot(1)]]);
});

test("a warning about the hook's directory is no error when the only directory hiding a copy is one the worktree ignores", async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'a.bin'), 'cache');
  await hook(main, 'mkdir out locked && chmod 300 out && chmod 000 locked');

  try {
    assert.deepEqual(
      (await spawnWorktrees(main, 1, { run: recording().run, live })).slots,
      [{ path: slot(1), slot: true, created: true, opened: true }],
    );

    await chmod(join(slot(1), 'out'), 0o755);
    assert.deepEqual(await readdir(join(slot(1), 'out')), ['a.bin']);
  } finally {
    await chmod(join(slot(1), 'out'), 0o755);
    await chmod(join(slot(1), 'locked'), 0o755);
  }
});
