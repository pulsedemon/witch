import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, renameSync, symlinkSync } from 'node:fs';
import {
  chmod,
  link,
  lutimes,
  stat,
  utimes,
  readFile,
  mkdir,
  open,
  readdir,
  readlink,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import type { Run } from '../../src/core/repository/repository.js';
import { spawnWorktrees } from '../../src/cli/spawn.js';
import { git } from '../fixtures/git.js';
import { checkout, hook, rawName, recording } from '../fixtures/spawn.js';
import { exists } from '../fixtures/within.js';

const live = async () => false;

/** an ignored file the upstream's rules ignore too, so a seeded worktree keeps its copy. */
async function ignoredEnv(main: string) {
  await writeFile(join(main, '.gitignore'), '.env.local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await writeFile(join(main, '.env.local'), 'local');
}

async function stageSubmodule(repo: string, path: string) {
  const head = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'update-index', '--add', '--cacheinfo', '160000', head, path);
}

const isAdd = (args: string[]) => args[0] === 'worktree' && args[1] === 'add';

async function missingParent() {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'cache/vendor/\n');
  await git(main, 'add', '.gitignore');
  await stageSubmodule(main, 'cache/vendor/sdk');
  await git(main, 'commit', '-m', 'submodule');
  await git(main, 'push');
  await git(main, 'rm', '--cached', 'cache/vendor/sdk');
  const source = join(main, 'cache', 'vendor');
  await mkdir(source, { recursive: true });
  // the tracked sibling makes Git list cache/vendor/ on its own.
  await writeFile(join(main, 'cache', 'tracked'), '');
  await git(main, 'add', 'cache/tracked');
  await hook(main, 'rmdir cache/vendor/sdk cache/vendor cache');

  return { main, slot, source };
}

test('a missing submodule keeps aliases on its volume out of the copy', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), '*.md\n');
  await git(main, 'add', '.gitignore');
  await stageSubmodule(main, 'license.md');
  await git(main, 'commit', '-m', 'submodule');
  await git(main, 'push');
  await git(main, 'rm', '--cached', 'license.md');
  await writeFile(join(main, 'licenſe.md'), 'keep only when distinct');
  const alias = await exists(join(main, 'license.md'));
  await hook(main, 'rmdir license.md');

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.equal(await exists(join(slot(1), 'licenſe.md')), !alias);
  assert.equal(await exists(join(slot(1), 'license.md')), false);

  assert.deepEqual(
    (await readdir(slot(1))).filter((name) => name.startsWith('.witch-names-')),
    [],
  );
});

test('existing children behind an outside link need no copy and keep the prompt', async () => {
  const { root, main, slot } = await checkout();
  await mkdir(join(root, 'outside', 'cache'), { recursive: true });
  await writeFile(join(root, 'outside', 'cache', 'held'), 'original');
  await mkdir(join(main, 'config', 'cache'), { recursive: true });
  await writeFile(join(main, 'config', 'tracked'), '');
  await writeFile(join(main, 'config', 'cache', 'held'), 'copy');
  await writeFile(join(main, '.gitignore'), 'config/cache/\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await hook(main, 'mv config saved && ln -s ../outside config');
  const { run, osascriptArgs } = recording();

  const { slots } = await spawnWorktrees(main, 1, {
    run,
    live,
    prompt: 'start',
  });

  assert.equal(slots[0]!.error, undefined);
  assert.match(osascriptArgs()[0]![2]!, /WITCH_SPAWNED=/);

  assert.equal(
    await readFile(join(slot(1), 'config', 'cache', 'held'), 'utf8'),
    'original',
  );
});

test('a directory above a submodule whose parents the hook removed is reported, not copied', async () => {
  const { main, slot, source } = await missingParent();
  await mkdir(join(source, 'sdk'));
  await writeFile(join(source, 'sdk', 'private'), '');
  await writeFile(join(source, 'keep'), '');

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.match(
    slots[0]!.error!,
    /cache\/vendor\/ holds a submodule the worktree adds, so it wasn't copied/,
  );

  assert.equal(await exists(join(slot(1), 'cache')), false);
});

test('an upstream submodule stays empty through both its own path and a tracked alias', async () => {
  const { root, main, origin, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'cache/\n*.local\n');
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked'), '');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await mkdir(join(main, 'cache', 'sdk'), { recursive: true });
  await writeFile(join(main, 'cache', 'sdk', 'direct'), '');
  await writeFile(join(main, 'cache', 'sibling'), '');
  await writeFile(join(main, 'config', 'alias.local'), '');
  const other = join(root, 'other');
  await git(root, 'clone', origin, other);
  await git(other, 'rm', '-rq', 'config');
  await symlink('cache/sdk', join(other, 'config'));
  await git(other, 'add', 'config');
  await stageSubmodule(other, 'cache/sdk');
  await git(other, 'commit', '-m', 'submodule');
  await git(other, 'push');

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.deepEqual(await readdir(join(slot(1), 'cache', 'sdk')), []);
  assert.equal(await exists(join(slot(1), 'cache', 'sibling')), true);
});

test('a non-UTF-8 submodule name leaves a literal replacement character distinct', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), '*.local\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  await writeFile(join(main, '\ufffd.local'), 'keep');

  // stage the raw byte without asking the filesystem to create an invalid UTF-8 name.
  await hook(
    main,
    String.raw`printf '160000 %s\t\377.local\n' "$(git rev-parse HEAD)" | git update-index --index-info`,
  );

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.equal(await exists(join(slot(1), '\ufffd.local')), true);
});

