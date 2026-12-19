import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { closeSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { running, signalGroup } from '../../src/agents/shutdown.js';
import { processRunning } from '../../src/persistence/instance.js';
import { processTable } from '../../src/persistence/process.js';
import { unlessAborted, within } from './within.js';

const execute = promisify(execFile);

// an orphan has no ChildProcess here. wait for its kernel exit event between group snapshots.
const waitForMember = `
import os, select, sys
pid, group = map(int, sys.argv[1:])
try:
    if os.getpgid(pid) == group:
        if sys.platform == "darwin":
            event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD, fflags=select.KQ_NOTE_EXIT)
            select.kqueue().control([event], 1)
        else:
            exited = select.poll()
            exited.register(os.pidfd_open(pid), select.POLLIN)
            exited.poll()
except ProcessLookupError:
    pass
`;

export async function waitForExit(groups: ReadonlySet<number>) {
  const deadline = performance.now() + 3000;

  const remaining = () => {
    const left = Math.ceil(deadline - performance.now());
    assert.ok(left > 0, `still running in groups ${[...groups].join(', ')}`);

    return left;
  };

  while (groups.size) {
    const rows = await processTable({ timeout: remaining() });
    const live = rows.find(({ pgid, zombie }) => groups.has(pgid) && !zombie);

    if (!live) return;

    await execute(
      'python3',
      ['-I', '-c', waitForMember, String(live.pid), String(live.pgid)],
      {
        timeout: remaining(),
        killSignal: 'SIGKILL',
      },
    );
  }
}

/** the detached wrapper's group can still hold a child after the wrapper exits. */
export async function killFixtureGroup(wrapper: ChildProcess) {
  // cancel queued writes before closing the reader to avoid EPIPE in the test worker
  wrapper.stdin?.destroy();
  const group = wrapper.pid;

  // a new process can reuse a reaped leader's pid
  if (!group || (!running(wrapper) && processRunning(group))) return;

  if (signalGroup(group, 'SIGKILL')) await waitForExit(new Set([group]));
}

export async function shellGate(cwd: string) {
  const path = join(cwd, 'go');
  await execute('mkfifo', [path]);
  // keep both ends open so releasing a command before it reads or after it exits never blocks.
  const fd = openSync(path, 'r+');
  const owned = new Map<number, 'shell' | ChildProcess>();
  const exited = Promise.withResolvers<void>();

  // the shell reports only its pid. its exit precedes close while a descendant holds the pipes.
  const observe = (message: unknown) => {
    const { process: child, options } = message as {
      process: ChildProcess;
      options: { cwd?: string; detached?: boolean };
    };

    if (options.cwd !== cwd || !options.detached) return;

    child.once('exit', () => {
      const pid = child.pid;

      if (!pid || !owned.has(pid)) return;

      // every gated descendant inherits the output pipes. a detached pipe holder can outlive the group.
      if (signalGroup(pid, 0)) {
        owned.set(pid, child);

        child.once('close', () => {
          if (owned.get(pid) === child) owned.delete(pid);
        });
      } else owned.delete(pid);

      exited.resolve();
    });
  };

  subscribe('tracing:child_process.spawn:start', observe);

  return {
    get groups() {
      return new Set(owned.keys());
    },
    exited: exited.promise,
    /** after the shells exit, their descendants can still hold the output pipes. */
    async waitForPipes() {
      const pending = [...owned.values()].filter((child) => child !== 'shell');

      await within(
        Promise.all(pending.map((child) => once(child, 'close'))),
        3000,
        'shell output pipes',
      );
    },
    onSpawn(pid: number) {
      owned.set(pid, 'shell');
    },
    release: () => writeSync(fd, 'yes\n'),
    // the standalone wrapper must stop late readers synchronously in its exit handler.
    close() {
      unsubscribe('tracing:child_process.spawn:start', observe);

      try {
        for (const [group, owner] of owned) {
          // a reaped leader's pid can only belong to a different process now.
          if (owner === 'shell' || !processRunning(group))
            signalGroup(group, 'SIGKILL');
        }
      } finally {
        owned.clear();
        closeSync(fd);
      }
    },
  };
}

/** let the shell's output drain deadline expire while a child still owns the pipe. */
export async function drainShell<T>(
  result: Promise<T>,
  exited: Promise<unknown>,
  milliseconds: number,
) {
  const signal = AbortSignal.timeout(milliseconds);
  mock.timers.enable({ apis: ['setTimeout'] });

  try {
    const draining = exited.then(() => setImmediate(true));

    const pending = await unlessAborted(
      Promise.race([draining, result.then(() => false)]),
      signal,
    );

    assert.ok(pending, 'settled before the pipe deadline');
    mock.timers.tick(milliseconds);

    return await unlessAborted(result, signal);
  } finally {
    mock.timers.reset();
  }
}
