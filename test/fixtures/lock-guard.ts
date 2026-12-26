import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { running } from '../../src/agents/shutdown.js';
import { orphanLauncher } from '../../src/core/repository/lock-guard.js';
import { quote } from '../../src/shell.js';
import { killFixtureGroup } from './shell-gate.js';

/**
 * EOF on an inherited pipe can precede the lock's final close. watch the guard itself, even after a release.
 * the lock guard is not Witch's child: the launcher it spawned has exited, so the fixture reads its pid from descriptor 3,
 * signals that pid and waits for its kernel exit. any other guard is the spawned process itself.
 */
export function watchGuard(
  cwd: string,
  matches = (child: ChildProcess) => child.spawnargs[2] === orphanLauncher,
) {
  let guard: ChildProcess | undefined;
  let launched = false;
  let gone = false;
  const exit = Promise.withResolvers<void>();
  const pid = Promise.withResolvers<number>();
  const closed = Promise.withResolvers<void>();
  // a teardown that never needs the pid must not fail on its rejection
  pid.promise.catch(() => {});

  const observe = (message: unknown) => {
    const { process: child, options } = message as {
      process: ChildProcess;
      options: { cwd?: string };
    };

    if (options.cwd !== cwd || !matches(child)) return;

    unsubscribe('tracing:child_process.spawn:start', observe);
    guard = child;
    launched = child.spawnargs[2] === orphanLauncher;

    if (!launched) {
      // a descendant outside the group can keep the output pipes open after the guard exits.
      child.once('exit', () => exit.resolve());

      return;
    }

    // a launcher that fails to spawn emits error and never spawn
    child.once('error', (error) => {
      pid.reject(error);
      closed.resolve();
    });

    // the stream exists once the child has spawned, before any read
    child.once('spawn', () => {
      const report = child.stdio[3]!;
      let text = '';

      report.on('data', (chunk: Buffer | string) => {
        text += chunk;
        const line = /guard (\d+)\n/.exec(text);

        if (line) pid.resolve(Number(line[1]));
      });

      report.once('close', () => {
        pid.reject(new Error('the guard closed its report before its pid'));
        closed.resolve();
      });
    });
  };

  subscribe('tracing:child_process.spawn:start', observe);

  const child = () => {
    assert.ok(guard?.pid, 'the command did not start a lock guard');

    return guard;
  };

  const exited = async () => {
    if (!launched) {
      // releasing the caller unrefs the guard. keep the test alive through its exit.
      child().ref();

      return exit.promise;
    }

    const group = child().pid!;
    const guardPid = await pid.promise;
    await closed.promise;
    await waitForOrphanGuard(guardPid, AbortSignal.timeout(15_000), group);
    gone = true;
  };

  return {
    child,
    /** the guard's own pid, which is the spawned process's only when it is no launcher's child. */
    pid: () => (launched ? pid.promise : Promise.resolve(child().pid!)),
    async kill(signal: NodeJS.Signals) {
      return launched
        ? process.kill(await pid.promise, signal)
        : child().kill(signal);
    },
    exited,
    async close() {
      unsubscribe('tracing:child_process.spawn:start', observe);

      if (!guard?.pid) return;

      if (launched) {
        // the launcher is gone, so killing its group is how the guard and the command's members end
        if (!gone) await killFixtureGroup(guard);

        await exited().catch(() => {});
      } else {
        if (running(guard)) await killFixtureGroup(guard);

        await exited();
      }

      guard.stdout?.destroy();
      guard.stderr?.destroy();
    },
  };
}

/**
 * a guard that is no child of the test, since its helper has exited or called execve, or its launcher exited. wait for
 * it under the test's own deadline. `group` is its process group where that isn't its own pid.
 */
export async function waitForOrphanGuard(
  pid: number,
  signal: AbortSignal,
  group = pid,
) {
  const wait = `
import os, select, sys
pid = int(sys.argv[1])
group = int(sys.argv[2])
try:
    if os.getpgid(pid) != group:
        sys.exit(0)
    if sys.platform == "darwin":
        event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD, fflags=select.KQ_NOTE_EXIT)
        select.kqueue().control([event], 1)
    else:
        select.select([os.pidfd_open(pid)], [], [])
except ProcessLookupError:
    pass
`;

  await promisify(execFile)(
    'python3',
    ['-I', '-c', wait, String(pid), String(group)],
    {
      signal,
      killSignal: 'SIGKILL',
    },
  );
}

/**
 * a shell script whose background member logs `member <pid>` and each SIGTERM as `term` to `log`. the member ignores
 * SIGTERM or exits at its `exitOn`th. SIGUSR2 triggers a write to stdout. removing `log` ends the member.
 * the script waits for it unless `leave` lets the leader exit first. `quiet` sends output to /dev/null.
 */
export function memberScript(
  log: string,
  { exitOn = Infinity, leave = false, quiet = false } = {},
) {
  const member = String.raw`
const fs = require('node:fs');
const log = process.argv[1];
let terms = 0;

// a member that starts or is signalled after teardown removed the log must not recreate it
const append = (line) => {
  try {
    fs.appendFileSync(log, line + '\n', { flag: fs.constants.O_WRONLY | fs.constants.O_APPEND });
  } catch {
    process.exit(0);
  }
};

process.on('SIGTERM', () => {
  append('term');
  if (++terms >= ${exitOn}) process.exit(0);
});

process.once('SIGUSR2', () => {
  try {
    fs.writeSync(1, '.');
  } catch (error) {
    append(error.code);
    process.exit(0);
  }
});

try {
  fs.watch(log, () => {
    if (!fs.existsSync(log)) process.exit(0);
  });
} catch (error) {
  if (error.code === 'ENOENT') process.exit(0);
  throw error;
}
append('member ' + process.pid);
`;

  return `${quote(process.execPath)} -e ${quote(member)} -- ${quote(log)}${quiet ? ' >/dev/null 2>&1' : ''} &${leave ? '' : ' wait'}`;
}

/** removes `log`, which ends every member writing to it, so a failed test leaves none holding its lock. */
export async function endMembers(log: string) {
  await rm(log, { force: true });
}