test.skipIf(process.platform === 'darwin')(
  "an ignored name that isn't UTF-8 is reported instead of copying the literal replacement character's file",
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), '*.local\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignores');
    await git(main, 'push');
    await writeFile(join(main, '\ufffd.local'), 'literal');
    await writeFile(rawName(main, '.local'), 'byte');

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(
      slots[0]!.error,
      "\\xff.local isn't UTF-8, so spawn can't copy it",
    );

    assert.equal(
      await readFile(join(slot(1), '\ufffd.local'), 'utf8'),
      'literal',
    );

    assert.deepEqual(
      (await readdir(slot(1), { encoding: 'buffer' })).filter((name) =>
        name.includes('.local'),
      ),
      [Buffer.from('\ufffd.local')],
    );
  },
);

test.skipIf(process.platform === 'darwin')(
  "a child that isn't UTF-8 in a directory the slot already has is reported beside a literal replacement character",
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'cache/\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignores');
    await git(main, 'push');
    await mkdir(join(main, 'cache'));
    await writeFile(join(main, 'cache', '\ufffd'), 'literal');
    await writeFile(rawName(join(main, 'cache')), 'byte');
    await hook(main, 'mkdir cache');

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(
      slots[0]!.error,
      "cache/\\xff isn't UTF-8, so spawn can't copy it",
    );

    assert.deepEqual(
      await readdir(join(slot(1), 'cache'), { encoding: 'buffer' }),
      [Buffer.from('\ufffd')],
    );

    assert.equal(
      await readFile(join(slot(1), 'cache', '\ufffd'), 'utf8'),
      'literal',
    );
  },
);

test('an excluded source behind a link outside the slot causes no copy error', async () => {
  const { root, main, slot } = await checkout();
  await mkdir(join(root, 'outside'));
  await mkdir(join(main, 'config', '.godot'), { recursive: true });
  await writeFile(join(main, '.gitignore'), '.godot/\n');
  await writeFile(join(main, 'config', 'tracked'), '');
  await writeFile(join(main, 'config', '.godot', 'ignored'), '');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await hook(main, 'mv config original && ln -s ../outside config');

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.deepEqual(await readdir(join(slot(1), 'config')), []);
});

test('pruning removes a leaf link and keeps the plans outside the slot it points to', async () => {
  const { root, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'docs/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore docs');
  await git(main, 'push');
  const outside = join(root, 'outside');
  await mkdir(join(outside, 'plans'), { recursive: true });
  const marker = join(outside, 'plans', 'keep');
  await writeFile(marker, 'original');
  const docs = join(main, 'docs');
  await mkdir(join(docs, 'plans'), { recursive: true });
  await writeFile(join(docs, 'plans', 'omit'), '');
  await symlink(outside, join(docs, 'superpowers'));
  await symlink(outside, join(docs, '.godot'));

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.equal(await readFile(marker, 'utf8'), 'original');
  const copy = join(slot(1), 'docs');
  assert.deepEqual(await readdir(copy), ['superpowers']);
  assert.equal(await readlink(join(copy, 'superpowers')), outside);
});

