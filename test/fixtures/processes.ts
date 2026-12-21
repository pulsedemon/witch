import { spawn, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import timers from 'node:timers/promises';
import { onTestFinished, vi } from 'vitest';
import type { ProcessIdentity } from '../../src/core/state.js';
import { ps, runs } from '../../src/persistence/process.js';
import type { ProcessRow } from '../../src/persistence/process.js';
import { scratch } from './scratch.js';

/** `ps` rows for `pids`, one pid per read, since a read of several hangs while any process blocks macOS ps. */
export async function psEach(format: string, pids: number[], read = ps) {
  return (await Promise.all(pids.map((pid) => read(format, [pid])))).flat();
}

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

/** let the stop check the real process table after the child's exit instead of waiting out each poll interval. */
export function pollOnExit(exited: Promise<unknown>) {
  const delay = timers.setTimeout;

  const poll = vi
    .spyOn(timers, 'setTimeout')
    .mockImplementation((...args) =>
      args.length === 1 && args[0] === 100
        ? exited.then(() => timers.setImmediate())
        : delay(...args),
    );

  syncBuiltinESMExports();

  onTestFinished(() => {
    poll.mockRestore();
    syncBuiltinESMExports();
  });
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

/** appends a line `processTable` can't parse to each Linux `ps` listing of its columns, until `release`. */
export function unparseableTableRow() {
  const observe = (message: unknown) => {
    const { options } = message as {
      options: { file: string; args: string[] };
    };

    if (
      options.file !== '/bin/ps' ||
      !options.args.includes('pid=,ppid=,pgid=,uid=,stat=,lstart=,ucomm=')
    )
      return;

    options.file = '/bin/sh';

    options.args = [
      '/bin/sh',
      '-c',
      '/bin/ps "$@" && echo unparseable',
      'sh',
      ...options.args.slice(1),
    ];
  };

  subscribe('tracing:child_process.spawn:start', observe);

  return {
    release() {
      unsubscribe('tracing:child_process.spawn:start', observe);
    },
  };
}

/**
 * starts a stand-in native command whose stdout is `own.log`. it runs `inner` in a shell that keeps that stdout; `inner`
 * starts a `sleep` and writes its pid to fd 3.
 */
export async function nativeTree(inner: string) {
  const cwd = await scratch('process-stdout-');
  const own = await open(join(cwd, 'own.log'), 'w');

  const native = spawn('sh', ['-c', `sh -c '${inner}'; :`], {
    cwd,
    detached: true,
    stdio: ['ignore', own.fd, 'ignore', 'pipe'],
  });

  await own.close();
  const [pid] = (await once(native.stdio[3] as Readable, 'data')) as [Buffer];

  return {
    native: native.pid!,
    wrapper: Number(pid.toString()),
    async [Symbol.asyncDispose]() {
      const exited = once(native, 'exit');
      process.kill(-native.pid!, 'SIGKILL');
      await exited;
    },
  };
}
