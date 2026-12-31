import { createInterface } from 'node:readline';
import { blockingBranch } from './branch-deletion.js';
import {
  branchExists,
  branchTarget,
  branchTip,
  checkRef,
  headGit,
} from './branch-refs.js';
import {
  checkObjectId,
  gitIn,
  silentHooks,
  refBusy,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { runCommand } from './command.js';
import { configEnv } from './repository.js';
import { RetryHeadLookup } from './head-retention.js';

/**
 * options and environment for a ref transaction that runs no hooks. it disables the hooks configured when it reads
 * them, so one registered after that read still runs.
 */
export async function hooklessRefs(git: Git) {
  const keys = await unlessExit1(
    git(
      'config',
      '--null',
      '--name-only',
      '--get-regexp',
      '^hook\\..*\\.event$',
    ),
    '',
  );

  return {
    // a configured wait without end would outlast the preparation deadline and hide contention from it
    args: [
      ...silentHooks(keys.split('\0')),
      '-c',
      'core.hooksPath=/dev/null',
      // a case-folded packed descendant cannot exclude a writer using the exact spelling
      '-c',
      'core.ignoreCase=false',
      '-c',
      'core.filesRefLockTimeout=1000',
      '-c',
      'core.packedRefsTimeout=0',
      '-c',
      'reftable.lockTimeout=1000',
    ],
    env: { ...configEnv(git.env), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
  };
}

type Setup = Awaited<ReturnType<typeof hooklessRefs>>;

/** verify leaves packed-refs unlocked. a no-deref delete also locks a dangling symref and always aborts here. */
async function blockerCommand(git: Git, name: string) {
  const ref = `refs/heads/${name}`;
  checkRef(ref);

  if (await branchTarget(git, name)) return `delete ${ref}`;

  const tip = await branchTip(git, name);

  if (!tip) throw new RetryHeadLookup(`${name} disappeared before the hold`);

  checkObjectId(tip);

  return `verify ${ref} ${tip}`;
}

/**
 * runs `work` while a prepared ref transaction keeps the branch from being created, then aborts it. 'present' means
 * Git saw the branch at prepare or a later read found it, including a dangling symbolic ref inside the hold.
 * a held parent or child ref also keeps the name unavailable. Git locks no config or worktree HEAD, so `work` checks those.
 */
export async function holdBranchAbsence<T>(
  git: Git,
  branch: string,
  work: (held: Git) => Promise<T>,
): Promise<T | 'present'> {
  const target = `refs/heads/${branch}`;
  checkRef(target);
  const setup = await hooklessRefs(git);
  // contention defers to the watch, since a stale lock never clears
  const deadline = performance.now() + 60_000;
  let failed: string | undefined;
  let blocker: string | undefined;

  const checkBlocker = async (read: Git) => {
    if (blocker && !(await branchExists(read, blocker)))
      throw new RetryHeadLookup(`the refs around ${branch} changed`);
  };

  while (performance.now() < deadline) {
    const command = blocker
      ? await blockerCommand(git, blocker)
      : `verify ${target}`;

    const held = await holdRefs(git, setup, command, deadline, async (held) => {
      if (await branchExists(held, branch)) return 'present' as const;

      await checkBlocker(held);

      return work(held);
    });

    if ('value' in held) return held.value;

    // a writer can drop the recreated ref before our next read and leave its plan behind
    const prefix = `fatal: prepare: cannot lock ref '${target}': `;
    const lines = held.failure.split('\n');

    if (
      lines.includes(prefix + 'reference already exists') ||
      lines.includes(prefix + 'dangling symref already exists') ||
      (await branchExists(git, branch))
    )
      return 'present';

    if (refBusy(128, held.failure))
      throw new RetryHeadLookup(`${branch}'s ref is locked`);

    await checkBlocker(git);

    // retry the target once if the conflicting ref disappeared during lookup
    if (blocker || held.failure === failed)
      throw new Error(`Git couldn't hold the branch: ${held.failure.trim()}`);

    failed = held.failure;
    await git('check-ref-format', target);

    blocker = await blockingBranch(
      headGit(git, branch),
      branch,
      failed,
      branchExists,
    );
  }

  throw new RetryHeadLookup(`the refs around ${branch} kept changing`);
}

/**
 * runs `admitted` once Git has prepared the ref command, then aborts. a prepare failure comes back as Git's
 * diagnostic. the work's signal also aborts if Git stops holding the lock, and the work is joined before this returns
 * or throws.
 */
async function holdRefs<T>(
  git: Git,
  { args, env }: Setup,
  command: string,
  deadline: number,
  admitted: (held: Git) => Promise<T>,
): Promise<{ value: T } | { failure: string }> {
  const { signal } = git;
  signal?.throwIfAborted();
  const stop = new AbortController();
  const holder = new AbortController();
  const cancel = () => stop.abort(signal!.reason);
  signal?.addEventListener('abort', cancel, { once: true });

  let timer = setTimeout(
    () => stop.abort(new Error('Timed out preparing the branch hold')),
    Math.max(0, deadline - performance.now()),
  );

  const disarm = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  };

  let work: Promise<T> | undefined;
  let value: T | undefined;

  try {
    await runCommand(
      'git',
      [...args, 'update-ref', '--stdin'],
      {
        cwd: git.cwd,
        timeout: 0,
        env,
        killSignal: 'SIGTERM',
        signal: stop.signal,
      },
      async (stdin, stdout) => {
        stdout.once('close', () =>
          holder.abort(new Error('Git stopped holding the branch ref')),
        );

        const lines = createInterface({ input: stdout });
        const reading = lines[Symbol.asyncIterator]();

        const until = async (expected: string) => {
          let line = await reading.next();

          while (!line.done && line.value !== expected)
            line = await reading.next();

          return !line.done;
        };

        try {
          stdin.write(
            ['start', 'option no-deref', command, 'prepare', ''].join('\n'),
          );

          if (!(await until('prepare: ok')))
            throw new Error('Git did not prepare the branch hold');

          // the acknowledgment can still be buffered when the deadline stops Git
          stop.signal.throwIfAborted();
          disarm();
          let failure: { reason: unknown } | undefined;

          try {
            const combined = signal
              ? AbortSignal.any([signal, holder.signal])
              : holder.signal;

            combined.throwIfAborted();
            work = admitted(gitIn(git.cwd, combined, undefined, git.env));
            value = await work;
          } catch (reason) {
            failure = { reason };
          }

          timer = setTimeout(
            () => stop.abort(new Error('Timed out releasing the branch hold')),
            60_000,
          );

          stdin.write('abort\n');

          // only the admitted work needs protection from an early release
          if (signal?.aborted) cancel();
          else signal?.addEventListener('abort', cancel, { once: true });

          const released = await until('abort: ok');

          if (failure) throw failure.reason;

          if (!released)
            throw new Error('Git did not confirm releasing the branch hold');
        } finally {
          lines.close();
        }
      },
    );
  } catch (error) {
    // Git can exit before the work it admitted has stopped
    await work?.catch(() => {});

    if (signal?.aborted) throw signal.reason;

    const { code, stderr } = (error ?? {}) as Record<string, unknown>;

    if (!work && code === 128 && typeof stderr === 'string')
      return { failure: stderr };

    throw error;
  } finally {
    disarm();
  }

  // a stop that arrived while Git released the hold still stops the caller
  signal?.throwIfAborted();

  return { value: value as T };
}
