import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { replaceFile, unlessGone } from '../../persistence/json.js';
import { holdBranchAbsence } from './branch-hold.js';
import {
  CheckoutBusy,
  changed,
  fastForward,
  fetchRemote,
  gitIn,
  guardBuild,
  pendingMerge,
  isFetchRefConflict,
  lockCheckout,
  read,
  reconcilePull,
} from './checkout-git.js';
import type { CheckoutProgress, Git } from './checkout-git.js';
import { stageCommit } from '../review/expanded-review.js';
import { runCommand } from './command.js';
import {
  checkoutUpstream,
  sourceCommit,
  trackedCommit,
} from './checkout-upstream.js';
import { branchRemote, mergesOf } from './head-retention.js';
import { installIsolated, RetainedBackup } from './isolated-install.js';
import {
  parseStatus,
  statusArgs,
  statusSettings,
  type Run,
} from './repository.js';
import { onGitHub } from './pull-requests.js';
import { sharedRebuild, tryRebuildAdmission } from './shared-rebuild.js';
import type { RebuildResult } from './shared-rebuild.js';

class UpstreamChanged extends Error {}

async function upstreamConfig(git: Git, base: string) {
  const [remote, source] = await Promise.all([
    branchRemote(git, base),
    mergesOf(git, base),
  ]);

  return { remote, source };
}

async function upstreamBinding(git: Git, base: string, upstream: string) {
  const tracking = await checkoutUpstream(git, base);

  if (!tracking) return undefined;

  return { upstream, tracking, ...(await upstreamConfig(git, base)) };
}

export interface InstallProgress {
  result?: string;
  root?: string;
  checkout?: CheckoutProgress;
  binding?: Awaited<ReturnType<typeof upstreamBinding>>;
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

const pendingRecord = (name: string) =>
  name.startsWith(pendingPrefix) && !name.endsWith('.tmp');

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

// a retarget can point to a branch only the next fetch will create locally.
const needsFetch = '\n\nfetch';

async function recordedFor(directory: string, base: string) {
  const record = await unlessGone(
    readFile(pendingFile(directory, base), 'utf8'),
  );

  return record?.split('\n', 1)[0] === base ? record : undefined;
}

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

/**
 * removes records whose pull request's repository no longer has their base and that no local branch of that name can
 * bring due. a record without its pull request's URL names no repository to ask, so it stays. a record whose check
 * fails stays too, and the pass rejects with the first failure once the other records are checked.
 */
export async function clearDeletedBases(
  root: string,
  run: Run = runCommand,
  signal?: AbortSignal,
) {
  const directory = await gitDirectory(root, signal);
  let failed: unknown;

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const path = join(directory, entry.name);

    if (!entry.isFile() || !pendingRecord(entry.name)) continue;

    const generation = await unlessGone(readFile(path, 'utf8'));

    if (generation === undefined) continue;

    const [base, , url] = generation.split('\n');

    // Witch names each record after its base, so any other file sharing the prefix isn't one
    if (!base || !url || pendingFile(directory, base) !== path) continue;

    try {
      if ((await onGitHub(run, root, { url }, base, signal)) !== false)
        continue;

      signal?.throwIfAborted();
      // a busy admission leaves the record for a later pass
      const lock = await tryRebuildAdmission(directory);

      if (!lock) continue;

      try {
        // a fresh request waits 5 s for admission, so the branch hold gets 1 s
        const git = gitIn(
          root,
          AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(1000),
          ]),
        );

        // a newer request or a local branch made during the lookup can still come due
        if ((await unlessGone(readFile(path, 'utf8'))) !== generation) continue;

        await holdBranchAbsence(git, base, async (held) => {
          held.signal?.throwIfAborted();
          await rm(path, { force: true });
        });
      } finally {
        await lock.close();
      }
    } catch (error) {
      if (signal?.aborted) throw error;

      failed ??= error;
    }
  }

  if (failed !== undefined) throw failed;
}

