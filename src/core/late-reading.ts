import { beforeDeadline } from '../agents/shutdown.js';

/** how long a model fallback waits for the refused runtime's account read, about three times the slowest one seen (97 s). */
export const readingWait = 5 * 60_000;
/** how often the wait asks whether to go on, which also catches what changes with time alone. */
export const readingPoll = 1_000;
/** one deadline per switch, so a retry after a background deferral doesn't wait again. */
const deadlines = new WeakMap<object, number>();
/** whether `owner` already waited, so its retry joins the read still in flight under that deadline instead of polling it again. */
export const waited = (owner: object) => deadlines.has(owner);

/**
 * stays with the account read the first refresh gave up on until it ends, `owner`'s `readingWait` runs out, Escape
 * or `waiting` stops holding. the read keeps running.
 */
export async function lateReading(
  read: Promise<void> | undefined,
  owner: object,
  stopped: Promise<void>,
  waiting: () => boolean,
): Promise<void> {
  if (!read || !waiting()) return;

  const deadline = deadlines.get(owner) ?? performance.now() + readingWait;
  deadlines.set(owner, deadline);
  const ended = Promise.withResolvers<void>();

  const poll = setInterval(() => {
    if (!waiting()) ended.resolve();
  }, readingPoll);

  try {
    await beforeDeadline(
      Promise.race([read, stopped, ended.promise]),
      deadline,
    ).catch(() => {});
  } finally {
    clearInterval(poll);
  }
}
