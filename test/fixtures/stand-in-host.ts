import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { onTestFinished } from 'vitest';
import type { ControlRequest } from '../../src/persistence/control.js';
import { cliDeadlineHook } from './cli-deadline.js';
import { eventLog } from './within.js';

/** how long a wrapper may take to end once its host is gone, well under the 30 s control window a dead mailbox holds an exchange for. */
export const hostLossBound = 10_000;
/** preload arguments under which a SIGUSR2 runs the wrapper's host check at once. */
export const hostPollHook = ['--import', cliDeadlineHook('host-poll')];

/** whether `pid` names no process. */
export function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * a process the test kills in place of the Witch hosting a familiar's mailbox. a held request stays unanswered, and once the
 * host is killed every request is held, as a crashed host's mailbox answers nothing. `release` lets the handlers settle so the
 * control host can close; the test's end releases and kills it too.
 */
export async function standInHost() {
  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1 << 30)'],
    { stdio: 'ignore' },
  );

  const exited = once(child, 'exit');
  const unanswered = Promise.withResolvers<void>();
  let dead = false;

  const kill = async () => {
    dead = true;
    child.kill('SIGKILL');
    await exited;
  };

  const release = () => unanswered.resolve();

  onTestFinished(() => {
    release();

    return kill();
  });

  await once(child, 'spawn');
  const { record, received } = eventLog<ControlRequest>();

  return {
    pid: child.pid!,
    /** returns once the request may be answered, which a held one never is before `release`. */
    async answer(request: ControlRequest, held = false) {
      if (!dead && !held) return;

      record(request);
      await unanswered.promise;
    },
    held: (kind: ControlRequest['action']['kind'], signal: AbortSignal) =>
      received(({ action }) => action.kind === kind, signal),
    kill,
    release,
  };
}
