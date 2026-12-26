import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renameSync } from 'node:fs';
import {
  chmod,
  stat,
  readFile,
  readdir,
  rename,
  mkdir,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import type { Run } from '../../src/core/repository/repository.js';
import { lookup } from '../../src/cli/raw-paths.js';
import { spawnWorktrees } from '../../src/cli/spawn.js';
import { git } from '../fixtures/git.js';
import { watchGuard } from '../fixtures/lock-guard.js';
import { checkout, hook, rawName, recording } from '../fixtures/spawn.js';
import { exists } from '../fixtures/within.js';

const live = async () => false;

/** reopens a directory a test closed. a spawn that failed early never made it, and the test must report that failure, not this one. */
const reopen = (directory: string | Buffer) =>
  chmod(directory, 0o755).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });

vi.mock('node:fs/promises', { spy: true });

const files = await vi.importActual<{
  readdir: typeof readdir;
  lstat(path: Buffer): Promise<unknown>;
}>('node:fs/promises');

/** runs `check` on a filesystem that gives no entry types: node looks each child up before it answers a readdir that asks for them. */
const typeless = (check: () => Promise<void>) =>
  vi.mocked(readdir).withImplementation(async (path, options) => {
    if (Buffer.isBuffer(path) && options?.withFileTypes)
      for (const name of await files.readdir(path, { encoding: 'buffer' }))
        await files.lstat(Buffer.concat([path, Buffer.from('/'), name]));

    return files.readdir(path, options);
  }, check);

test('prune removes an empty directory that cannot be listed', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out', '.godot'), { recursive: true });
  const cache = join(slot(1), 'out', '.godot');
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    if (command === 'find') await chmod(cache, 0);

    return recorded(command, args, options);
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.equal(slots[0]!.error, undefined);
  assert.equal(await exists(cache), false);
});

const macTest = test.skipIf(process.platform !== 'darwin');

async function ignoredTree() {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore out');
  await git(main, 'push');
  const source = join(main, 'out');
  await mkdir(source);

  return { main, source, out: join(slot(1), 'out') };
}

const binding = () =>
  createRequire(import.meta.url)('fs-ext') as {
    cloneatSync(from: Buffer, fd: number, name: Buffer): unknown;

    moveLeafSync(from: Buffer, fd: number, name: Buffer): void;

    unlinkatSync(fd: number, name: Buffer, directory: boolean): void;
  };