test('pruning follows a copied link that stays inside the copy to its plan directory', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'docs/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore docs');
  await git(main, 'push');
  const docs = join(main, 'docs');
  await mkdir(join(docs, 'shared', 'plans'), { recursive: true });
  await writeFile(join(docs, 'shared', 'plans', 'omit'), '');
  await writeFile(join(docs, 'shared', 'keep'), '');
  await symlink('shared', join(docs, 'superpowers'));

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.deepEqual(await readdir(join(slot(1), 'docs', 'shared')), ['keep']);
  assert.equal(await readlink(join(slot(1), 'docs', 'superpowers')), 'shared');
});

for (const [scenario, hookDirectory, name, link] of [
  ['a whole cache', '', 'plans', false],
  ['a separately copied plan directory', 'cache', 'plans', false],
  ['a hook-owned plan directory', 'cache/plans', 'plans', false],
  ['a directory named Plans', 'cache', 'Plans', false],
  ['a symlink named Plans', 'cache', 'Plans', true],
] as const)
  test(`pruning a link into an earlier copy with ${scenario}`, async () => {
    const { root, main, slot } = await checkout();
    const shared = hookDirectory === 'cache/plans';

    if (shared)
      await hook(main, 'mkdir -p cache/plans && echo hook > cache/plans/keep');
    else if (hookDirectory) await hook(main, 'mkdir cache');

    await writeFile(join(main, '.gitignore'), 'cache/\ndocs/\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore cache and docs');
    await git(main, 'push');
    const cache = join(main, 'cache');
    await mkdir(cache);
    await writeFile(join(cache, 'keep'), '');
    const plans = join(cache, name);
    const outside = join(root, 'outside');

    if (link) {
      await writeFile(outside, 'original');
      await symlink(outside, plans);
    } else {
      await mkdir(plans);
      await writeFile(join(plans, 'omit'), '');
    }

    const reserved = await exists(join(cache, 'plans'));
    await mkdir(join(main, 'docs'));
    await symlink('../cache', join(main, 'docs', 'superpowers'));

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(slots[0]!.error, undefined);
    const copy = join(slot(1), 'cache');

    if (shared) {
      assert.deepEqual(await readdir(join(copy, 'plans')), ['keep']);

      assert.equal(
        await readFile(join(copy, 'plans', 'keep'), 'utf8'),
        'hook\n',
      );
    } else
      assert.deepEqual(
        (await readdir(copy)).sort(),
        reserved ? ['keep'] : ['Plans', 'keep'],
      );

    if (link) assert.equal(await readFile(outside, 'utf8'), 'original');
  });

for (const linked of [false, true])
  test(`pruning an individual plan ${linked ? "keeps the hook's link and files" : 'removes the empty directories spawn made'}`, async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'docs/\n*.local\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore local plans');
    await git(main, 'push');
    const nested = join(main, 'cache', 'plans', 'sub');
    await mkdir(nested, { recursive: true });
    // a tracked sibling only in main makes git list the ignored file individually
    await writeFile(join(nested, 'tracked'), '');
    await git(main, 'add', 'cache/plans/sub/tracked');
    await writeFile(join(nested, 'task.local'), 'plan');
    await mkdir(join(main, 'docs'));
    await symlink('../cache', join(main, 'docs', 'superpowers'));

    if (linked)
      await hook(
        main,
        'mkdir cache actual && echo hook > actual/keep && ln -s ../actual cache/plans',
      );

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(slots[0]!.error, undefined);
    const cache = join(slot(1), 'cache');

    assert.equal(
      await readlink(join(slot(1), 'docs', 'superpowers')),
      '../cache',
    );

    if (linked) {
      assert.equal(await readlink(join(cache, 'plans')), '../actual');
      assert.deepEqual(await readdir(join(slot(1), 'actual')), ['keep']);

      assert.equal(
        await readFile(join(slot(1), 'actual', 'keep'), 'utf8'),
        'hook\n',
      );
    } else assert.deepEqual(await readdir(cache), []);
  });

