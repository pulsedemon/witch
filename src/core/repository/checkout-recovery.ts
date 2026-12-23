import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readFile,
  readlink,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { unlessGone } from '../../persistence/json.js';
import type { GitRead } from './checkout-git.js';

async function* fields(file: string) {
  let tail = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });

  for await (const chunk of createReadStream(file)) {
    const parts = (tail + decoder.decode(chunk, { stream: true })).split('\0');
    tail = parts.pop()!;
    yield* parts;
  }

  if (tail || decoder.decode()) throw new Error('Incomplete Git diff record');
}

async function parents(root: string, name: string, created?: Set<string>) {
  let path = root;

  for (const part of name.split('/').slice(0, -1)) {
    path = join(path, part);
    const entry = await unlessGone(lstat(path));

    if (entry) {
      if (!entry.isDirectory()) return false;
    } else if (created) {
      await mkdir(path);
      created.add(path);
    } else return true;
  }

  return true;
}

async function inspect(path: string) {
  const entry = await unlessGone(lstat(path, { bigint: true }));

  if (!entry) return;

  return {
    inode: entry.dev + ':' + entry.ino,
    changed: entry.ctimeNs,
    mode: Number(entry.mode & 0o777n),
    file: entry.isFile(),
    symlink: entry.isSymbolicLink(),
    directory: entry.isDirectory(),
  };
}

type Entry = NonNullable<Awaited<ReturnType<typeof inspect>>>;

async function copy(source: string, to: string, entry: Entry) {
  if (entry.symlink)
    await symlink(await readlink(source, { encoding: 'buffer' }), to);
  else {
    await copyFile(source, to, constants.COPYFILE_EXCL);
    await chmod(to, entry.mode);
  }
}

/** link exclusively on the destination volume. the private inode identifies our write even if an editor replaces it immediately. */
async function publish(source: string, path: string, entry: Entry) {
  if (entry.symlink) {
    // link follows the source symlink on macOS. symlink itself creates the destination exclusively.
    await copy(source, path, entry);
    const output = await inspect(path);

    if (!output?.symlink)
      throw new Error('Checkout changed while publishing ' + path);

    return output;
  }

  const temp = join(dirname(path), '.witch-' + randomUUID());
  await copy(source, temp, entry);
  const owned = await inspect(temp);

  try {
    await link(temp, path);
  } finally {
    await unlink(temp);
  }

  const output = await inspect(path);

  if (!owned || output?.inode !== owned.inode)
    throw new Error('Checkout changed while publishing ' + path);

  return output;
}

async function unchanged(path: string, expected: Entry) {
  const current = await inspect(path);

  return (
    current?.inode === expected.inode && current.changed === expected.changed
  );
}

interface Change {
  name: string;
  path: string;
  source: string;
  deleted: boolean;
  gitlink: boolean;
  original?: Entry;
  backup?: string;
  output?: Entry;
}

