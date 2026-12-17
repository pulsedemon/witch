import { NativeStop } from '../agents/shutdown.js';
import type { AgentStopOptions } from '../agents/types.js';
import type { StateStore } from '../persistence/store.js';

/** cleanup work gets its stop signal, the state store and Witch's close signal. */
export type CleanupWork<T> = (
  signal: AbortSignal,
  store: StateStore,
  closing: AbortSignal,
) => Promise<T>;

/** any stop aborts the running cleanup; close also aborts its own signal with a deadline, which a pause's earlier stop can't carry. */
export class CleanupStops {
  private running?: AbortController;
  private readonly closer = new AbortController();

  get active(): boolean {
    return this.running !== undefined;
  }

  async run<T>(
    cancelled: boolean,
    work: (signal: AbortSignal, closing: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const abort = (this.running = new AbortController());

    if (cancelled) abort.abort();

    try {
      return await work(abort.signal, this.closer.signal);
    } finally {
      this.running = undefined;
    }
  }

  stop(): void {
    this.running?.abort();
  }

  close(stop: AgentStopOptions): void {
    this.closer.abort(new NativeStop(stop));
  }
}