macTest(
  'a FIFO and its siblings survive seeding without clone support',
  async () => {
    const { main, source, out } = await ignoredTree();
    execFileSync('mkfifo', [join(source, 'fifo')]);
    await writeFile(join(source, 'file'), 'contents');
    await symlink('file', join(source, 'link'));

    execFileSync('/usr/bin/xattr', [
      '-sw',
      'com.witch.test',
      'kept',
      join(source, 'link'),
    ]);

    const spy = vi
      .spyOn(binding(), 'cloneatSync')
      .mockImplementation((_from, _fd, name) => {
        const code = String(name) === 'link' ? 'EXDEV' : 'ENOTSUP';

        throw Object.assign(new Error(code), { code });
      });

    onTestFinished(() => spy.mockRestore());
    const { run: recorded } = recording();

    const run: Run = async (command, args, options) => {
      if (command === 'cp')
        execFileSync('chmod', [
          '+a',
          'everyone allow read,file_inherit,directory_inherit,only_inherit',
          dirname(out),
        ]);

      return recorded(command, args, options);
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.equal(slots[0]!.error, undefined);

    for (const name of ['file', 'fifo'])
      assert.match(
        execFileSync('/bin/ls', ['-le', join(out, name)], { encoding: 'utf8' }),
        /inherited allow read/,
      );

    assert.ok((await stat(join(out, 'fifo'))).isFIFO());
    assert.equal(await readFile(join(out, 'file'), 'utf8'), 'contents');
    assert.equal(await readlink(join(out, 'link')), 'file');

    assert.equal(
      execFileSync(
        '/usr/bin/xattr',
        ['-sp', 'com.witch.test', join(out, 'link')],
        { encoding: 'utf8' },
      ),
      'kept\n',
    );

    assert.deepEqual(spy.mock.calls.map(([, , name]) => String(name)).sort(), [
      'file',
      'link',
    ]);
  },
);

macTest(
  'a file readable only by ACL keeps its mode without publishing the staging grant',
  async () => {
    const { main, source, out } = await ignoredTree();
    const file = join(source, 'file');
    await writeFile(file, 'contents', { mode: 0 });

    execFileSync('chmod', [
      '+a',
      'everyone allow read,readattr,readextattr,readsecurity',
      file,
    ]);

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(slots[0]!.error, undefined);
    const copy = join(out, 'file');
    assert.equal((await stat(copy)).mode & 0o777, 0);
    await assert.rejects(readFile(copy), { code: 'EACCES' });
    await chmod(copy, 0o600);
    assert.equal(await readFile(copy, 'utf8'), 'contents');
  },
);

macTest('only the published immutable copy remains', async () => {
  const { main, source, out } = await ignoredTree();
  const file = join(source, 'locked');
  const copy = join(out, 'locked');
  await writeFile(file, 'data', { mode: 0 });

  execFileSync('chmod', [
    '+a',
    'everyone allow read,readattr,readextattr,readsecurity',
    file,
  ]);

  execFileSync('chflags', ['uchg', file]);

  onTestFinished(async () => {
    for (const path of [file, copy])
      if (await exists(path)) execFileSync('chflags', ['nouchg', path]);
  });

  const { run: recorded } = recording();
  let staging: string | undefined;

  const run: Run = async (command, args, options) => {
    if (command === 'cp') staging = dirname(args.at(-1)!);

    return recorded(command, args, options);
  };

  const { slots } = await spawnWorktrees(main, 1, { run, live });
  assert.equal(slots[0]!.error, undefined);
  assert.ok(staging);
  assert.equal(await exists(staging), false);
  assert.equal((await stat(copy)).mode & 0o777, 0);

  for (const path of [file, copy])
    assert.match(
      execFileSync('/bin/ls', ['-lO', path], { encoding: 'utf8' }),
      /\buchg\b/,
    );
});

macTest(
  'a replacement before registration stays and cleanup errors preserve earlier failures',
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'item\n');
    await writeFile(join(main, 'item'), 'original');
    const item = join(slot(1), 'item');
    const other = join(slot(1), 'other');
    const fs = binding();
    const clone = fs.cloneatSync;

    const spy = vi.spyOn(fs, 'cloneatSync').mockImplementation((...args) => {
      const snapshot = clone(...args);
      renameSync(other, item);

      return snapshot;
    });

    onTestFinished(() => spy.mockRestore());
    const { run: recorded } = recording();

    const run: Run = async (command, args, options) => {
      const result = await recorded(command, args, options);

      if (command === 'cp') {
        await writeFile(other, 'writer');
        const stage = dirname(args.at(-1)!);
        await chmod(stage, 0o500);
        onTestFinished(() => chmod(stage, 0o700));

        throw Object.assign(new Error('cp'), { stderr: 'partial copy' });
      }

      return result;
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.equal(await readFile(item, 'utf8'), 'writer');

    assert.match(
      slots[0]!.error!,
      /partial copy.*changed during seeding.*EACCES/,
    );
  },
);

macTest(
  'a failed child leaves its siblings and the copied directory mode intact',
  async () => {
    const { main, source, out } = await ignoredTree();

    for (const name of ['a', 'b', 'c'])
      await writeFile(join(source, name), name);

    await chmod(source, 0o750);

    const spy = vi
      .spyOn(binding(), 'cloneatSync')
      .mockImplementationOnce(() => {
        throw new Error('first child failed');
      });

    onTestFinished(() => spy.mockRestore());

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.match(slots[0]!.error!, /first child failed/);
    assert.equal((await stat(out)).mode & 0o777, 0o750);
    const names = await readdir(out);
    assert.equal(names.length, 2);

    for (const name of names)
      assert.equal(await readFile(join(out, name), 'utf8'), name);
  },
);

