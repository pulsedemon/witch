import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { joinStops } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import { replaceFile, unlessGone } from '../../persistence/json.js';
import {
  changed,
  fastForward,
  fetchRemote,
  gitIn,
  isFetchRefConflict,
  lockCheckout,
  lockInstall,
  read,
  reconcilePull,
  topLevel,
  upstreamCommit,
} from './checkout-git.js';
import type { CheckoutProgress } from './checkout-git.js';
import { runCommand } from './command.js';
import {
  parseStatus,
  statusArgs,
  statusSettings,
  type Run,
} from './repository.js';
import { sharedRebuild } from './shared-rebuild.js';
import type { RebuildResult } from './shared-rebuild.js';

export interface InstallProgress {
  result?: string;
  root?: string;
  checkout?: CheckoutProgress;
  /** the generation covered by this checkout, or true for a retry that hasn't read its record yet. */
  recorded?: string | true;
  /** report the failure even though the refresh stays pending. */
  retrying?: boolean;
  installed?: boolean;
  built?: boolean;
  /** the post-abort reconcile of `checkout` failed. */
  unconfirmed?: boolean;
}

const pendingPrefix = 'witch-refresh-pending.';

/** cleanup and the timer can encounter the same failure, with any number of busy ticks in between. */
export function installNotices(notice: (text: string) => void) {
  const failures = new Map<string, string>();

  return (
    base: string,
    text: string,
    outcome: 'built' | 'failed' | 'skipped',
  ) => {
    if (outcome === 'built') failures.delete(base);
    else if (outcome === 'failed') {
      if (failures.get(base) === text) return;

      failures.set(base, text);
    }

    notice(text);
  };
}

/** only a conventional checkout can skip git's directory lookup on every tick. */
async function gitDirectory(
  root: string,
  signal?: AbortSignal,
): Promise<string> {
  const entry = join(root, '.git');

  if (
    process.env.GIT_DIR === undefined &&
    process.env.GIT_WORK_TREE === undefined &&
    (await unlessGone(lstat(entry)))?.isDirectory()
  )
    return entry;

  return gitIn(root, signal)('rev-parse', '--absolute-git-dir');
}

/** hash the base so branch names containing slashes still name a single file. */
const pendingFile = (directory: string, base: string) =>
  join(
    directory,
    `${pendingPrefix}${createHash('sha256').update(base).digest('hex').slice(0, 16)}`,
  );

/** under the admission lock, no writer can still be replacing this record. */
async function removeInterruptedWrites(directory: string, pending: string) {
  const prefix = basename(pending) + '.';

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const { name } = entry;

    if (
      entry.isFile() &&
      name.startsWith(prefix) &&
      name.endsWith('.tmp') &&
      z.uuidv4().safeParse(name.slice(prefix.length, -4)).success
    )
      await rm(join(directory, name), { force: true });
  }
}

/** an ordinary checkout with nothing pending needs no git command. */
export async function retryDue(
  root: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const directory = await gitDirectory(root, signal);
  const names = await readdir(directory);

  if (
    !names.some(
      (name) => name.startsWith(pendingPrefix) && !name.endsWith('.tmp'),
    )
  )
    return undefined;

  const { env, filtersDisabled } = await statusSettings(
    (command, args, options) =>
      runCommand(command, args, { ...options, signal }),
    root,
  );

  const git = gitIn(root, signal, undefined, env);

  // a submodule can have filters of its own. the locked refresh checks it before moving files.
  const status = parseStatus(
    await git(...statusArgs, '--ignore-submodules=dirty'),
  );

  if (
    !status.upstream ||
    status.staged ||
    status.conflicts ||
    (status.modified && !filtersDisabled)
  )
    return undefined;

  const pending = pendingFile(directory, status.branch);

  if (
    (await unlessGone(readFile(pending, 'utf8')))?.split('\n')[0] !==
    status.branch
  )
    return undefined;

  return (await upstreamCommit(git, status.branch)) ? status.branch : undefined;
}

