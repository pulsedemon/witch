import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ProcessIdentity } from '../../src/core/state.js';
import { runs } from '../../src/persistence/process.js';

/** SIGKILLs a fixture process that still runs; one that exits before the signal, or whose pid was reused, is left alone. */
export async function killRecorded(
  recorded: ProcessIdentity | undefined,
): Promise<boolean> {
  if (!recorded || !(await runs(recorded))) return false;

  try {
    process.kill(recorded.pid, 'SIGKILL');

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;

    throw error;
  }
}

/** resolves once a `ps` lookup of `pid` that started after `exited` has closed, by when a stop polling `pid` has seen it gone. */
export function seenExited(pid: number, exited: Promise<unknown>) {
  const seen = Promise.withResolvers<void>();
  let gone = false;
  void exited.then(() => (gone = true));

  const observe = (message: unknown) => {
    const { process: child, options } = message as {
      process: ChildProcess;
      options: { file: string; args: string[] };
    };

    if (
      !gone ||
      options.file !== '/bin/ps' ||
      !options.args.some((arg) => arg.split(',').includes(String(pid)))
    )
      return;

    unsubscribe('tracing:child_process.spawn:start', observe);
    child.once('close', () => setImmediate(seen.resolve));
  };

  subscribe('tracing:child_process.spawn:start', observe);

  return seen.promise;
}