test('a directory copy omits a worktree whose .git link resolves to a file and keeps a clone', async () => {
  const { root, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'tools/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  const tools = join(main, 'tools');
  await mkdir(join(tools, 'linked'), { recursive: true });
  await writeFile(join(root, 'gitfile'), `gitdir: ${join(main, '.git')}\n`);
  await symlink(join(root, 'gitfile'), join(tools, 'linked', '.git'));
  await git(tools, 'init', 'clone');

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);
  assert.deepEqual(await readdir(join(slot(1), 'tools')), ['clone']);

  assert.equal(
    await exists(join(slot(1), 'tools', 'clone', '.git', 'HEAD')),
    true,
  );
});

test('a worktree moved after find reports its .git file still leaves no copy', async () => {
  const { root, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'tools/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignores');
  await git(main, 'push');
  const tools = join(main, 'tools');
  const gitfile = `gitdir: ${join(main, '.git')}\n`;
  await mkdir(join(tools, 'nested'), { recursive: true });
  await writeFile(join(tools, 'nested', '.git'), gitfile);
  await mkdir(join(tools, 'upper'));
  await writeFile(join(tools, 'upper', '.GIT'), gitfile);
  const upperIsGit = await exists(join(tools, 'upper', '.git'));
  await writeFile(join(tools, 'keep'), '');
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (command === 'find') await rename(tools, join(root, 'moved'));

    return result;
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.equal(slots[0]!.error, undefined);
  assert.equal(await exists(join(root, 'moved', 'nested', '.git')), true);

  assert.deepEqual(
    (await readdir(join(slot(1), 'tools'))).sort(),
    upperIsGit ? ['keep'] : ['keep', 'upper'],
  );
});

test('a read-only slot and parent still allow a name probe in a writable child beside a submodule', async () => {
  const { root, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), '*.local\n');
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked'), '');
  await git(main, 'add', '.');
  await stageSubmodule(main, 'vendor/sdk');
  await git(main, 'commit', '-m', 'submodule');
  await git(main, 'push');
  await writeFile(join(main, 'config', '.env.local'), 'local');
  await hook(main, 'chmod a-w . ..');

  onTestFinished(async () => {
    await chmod(root, 0o700);
    await chmod(slot(1), 0o755);
  });

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(slots[0]!.error, undefined);

  assert.equal(
    await readFile(join(slot(1), 'config', '.env.local'), 'utf8'),
    'local',
  );
});

test('a corrupt slot index stops seeding before the first copy', async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  await hook(main, 'echo broken > "$(git rev-parse --git-path index)"');
  const { run } = recording();
  const copies: string[][] = [];

  const { slots } = await spawnWorktrees(main, 1, {
    run(command, args, options) {
      if (command === 'cp') copies.push(args);

      return run(command, args, options);
    },
    live,
  });

  assert.match(slots[0]!.error!, /ls-files --stage/);
  assert.deepEqual(copies, []);
  assert.equal(await exists(join(slot(1), '.env.local')), false);
});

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

test.skipIf(process.platform !== 'darwin')(
  'spawn copies directory attributes only onto directories it creates',
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'out/\nheld/\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore both directories');
    await git(main, 'push');
    const name = 'com.witch.test';

    const set = (path: string, value: string) =>
      execFileSync('/usr/bin/xattr', ['-wx', name, value, path]);

    const read = (path: string) =>
      execFileSync('/usr/bin/xattr', ['-px', name, path], { encoding: 'utf8' })
        .replace(/\s/g, '')
        .toLowerCase();

    await mkdir(join(main, 'out', 'nested'), { recursive: true });
    await mkdir(join(main, 'held'));
    set(join(main, 'out'), '123400');
    set(join(main, 'out', 'nested'), 'ff00ab');
    set(join(main, 'held'), '1111');
    const held = join(slot(1), 'held');
    const { run: recorded } = recording();

    const run: Run = async (command, args, options) => {
      const result = await recorded(command, args, options);

      if (command === 'cp' && args.at(-2) === join(main, 'held')) {
        await mkdir(held);
        set(held, '2222');
      }

      return result;
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.equal(slots[0]!.error, undefined);
    assert.equal(read(join(slot(1), 'out')), '123400');
    assert.equal(read(join(slot(1), 'out', 'nested')), 'ff00ab');
    assert.equal(read(held), '2222');
  },
);

