import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../errors.js';
import { unlessGone } from '../../persistence/json.js';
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

// verbatim links stay relative, so the clone's packages resolve inside the clone. a copy would rewrite them into the live tree.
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
  }: {
    stage: (directory: string) => Promise<void>;
    install: (cwd: string) => Promise<unknown>;
    run: Run;
    signal?: AbortSignal;
  },
): Promise<void> {
  const directory = join(root, 'dist.install');
  const source = join(directory, 'source');
  const modules = join(root, 'node_modules');
  // a stopped or killed attempt leaves its copy here
  await rm(directory, { recursive: true, force: true });

  if ((await installedLockfile(root)) !== 'stale') return;

  try {
    await mkdir(directory);
    await stage(source);

    await run(
      process.execPath,
      ['-e', cloneModules, modules, join(source, 'node_modules')],
      { cwd: root, timeout: 300_000, ...(signal ? { signal } : {}) },
    );

    await install(source).catch((error: unknown) => {
      throw explain(error);
    });

    signal?.throwIfAborted();
    const previous = join(directory, 'previous');
    await rename(modules, previous);

    // finally deletes `previous`, so the old tree goes back first
    await rename(join(source, 'node_modules'), modules).catch(
      async (error: unknown) => {
        await rename(previous, modules);

        throw error;
      },
    );
  } catch (error) {
    throw signal?.aborted ? signal.reason : error;
  } finally {
    // the next attempt removes what a stop leaves, and reports it if it can't
    if (!signal?.aborted)
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
  }
}
