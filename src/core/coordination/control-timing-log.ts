import type { ControlTiming } from '../../persistence/control-timing.js';
import type { StateStore } from '../../persistence/store.js';

/** saves a mailbox's slow exchanges; a failed save shows until the next one succeeds, since a lost record would read as no stall. */
export function controlTimingLog(
  store: StateStore,
  failed: (error: unknown) => void,
  recovered: () => void,
) {
  return (mailbox: 'task' | 'familiar') => (timing: ControlTiming) =>
    void store.addControlTiming(mailbox, timing).then(recovered, failed);
}