test('a directory created during staging can be unreadable without hiding a copy', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out'));
  await writeFile(join(main, 'out', 'file'), 'copy');
  const out = join(slot(1), 'out');
  const { run: recorded } = recording();

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (command === 'cp') await mkdir(out, { mode: 0o300 });

    return result;
  };

  try {
    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.equal(slots[0]!.error, undefined);
    assert.equal(await exists(join(out, 'file')), false);
  } finally {
    await chmod(out, 0o700);
  }
});

test.skipIf(process.platform === 'darwin')(
  "a directory whose name isn't UTF-8 can be unreadable without hiding a copy when the worktree ignores it",
  async () => {
    const { root, origin, main, slot } = await checkout();
    await mkdir(join(main, 'config'));
    await writeFile(join(main, 'config', 'tracked.txt'), '');
    await git(main, 'add', '.');
    await git(main, 'commit', '-m', 'config');
    await git(main, 'push');
    await writeFile(join(main, '.gitignore'), '*.env\n');
    await writeFile(join(main, 'config', 'secret.env'), 'token');
    // the upstream turns config into a symlink to the directory the hook makes, so the copy lands inside it
    const other = join(root, 'other');
    await git(root, 'clone', origin, other);
    await git(other, 'rm', '-rq', 'config');

    await symlink(
      Buffer.from([...Buffer.from('opaque'), 0xff]),
      join(other, 'config'),
    );

    await writeFile(join(other, '.gitignore'), '*.env\nopaque*/\n');
    await git(other, 'add', '.');
    await git(other, 'commit', '-m', 'link config');
    await git(other, 'push');

    await hook(
      main,
      String.raw`mkdir "$(printf 'opaque\377')" locked && chmod 300 "$(printf 'opaque\377')" && chmod 000 locked`,
    );

    const opaque = Buffer.from([...Buffer.from(`${slot(1)}/opaque`), 0xff]);

    try {
      const { slots } = await spawnWorktrees(main, 1, {
        run: recording().run,
        live,
      });

      assert.deepEqual(slots, [
        { path: slot(1), slot: true, created: true, opened: true },
      ]);

      await chmod(opaque, 0o755);

      assert.equal(
        await readFile(
          Buffer.concat([opaque, Buffer.from('/secret.env')]),
          'utf8',
        ),
        'token',
      );
    } finally {
      await reopen(opaque).finally(() => reopen(join(slot(1), 'locked')));
    }
  },
);

/** the error of a one-slot spawn that can't look up the ignored file `named` puts in `config`, which the hook closes after checkout. */
async function closedLookup(named: (config: string) => string | Buffer) {
  const { main, slot } = await checkout();
  await mkdir(join(main, 'config'));
  await writeFile(join(main, 'config', 'tracked.txt'), '');
  await writeFile(join(main, '.gitignore'), '*.env\n');
  await git(main, 'add', '.');
  await git(main, 'commit', '-m', 'config');
  await git(main, 'push');
  await writeFile(named(join(main, 'config')), 'secret');
  await hook(main, 'chmod 000 config');

  try {
    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    return slots[0]!.error!;
  } finally {
    await reopen(join(slot(1), 'config'));
  }
}

test('a lookup that fails under a name with a tab names the path as it is', async () => {
  assert.match(
    await closedLookup((config) => join(config, 'a\tb.env')),
    /^EACCES: permission denied, lstat '.*\/repo-1\/config\/a\\x09b\.env'$/,
  );
});

test.skipIf(process.platform === 'darwin')(
  "a lookup that fails under a name that isn't UTF-8 names the path as it is",
  async () => {
    assert.match(
      await closedLookup((config) => rawName(config, '.env')),
      /^EACCES: permission denied, lstat '.*\/repo-1\/config\/\\xff\.env'$/,
    );
  },
);

