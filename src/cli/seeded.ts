import type { BigIntStats } from 'node:fs';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  mkdtemp,
  readdir,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getSystemErrorMessage, getSystemErrorName } from 'node:util';
import type { Run } from '../core/repository/repository.js';
import { shownPath } from '../paths.js';

const slash = Buffer.from('/');

const child = (parent: Buffer, name: Buffer) =>
  Buffer.concat([parent, slash, name]);

const inspect = (path: Buffer) =>
  lstatSync(path, { bigint: true, throwIfNoEntry: false });

const key = (info: BigIntStats) =>
  `${info.dev}:${info.ino}:${info.birthtimeNs}`;

const readLink = (path: Buffer) => readlinkSync(path, { encoding: 'buffer' });

interface Directory {
  path: Buffer;
  id: string;
  parent?: Directory;
}

interface Entry extends Directory {
  parent: Directory;
  change?: string;
  link?: Buffer;
  container?: boolean;
}

const change = (info: BigIntStats) =>
  `${info.ctimeNs}:${info.mtimeNs}:${info.size}:${info.mode}`;

function current(directory: Directory): boolean {
  if (directory.parent && !current(directory.parent)) return false;

  const info = inspect(directory.path);

  return !!info?.isDirectory() && key(info) === directory.id;
}

function requireDirectory(directory: Directory) {
  if (!current(directory))
    throw new Error(
      `directory changed during copy: ${shownPath(directory.path)}`,
    );
}

function exclusive(create: () => void) {
  try {
    create();

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;

    throw error;
  }
}

function writable(path: Buffer, info: BigIntStats) {
  const mode = Number(info.mode & 0o7777n);

  if ((mode & 0o700) !== 0o700) chmodSync(path, mode | 0o700);

  return mode;
}

const requireNative = createRequire(import.meta.url);

interface Published {
  ino: bigint;
  dev: bigint;
  ctimeNs: bigint;
  error?: Error;
}

/** what patches/fs-ext@2.1.1.patch adds to fs-ext. */
const native = () =>
  requireNative('fs-ext') as {
    copyXattrsSync(from: number, to: number): void;

    moveLeafSync(from: Buffer, directory: number, name: Buffer): void;

    unlinkatSync(directory: number, name: Buffer, isDirectory: boolean): void;

    cloneatSync(from: Buffer, directory: number, name: Buffer): Published;

    linkatSync(from: Buffer, directory: number, name: Buffer): Published;

    symlinkatSync(
      from: Buffer,
      directory: number,
      name: Buffer,
      target: Buffer,
    ): Published;

    prepareStagedSync(path: Buffer): void;

    searchFlags: number;
  };

const readFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** removal and publication need only write and search access to the parent, as they did by path. */
const searchFlags = () => native().searchFlags | constants.O_NOFOLLOW;

/** runs `use` on an open descriptor for `directory`, refusing one whose identity changed. */
function withDirectory<T>(
  directory: Directory,
  flags: number,
  use: (fd: number) => T,
) {
  const fd = openSync(directory.path, flags);

  try {
    if (key(fstatSync(fd, { bigint: true })) !== directory.id)
      throw new Error(
        `directory changed during copy: ${shownPath(directory.path)}`,
      );

    return use(fd);
  } finally {
    closeSync(fd);
  }
}

function copyDirectoryAttributes(from: Buffer, to: Directory) {
  const source = openSync(from, readFlags);

  try {
    withDirectory(to, readFlags, (target) =>
      native().copyXattrsSync(source, target),
    );
  } finally {
    closeSync(source);
  }
}

const leaf = (path: Buffer) => path.subarray(path.lastIndexOf(slash) + 1);

/** runs a call on the descriptor of `parent`, so swapping a parent for a symlink can't redirect it. */
function inParent<T>(
  parent: Directory,
  syscall: string,
  path: Buffer,
  call: (fd: number) => T,
) {
  return withDirectory(parent, searchFlags(), (fd) => {
    try {
      return call(fd);
    } catch (error) {
      const { errno } = error as NodeJS.ErrnoException;

      if (errno === undefined) throw error;

      // fs-ext's errors name no path, so rebuild the one node:fs would throw
      const code = getSystemErrorName(-errno);

      throw Object.assign(
        new Error(
          `${code}: ${getSystemErrorMessage(-errno)}, ${syscall} '${shownPath(path)}'`,
        ),
        { errno: -errno, code, syscall, path: path.toString() },
      );
    }
  });
}

