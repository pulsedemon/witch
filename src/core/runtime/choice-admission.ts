import { Refusal } from '../../errors.js';
import type { Snapshot } from '../snapshot.js';
import type { ModelSelection } from './models.js';

interface Choice {
  interrupt(): boolean;

  released(): Promise<boolean>;

  drain(): Promise<(() => void) | undefined>;

  unchanged(): () => boolean;
}

/**
 * a choice that can't interrupt yet, or whose admission drain let in a blocking familiar, waits as any other choice.
 * resolves to the admission to restore once an interrupting switch ends, or undefined for one that waited.
 */
export async function admitChoice(
  publish: (state: Partial<Snapshot>) => void,
  selection: ModelSelection,
  choice: Choice,
): Promise<(() => void) | undefined> {
  for (;;) {
    if (choice.interrupt()) {
      const restore = await drained(publish, selection, choice);

      if (restore) return restore;
    }

    if (!(await choice.released())) throw new Refusal('Model change canceled');

    // a wake means the choice can interrupt now; otherwise the work it waited for is over
    if (!choice.interrupt()) return;
  }
}

/** the drain can take a while, so the choice stays pending and a stop during it cancels the choice. */
async function drained(
  publish: (state: Partial<Snapshot>) => void,
  selection: ModelSelection,
  choice: Choice,
): Promise<(() => void) | undefined> {
  const unchanged = choice.unchanged();
  publish({ pendingModel: selection });
  let restore: (() => void) | undefined;

  try {
    restore = await choice.drain();
  } finally {
    if (!restore) publish({ pendingModel: undefined });
  }

  if (unchanged() && (!restore || choice.interrupt())) return restore;

  restore?.();
  publish({ pendingModel: undefined });

  if (!unchanged()) throw new Refusal('Model change canceled');
}