test('prune and git cleanup leave concurrent writes under a bulk copy', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/.godot/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore engine cache');
  await git(main, 'push');
  await writeFile(join(main, '.gitignore'), 'out/\n');
  const source = join(main, 'out');
  await mkdir(join(source, '.godot'), { recursive: true });

  for (const name of [
    '.godot/a',
    '.godot/cache',
    '.godot/z',
    'copy',
    'edit',
    'replace',
    'linked',
  ])
    await writeFile(join(source, name), 'original');

  const out = join(slot(1), 'out');
  const { run: recorded } = recording();
  let written = false;
  let staged: string | undefined;

  const run: Run = async (command, args, options) => {
    if (command === 'find') {
      await writeFile(join(out, '.godot', 'new'), 'engine');
      await writeFile(join(out, '.godot', 'cache'), 'changed');
    }

    if (options.cwd === slot(1) && args.includes('ls-files') && !written) {
      written = true;
      await writeFile(join(out, 'new'), 'added');
      await writeFile(join(out, 'replacement'), 'other');
      await rename(join(out, 'replacement'), join(out, 'replace'));
      await link(join(out, 'linked'), join(out, 'alias'));
      await writeFile(join(out, 'edit'), 'updated content');
    }

    const result = await recorded(command, args, options);

    if (command === 'cp') {
      await git(slot(1), 'add', '-A');
      staged = await git(slot(1), 'diff', '--cached', '--name-only');
    }

    return result;
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.equal(staged, '');

  assert.match(
    slots[0]!.error!,
    /removed copies the worktree doesn't ignore: out\/copy,/,
  );

  assert.match(slots[0]!.error!, /changed during seeding: .*out\/edit/);
  assert.equal(await exists(join(out, 'copy')), false);

  assert.deepEqual((await readdir(join(out, '.godot'))).sort(), [
    'cache',
    'new',
  ]);

  for (const [name, value] of Object.entries({
    '.godot/new': 'engine',
    '.godot/cache': 'changed',
    new: 'added',
    replace: 'other',
    edit: 'updated content',
    alias: 'original',
    linked: 'original',
  }))
    assert.equal(await readFile(join(out, name), 'utf8'), value);
});

test('a changed plan link stays without pruning its target', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'docs/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore docs');
  await git(main, 'push');
  await mkdir(join(main, 'docs'));
  await writeFile(join(main, 'docs', 'keep'), 'original');
  await symlink('keep', join(main, 'docs', 'plans'));
  const { run: recorded } = recording();
  const docs = join(slot(1), 'docs');

  const run: Run = async (command, args, options) => {
    if (command === 'find')
      await lutimes(join(docs, 'plans'), 2000000000, 2000000000);

    return recorded(command, args, options);
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.match(slots[0]!.error!, /changed during seeding: .*docs\/plans/);
  assert.equal(await readlink(join(docs, 'plans')), 'keep');
  assert.equal(await readFile(join(docs, 'keep'), 'utf8'), 'original');
});

