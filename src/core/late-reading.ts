import { beforeDeadline } from '../agents/shutdown.js';
import type { PendingSwitch } from './pending-switch.js';
import type { SwitchHost } from './switch-host.js';

/** how long a model fallback waits for the refused runtime's account read, about three times the slowest one seen (97 s). */
export const readingWait = 5 * 60_000;

/**
 * stays with the refused runtime's account read still in flight past the bound its first refresh gave up at. it ends
 * with that read, `readingWait`, Escape, a model choice or phase change that no longer waits for it, or when `over` holds.
 * the read itself keeps running.
 */
export async function lateReading(
  host: Pick<SwitchHost, 'conversation' | 'snapshot' | 'subscribe' | 'usage'>,
  request: PendingSwitch,
  stopped: Promise<void>,
  over: () => boolean,
): Promise<void> {
  const read = host.usage().pending(host.conversation().agent);

  if (!read) return;

  const ended = Promise.withResolvers<void>();

  const check = () => {
    if (
      host.snapshot().pendingModel ||
      request.source?.closed ||
      request.phaseResume?.current() === false ||
      over()
    )
      ended.resolve();
  };

  const unsubscribe = host.subscribe(check);
  check();

  try {
    await beforeDeadline(
      Promise.race([read, stopped, ended.promise]),
      performance.now() + readingWait,
    ).catch(() => {});
  } finally {
    unsubscribe();
  }
}
