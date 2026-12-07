import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ProcessIdentity } from '../../src/core/state.js';
import { runs } from '../../src/persistence/process.js';
import type { ProcessRow } from '../../src/persistence/process.js';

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

/** stops the `nth` child process `matches` accepts as soon as it starts, so a test can hold a probe past its timeout. */
export function pauseProbe(matches: (child: ChildProcess) => boolean, nth = 1) {
  const started = Promise.withResolvers<ChildProcess>();
  const closed = Promise.withResolvers<void>();
  let probe: ChildProcess | undefined;
  let listening = true;
  let ended = false;

  const observe = (message: unknown) => {
    const { process: child, options } = message as {
      process: ChildProcess;
      options: { file: string; args: string[] };
    };

    if (!listening || probe || !matches(child) || --nth !== 0) return;

    probe = child;
    // stop inside the child so a fast probe cannot exit before the parent handles spawn.
    options.file = '/bin/sh';
    options.args = ['/bin/sh', '-c', 'kill -STOP $$'];
    child.once('spawn', () => started.resolve(child));
    child.once('error', started.reject);

    child.once('close', () => {
      ended = true;
      closed.resolve();
    });
  };

  subscribe('tracing:child_process.spawn:start', observe);

  return {
    started: started.promise,
    get ended() {
      return ended;
    },
    async close() {
      listening = false;
      unsubscribe('tracing:child_process.spawn:start', observe);

      if (!probe) return;

      if (probe.exitCode === null && probe.signalCode === null)
        probe.kill('SIGKILL');

      await closed.promise;
    },
  };
}

/** a table row with the fields a test doesn't name filled in. */
export function tableRow(
  fields: Partial<ProcessRow> & Pick<ProcessRow, 'pid' | 'started'>,
): ProcessRow {
  return {
    ppid: 1,
    pgid: fields.pid,
    uid: 501,
    name: 'sh',
    zombie: false,
    leadsSession: false,
    ...fields,
  };
}

/** stops every `/bin/ps` that starts, as a process stuck in the kernel does, until `release`. */
export function holdPs() {
  const held: ChildProcess[] = [];
  const closed: Promise<unknown>[] = [];
  const first = Promise.withResolvers<ChildProcess>();

  const observe = (message: unknown) => {
    const { process: child, options } = message as {
      process: ChildProcess;
      options: { file: string; args: string[] };
    };

    if (options.file !== '/bin/ps') return;

    // stop inside the child so a fast ps cannot exit before the parent handles spawn
    options.file = '/bin/sh';
    options.args = ['/bin/sh', '-c', 'kill -STOP $$'];
    held.push(child);
    child.once('spawn', () => first.resolve(child));
    closed.push(new Promise((resolve) => child.once('close', resolve)));
  };

  subscribe('tracing:child_process.spawn:start', observe);

  return {
    held,
    /** the first stopped ps, once it has spawned. */
    started: first.promise,
    async release() {
      unsubscribe('tracing:child_process.spawn:start', observe);

      for (const child of held)
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');

      await Promise.all(closed);
    },
  };
}
