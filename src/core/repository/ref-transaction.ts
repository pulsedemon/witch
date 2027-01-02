import { createInterface } from 'node:readline';
import type { Git } from './checkout-git.js';
import { runCommand } from './command.js';

/** Git holds the ref locks during approval. reftable can release them one stack at a time during commit. */
export async function transactRefs(
  git: Pick<Git, 'cwd' | 'signal'>,
  commands: string[],
  approve: () => Promise<boolean>,
  mode?:
    | { message?: string; args?: string[]; timeout?: number }
    | { directory: string; work: AbortController },
): Promise<boolean> {
  const holding = mode && 'directory' in mode;
  const options = holding ? undefined : mode;
  let approved = false;

  await runCommand(
    'git',
    [
      ...(holding
        ? [`--git-dir=${mode.directory}`, '-c', 'core.hooksPath=/dev/null']
        : (options?.args ?? [])),
      'update-ref',
      ...(options?.message ? ['-m', options.message] : []),
      '--stdin',
    ],
    {
      cwd: git.cwd,
      timeout: holding ? 0 : (options?.timeout ?? 60_000),
      env: {
        ...process.env,
        ...((holding || options?.args) && { LC_ALL: 'C' }),
        ...(holding && {
          GIT_COMMON_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_CONFIG_COUNT: undefined,
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        }),
        ...(options?.args && {
          WITCH_GIT_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
        }),
        GIT_TERMINAL_PROMPT: '0',
      },
      killSignal: 'SIGTERM',
      signal: git.signal,
    },
    async (stdin, stdout) => {
      if (holding)
        stdout.once('close', () =>
          mode.work.abort(new Error('Git stopped holding the branch ref')),
        );

      const lines = createInterface({ input: stdout });
      let action: 'commit' | 'abort' | undefined;

      try {
        stdin.write(['start', ...commands, 'prepare', ''].join('\n'));

        for await (const line of lines) {
          if (action && line === `${action}: ok`) return;

          if (line !== 'prepare: ok' || action) continue;

          approved = (await approve()) && !holding;
          action = approved ? 'commit' : 'abort';
          stdin.write(`${action}\n`);
        }

        throw new Error('Git did not confirm the ref transaction');
      } finally {
        lines.close();
      }
    },
  );

  return approved;
}

/** a caller stop cancels the work before releasing the lock. a lost lock must also stop the work. */
export async function holdRef(
  git: Git,
  directory: string,
  command: string,
  work: (signal: AbortSignal) => Promise<void>,
) {
  const stop = new AbortController();
  const active = new AbortController();
  let working = false;

  const cancel = () => {
    if (working) active.abort(git.signal?.reason);
    else stop.abort(git.signal?.reason);
  };

  const deadline = () =>
    setTimeout(() => stop.abort(new Error('Git ref hold timed out')), 60_000);

  let timer = deadline();
  let pending: Promise<void> | undefined;
  git.signal?.addEventListener('abort', cancel, { once: true });

  try {
    git.signal?.throwIfAborted();

    await transactRefs(
      { cwd: git.cwd, signal: stop.signal },
      ['option no-deref', command],
      async () => {
        stop.signal.throwIfAborted();
        working = true;
        clearTimeout(timer);

        try {
          active.signal.throwIfAborted();
          await (pending = work(active.signal));
        } finally {
          working = false;

          if (git.signal?.aborted) cancel();
          else timer = deadline();
        }

        return false;
      },
      { directory, work: active },
    );

    git.signal?.throwIfAborted();
  } finally {
    git.signal?.removeEventListener('abort', cancel);
    active.abort();
    stop.abort();

    try {
      await pending;
    } finally {
      clearTimeout(timer);
    }
  }
}