test.skipIf(process.platform === 'darwin')(
  "a parent that resolves to nothing under a name that isn't UTF-8 names the path as it is",
  async () => {
    const { main } = await checkout();
    const directory = rawName(main);
    await mkdir(directory);

    await writeFile(
      Buffer.concat([directory, Buffer.from('/tracked.txt')]),
      '',
    );

    await writeFile(join(main, '.gitignore'), '*.env\n');
    await git(main, 'add', '.');
    await git(main, 'commit', '-m', 'directory');
    await git(main, 'push');

    await writeFile(
      Buffer.concat([directory, Buffer.from('/child.env')]),
      'secret',
    );

    await hook(
      main,
      String.raw`rm -r "$(printf '\377')" && ln -s missing "$(printf '\377')"`,
    );

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.match(
      slots[0]!.error!,
      /^ENOENT: no such file or directory, realpath '.*\/repo-1\/\\xff'$/,
    );
  },
);

/**
 * the error of a one-slot spawn whose ignored directory `cache` can be listed but not searched, so the child `named`
 * puts in it fails its lookup. the hook gives the slot a `cache` too, so spawn copies the children one by one.
 */
async function unsearchedChild(named: (cache: string) => string | Buffer) {
  const { main } = await checkout();
  await writeFile(join(main, '.gitignore'), 'cache/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore cache');
  await git(main, 'push');
  await mkdir(join(main, 'cache'));
  await writeFile(named(join(main, 'cache')), 'secret');
  await chmod(join(main, 'cache'), 0o444);
  await hook(main, 'mkdir cache');
  let error: string | undefined;

  try {
    await typeless(async () => {
      const { slots } = await spawnWorktrees(main, 1, {
        run: recording().run,
        live,
      });

      error = slots[0]!.error;
    });
  } finally {
    await reopen(join(main, 'cache'));
  }

  assert.ok(error);

  return error;
}

test('a child that fails its lookup under a name with a tab names the path as it is', async () => {
  assert.match(
    await unsearchedChild((cache) => join(cache, 'a\tb')),
    /^EACCES: permission denied, lstat '.*\/repo\/cache\/a\\x09b'$/,
  );
});

test.skipIf(process.platform === 'darwin')(
  "a child that fails its lookup under a name that isn't UTF-8 names the path as it is",
  async () => {
    assert.match(
      await unsearchedChild((cache) => rawName(cache)),
      /^EACCES: permission denied, lstat '.*\/repo\/cache\/\\xff'$/,
    );
  },
);

test('a child the worktree holds as a submodule is skipped before it is looked up', async () => {
  const { root, origin, main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'cache/\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore cache');
  await git(main, 'push');
  await mkdir(join(main, 'cache'));
  await writeFile(join(main, 'cache', 'sdk'), '');
  await chmod(join(main, 'cache'), 0o444);
  const other = join(root, 'other');
  await git(root, 'clone', origin, other);

  await git(
    other,
    'update-index',
    '--add',
    '--cacheinfo',
    '160000',
    await git(other, 'rev-parse', 'HEAD'),
    'cache/sdk',
  );

  await git(other, 'commit', '-m', 'submodule');
  await git(other, 'push');

  try {
    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.deepEqual(slots, [
      { path: slot(1), slot: true, created: true, opened: true },
    ]);
  } finally {
    await reopen(join(main, 'cache'));
  }
});

test('a lookup leaves a failure that names a longer path as node worded it', async () => {
  for (const rest of ['/gone', "'/gone"])
    await assert.rejects(
      lookup(Buffer.from('/nowhere/a\tb'), (directory) =>
        stat(Buffer.concat([directory, Buffer.from(rest)])),
      ),
      {
        message: `ENOENT: no such file or directory, stat '/nowhere/a\tb${rest}'`,
      },
    );
});

test('cleanup accepts a file and a directory removed just before unlinkat', async () => {
  const { main, slot } = await checkout();
  await writeFile(join(main, '.gitignore'), 'out/\n');
  await mkdir(join(main, 'out', '.godot'), { recursive: true });
  await writeFile(join(main, 'out', 'file'), 'copy');
  const fs = binding();
  const unlink = fs.unlinkatSync;

  const spy = vi.spyOn(fs, 'unlinkatSync').mockImplementation((...args) => {
    unlink(...args);
    unlink(...args);
  });

  onTestFinished(() => spy.mockRestore());

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(
    slots[0]!.error,
    "removed copies the worktree doesn't ignore: out/file",
  );

  assert.deepEqual(await readdir(join(slot(1), 'out')), []);
});