/** render into an empty tree first. a filter failure cannot leave partial writes in the checkout. */
export async function checkoutFiles(
  git: GitRead,
  root: string,
  directory: string,
  tree: string,
  head: string,
  next: string,
) {
  const diff = join(directory, 'changes');

  await git(
    'diff',
    '--raw',
    '--no-abbrev',
    '--no-relative',
    '--no-renames',
    '--ignore-submodules=none',
    '-z',
    '--output=' + diff,
    head,
    next,
    '--',
  );

  const changes: Change[] = [];
  const created = new Set<string>();
  const removed = new Set<string>();
  const removedFiles = new Set<string>();
  const occupied = new Map<string, string>();
  let header: string | undefined;

  for await (const name of fields(diff)) {
    if (!header) {
      header = name;

      continue;
    }

    const [old, mode] = header.split(' ');
    header = undefined;

    if (old === ':160000' || mode === '160000') {
      if (
        (await git(
          'config',
          '--type=bool',
          '--default=false',
          'submodule.recurse',
        )) === 'true'
      )
        throw new Error(
          'Cannot fast-forward recursive submodule changes in a private checkout.',
        );

      if (old === ':160000' && (mode === '160000' || mode === '000000'))
        continue;
    }

    const path = join(root, name);
    const source = join(tree, name);
    const entry = (await parents(root, name)) ? await inspect(path) : undefined;
    const original = old === ':000000' ? undefined : entry;

    if (old === ':000000' && entry && !entry.directory)
      occupied.set(source, entry.inode);

    if (original && mode === '000000') removedFiles.add(original.inode);

    if (original && !original.file && !original.symlink)
      throw new Error('Checkout changed at ' + name);

    changes.push({
      name,
      path,
      source,
      original,
      deleted: mode === '000000',
      gitlink: mode === '160000',
    });
  }

  // on a case-insensitive volume an incoming spelling can still name the tracked file being removed.
  for (const [source, inode] of occupied) {
    if (removedFiles.has(inode)) continue;

    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, '', { flag: 'wx' });
  }

  async function prune(path: string) {
    const directories = new Set<string>();

    for (const change of changes) {
      if (!change.backup || !change.path.startsWith(path + '/')) continue;

      for (let dir = dirname(change.path); dir !== path; dir = dirname(dir))
        directories.add(dir);
    }

    for (const dir of [...directories]
      .sort((a, b) => b.length - a.length)
      .concat(path)) {
      await rmdir(dir);
      removed.add(dir);
    }
  }

  async function apply(signal: AbortSignal) {
    for (const [i, change] of changes.entries()) {
      signal.throwIfAborted();
      const { original, path, name } = change;

      if (!original) continue;

      const backup = join(directory, 'saved-' + i);

      if (!(await parents(root, name)) || !(await unchanged(path, original)))
        throw new Error('Checkout changed at ' + name);

      await copy(path, backup, original);
      signal.throwIfAborted();

      if (!(await unchanged(path, original)))
        throw new Error('Checkout changed at ' + name);

      await unlink(path);
      change.backup = backup;
    }

    for (const change of changes) {
      signal.throwIfAborted();

      if (change.deleted) continue;

      const { name, path, source } = change;
      const incoming = await inspect(source);

      if (!incoming) continue;

      if (change.gitlink && incoming.directory) {
        if (!(await parents(root, name, created)))
          throw new Error('Checkout changed at ' + name);

        const current = await inspect(path);

        if (current?.directory) continue;

        await mkdir(path);
        created.add(path);

        continue;
      }

      if (!incoming.file && !incoming.symlink)
        throw new Error('Unexpected checkout entry at ' + name);

      if (!(await parents(root, name, created)))
        throw new Error(
          `Local files would be overwritten by checkout: ${name}\nAborting`,
        );

      const current = await inspect(path);

      if (current?.directory) {
        await prune(path);
      } else if (current)
        throw new Error(
          `Local files would be overwritten by checkout: ${name}\nAborting`,
        );

      change.output = await publish(source, path, incoming);
    }
  }

  async function rollback() {
    for (const { name, path, output, source } of changes) {
      if (
        !output ||
        !(await parents(root, name)) ||
        !(await unchanged(path, output))
      )
        continue;

      const bytes = (file: string) =>
        output.symlink
          ? readlink(file, { encoding: 'buffer' })
          : readFile(file);

      const actual = await unlessGone(bytes(path));

      if (
        actual?.equals(await bytes(source)) &&
        (await unchanged(path, output))
      )
        await unlessGone(unlink(path));
    }

    for (const dir of [...created].reverse())
      await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR', 'EEXIST'].includes(error.code!))
          throw error;
      });

    for (const path of [...removed].reverse())
      if (
        (await parents(root, path.slice(root.length + 1))) &&
        !(await inspect(path))
      )
        await mkdir(path);

    for (const { name, path, backup, original } of changes) {
      if (
        !backup ||
        !original ||
        !(await parents(root, name, new Set())) ||
        (await inspect(path))
      )
        continue;

      await publish(backup, path, original).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        },
      );
    }
  }

  return { apply, rollback };
}
