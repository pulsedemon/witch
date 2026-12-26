import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { errorMessage, failureOf } from '../../errors.js';
import { unlessGone } from '../../persistence/json.js';
import {
  archiveBackup,
  backupIn,
  isArchiveName,
  judgeBackup,
  swapDirectories,
  swapPaths,
} from './install-swap.js';
import type { Run } from './repository.js';

/** pnpm writes the lockfile of a finished install here, so a difference from `pnpm-lock.yaml` means the next install changes packages. */
export async function installedLockfile(
  root: string,
): Promise<'absent' | 'current' | 'stale'> {
  const [installed, wanted] = await Promise.all([
    unlessGone(readFile(join(root, 'node_modules/.pnpm/lock.yaml'), 'utf8')),
    unlessGone(readFile(join(root, 'pnpm-lock.yaml'), 'utf8')),
  ]);

  if (installed === undefined || wanted === undefined) return 'absent';

  return installed === wanted ? 'current' : 'stale';
}

// without verbatimSymlinks, cpSync rewrites relative links to point into the live tree.
const cloneModules =
  "const fs = require('node:fs'); fs.cpSync(process.argv[1], process.argv[2], { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });";

const standalone = /node-gyp: (?:command )?not found/;

function explain(error: unknown): Error {
  const { stdout, stderr } = error as { stdout?: string; stderr?: string };

  const cause = standalone.test(`${stdout ?? ''}\n${stderr ?? ''}`)
    ? " The pnpm on PATH can't run node-gyp, which standalone pnpm doesn't bundle. Put Corepack's pnpm ahead of it on PATH, as the README's install section describes, and start Witch again from that shell."
    : '';

  return Object.assign(
    new Error(
      `the install of its dependencies failed in a copy, so node_modules is unchanged.${cause} The next merge's refresh tries again.\n${errorMessage(error)}`,
      { cause: error },
    ),
    { stdout },
  );
}

export class RetainedBackup extends Error {}

/** names every archived backup. Witch never deletes one, so the owner has to. */
export async function archivedBackupsNotice(
  root: string,
): Promise<string | undefined> {
  const archives = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && isArchiveName(entry.name))
    .map((entry) => join(root, entry.name))
    .sort();

  if (!archives.length) return undefined;

  return `Witch archived a previous node_modules at ${archives.join(', ')}, and deleting ${archives.length === 1 ? 'it' : 'them'} reclaims the space.`;
}

/**
 * installs the commit's dependencies on a clone of `node_modules` in a copy of the commit, then swaps the clone in, so a
 * failed install leaves the checkout as it was. it installs only when `node_modules` was installed from another lockfile.
 */
export async function installIsolated(
  root: string,
  {
    stage,
    install,
    run,
    signal,
    notice,
  }: {
    stage: (directory: string) => Promise<void>;
    install: (cwd: string) => Promise<unknown>;
    run: Run;
    signal?: AbortSignal;
    notice?(text: string): void;
  },
): Promise<void> {
  const [legacy, directory] = swapDirectories(root);
  const { source, staged, previous, identity } = swapPaths(directory);
  const modules = join(root, 'node_modules');

  async function cleanup(swap: string) {
    const backup = await backupIn(swap);
    signal?.throwIfAborted();

    if (backup) {
      const { previous: retained } = swapPaths(swap);

      const verdict = await judgeBackup(
        swap,
        backup,
        await unlessGone(lstat(modules, { bigint: true })),
      );

      signal?.throwIfAborted();

      switch (verdict) {
        case 'keep':
          throw new RetainedBackup(
            `the previous node_modules is still at ${retained}. Move it out of ${basename(swap)} before retrying.`,
          );

        case 'archive':
          await archiveBackup(root, swap);

          break;

        case 'remove':
          // a partial removal must leave the publication record until the backup is gone.
          await rm(retained, { recursive: true, force: true });

          break;

        case 'restore':
          await rename(retained, modules).catch((error: unknown) => {
            throw new RetainedBackup(errorMessage(error), { cause: error });
          });
      }
    }

    await rm(swap, { recursive: true, force: true });
  }

  // older builds' retries delete their directory, so a backup left there moves out of their reach
  async function adopt() {
    if (!(await backupIn(legacy)) || (await backupIn(directory))) return;

    signal?.throwIfAborted();
    await rm(directory, { recursive: true, force: true });
    await rename(legacy, directory);
  }

  await adopt()
    .then(() => cleanup(legacy))
    .then(() => cleanup(directory))
    .catch((error: unknown) => {
      throw signal?.aborted ? signal.reason : error;
    });

  if ((await installedLockfile(root)) !== 'stale') return;

  let rollbackFailure: string | undefined;

  try {
    await mkdir(directory);
    await stage(source);

    await run(process.execPath, ['-e', cloneModules, modules, staged], {
      cwd: root,
      timeout: 300_000,
      ...(signal ? { signal } : {}),
    });

    await install(source).catch((error: unknown) => {
      throw explain(error);
    });

    // rename preserves the inode. compare devices only within one mount, since remounts can renumber them.
    const { ino } = await lstat(staged, { bigint: true });
    await writeFile(identity, String(ino));
    signal?.throwIfAborted();
    await rename(modules, previous);

    try {
      await rename(staged, modules);
    } catch (error) {
      rollbackFailure = await failureOf(rename(previous, modules));

      if (rollbackFailure === undefined) throw error;

      const message = `the node_modules swap failed: ${errorMessage(error)}\nRollback failed: ${rollbackFailure}\nThe previous node_modules is at ${previous}.`;

      if (signal?.aborted) notice?.(message);

      throw new RetainedBackup(message, { cause: error });
    }

    signal?.throwIfAborted();
  } catch (error) {
    throw signal?.aborted ? signal.reason : error;
  } finally {
    // the next attempt removes what a stop leaves, and reports it if it can't
    if (!signal?.aborted && rollbackFailure === undefined)
      await cleanup(directory).catch(() => undefined);
  }
}
