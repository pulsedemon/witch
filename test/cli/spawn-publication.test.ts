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
import { spawnWorktrees } from '../../src/cli/spawn.js';
import { git } from '../fixtures/git.js';
import { watchGuard } from '../fixtures/lock-guard.js';
import { checkout, recording } from '../fixtures/spawn.js';
import { exists } from '../fixtures/within.js';

const live = async () => false;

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
      if (options.cwd !== slot(1) || args[0] !== 'ls-files')
        return recorded(command, args, options);

      if (++scans === 2) await writeFile(recreated, 'writer');

      const result = await recorded(command, args, options);

      return { ...result, stdout: result.stdout.normalize('NFC') };
    };

    const { slots } = await spawnWorktrees(main, 1, { run, live });
    assert.match(slots[0]!.error!, /still listed after removal: out\/é\.env/);
    assert.equal(await readFile(recreated, 'utf8'), 'writer');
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