/** an ordinary checkout with nothing pending needs no git command. */
export async function retryDue(
  root: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const directory = await gitDirectory(root, signal);

  if (!(await readdir(directory)).some(pendingRecord)) return undefined;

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

  const record = await recordedFor(directory, status.branch);

  if (!record) return undefined;

  if (record.endsWith(needsFetch)) return status.branch;

  const tracking = await checkoutUpstream(git, status.branch);

  return tracking && (await trackedCommit(git, tracking))
    ? status.branch
    : undefined;
}

/**
 * a record stays while its refresh runs or waits to retry, so a Witch that starts beside one can be on the build from
 * before it. a stop after the build swaps `dist` also leaves the record, beside the new build.
 */
export async function pendingRefreshNotice(
  root: string,
): Promise<string | undefined> {
  const directory = await gitDirectory(root);

  if (!(await readdir(directory)).some(pendingRecord)) return undefined;

  const branch = await gitIn(root)('branch', '--show-current');

  // a record for a base the checkout isn't on never rebuilds it
  if (!(await recordedFor(directory, branch))) return undefined;

  return `A rebuild of Witch's checkout at ${root} is pending, so this Witch can be running the build from before it. If that rebuild changes Witch, UPDATE AVAILABLE shows in the top row; run /restart again then.`;
}

/**
 * dependency files that differ from `head`, or 'visible' when git status reports any of them. a fresh index ignores
 * the checkout's assume-unchanged bits but preserves Git's text conversions.
 */
