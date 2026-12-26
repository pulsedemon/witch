import { constants } from 'node:fs';
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from 'node:timers/promises';

/** `fcntl` commands, equal on macOS and Linux. */
const getFlags = 3;
const setFlags = 4;
/** how long file requests get to settle before the process is replaced. */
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
 * finishes a command or the app that has its status once stdout and stderr are drained, waiting at most
 * `abandonedDrainWindow` for them from the first check that finds `abandoned` holding.
 * a file request still blocked in libuv's threadpool would hold `process.exit()` and the natural exit open, so one still
 * pending after the settle window and final drain gets the process
 * replaced by a shell that exits with the status after the inherited flags are restored.
 * the replacement fires no exit event, so `replacing` runs once, before the
 * drain that precedes it; the request can still settle there and Node's own exit follow. without recorded flags or
 * `process.execve`, Node's own exit stays, except that output still queued with no file request pending exits
 * through `process.exit()` so its exit listeners still run.
 */
export async function finishCommand(
  abandoned: () => boolean = () => false,
  replacing: () => void = () => {},
): Promise<void> {
  let deadline: number | undefined;

  const givenUp = () => {
    if (!abandoned()) return false;

    deadline ??= performance.now() + abandonedDrainWindow;

    return performance.now() >= deadline;
  };

  const firstDrained = await drained(givenUp);

  if (!snapshot || !process.execve) {
    if (!firstDrained && !filesPending()) process.exit();

    return;
  }

  // a file request whose promise already settled stays listed until its libuv callback returns
  await nextTurn();
  const start = performance.now();

  while (filesPending() && performance.now() - start < settleWindow)
    await delay(poll);

  const announced = filesPending();

  if (announced) replacing();

  let outputDrained = await drained(givenUp);
  let pending = filesPending();

  if (pending && !announced) {
    replacing();
    outputDrained = await drained(givenUp);
    pending = filesPending();
  }

  if (pending) replace(snapshot);
  else if (!outputDrained) process.exit();
}

/** waits without writing, since a write to a pipe whose reader closed raises `EPIPE`. */
async function drained(givenUp: () => boolean) {
  const streams = [process.stdout, process.stderr];

  const outputPending = () =>
    streams.some(
      (stream) =>
        !stream.destroyed && !stream.errored && stream.writableLength > 0,
    );

  while (!givenUp() && outputPending()) await delay(poll);

  return !outputPending();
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