function removeEntry(entry: Entry, isDirectory: boolean) {
  try {
    inParent(entry.parent, isDirectory ? 'rmdir' : 'unlink', entry.path, (fd) =>
      native().unlinkatSync(fd, leaf(entry.path), isDirectory),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function publishMac(
  from: Buffer,
  fd: number,
  name: Buffer,
  regular: boolean,
  link?: Buffer,
) {
  const fs = native();

  if (regular || link) {
    try {
      return fs.cloneatSync(from, fd, name);
    } catch (error) {
      const { code, syscall } = error as NodeJS.ErrnoException;

      // only an unsupported initial clone calls for a fallback
      if (syscall === 'retry fclonefileat') throw error;

      if (
        code !== 'ENOTSUP' &&
        code !== 'ENOSYS' &&
        !(link && code === 'EXDEV')
      )
        throw error;
    }
  }

  return link
    ? fs.symlinkatSync(from, fd, name, link)
    : fs.linkatSync(from, fd, name);
}

/** a collision or failed publication can leave read-only directories and immutable files in staging. */
function prepareRemoval(path: Buffer) {
  const info = inspect(path);

  if (!info) return;

  if (process.platform === 'darwin') native().prepareStagedSync(path);

  if (!info.isDirectory()) return;

  writable(path, info);

  for (const name of readdirSync(path, { encoding: 'buffer' }))
    prepareRemoval(child(path, name));
}

function removeDirectory(entry: Entry) {
  try {
    removeEntry(entry, true);

    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;

    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;

    throw error;
  }
}

const stagePrefix = 'witch-seed-';

function marker(directory: string, info: BigIntStats) {
  return join(directory, `owner-${info.ino}-${info.birthtimeNs}`);
}

async function discard(directory: string, owner: string) {
  // leave the marker until the last copied entry is gone, even across interruptions
  await rm(join(directory, 'copy'), { recursive: true, force: true });
  await unlink(owner);
  await rmdir(directory);
}

export class Seeded {
  /** the repository lock also outlives an interrupted spawn until its copy guard exits. */
  static async reclaim(common: string, warn: (error: unknown) => void) {
    for (const name of await readdir(common)) {
      if (!name.startsWith(stagePrefix)) continue;

      const directory = join(common, name);
      const path = Buffer.from(directory);

      try {
        const info = inspect(path);

        if (!info?.isDirectory() || info.uid !== BigInt(process.getuid!()))
          continue;

        const owner = marker(directory, info);

        if (!inspect(Buffer.from(owner))?.isFile()) continue;

        writable(path, info);
        prepareRemoval(Buffer.from(join(directory, 'copy')));
        await discard(directory, owner);
      } catch (error) {
        warn(error);
      }
    }
  }

  readonly landings: Buffer[] = [];
  private readonly entries = new Map<string, Entry>();
  private readonly root: Directory;
  private readonly common: string;
  private readonly lock: FileHandle;

  constructor(root: Buffer, common: string, lock: FileHandle) {
    this.root = { path: root, id: key(lstatSync(root, { bigint: true })) };
    this.common = common;
    this.lock = lock;
  }

  private parent(landing: Buffer) {
    let parent = this.root;

    for (
      let start = 0, end;
      (end = landing.indexOf('/', start)) >= 0;
      start = end + 1
    ) {
      const path = child(parent.path, landing.subarray(start, end));
      const existing = inspect(path);
      const made = !existing && exclusive(() => mkdirSync(path));
      const info = existing ?? inspect(path);

      if (!info?.isDirectory())
        throw new Error(`expected a directory at ${shownPath(path)}`);

      const entry: Entry = { path, id: key(info), parent, container: made };

      if (made) this.entries.set(entry.id, entry);

      parent = entry;
    }

    return parent;
  }

  /** the shared Git directory stays outside the index even if the hook made its slot registration read-only. */
  async copy(run: Run, main: string, source: string, landing: Buffer) {
    requireDirectory(this.root);
    const parent = this.parent(landing);
    const directory = await mkdtemp(join(this.common, stagePrefix));
    const owner = marker(directory, lstatSync(directory, { bigint: true }));
    await writeFile(owner, '', { flag: 'wx', mode: 0o600 });
    const staged = join(directory, 'copy');
    const path = Buffer.from(staged);
    const failures: unknown[] = [];

    try {
      await run('cp', ['-c', '-R', source, staged], {
        cwd: main,
        timeout: 0,
        locks: [this.lock],
        killSignal: 'SIGTERM',
      });
    } catch (error) {
      failures.push(error);
    }

    const attempt = (work: () => void) => {
      try {
        work();
      } catch (error) {
        failures.push(error);
      }
    };

    // a failed cp still leaves what it got through
    attempt(() => {
      if (inspect(path))
        this.publish(
          path,
          child(this.root.path, landing),
          parent,
          attempt,
          landing,
        );
    });

    attempt(() => prepareRemoval(path));

    try {
      await discard(directory, owner);
    } catch (error) {
      failures.push(error);
    }

    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'copy failed');
  }

  private publish(
    from: Buffer,
    path: Buffer,
    parent: Directory,
    attempt: (work: () => void) => void,
    landing?: Buffer,
  ): void {
    const info = lstatSync(from, { bigint: true });
    requireDirectory(parent);

    if (info.isDirectory()) {
      const mode = writable(from, info);

      if (!exclusive(() => mkdirSync(path, { mode: 0o700 }))) return;

      const entry = {
        path,
        id: key(lstatSync(path, { bigint: true })),
        parent,
      };

      this.entries.set(entry.id, entry);

      if (landing) this.landings.push(landing);

      if (process.platform === 'darwin')
        attempt(() => copyDirectoryAttributes(from, entry));

      attempt(() => {
        for (const name of readdirSync(from, { encoding: 'buffer' }))
          attempt(() =>
            this.publish(child(from, name), child(path, name), entry, attempt),
          );
      });

      requireDirectory(entry);
      chmodSync(path, mode);

      return;
    }

    const link = info.isSymbolicLink() ? readLink(from) : undefined;
    let created: Published | undefined;

    if (process.platform === 'darwin') {
      try {
        created = inParent(parent, 'publish', path, (fd) =>
          publishMac(from, fd, leaf(path), info.isFile(), link),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;

        throw error;
      }
    } else if (
      !exclusive(() =>
        inParent(parent, 'rename', path, (fd) =>
          native().moveLeafSync(from, fd, leaf(path)),
        ),
      )
    )
      return;

    if (landing) this.landings.push(landing);

    const published = lstatSync(path, { bigint: true });

    if (
      created
        ? created.dev !== published.dev ||
          created.ino !== published.ino ||
          created.ctimeNs !== published.ctimeNs
        : key(published) !== key(info)
    )
      throw new Error(`changed during seeding: ${shownPath(path)}`);

    const id = key(published);
    this.entries.set(id, { path, id, parent, change: change(published), link });

    if (created?.error)
      throw new Error(
        `metadata for ${shownPath(path)}: ${created.error.message}`,
        { cause: created.error },
      );
  }

  /** git may spell an entry differently. check the recorded path and its parents, then remove through the parent. */
  remove(
    path: Buffer,
    record: (error: unknown) => void,
    parentOnly = false,
    removed?: string[],
  ): boolean {
    const info = inspect(path);

    if (!info) return false;

    const entry = this.entries.get(key(info));

    if (!entry || (parentOnly && !entry.container)) return false;

    const original = current(entry.parent) && inspect(entry.path);

    if (!original || key(original) !== entry.id)
      throw new Error(`copy moved during seeding: ${shownPath(path)}`);

    const start = removed?.length;

    if (entry.change !== undefined) {
      if (
        original.nlink !== 1n ||
        change(original) !== entry.change ||
        (entry.link && !entry.link.equals(readLink(entry.path)))
      )
        throw new Error(`changed during seeding: ${shownPath(entry.path)}`);

      removeEntry(entry, false);
    } else {
      if (!original.isDirectory()) return false;

      let empty = false;

      try {
        empty = removeDirectory(entry);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (parentOnly || (code !== 'EACCES' && code !== 'EPERM')) throw error;
      }

      if (!empty) {
        if (parentOnly) return false;

        requireDirectory(entry);

        for (const name of readdirSync(entry.path, { encoding: 'buffer' }))
          try {
            this.remove(child(entry.path, name), record, false, removed);
          } catch (error) {
            record(error);
          }

        requireDirectory(entry);

        if (!removeDirectory(entry)) return false;
      }
    }

    this.entries.delete(entry.id);

    // collapse the child reports only when the directory itself went away
    if (removed && start !== undefined) {
      removed.length = start;

      removed.push(
        shownPath(entry.path.subarray(this.root.path.length + 1)) +
          (original.isDirectory() ? '/' : ''),
      );
    }

    return true;
  }
}