async function dependenciesChanged(
  root: string,
  directory: string,
  head: string,
  signal: AbortSignal,
  closing?: AbortSignal,
) {
  const command = async (index: boolean, ...args: string[]) =>
    (
      await runCommand('git', args, {
        cwd: root,
        timeout: 60_000,
        env: {
          ...process.env,
          ...(index && { GIT_INDEX_FILE: join(directory, 'index') }),
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        },
        signal,
        ...(closing ? { release: closing } : {}),
      })
    ).stdout;

  const git = (...args: string[]) => command(true, ...args);

  await git(
    '-c',
    'core.ignoreStat=false',
    '-c',
    'core.splitIndex=false',
    'read-tree',
    '--no-sparse-checkout',
    head,
  );

  const changed = await git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-only',
    head,
    '--',
    'package.json',
    'pnpm-lock.yaml',
    'patches',
    'pnpm-workspace.yaml',
    '.npmrc',
  );

  const files = changed.split('\n').filter(Boolean);

  if (
    files.length &&
    (await command(
      false,
      '--literal-pathspecs',
      'status',
      '--porcelain',
      '--',
      ...files,
    ))
  )
    return 'visible';

  return files;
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
    rollbackNotice = notice,
    held,
    closing,
    pullRequest,
  }: {
    /** the merged pull request's URL, which names the repository its base belongs to. */
    pullRequest?: string;
    signal?: AbortSignal;
    /** Witch's close, whose `NativeStop` deadline releases a stopped build. */
    closing?: AbortSignal;
    progress?: InstallProgress;
    notice?(text: string): void;

    rollbackNotice?(text: string): void;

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

  const hookFile = join(
    directory,
    'witch-refresh-hook.' + basename(pending).slice(pendingPrefix.length),
  );

  const current = () => recordedFor(directory, base);
  let settlement: 'remove' | 'fetch' | 'missing' | undefined;

  const outcome = await sharedRebuild(directory, rebuild, {
    record: recorded
      ? undefined
      : async () => {
          const fetch = (await current())?.endsWith(needsFetch);
          const request = `${base}\n${randomUUID()}${pullRequest ? `\n${pullRequest}` : ''}`;
          const generation = fetch ? request + needsFetch : request;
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
      if (!settlement) return;

      const record = await current();

      if (!record) return;

      // a newer request for this base can have joined the rejected refresh.
      if (settlement === 'fetch') {
        if (!record.endsWith(needsFetch))
          await replaceFile(pending, record + needsFetch);

        return;
      }

      if (record !== progress.recorded) return;

      if (settlement === 'remove') await rm(pending, { force: true });
      else if (record.endsWith(needsFetch))
        await replaceFile(pending, record.slice(0, -needsFetch.length));
    },
    signal,
    closing,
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

    let failed = false;
    let building = false;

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

      if (!(await lock.write())) return busy;

      progress.root ??= lock.top;
      const checkout = (progress.checkout ??= {});
      const status = await read(git);

      if (
        status.branch !== base ||
        changed(status) ||
        (checkout.done && !progress.built && (await pendingMerge(git))) ||
        (checkout.head &&
          status.commit !== checkout.head &&
          status.commit !== checkout.target)
      )
        return moved;

      const missing = {
        text: `Witch's checkout at ${root} wasn't rebuilt. Witch will try again once ${base} has an upstream commit.`,
        built: false,
      };

      const refetched = !checkout.done && generation.endsWith(needsFetch);
      let supplied: string | undefined;

      if (!checkout.done) {
        if (!status.upstream) return missing;

        try {
          progress.binding = await upstreamBinding(git, base, status.upstream);

          if (!progress.binding) return missing;

          await fetchRemote(git);

          if (refetched)
            supplied = await sourceCommit(
              git,
              progress.binding.remote?.name ?? '.',
              progress.binding.tracking,
            );
        } catch (error) {
          if (error === signal?.reason || isFetchRefConflict(error))
            throw error;

          return {
            text: `${failure(error).message}\nWitch will retry the fetch.`,
            built: false,
            retrying: true,
          };
        }

        // a peer can start a turn during the fetch. check before moving its files.
        const entered = await occupied();

        if (entered) return entered;
      }

      // a resumed install must still belong to the upstream its fast-forward used
      const binding = progress.binding;

      if (!status.upstream || !binding)
        return progress.built ? await report(checkout.head!) : missing;

      const verifyUpstream = async (runner: Git) => {
        if ((await checkoutUpstream(runner, base)) !== binding.tracking)
          throw new UpstreamChanged();

        const { remote, source } = await upstreamConfig(runner, base);

        if (
          remote?.name !== binding.remote?.name ||
          remote?.url !== binding.remote?.url ||
          source !== binding.source
        )
          throw new UpstreamChanged();
      };

      if (status.upstream !== binding.upstream) throw new UpstreamChanged();

      await verifyUpstream(git);
      const target = await trackedCommit(git, binding.tracking);

      if (!target) {
        if (progress.built) return await report(checkout.head!);

        if (!checkout.done) settlement = 'missing';

        return missing;
      }

      // the record keeps its fetch, since the ref can hold another source's commit until the remote has this one.
      if (refetched && supplied !== target) return missing;

      // a changed checkout, a stop or an unresolved backup keeps the refresh pending.
      settlement = 'remove';

      if (!checkout.done) {
        const hook = await unlessGone(readFile(hookFile, 'utf8'));

        // a fresh request can replace the generation without dispatching the previous commit's hook.
        if (hook && hook === status.commit) {
          checkout.phase = 'published';
          checkout.target = status.commit;
        }

        let advanced: boolean;

        try {
          advanced = await fastForward(git, base, checkout, {
            upstream: binding.upstream,
            target,
            verifyUpstream,
          });
        } catch (error) {
          if (error instanceof CheckoutBusy) {
            settlement = undefined;

            return busy;
          }

          throw error;
        } finally {
          // the timer starts its next attempt with a fresh progress object.
          if (checkout.phase === 'published') {
            settlement = undefined;
            await replaceFile(hookFile, checkout.target!);
          } else if (hook !== undefined) await rm(hookFile, { force: true });
        }

        if (!advanced) {
          settlement = undefined;
          const after = await read(git);

          if (after.branch === base && after.upstream !== binding.upstream)
            throw new UpstreamChanged();

          return moved;
        }
      }

      const head = checkout.head!;

      const staging = AbortSignal.any([
        ...(signal ? [signal] : []),
        ...(closing ? [closing] : []),
      ]);

      const stage = (directory: string) =>
        stageCommit(lock.top, head, directory, staging, {
          kind: 'build source',
          ...(closing && { release: closing }),
        });

      const install = (cwd: string) =>
        run('pnpm', ['install', '--frozen-lockfile'], {
          cwd,
          timeout: 300_000,
          ...(signal ? { signal } : {}),
        });

      if (!progress.installed) {
        await installIsolated(lock.top, {
          stage,
          install,
          run,
          signal,
          notice: rollbackNotice,
        });

        await install(root);
        progress.installed = true;
      }

      if (!progress.built) {
        // the fast-forward is confirmed from here, so a stop needs no reconciling query
        building = true;

        const result = await guardBuild(
          git,
          base,
          head,
          async (guard, snapshot) => {
            const source = join(snapshot, 'source');
            const cwd = join(lock.top, snapshot);

            try {
              await stage(join(lock.top, source));

              const changed = await dependenciesChanged(
                lock.top,
                cwd,
                head,
                staging,
                closing,
              );

              // the retry waits for a clean checkout, as with any edit git status reports
              if (changed === 'visible') return 'moved';

              // the live index hides these edits, so a retry would refuse them again. failing consumes the request.
              if (changed.length)
                throw new Error(
                  `Git's index reports ${changed.join(', ')} unchanged, but the files differ from ${head.slice(0, 8)}.`,
                );

              staging.throwIfAborted();

              // pnpm 10 checks patch mtimes relative to its process cwd. let Git check content
              // and use --dir for the installed project's configuration and dependency state.
              await run(
                'pnpm',
                [
                  '--dir',
                  '..',
                  'exec',
                  'node',
                  join(source, 'scripts/build.mjs'),
                  'dist',
                  '--refresh',
                ],
                {
                  cwd,
                  timeout: 300_000,
                  // a second install could pick up edits made after the frozen install.
                  env: {
                    ...process.env,
                    npm_config_verify_deps_before_run: 'error',
                    pnpm_config_verify_deps_before_run: 'error',
                  },
                  ...(signal ? { signal } : {}),
                  ...(closing ? { release: closing } : {}),
                  // the build defers SIGTERM across the two dist renames.
                  killSignal: 'SIGTERM',
                  locks: lock.handles(),
                  checkout: guard,
                },
              );
            } catch (error) {
              throw signal?.aborted ? signal.reason : error;
            }
          },
          closing,
        );

        building = false;

        if (result !== 'built') {
          settlement = undefined;

          if (result === 'moved') delete progress.installed;

          return result === 'busy' ? busy : moved;
        }

        progress.built = true;
      }

      return await report(head);
    } catch (error) {
      if (error instanceof UpstreamChanged) {
        settlement = 'fetch';

        if (progress.built) return await report(progress.checkout!.head!);

        return {
          text: `The upstream of ${base} changed during the refresh. Witch will try again.`,
          built: false,
        };
      }

      if (error instanceof RetainedBackup) {
        settlement = undefined;

        return { text: failure(error).message, built: false, retrying: true };
      }

      failed = true;

      if (error === signal?.reason) {
        settlement = undefined;

        // a build follows a confirmed fast-forward, and its stop leaves no time to spare
        if (progress.checkout?.target && !building)
          await gitIn(root, AbortSignal.timeout(1000))('rev-parse', 'HEAD')
            .then((head) => reconcilePull(progress.checkout!, head))
            .catch(() => (progress.unconfirmed = true));
      }

      throw error;
    } finally {
      await lock.close().catch((error: unknown) => {
        if (!failed) throw error;
      });
    }
  }

  async function report(head: string): Promise<RebuildResult> {
    return {
      text: `Rebuilt Witch at ${await git('rev-parse', '--short', head)}, for its next start.`,
      built: true,
    };
  }
}

/** return failures as notices. a conversation error would block later retries. */
export async function retryRefresh(
  root: string,
  base: string,
  signal: AbortSignal,
  notice: (text: string) => void,
  {
    run,
    held,
    closing,
  }: {
    run?: Run;
    held?: () => Promise<string | undefined>;
    closing?: AbortSignal;
  } = {},
): Promise<string | undefined> {
  const progress: InstallProgress = { recorded: true };
  let rollback: string | undefined;

  try {
    const text = await refreshInstall(root, base, run, {
      signal,
      progress,
      rollbackNotice: (text) => {
        rollback = text;
      },
      held,
      closing,
    });

    if (progress.built) notice(text);
    else if (progress.retrying) return text;
  } catch (error) {
    return error === signal.reason ? rollback : errorMessage(error).trim();
  }

  return undefined;
}