test('cleanup reports the removed children of a retained repository and warns about a moved copy', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  const source = join(main, 'out');
  await mkdir(join(source, 'lib'), { recursive: true });
  await git(join(source, 'lib'), 'init', '-q');
  await writeFile(join(source, 'lib', 'copy'), 'copied');
  await mkdir(join(source, 'old'));
  await writeFile(join(source, 'old', 'file'), 'moved');
  const out = join(slot(1), 'out');
  const { run: recorded } = recording();
  let moved = false;

  const run: Run = async (command, args, options) => {
    if (options.cwd === slot(1) && args.includes('ls-files') && !moved) {
      moved = true;
      await writeFile(join(out, 'lib', 'new'), 'writer');
      await rename(join(out, 'old'), join(out, 'moved'));
      await mkdir(join(out, 'old'));
    }

    return recorded(command, args, options);
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  const error = slots[0]!.error!;

  assert.match(
    error,
    /removed copies the worktree doesn't ignore: .*out\/lib\/copy/,
  );

  assert.match(error, /out\/lib\/\.git\//);

  assert.match(
    error,
    /copies the worktree doesn't ignore may remain: copy moved during seeding: .*out\/moved\/file/,
  );

  assert.deepEqual(await readdir(join(out, 'lib')), ['new']);
  assert.equal(await readFile(join(out, 'moved', 'file'), 'utf8'), 'moved');
});

test('cleanup preserves a same-size edit with the original modification time', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'local\n');
  await writeFile(join(main, 'local'), 'first');
  const file = join(slot(1), 'local');
  const { run: recorded } = recording();
  let edited = false;

  const run: Run = async (command, args, options) => {
    if (command === 'cp') {
      const result = await recorded(command, args, options);
      await utimes(args.at(-1)!, 1000000000, 1000000000);

      return result;
    }

    if (options.cwd === slot(1) && args.includes('ls-files') && !edited) {
      edited = true;
      const before = await stat(file, { bigint: true });
      const probe = join(main, 'probe');

      // coarse filesystem clocks can assign the same ctime to both writes
      for (let attempts = 0; ; attempts++) {
        assert.ok(attempts < 1000, 'filesystem ctime did not advance');
        await writeFile(probe, '');

        if ((await stat(probe, { bigint: true })).ctimeNs > before.ctimeNs)
          break;
      }

      await writeFile(file, 'later');
      await utimes(file, 1000000000, 1000000000);
    }

    return recorded(command, args, options);
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.match(slots[0]!.error!, /changed during seeding: .*local/);
  assert.equal(await readFile(file, 'utf8'), 'later');
});

test('cleanup detects a parent redirected before validation', async () => {
  const { root, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'file'), 'keep');
  const outside = join(root, 'moved');
  const out = join(slot(1), 'out');
  const { run: recorded } = recording();
  let moved = false;

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (options.cwd === slot(1) && args.includes('ls-files') && !moved) {
      moved = true;
      await rename(out, outside);
      await symlink(outside, out);
    }

    return result;
  };

  await spawnWorktrees(main, 1, { run, live });
  assert.equal(await readFile(join(outside, 'file'), 'utf8'), 'keep');
});

test('cleanup removes through the validated parent when the parent is swapped after validation', async () => {
  const { root, main, slot } = await checkout();
  // ignored only by the launcher's uncommitted .gitignore, so cleanup removes the copy
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'file'), 'copy');
  const victim = join(root, 'victim');
  await mkdir(victim);
  await writeFile(join(victim, 'file'), 'keep');
  const out = join(slot(1), 'out');

  const fsExt = createRequire(import.meta.url)('fs-ext') as {
    unlinkatSync(directory: number, name: Buffer, isDirectory: boolean): void;
  };

  const unlinkat = fsExt.unlinkatSync;
  let swapped = false;

  const spy = vi
    .spyOn(fsExt, 'unlinkatSync')
    .mockImplementation((directory, name, isDirectory) => {
      if (!swapped) {
        swapped = true;
        renameSync(out, join(root, 'moved'));
        symlinkSync(victim, out);
      }

      unlinkat(directory, name, isDirectory);
    });

  onTestFinished(() => spy.mockRestore());
  await spawnWorktrees(main, 1, { run: recording().run, live });
  assert.ok(swapped);
  assert.equal(await readFile(join(victim, 'file'), 'utf8'), 'keep');
  assert.equal(await exists(join(root, 'moved', 'file')), false);
});

