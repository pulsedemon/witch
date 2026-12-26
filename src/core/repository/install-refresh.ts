import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { replaceFile, unlessGone } from '../../persistence/json.js';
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
  unlessExit1,
  upstreamCommit,
} from './checkout-git.js';
import type { CheckoutProgress, Git } from './checkout-git.js';
import { stageCommit } from '../review/expanded-review.js';
import { runCommand } from './command.js';
import { branchRemote } from './head-retention.js';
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

/** a fetch refspec can map a different remote branch onto the same local tracking ref. */
async function upstreamBinding(git: Git, base: string, upstream: string) {
  const [remote, source] = await Promise.all([
    branchRemote(git, base),
    unlessExit1(git('config', '--get-all', `branch.${base}.merge`), ''),
  ]);

  return { remote, source, upstream };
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

const recordedFor = async (directory: string, base: string) =>
  (await unlessGone(readFile(pendingFile(directory, base), 'utf8')))?.split(
    '\n',
  )[0] === base;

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
 * removes other bases' records whose pull request's repository no longer has the base. a record without its pull
 * request's URL names no repository to ask, so it stays.
 */
async function clearDeleted(
  run: Run,
  git: Git,
  directory: string,
  own: string,
  signal?: AbortSignal,
) {
  const absent: { path: string; base: string; generation: string }[] = [];

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);

    if (!entry.isFile() || !pendingRecord(entry.name) || path === own) continue;

    const generation = await unlessGone(readFile(path, 'utf8'));

    if (generation === undefined) continue;

    const [base, , url] = generation.split('\n');

    // Witch names each record after its base, so any other file sharing the prefix isn't one
    if (!base || !url || pendingFile(directory, base) !== path) continue;

    if ((await onGitHub(run, git.cwd, { url }, base, signal)) === false)
      absent.push({ path, base, generation });
  }

  if (!absent.length) return;

  // a busy admission leaves the records for a later rebuild
  const lock = await tryRebuildAdmission(directory);

  if (!lock) return;

  try {
    // a newer request or a local branch, made during the lookup, can still come due
    for (const { path, base, generation } of absent)
      if (
        (await unlessGone(readFile(path, 'utf8'))) === generation &&
        !(await unlessExit1(
          git('show-ref', '--verify', '--quiet', `refs/heads/${base}`).then(
            () => true,
          ),
          false,
        ))
      )
        await rm(path, { force: true });
  } finally {
    await lock.close();
  }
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

  if (!(await recordedFor(directory, status.branch))) return undefined;

  return (await upstreamCommit(git, status.branch)) ? status.branch : undefined;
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

  const current = () => unlessGone(readFile(pending, 'utf8'));
  let settled = false;
  let rebuilt = false;

  const outcome = await sharedRebuild(directory, rebuild, {
    record: recorded
      ? undefined
      : async () => {
          const generation = `${base}\n${randomUUID()}${pullRequest ? `\n${pullRequest}` : ''}`;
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

  if (!rebuilt) return outcome.text;

  // the build has settled by now, so a slow or stopped lookup can't undo or delay that
  const stop = AbortSignal.any([
    ...(signal ? [signal] : []),
    ...(closing ? [closing] : []),
  ]);

  const uncleared = await clearDeleted(run, git, directory, pending, stop).then(
    () => undefined,
    (error: unknown) => (stop.aborted ? undefined : error),
  );

  // the timer posts only this text, so a warning for either caller rides on it
  return uncleared === undefined
    ? outcome.text
    : `${outcome.text}\nWitch couldn't clear pending rebuilds for deleted bases: ${errorMessage(uncleared)}`;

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

      const rebound = {
        text: `The upstream of ${base} changed during the refresh. Witch will try again.`,
        built: false,
      };

      const missing = {
        text: `Witch's checkout at ${root} wasn't rebuilt. Witch will try again once ${base} has an upstream commit.`,
        built: false,
      };

      if (!checkout.done) {
        if (!status.upstream) return missing;

        try {
          progress.binding = await upstreamBinding(git, base, status.upstream);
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

        // a peer can start a turn during the fetch. check before moving its files.
        const entered = await occupied();

        if (entered) return entered;
      }

      // a resumed install must still belong to the upstream its fast-forward used
      const binding = progress.binding;

      const active = status.upstream
        ? await upstreamBinding(git, base, status.upstream)
        : undefined;

      const matches =
        active &&
        binding &&
        active.upstream === binding.upstream &&
        active.source === binding.source &&
        active.remote?.name === binding.remote?.name &&
        active.remote?.url === binding.remote?.url;

      const target = matches ? await upstreamCommit(git, base) : undefined;

      if (!active || !target) {
        // an interrupted revision notice still belongs to the build that finished, but can't clear the new request
        if (progress.built) return await report(checkout.head!);

        return active && !matches ? rebound : missing;
      }

      // a changed checkout, a stop or an unresolved backup keeps the refresh pending.
      settled = true;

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
            upstream: active.upstream,
            target,
          });
        } catch (error) {
          if (error instanceof CheckoutBusy) {
            settled = false;

            return busy;
          }

          throw error;
        } finally {
          // the timer starts its next attempt with a fresh progress object.
          if (checkout.phase === 'published') {
            settled = false;
            await replaceFile(hookFile, checkout.target!);
          } else if (hook !== undefined) await rm(hookFile, { force: true });
        }

        if (!advanced) {
          settled = false;
          const after = await read(git);

          return after.branch === base && after.upstream !== active.upstream
            ? rebound
            : moved;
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
          settled = false;

          if (result === 'moved') delete progress.installed;

          return result === 'busy' ? busy : moved;
        }

        progress.built = true;
      }

      rebuilt = true;

      return await report(head);
    } catch (error) {
      if (error instanceof RetainedBackup) {
        settled = false;

        return { text: failure(error).message, built: false, retrying: true };
      }

      failed = true;

      if (error === signal?.reason) {
        settled = false;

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
