import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { running } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import { witchWorking } from '../coordination/coordination-state.js';
import type { Coordinator } from '../coordinator.js';
import type { JobWatch } from './jobs.js';
import type { Conversation } from '../state.js';

export interface WakeOptions {
  platform?: NodeJS.Platform;
  /** the process whose exit ends the hold. */
  pid?: number;
  launch?: (pid: number) => ChildProcess;
}

const caffeinate = (pid: number) =>
  spawn('/usr/bin/caffeinate', ['-d', '-i', '-w', String(pid)], {
    stdio: 'ignore',
    // its own session, so a hangup that reaches Witch's process group leaves the holder for `-w` to end
    detached: true,
  });

/** how long a stop waits for signalled holders to exit before giving up on reaping them. */
const stopWaitMs = 1000;

/**
 * keeps the system and display awake while Witch has work, including jobs, through one current `caffeinate` per
 * instance; holders it released can still be exiting. `-w` ends the hold when Witch's pid exits. unexpected holder
 * exits are reported, not retried; the notice returns when a conversation loads without it. the returned stop settles
 * once every signalled holder has exited, or after `stopWaitMs`.
 */
export function keepAwake(
  coordinator: Pick<Coordinator, 'snapshot' | 'subscribe'>,
  jobs: Pick<JobWatch, 'live' | 'subscribe'>,
  failed: (error: Error) => void,
  {
    platform = process.platform,
    pid = process.pid,
    launch = caffeinate,
  }: WakeOptions = {},
): () => Promise<void> {
  if (platform !== 'darwin') return async () => {};

  let holder: ChildProcess | undefined;
  let working = false;
  let closing = false;
  let lost: Error | undefined;
  let reported: Conversation | undefined;
  /** signalled holders libuv hasn't reaped yet, which a stop waits for. */
  const exiting = new Set<ChildProcess>();

  const release = () => {
    const retiring = holder;
    holder = undefined;

    // a child whose spawn failed has no pid until its error arrives, so a kill before then has no valid target
    if (!retiring || !running(retiring)) return;

    exiting.add(retiring);
    retiring.once('exit', () => exiting.delete(retiring));
    retiring.kill();
  };

  const lose = (reason: string, options?: ErrorOptions) => {
    holder = undefined;

    lost = new Error(
      `Witch can't keep the Mac awake until it restarts: ${reason}`,
      options,
    );

    reported = coordinator.snapshot.conversation;
    failed(lost);
  };

  const hold = () => {
    let child: ChildProcess;

    try {
      child = launch(pid);
    } catch (error) {
      lose(errorMessage(error), { cause: error });

      return;
    }

    holder = child;
    child.unref();

    child.once('error', (error) => {
      if (holder === child) lose(errorMessage(error), { cause: error });
    });

    child.once('exit', (code, signal) => {
      if (holder === child)
        lose(
          signal
            ? `caffeinate was stopped by ${signal}`
            : `caffeinate exited with code ${code}`,
        );
    });
  };

  // `failed` publishes a notice, which runs this again before it returns, so every branch updates its state first
  const update = () => {
    if (lost) {
      const { conversation } = coordinator.snapshot;

      if (conversation === reported) return;

      reported = conversation;

      if (
        coordinator.snapshot.items.some(
          ({ kind, text }) => kind === 'notice' && text === lost!.message,
        )
      )
        return;

      failed(lost);

      return;
    }

    // a failure reported during close replaces the phase, and the hold lasts until the process exits
    closing ||= coordinator.snapshot.phase === 'closing';

    const next =
      closing ||
      witchWorking(coordinator.snapshot) ||
      !!coordinator.snapshot.automatic ||
      jobs.live;

    if (next === working) return;

    working = next;

    if (working) hold();
    else release();
  };

  const unsubscribe = coordinator.subscribe(update);
  const unsubscribeJobs = jobs.subscribe(update);
  update();

  const stop = async () => {
    unsubscribe();
    unsubscribeJobs();
    release();

    if (!exiting.size) return;

    let timer: ReturnType<typeof setTimeout> | undefined;

    // libuv reaps a holder before `exit`; an image that replaces this one before then never does, leaving a zombie
    await Promise.race([
      Promise.all(
        [...exiting].map(
          (child) => new Promise((resolve) => child.once('exit', resolve)),
        ),
      ),
      new Promise((resolve) => (timer = setTimeout(resolve, stopWaitMs))),
    ]);

    clearTimeout(timer);
  };

  let stopping: Promise<void> | undefined;

  // repeated calls share the first one's exit listeners and deadline
  return () => (stopping ??= stop());
}
