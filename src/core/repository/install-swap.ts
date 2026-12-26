import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { unlessGone } from '../../persistence/json.js';

// src/cli.ts loads this before any package, so it imports none, directly or through its imports.

const archivePrefix = 'dist.previous-';

/** the older builds' directory, which their retries delete, then the one this build swaps in. */
export function swapDirectories(
  root: string,
): [legacy: string, current: string] {
  return [join(root, 'dist.install'), join(root, 'dist.isolated')];
}

export function swapPaths(directory: string) {
  const source = join(directory, 'source');

  return {
    source,
    staged: join(source, 'node_modules'),
    previous: join(directory, 'previous'),
    identity: join(directory, 'staged-id'),
  };
}

/** a link or file at the directory has none, so neither is followed. */
export async function backupIn(
  directory: string,
): Promise<BigIntStats | undefined> {
  const entry = await unlessGone(lstat(directory));

  return entry?.isDirectory()
    ? unlessGone(lstat(swapPaths(directory).previous, { bigint: true }))
    : undefined;
}

/**
 * says what the backup in `directory` needs given the live `node_modules`, which is undefined while it is missing:
 * `restore` after a swap that stopped between its renames, `remove` after one that published, `archive` for the
 * backup an older build's finished swap left and `keep` for anything else.
 */
export async function judgeBackup(
  directory: string,
  backup: BigIntStats,
  live: BigIntStats | undefined,
): Promise<'restore' | 'remove' | 'archive' | 'keep'> {
  const { staged, identity } = swapPaths(directory);
  const expected = await unlessGone(readFile(identity, 'utf8'));

  // older builds left no record. keep their backup when the staged tree has moved.
  if (
    expected === undefined &&
    live?.isDirectory() &&
    !(await unlessGone(lstat(staged)))
  )
    return 'archive';

  // older builds can also stop between renames, before the staged tree moves.
  const interruptedLegacy =
    !live && expected === undefined && backup.isDirectory();

  const candidate = live ?? (await unlessGone(lstat(staged, { bigint: true })));

  if (
    !candidate?.isDirectory() ||
    candidate.dev !== backup.dev ||
    (!interruptedLegacy && String(candidate.ino) !== expected)
  )
    return 'keep';

  return live ? 'remove' : 'restore';
}

const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** whether `archiveBackup` could have made `name`, so another entry that shares the prefix is never listed. */
export function isArchiveName(name: string): boolean {
  return (
    name.startsWith(archivePrefix) &&
    uuidV4.test(name.slice(archivePrefix.length))
  );
}

/** a rename that loses to another archive of the same backup is done, since the other one moved it. */
export async function archiveBackup(root: string, directory: string) {
  const { previous } = swapPaths(directory);

  await rename(previous, join(root, `${archivePrefix}${randomUUID()}`)).catch(
    async (error: unknown) => {
      if (await unlessGone(lstat(previous))) throw error;
    },
  );
}

/**
 * puts back the `node_modules` a swap killed between its renames moved aside, and archives the backup a finished swap
 * left when its build kept no `staged-id` record, since older retries delete its directory. a start that loses a race to
 * another one has nothing to do.
 */
export async function restoreModules(root: string): Promise<void> {
  const modules = join(root, 'node_modules');
  const [legacy, current] = swapDirectories(root);
  const live = await unlessGone(lstat(modules, { bigint: true }));

  if (live) {
    // a start doesn't need the archive to run, and the next refresh moves or reports the backup. dist.isolated is the
    // refresh's: it can replace `previous` there after a start has judged the old one.
    await archiveFinishedSwap(root, legacy, live).catch(() => undefined);

    return;
  }

  for (const directory of [legacy, current]) {
    const backup = await backupIn(directory);

    if (
      !backup ||
      (await judgeBackup(directory, backup, undefined)) !== 'restore'
    )
      continue;

    await rename(swapPaths(directory).previous, modules).catch(
      async (error: unknown) => {
        if (!(await unlessGone(lstat(modules)))) throw error;
      },
    );

    return;
  }
}

async function archiveFinishedSwap(
  root: string,
  directory: string,
  live: BigIntStats,
) {
  const backup = await backupIn(directory);

  // a refresh archives a file or link named previous. a start leaves it where it is.
  if (
    backup?.isDirectory() &&
    (await judgeBackup(directory, backup, live)) === 'archive'
  )
    await archiveBackup(root, directory);
}
