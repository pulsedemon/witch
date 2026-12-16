import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { errorMessage } from '../../errors.js';
import {
  changed,
  fastForward,
  gitIn,
  isFetchRefConflict,
  lockCheckout,
  read,
  reconcilePull,
  topLevel,
} from './checkout-git.js';
import type { CheckoutProgress } from './checkout-git.js';
import { runCommand } from './command.js';
import { sharedRebuild } from './shared-rebuild.js';
import type { RebuildResult } from './shared-rebuild.js';
import type { Run } from './repository.js';

export interface InstallProgress {
  result?: string;
  root?: string;
  checkout?: CheckoutProgress;
  /** the refresh left its pending record, so a running Witch retries what this attempt doesn't finish. */
  recorded?: boolean;
  installed?: boolean;
  built?: boolean;
  /** the post-abort reconcile of `checkout` failed. */
  unconfirmed?: boolean;
}

/** a build that finished before a stop kept its sentence from being posted. */
export const unposted = (progress: InstallProgress) =>
  !!progress.built && !progress.result;

const pendingPrefix = 'witch-refresh-pending.';

/** a checkout's Git directory read from disk, without a git command: `.git`, or where a linked worktree's `.git` file points. */
async function gitDirectory(root: string): Promise<string> {
  const entry = join(root, '.git');

  if ((await lstat(entry)).isDirectory()) return entry;

  const link = /^gitdir: (.+)$/m.exec(await readFile(entry, 'utf8'))?.[1];

  if (!link) throw new Error(`${entry} names no Git directory`);

  return resolve(root, link);
}

/** one file per base, so recording or clearing one base never rewrites another's. it holds the base its name hashes. */
const pendingFile = (directory: string, base: string) =>
  join(
    directory,
    `${pendingPrefix}${createHash('sha256').update(base).digest('hex').slice(0, 16)}`,
  );

/**
 * the base a recorded refresh of the checkout at `root` can now be carried out for: the checkout sits on it with
 * nothing changed. without a record this reads one directory and runs no command.
 */
export async function retryDue(root: string): Promise<string | undefined> {
  const directory = await gitDirectory(root);

  const records = (await readdir(directory)).filter((name) =>
    name.startsWith(pendingPrefix),
  );

  if (!records.length) return undefined;

  const bases = await Promise.all(
    records.map((name) =>
      readFile(join(directory, name), 'utf8').catch(() => ''),
    ),
  );

  const status = await read(gitIn(root));

  return !changed(status) && status.branch && bases.includes(status.branch)
    ? status.branch
    : undefined;
}

/**
 * pulls and rebuilds the checkout Witch runs from when it sits clean on `base`, the branch a pull request merged
 * into. joins another rebuild already running there; unrelated checkout work skips the refresh. running instances
 * keep their code until they restart. a refresh that is skipped or stopped leaves a record of `base` in the
 * checkout's Git directory, which `retryDue` reads; a build, or a failed one, clears it.
 */
