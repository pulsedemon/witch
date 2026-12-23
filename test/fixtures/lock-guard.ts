import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { running } from '../../src/agents/shutdown.js';
import { lockGuard } from '../../src/core/repository/lock-guard.js';
import { quote } from '../../src/shell.js';
import { killFixtureGroup } from './shell-gate.js';

/** EOF on an inherited pipe can precede the lock's final close. watch the guard itself, even after a release. */
export function watchGuard(
  cwd: string,
  matches = (child: ChildProcess) => child.spawnargs[2] === lockGuard,
) {
  let guard: ChildProcess | undefined;
  const exit = Promise.withResolvers<void>();

  const observe = (message: unknown) => {
    const { process: child, options } = message as {
      process: ChildProcess;
      options: { cwd?: string };
    };

    if (options.cwd !== cwd || !matches(child)) return;

    unsubscribe('tracing:child_process.spawn:start', observe);
    guard = child;
    // a descendant outside the group can keep the output pipes open after the guard exits.
    child.once('exit', () => exit.resolve());
  };

  subscribe('tracing:child_process.spawn:start', observe);

  const child = () => {
    assert.ok(guard?.pid, 'the command did not start a lock guard');

    return guard;
  };

  const exited = () => {
    // releasing the caller unrefs the guard. keep the test alive through its exit.
    child().ref();

    return exit.promise;
  };

  return {
    child,
    exited,
    async close() {
      unsubscribe('tracing:child_process.spawn:start', observe);

      if (!guard?.pid) return;

      if (running(guard)) await killFixtureGroup(guard);

      await exited();
      guard.stdout?.destroy();
      guard.stderr?.destroy();
    },
  };
}

/** the helper has exited or called execve. wait for its guard under the test's own deadline. */
export async function waitForOrphanGuard(pid: number, signal: AbortSignal) {
  const wait = `
import os, select, sys
pid = int(sys.argv[1])
try:
    if os.getpgid(pid) != pid:
        sys.exit(0)
    if sys.platform == "darwin":
        event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD, fflags=select.KQ_NOTE_EXIT)
        select.kqueue().control([event], 1)
    else:
        select.select([os.pidfd_open(pid)], [], [])
except ProcessLookupError:
    pass
`;

  await promisify(execFile)('python3', ['-I', '-c', wait, String(pid)], {
    signal,
    killSignal: 'SIGKILL',
  });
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
