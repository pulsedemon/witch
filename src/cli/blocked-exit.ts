import { constants } from 'node:fs';
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from 'node:timers/promises';

/** `fcntl` commands, equal on macOS and Linux. */
const getFlags = 3;
const setFlags = 4;
/** how long abandoned file requests get to settle before the process is replaced. */
export const settleWindow = 1000;
/** how long output gets to drain once the command is abandoned, such as a familiar whose Witch exited, whose reader may never read it. */
const abandonedDrainWindow = 8000;
const poll = 10;

type Fcntl = (fd: number, command: number, flags?: number) => number;

interface Snapshot {
  fcntl: Fcntl;
  /** the inherited `O_NONBLOCK` bit of each stdio fd that could be read. */
  nonblocking: Map<number, number>;
}

let snapshot: Snapshot | undefined;
let recording: Promise<void> | undefined;

/**
 * records the `O_NONBLOCK` state fds 0 to 2 were inherited with; the first call wins.
 * it has to run before anything touches stdio, since Node makes piped stdio nonblocking.
 */
export function recordInheritedFlags(): Promise<void> {
  recording ??= record();

  return recording;
}

async function record() {
  let fcntl: Fcntl;

  try {
    ({ fcntlSync: fcntl } = await import('fs-ext'));
  } catch {
    // without the binding, commands keep Node's own exit
    return;
  }

  const nonblocking = new Map<number, number>();

  for (const fd of [0, 1, 2])
    try {
      nonblocking.set(fd, fcntl(fd, getFlags) & constants.O_NONBLOCK);
    } catch {
      // an unreadable fd has nothing to restore
    }

  snapshot = { fcntl, nonblocking };
}

/**
 * finishes a command that has its status once stdout and stderr are drained, waiting at most `abandonedDrainWindow` for
 * them from the first check that finds `abandoned` holding.
 * a file request still blocked in libuv's threadpool would hold `process.exit()` and the natural exit open,
 * so one still pending after the settle window gets the process replaced by a shell that exits with the status, after the
 * inherited flags are restored. without recorded flags or `process.execve`, the command keeps Node's own exit.
 */
export async function finishCommand(
  abandoned: () => boolean = () => false,
): Promise<void> {
  let deadline: number | undefined;

  const givenUp = () => {
    if (!abandoned()) return false;

    deadline ??= performance.now() + abandonedDrainWindow;

    return performance.now() >= deadline;
  };

  await drained(givenUp);

  if (!snapshot || !process.execve) return;

  // a file request whose promise already settled stays listed until its libuv callback returns
  await nextTurn();
  const start = performance.now();

  while (filesPending() && performance.now() - start < settleWindow)
    await delay(poll);

  await drained(givenUp);

  if (filesPending()) replace(snapshot);
}

/** waits without writing, since a write to a pipe whose reader closed raises `EPIPE`. */
async function drained(givenUp: () => boolean) {
  const streams = [process.stdout, process.stderr];

  while (
    !givenUp() &&
    streams.some(
      (stream) =>
        !stream.destroyed && !stream.errored && stream.writableLength > 0,
    )
  )
    await delay(poll);
}

function filesPending() {
  return process
    .getActiveResourcesInfo()
    .some((name) => name.startsWith('FSReq') || name === 'CloseReq');
}

/**
 * if setting a flag or calling `process.execve` throws, try to undo the flag changes.
 * Node aborts if the `execve` system call fails, so rollback can't run then.
 */
function replace({ fcntl, nonblocking }: Snapshot) {
  const changed: [fd: number, flags: number][] = [];

  const rollback = () => {
    for (const [fd, flags] of changed)
      try {
        fcntl(fd, setFlags, flags);
      } catch {
        // nothing more can be done for this fd
      }
  };

  for (const [fd, inherited] of nonblocking) {
    let flags: number;

    try {
      flags = fcntl(fd, getFlags);
    } catch {
      // a descriptor that can no longer be read can't be restored through it
      continue;
    }

    if ((flags & constants.O_NONBLOCK) === inherited) continue;

    try {
      fcntl(fd, setFlags, (flags & ~constants.O_NONBLOCK) | inherited);
    } catch {
      rollback();

      return;
    }

    changed.push([fd, flags]);
  }

  const status = Number(process.exitCode ?? 0) & 0xff;

  try {
    // `execve` skips Node's exit-time stdio reset, which is why the flags are restored above
    process.execve!('/bin/sh', ['sh', '-c', `exit ${status}`], {});
  } catch {
    rollback();
  }
}