export async function refreshInstall(
  root: string,
  base: string,
  run: Run = runCommand,
  {
    signal,
    progress = {},
    notice,
  }: {
    signal?: AbortSignal;
    progress?: InstallProgress;
    notice?(text: string): void;
  } = {},
): Promise<string> {
  signal?.throwIfAborted();

  if (progress.result) return progress.result;

  const git = gitIn(root, signal);

  const failure = (error: unknown): Error => {
    if (error === signal?.reason) throw error;

    // tsc reports its errors on stdout, which the message leaves out
    const { stdout } = error as { stdout?: unknown };

    const tail =
      typeof stdout === 'string'
        ? stdout.trim().split('\n').slice(-20).join('\n')
        : '';

    return new Error(
      `Witch's checkout at ${root} wasn't rebuilt: ${errorMessage(error).trim()}${tail && `\n${tail}`}`,
      { cause: error },
    );
  };

  const directory = await git('rev-parse', '--absolute-git-dir').catch(
    (error: unknown) => {
      throw failure(error);
    },
  );

  const pending = pendingFile(directory, base);

  // before joining or building, so a caller that joins another base's attempt still leaves its own base wanted
  await writeFile(pending, base).catch((error: unknown) => {
    throw failure(error);
  });

  progress.recorded = true;

  const outcome = await sharedRebuild(directory, rebuild, {
    signal,
    failure,
    waiting: () =>
      notice?.(
        `Another Witch is rebuilding Witch at ${root}; waiting for its result.`,
      ),
  });

  if (outcome.built) {
    progress.installed = true;
    progress.built = true;
    progress.result = outcome.text;
  }

  return outcome.text;

  async function rebuild(): Promise<RebuildResult> {
    // again, since a build that ended just before this attempt began cleared it
    await writeFile(pending, base);
    const retried = `Witch rebuilds it once it is clean on ${base}.`;
    const lock = await lockCheckout(git);

    if (!lock)
      return {
        text: `Witch's checkout at ${root} is busy, so it wasn't rebuilt. ${retried}`,
        built: false,
      };

    let failed = false;

    try {
      progress.root ??= await topLevel(git);
      progress.checkout ??= {};
      const status = await read(git);
      const head = await git('rev-parse', 'HEAD');
      const checkout = progress.checkout;

      if (
        status.branch !== base ||
        changed(status) ||
        (checkout.head && head !== checkout.head && head !== checkout.target)
      )
        return {
          text: `Witch's checkout at ${root} isn't clean on ${base}, so it wasn't rebuilt. ${retried}`,
          built: false,
        };

      if (!checkout.done && !(await fastForward(git, base, checkout)))
        return {
          text: `Witch's checkout at ${root} isn't clean on ${base}, so it wasn't rebuilt. ${retried}`,
          built: false,
        };

      if (!progress.installed) {
        await run('pnpm', ['install', '--frozen-lockfile'], {
          cwd: root,
          timeout: 300_000,
          ...(signal ? { signal } : {}),
        });

        progress.installed = true;
      }

      if (!progress.built) {
        await run('pnpm', ['build'], {
          cwd: root,
          timeout: 300_000,
          ...(signal ? { signal } : {}),
          // SIGKILL between the build's two dist renames would leave no dist; it defers SIGTERM until both land.
          // a build that ignored SIGTERM would hold the stop until it exits.
          killSignal: 'SIGTERM',
        });

        progress.built = true;
      }

      const text = `Rebuilt Witch at ${await git('rev-parse', '--short', 'HEAD')}, for its next start.`;
      await rm(pending, { force: true });

      return { text, built: true };
    } catch (error) {
      failed = true;

      // a failed rebuild isn't retried; an interrupted one, or one a shared remote ref's change stopped, is
      if (error !== signal?.reason && !isFetchRefConflict(error))
        await rm(pending, { force: true }).catch(() => undefined);

      if (error === signal?.reason && progress.checkout?.target)
        await gitIn(root, AbortSignal.timeout(1000))('rev-parse', 'HEAD')
          .then((head) => reconcilePull(progress.checkout!, head))
          .catch(() => (progress.unconfirmed = true));

      throw error;
    } finally {
      await lock.close().catch((error: unknown) => {
        if (!failed) throw error;
      });
    }
  }
}

/**
 * carries out a recorded refresh for a running Witch, which posts through `notice` only when it builds. a failure's
 * text is returned, since raising it would leave the conversation in an error that holds every later retry back.
 */
export async function retryRefresh(
  root: string,
  base: string,
  signal: AbortSignal,
  notice: (text: string) => void,
  run?: Run,
): Promise<string | undefined> {
  const progress: InstallProgress = {};

  try {
    const text = await refreshInstall(root, base, run, {
      signal,
      progress,
    });

    if (progress.built) notice(text);
  } catch (error) {
    if (error !== signal.reason) return errorMessage(error).trim();
  }

  return undefined;
}
