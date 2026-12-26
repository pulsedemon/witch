import type { PendingSwitch } from './pending-switch.js';
import type { SwitchHost } from './switch-host.js';

/** how long a model fallback waits for the refused runtime's account read, about three times the slowest one seen (97 s). */
export const readingWait = 5 * 60_000;

/**
 * stays with the refused runtime's account read still in flight past the bound its first refresh gave up at. it ends
 * with that read, Escape, a choice or review that no longer waits for it, or when `ready` finds a destination.
 */
export async function lateReading(
  host: Pick<SwitchHost, 'conversation' | 'snapshot' | 'subscribe' | 'usage'>,
  request: PendingSwitch,
  stopped: Promise<void>,
  ready: () => boolean,
): Promise<void> {
  const read = host.usage().pending(host.conversation().agent, readingWait);

  if (!read) return;

  const over = Promise.withResolvers<void>();

  const check = () => {
    if (
      host.snapshot().pendingModel ||
      request.source?.closed ||
      request.review?.current() === false ||
      request.phaseResume?.current() === false ||
      ready()
    )
      over.resolve();
  };

  const unsubscribe = host.subscribe(check);
  check();

  try {
    await Promise.race([read, stopped, over.promise]);
  } finally {
    unsubscribe();
  }
}