macTest(
  'a recreated file is reported under the spelling git lists',
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'out/\n');
    await mkdir(join(main, 'out'));
    const name = 'e\u0301.env';
    await writeFile(join(main, 'out', name), 'copy');
    const recreated = join(slot(1), 'out', name);
    const { run: recorded } = recording();
    let scans = 0;

    const run: Run = async (command, args, options) => {
      if (options.cwd !== slot(1) || !args.includes('ls-files'))
        return recorded(command, args, options);

      if (++scans === 2) await writeFile(recreated, 'writer');

      return recorded(
        command,
        ['-c', 'core.precomposeUnicode=true', ...args],
        options,
      );
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.match(slots[0]!.error!, /still listed after removal: out\/é\.env/);
    assert.equal(await readFile(recreated, 'utf8'), 'writer');
  },
);

test.skipIf(process.platform === 'darwin')(
  "cleanup removes the copy git lists by its bytes and keeps the literal replacement character's copy",
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'cache/\ufffd\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore the replacement character');
    await git(main, 'push');
    await writeFile(join(main, '.gitignore'), 'cache/\n');
    await git(main, 'config', 'core.quotePath', 'false');
    await mkdir(join(main, 'cache'));
    await writeFile(join(main, 'cache', '\ufffd'), 'ignored');
    await writeFile(rawName(join(main, 'cache')), 'unignored');

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(
      slots[0]!.error,
      "removed copies the worktree doesn't ignore: cache/\\xff",
    );

    assert.deepEqual(
      await readdir(join(slot(1), 'cache'), { encoding: 'buffer' }),
      [Buffer.from('\ufffd')],
    );

    assert.equal(
      await readFile(join(slot(1), 'cache', '\ufffd'), 'utf8'),
      'ignored',
    );

    assert.equal((await readdir(join(main, 'cache'))).length, 2);
  },
);

test('names git quotes keep their bytes through seeding and cleanup', async () => {
  const { main, slot } = await checkout('répo');
  await writeFile(join(main, '.gitignore'), '*.local\n');
  await git(main, 'add', '.gitignore');
  await git(main, 'commit', '-m', 'ignore local files');
  await git(main, 'push');
  await writeFile(join(main, '.gitignore'), '*.local\no"ut/\n');
  await writeFile(join(main, 'a"b\\c\nd.local'), 'kept');
  await mkdir(join(main, 'o"ut'));
  await writeFile(join(main, 'o"ut', 'e"f\\g\th'), 'copied');

  const { slots } = await spawnWorktrees(main, 1, {
    run: recording().run,
    live,
  });

  assert.equal(
    slots[0]!.error,
    'removed copies the worktree doesn\'t ignore: o"ut/e"f\\x5cg\\x09h',
  );

  assert.equal(
    await readFile(join(slot(1), 'a"b\\c\nd.local'), 'utf8'),
    'kept',
  );

  assert.deepEqual(await readdir(join(slot(1), 'o"ut')), []);
});

test.skipIf(process.platform === 'darwin')(
  "names that aren't UTF-8 and differ only in their spaces are reported apart",
  async () => {
    const { main } = await checkout();
    await writeFile(join(main, '.gitignore'), '*.local\n');
    await git(main, 'add', '.gitignore');
    await git(main, 'commit', '-m', 'ignore local files');
    await git(main, 'push');
    await writeFile(rawName(main, ' b.local'), 'one');
    await writeFile(rawName(main, '  b.local'), 'two');

    const { slots } = await spawnWorktrees(main, 1, {
      run: recording().run,
      live,
    });

    assert.equal(
      slots[0]!.error,
      "\\xff\\x20\\x20b.local isn't UTF-8, so spawn can't copy it, \\xff b.local isn't UTF-8, so spawn can't copy it",
    );
  },
);