test.skipIf(process.platform !== 'darwin')(
  "a copy takes its destination's inherited ACL and a copied link keeps its attributes",
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'out/\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore out');
    await git(main, 'push');

    await hook(
      main,
      'mkdir out && chmod +a "everyone allow read,file_inherit" out',
    );

    await mkdir(join(main, 'out'));
    await writeFile(join(main, 'out', 'file'), 'copy');
    await symlink('file', join(main, 'out', 'link'));

    execFileSync('/usr/bin/xattr', [
      '-sw',
      'com.witch.test',
      'kept',
      join(main, 'out', 'link'),
    ]);

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(slots[0]!.error, undefined);
    const out = join(slot(1), 'out');

    assert.match(
      execFileSync('/bin/ls', ['-le', join(out, 'file')], { encoding: 'utf8' }),
      /everyone inherited allow read/,
    );

    assert.equal(
      execFileSync(
        '/usr/bin/xattr',
        ['-sp', 'com.witch.test', join(out, 'link')],
        { encoding: 'utf8' },
      ),
      'kept\n',
    );
  },
);

test('a copy under a parent that only allows write and search is still removed', async () => {
  const { main, slot } = await checkout();
  // ignored only by the launcher's uncommitted .gitignore, so cleanup removes the copy
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'file'), 'copy');
  const out = join(slot(1), 'out');
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (options.cwd === slot(1) && args.includes('ls-files'))
      await chmod(out, 0o300);

    return result;
  };

  onTestFinished(() => chmod(out, 0o700).catch(() => {}));
  await spawnWorktrees(main, 1, { run, live });
  await chmod(out, 0o700);
  assert.equal(await exists(join(out, 'file')), false);
});

test('a failed cp is still reported when publishing what it copied fails too', async () => {
  const { main, slot } = await checkout();
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked'), 'tracked');
  await writeFile(join(main, '.gitignore'), 'config/local\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await writeFile(join(main, 'config', 'local'), 'local');
  const config = join(slot(1), 'config');
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (command === 'cp') {
      await rename(config, `${config}-moved`);
      await mkdir(config);

      throw Object.assign(new Error('Command failed: cp'), {
        stdout: '',
        stderr: 'cp: partial read',
      });
    }

    return result;
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.match(slots[0]!.error!, /cp: partial read/);
  assert.match(slots[0]!.error!, /directory changed during copy: .*config/);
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

    return options.cwd === slot(1) && args.includes('ls-files') && scans++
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

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    return options.cwd === slot(1) && args.includes('ls-files')
      ? { ...result, stdout: 'out/ghost\n' }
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

test('a hook can make the worktree registration read-only without preventing seeding', async () => {
  const { main, slot } = await checkout();
  await ignoredEnv(main);
  await hook(main, 'chmod 500 "$(git rev-parse --absolute-git-dir)"');

  try {
    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(slots[0]!.error, undefined);
    assert.equal(await readFile(join(slot(1), '.env.local'), 'utf8'), 'local');
  } finally {
    await chmod(
      (await git(slot(1), 'rev-parse', '--absolute-git-dir')).trimEnd(),
      0o700,
    );
  }
});

test.skipIf(process.platform !== 'darwin')(
  'a FIFO inherits a rule denying deletion without stranding a staging link',
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'out/\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore out');
    await git(main, 'push');
    await mkdir(join(main, 'out'));
    execFileSync('mkfifo', [join(main, 'out', 'pipe')]);

    await hook(
      main,
      'mkdir out && chmod +a "everyone deny delete,file_inherit,only_inherit" out',
    );

    const pipe = join(slot(1), 'out', 'pipe');

    try {
      const { slots } = await spawnWorktrees(main, 1, {
        run: recording().run,
        live,
      });

      assert.equal(slots[0]!.error, undefined);
      const info = await stat(pipe);
      assert.ok(info.isFIFO());
      assert.equal(info.nlink, 1);

      assert.match(
        execFileSync('/bin/ls', ['-le', pipe], { encoding: 'utf8' }),
        /inherited deny delete/,
      );
    } finally {
      if (await exists(pipe)) {
        // chmod opens the FIFO for reading and waits for a writer
        const handle = await open(
          pipe,
          constants.O_RDWR | constants.O_NONBLOCK,
        );

        try {
          execFileSync('/bin/chmod', ['-N', pipe]);
        } finally {
          await handle.close();
        }
      }
    }
  },
);
