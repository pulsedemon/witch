import type { PendingSwitch } from './pending-switch.js';
import type { SwitchHost } from './switch-host.js';

/** how long a model fallback waits for the refused runtime's account read, about three times the slowest one seen (97 s). */
export const readingWait = 5 * 60_000;

/** stays with the refused runtime's account read past the bound its first refresh gave up at, until it ends, Escape, or a choice or review that no longer waits for it. */
export async function lateReading(
  host: Pick<SwitchHost, 'conversation' | 'snapshot' | 'subscribe' | 'usage'>,
  request: PendingSwitch,
  stopped: Promise<void>,
): Promise<void> {
  const { agent, cwd } = host.conversation();
  const over = Promise.withResolvers<void>();

  const check = () => {
    if (
      host.snapshot().pendingModel ||
      request.source?.closed ||
      request.review?.current() === false ||
      request.phaseResume?.current() === false
    )
      over.resolve();
  };

  const unsubscribe = host.subscribe(check);
  check();

  try {
    await Promise.race([
      host.usage().refresh(agent, cwd, { force: true, wait: readingWait }),
      stopped,
      over.promise,
    ]);
  } finally {
    unsubscribe();
  }
}