test.skipIf(process.platform === 'darwin')(
  'cleanup keeps a replacement symlink with the same text',
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'link\n');
    await symlink('file', join(main, 'link'));
    const entry = join(slot(1), 'link');
    const other = join(slot(1), 'other');
    const fs = binding();
    const move = fs.moveLeafSync;

    const spy = vi.spyOn(fs, 'moveLeafSync').mockImplementation((...args) => {
      move(...args);
      renameSync(other, entry);
    });

    onTestFinished(() => spy.mockRestore());
    const { run: recorded } = recording();

    const run: Run = async (command, args, options) => {
      if (command === 'cp') await symlink('file', other);

      return recorded(command, args, options);
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.match(slots[0]!.error!, /changed during seeding: .*link/);
    assert.equal(await readlink(entry), 'file');
  },
);

test('the next spawn reclaims a guarded copy left behind before publication', async () => {
  const { main, source, out } = await ignoredTree();
  await writeFile(join(source, 'item'), 'contents');
  const common = join(main, '.git');
  const unrelated = join(common, 'witch-seed-ABC123');
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'copy'), 'keep');
  const { run: recorded } = recording();
  const guard = watchGuard(main);
  onTestFinished(() => guard.close());
  let stage: string | undefined;
  const held = join(common, 'held');

  const run: Run = async (command, args, options) => {
    const result = await recorded(command, args, options);

    if (command === 'cp') {
      stage = dirname(args.at(-1)!);

      assert.equal(
        (await options.locks![0]!.stat()).ino,
        (await stat(join(common, 'witch-spawn'))).ino,
      );

      await rename(stage, held);
    }

    return result;
  };

  // hide the stage from normal cleanup, then put it back as an interrupted copy
  await spawnWorktrees(main, 1, { run, live });
  await guard.exited();
  assert.ok(stage);
  await rename(held, stage);
  await chmod(stage, 0o500);
  assert.equal(await readFile(join(stage, 'copy', 'item'), 'utf8'), 'contents');
  const { slots } = await spawnWorktrees(main, 1, { run: recorded, live });
  assert.equal(slots[0]!.created, false);
  assert.equal(slots[0]!.error, undefined);
  assert.equal(await exists(out), false);
  assert.equal(await exists(stage), false);
  assert.equal(await readFile(join(unrelated, 'copy'), 'utf8'), 'keep');
});

test('an inaccessible stage reports its path without blocking an existing slot', async () => {
  const { main, slot } = await checkout();
  const { run } = recording();
  await spawnWorktrees(main, 1, { run, live });
  const stage = join(main, '.git', 'witch-seed-Unread');
  await mkdir(stage, { mode: 0 });

  const warnings = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);

  try {
    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.equal(slots[0]!.path, slot(1));
    assert.equal(slots[0]!.opened, true);
    assert.equal(slots[0]!.error, undefined);

    assert.ok(
      warnings.mock.calls.some(([text]) => String(text).includes(stage)),
    );
  } finally {
    warnings.mockRestore();
    await chmod(stage, 0o700);
  }
});

test.skipIf(process.platform === 'darwin')(
  'a failed move from read-only staging leaves no unignored file in the slot',
  async () => {
    const { main, slot } = await checkout();
    await writeFile(join(main, '.gitignore'), 'local\n');
    await writeFile(join(main, 'local'), 'copy');
    const { run: recorded } = recording();
    let stage: string | undefined;

    const run: Run = async (command, args, options) => {
      const result = await recorded(command, args, options);

      if (command === 'cp') {
        stage = dirname(args.at(-1)!);
        await chmod(stage, 0o500);
      }

      return result;
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.match(slots[0]!.error!, /EACCES.*rename/);
    assert.equal(await exists(join(slot(1), 'local')), false);
    assert.ok(stage);
    await spawnWorktrees(main, 1, { run: recorded, live });
    assert.equal(await exists(stage), false);
  },
);