/** rebuilds the checkout Witch runs from. a retry consumes an existing record, even when another Witch finishes first. */
export async function refreshInstall(
  root: string,
  base: string,
  run: Run = runCommand,
  {
    signal,
    progress = {},
    notice,
    held,
  }: {
    signal?: AbortSignal;
    progress?: InstallProgress;
    notice?(text: string): void;

    held?(): Promise<string | undefined>;
  } = {},
): Promise<string> {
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

  if (progress.result) {
    signal?.throwIfAborted();

    return progress.result;
  }

  const { recorded } = progress;
  delete progress.retrying;

  // a fresh request needs its own deadline so a stop doesn't prevent recording it
  const directory = await gitDirectory(
    root,
    recorded ? signal : AbortSignal.timeout(5000),
  ).catch((error: unknown) => {
    throw failure(error);
  });

  const pending = pendingFile(directory, base);
  const current = () => unlessGone(readFile(pending, 'utf8'));
  let settled = false;

  const outcome = await sharedRebuild(directory, rebuild, {
    record: recorded
      ? undefined
      : async () => {
          const generation = `${base}\n${randomUUID()}`;
          await replaceFile(pending, generation);
          progress.recorded = generation;

          await removeInterruptedWrites(directory, pending).catch(
            (error: unknown) =>
              notice?.(
                `Witch couldn't remove an interrupted refresh write: ${errorMessage(error)}`,
              ),
          );
        },
    settle: async () => {
      if (settled && (await current()) === progress.recorded)
        await rm(pending, { force: true });
    },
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
  } else if (outcome.retrying) progress.retrying = true;

  return outcome.text;

  async function rebuild(): Promise<RebuildResult> {
    const generation = await current();

    if (generation === undefined) {
      progress.result = `The recorded rebuild of Witch's checkout at ${root} was already attempted.`;

      return { text: progress.result, built: false };
    }

    // a resumed checkout that skips the fetch still covers only its original generation
    if (!progress.checkout?.done) progress.recorded = generation;

    const busy = {
      text: `Witch's checkout at ${root} is busy, so it wasn't rebuilt.`,
      built: false,
    };

    const lock = await lockCheckout(git);

    if (!lock) return busy;

    let writing: FileHandle | undefined;
    let failed = false;

    const occupied = async () => {
      const reason = await held?.();

      if (reason)
        return {
          text: `Witch's checkout at ${root} wasn't rebuilt, since ${reason}. Witch will try again.`,
          built: false,
        };
    };

    const moved = {
      text: `Witch's checkout at ${root} isn't clean on ${base}, so it wasn't rebuilt. Witch rebuilds it once it is clean on ${base}.`,
      built: false,
    };

    try {
      const taken = await occupied();

      if (taken) return taken;

      writing = await lockInstall(root);

      if (!writing) return busy;

      progress.root ??= await topLevel(git);
      const checkout = (progress.checkout ??= {});
      const status = await read(git);

      if (
        status.branch !== base ||
        changed(status) ||
        (checkout.head &&
          status.commit !== checkout.head &&
          status.commit !== checkout.target)
      )
        return moved;

      let target: string | undefined;

      if (!checkout.done) {
        const missing = {
          text: `Witch's checkout at ${root} wasn't rebuilt. Witch will try again once ${base} has an upstream commit.`,
          built: false,
        };

        if (!status.upstream) return missing;

        try {
          await fetchRemote(git);
        } catch (error) {
          if (error === signal?.reason || isFetchRefConflict(error))
            throw error;

          return {
            text: `${failure(error).message}\nWitch will retry the fetch.`,
            built: false,
            retrying: true,
          };
        }

        target = await upstreamCommit(git, base);

        if (!target) return missing;

        // a peer can start a turn during the fetch. check before moving its files.
        const entered = await occupied();

        if (entered) return entered;
      }

      // failed fast-forwards, installs and builds are terminal. a changed checkout or a stop still needs a retry.
      settled = true;

      if (target && !(await fastForward(git, base, checkout, target))) {
        settled = false;

        return moved;
      }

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
          // the build defers SIGTERM across the two dist renames so a stop can't leave dist missing
          killSignal: 'SIGTERM',
        });

        progress.built = true;
      }

      return {
        text: `Rebuilt Witch at ${await git('rev-parse', '--short', 'HEAD')}, for its next start.`,
        built: true,
      };
    } catch (error) {
      failed = true;

      if (error === signal?.reason) {
        settled = false;

        if (progress.checkout?.target)
          await gitIn(root, AbortSignal.timeout(1000))('rev-parse', 'HEAD')
            .then((head) => reconcilePull(progress.checkout!, head))
            .catch(() => (progress.unconfirmed = true));
      }

      throw error;
    } finally {
      await joinStops([writing?.close(), lock.close()]).catch(
        (error: unknown) => {
          if (!failed) throw error;
        },
      );
    }
  }
}

/** return failures as notices. a conversation error would block later retries. */
export async function retryRefresh(
  root: string,
  base: string,
  signal: AbortSignal,
  notice: (text: string) => void,
  { run, held }: { run?: Run; held?: () => Promise<string | undefined> } = {},
): Promise<string | undefined> {
  const progress: InstallProgress = { recorded: true };

  try {
    const text = await refreshInstall(root, base, run, {
      signal,
      progress,
      held,
    });

    if (progress.built) notice(text);
    else if (progress.retrying) return text;
  } catch (error) {
    if (error !== signal.reason) return errorMessage(error).trim();
  }

  return undefined;
}
