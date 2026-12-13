import { beforeDeadline, stopDeadline } from '../../agents/shutdown.js';
import { currentSlots, pairWindows } from '../../agents/types.js';
import type { AccountReading } from '../../agents/types.js';
import type {
  SharedReading,
  SharedReadings,
  SharedUsageStore,
} from '../../persistence/account-usage.js';

/** the latest observation among `entries`, or -Infinity without one. */
export function newest(
  entries: readonly ({ observedAt: number } | undefined)[],
): number {
  return Math.max(
    ...entries.flatMap((entry) => (entry ? [entry.observedAt] : [])),
  );
}

function newestOf(reading: SharedReading): number {
  return newest([
    ...reading.limits,
    ...(reading.modelLimits ?? []),
    reading.funding,
    reading.creditAccess,
    reading.ordinaryUsage,
  ]);
}

function later<T extends { observedAt: number }>(
  base: T | undefined,
  incoming: T | undefined,
): T | undefined {
  return base && (!incoming || incoming.observedAt <= base.observedAt)
    ? base
    : incoming;
}

/**
 * merges a reading from another process: per entry the later observation wins and a tie keeps `base`, and an empty
 * list clears nothing, so a window one process clears ages out everywhere. `base` comes back unchanged when nothing is newer.
 */
export function mergeShared<T extends SharedReading>(
  base: T | undefined,
  incoming: SharedReading,
): T | SharedReading {
  if (!base) return incoming;

  if (base.identity && incoming.identity && base.identity !== incoming.identity)
    return newestOf(incoming) >= newestOf(base) ? incoming : base;

  const merged = [...base.limits];
  const { matches } = pairWindows(base.limits, incoming.limits);

  incoming.limits.forEach((next, index) => {
    const previous = matches[index];

    if (!previous) {
      merged.push(next);

      return;
    }

    const value = later(previous, next)!;
    const slot = next.slot ?? previous.slot;

    merged[merged.indexOf(previous)] =
      slot && !value.slot ? { ...value, slot } : value;
  });

  const limits = currentSlots(merged);

  const modelLimits =
    base.modelLimits &&
    incoming.modelLimits &&
    newest(incoming.modelLimits) <= newest(base.modelLimits)
      ? base.modelLimits
      : (incoming.modelLimits ?? base.modelLimits);

  const funding = later(base.funding, incoming.funding);
  const creditAccess = later(base.creditAccess, incoming.creditAccess);
  const ordinaryUsage = later(base.ordinaryUsage, incoming.ordinaryUsage);
  const identity = base.identity ?? incoming.identity;

  if (
    limits.length === base.limits.length &&
    limits.every((entry, index) => entry === base.limits[index]) &&
    modelLimits === base.modelLimits &&
    funding === base.funding &&
    creditAccess === base.creditAccess &&
    ordinaryUsage === base.ordinaryUsage &&
    identity === base.identity
  )
    return base;

  return {
    ...base,
    limits,
    ...(modelLimits && { modelLimits }),
    ...(funding && { funding }),
    ...(creditAccess && { creditAccess }),
    ...(ordinaryUsage && { ordinaryUsage }),
    ...(identity && { identity }),
  };
}

/** moves observations dated after `now` to `now`, so a clock that jumped forward can't keep a shared reading current. */
export function untilNow(reading: SharedReading, now: number): SharedReading {
  const clamp = <T extends { observedAt: number }>(entry: T): T =>
    entry.observedAt > now ? { ...entry, observedAt: now } : entry;

  return {
    ...reading,
    limits: reading.limits.map(clamp),
    ...(reading.modelLimits && {
      modelLimits: reading.modelLimits.map(clamp),
    }),
    ...(reading.funding && { funding: clamp(reading.funding) }),
    ...(reading.creditAccess && { creditAccess: clamp(reading.creditAccess) }),
    ...(reading.ordinaryUsage && {
      ordinaryUsage: clamp(reading.ordinaryUsage),
    }),
  };
}

function shared({ exhausted, ...reading }: AccountReading): SharedReading {
  void exhausted;

  return reading;
}

interface SharingHost {
  readings(): Readonly<Record<string, AccountReading>>;

  adopt(readings: SharedReadings): void;

  closed(): boolean;
}

/** a tick both sends this process's changed readings and takes the others', so every process sees a reading within two ticks. */
const tickMs = 2000;

/** keeps one process's readings and the state directory's shared file in step. */
export class UsageSharing {
  /** the first read of the file, which a decision about what to read waits for. */
  readonly loaded: Promise<void>;
  loading = true;
  private readonly pending = new Set<string>();
  private writing?: Promise<void>;
  private text?: string;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: SharedUsageStore,
    private readonly host: SharingHost,
  ) {
    this.loaded = this.intake().finally(() => {
      this.loading = false;
    });

    this.timer = setInterval(() => {
      void this.flush();
      void this.intake();
    }, tickMs);

    this.timer.unref();
  }

  /** queues `agent`'s reading for the next tick; a change after close stays local. */
  changed(agent: string): void {
    if (!this.host.closed()) this.pending.add(agent);
  }

  /** stops ticking and sends what is queued, within `deadline`. */
  async close(deadline?: number): Promise<void> {
    clearInterval(this.timer);

    await beforeDeadline(
      (async () => {
        await this.writing;
        await this.flush();
      })(),
      deadline ?? stopDeadline(),
    ).catch(() => {});
  }

  private flush(): Promise<void> {
    if (this.writing || !this.pending.size)
      return this.writing ?? Promise.resolve();

    const agents = [...this.pending];
    this.pending.clear();

    this.writing = this.store
      .update((current) => {
        let next: Record<string, SharedReading> | undefined;
        const readings = this.host.readings();

        for (const agent of agents) {
          const local = readings[agent];

          if (!local) continue;

          const merged = mergeShared(current[agent], shared(local));

          if (merged !== current[agent])
            (next ??= { ...current })[agent] = merged;
        }

        return next;
      })
      .catch(() => {
        for (const agent of agents) this.pending.add(agent);
      })
      .finally(() => {
        this.writing = undefined;
      });

    return this.writing;
  }

  private async intake(): Promise<void> {
    try {
      const { text, readings } = await this.store.read();

      if (text === this.text || this.host.closed()) return;

      this.text = text;
      this.host.adopt(readings);
    } catch {
      // an unreadable file leaves the readings as they are until a later tick
    }
  }
}
