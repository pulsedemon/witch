import { beforeDeadline, stopDeadline } from '../../agents/shutdown.js';
import { currentSlots, pairWindows } from '../../agents/types.js';
import type {
  AccountObservation,
  AccountReading,
  Limit,
  ModelLimit,
} from '../../agents/types.js';
import type {
  SharedReading,
  SharedReadings,
  SharedUsageStore,
} from '../../persistence/account-usage.js';
import { repairAccountClock } from '../../persistence/account-usage.js';

/** the latest observation among `entries`, or -Infinity without one. */
function newest(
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
    reading.creditBalance,
    reading.creditAccess,
    reading.ordinaryUsage,
  ]);
}

function later<T extends { observedAt: number }>(
  base: T | undefined,
  incoming: T | undefined,
  time = (entry: T) => entry.observedAt,
): T | undefined {
  return base && (!incoming || time(incoming) <= time(base)) ? base : incoming;
}

export function evidenceAt({
  observedAt,
  requestStartedAt,
}: AccountObservation): number {
  return Math.min(observedAt, requestStartedAt ?? observedAt);
}

export function identityAt(reading: SharedReading): number {
  return reading.identityObservation
    ? evidenceAt(reading.identityObservation)
    : newestOf(reading);
}

function modelListAt(reading: SharedReading): number {
  return reading.modelLimitsObservedAt ?? newest(reading.modelLimits ?? []);
}

/** an explicit clear wins when two membership reports share a timestamp. */
export function newerModelList(
  incoming: SharedReading,
  stored: SharedReading,
): boolean {
  const incomingAt = modelListAt(incoming);
  const storedAt = modelListAt(stored);

  return (
    incomingAt > storedAt ||
    (incomingAt === storedAt &&
      incoming.modelLimits?.length === 0 &&
      !!stored.modelLimits?.length)
  );
}

export function laterEvidence<T extends AccountObservation>(
  base: T | undefined,
  incoming: T | undefined,
): T | undefined {
  return later(base, incoming, evidenceAt);
}

export function mergeLimitClear(
  limits: readonly Limit[],
  base: number | undefined,
  incoming: number | undefined,
): Pick<SharedReading, 'limits' | 'limitsClearedAt'> {
  const clearedAt = Math.max(base ?? -Infinity, incoming ?? -Infinity);

  return clearedAt === -Infinity
    ? { limits }
    : {
        limits: limits.filter((limit) => evidenceAt(limit) > clearedAt),
        limitsClearedAt: clearedAt,
      };
}

/** keep the selected list's membership and the latest observation for each of its windows. */
export function mergeModelLimits(
  members: readonly ModelLimit[],
  other: readonly ModelLimit[] | undefined,
): readonly ModelLimit[] {
  if (!other) return members;

  const merged = members.map((limit) => {
    const match = other.find(
      ({ model, window }) => model === limit.model && window === limit.window,
    );

    if (!match || match.percent === null) return limit;

    if (limit.percent === null) return match;

    return later(limit, match)!;
  });

  return merged.every((limit, index) => limit === members[index])
    ? members
    : merged;
}

/**
 * per-entry ties and sparse lists retain existing observations. explicit clears supersede earlier windows.
 * account evidence follows its native request time when known. returns `base` when nothing changes.
 */
export function mergeShared<T extends SharedReading>(
  base: T | undefined,
  incoming: SharedReading,
): T | SharedReading {
  if (!base) return incoming;

  if (base.identity && incoming.identity && base.identity !== incoming.identity)
    return identityAt(incoming) >= identityAt(base) ? incoming : base;

  const merged = [...base.limits];
  const { matches } = pairWindows(base.limits, incoming.limits);

  incoming.limits.forEach((next, index) => {
    const previous = matches[index];

    if (!previous) {
      merged.push(next);

      return;
    }

    const value = laterEvidence(previous, next)!;
    const slot = next.slot ?? previous.slot;

    merged[merged.indexOf(previous)] =
      slot && !value.slot ? { ...value, slot } : value;
  });

  const limits = currentSlots(merged);

  const windows = mergeLimitClear(
    limits,
    base.limitsClearedAt,
    incoming.limitsClearedAt,
  );

  const [membership, other] =
    incoming.modelLimits &&
    (!base.modelLimits || newerModelList(incoming, base))
      ? [incoming, base]
      : [base, incoming];

  const modelLimits = membership.modelLimits
    ? mergeModelLimits(membership.modelLimits, other.modelLimits)
    : undefined;

  const modelLimitsObservedAt = membership.modelLimitsObservedAt;
  const funding = laterEvidence(base.funding, incoming.funding);

  const creditBalance = laterEvidence(
    base.creditBalance,
    incoming.creditBalance,
  );

  const creditAccess = laterEvidence(base.creditAccess, incoming.creditAccess);

  const ordinaryUsage = laterEvidence(
    base.ordinaryUsage,
    incoming.ordinaryUsage,
  );

  const identity = base.identity ?? incoming.identity;

  const identityObservation = laterEvidence(
    base.identityObservation,
    incoming.identityObservation,
  );

  if (
    windows.limits.length === base.limits.length &&
    windows.limits.every((entry, index) => entry === base.limits[index]) &&
    windows.limitsClearedAt === base.limitsClearedAt &&
    modelLimits === base.modelLimits &&
    modelLimitsObservedAt === base.modelLimitsObservedAt &&
    funding === base.funding &&
    creditBalance === base.creditBalance &&
    creditAccess === base.creditAccess &&
    ordinaryUsage === base.ordinaryUsage &&
    identity === base.identity &&
    identityObservation === base.identityObservation
  )
    return base;

  const { modelLimitsObservedAt: previousMembership, ...previous } = base;
  void previousMembership;

  return {
    ...previous,
    ...windows,
    ...(modelLimits && { modelLimits }),
    ...(modelLimitsObservedAt !== undefined && { modelLimitsObservedAt }),
    ...(funding && { funding }),
    ...(creditBalance && { creditBalance }),
    ...(creditAccess && { creditAccess }),
    ...(ordinaryUsage && { ordinaryUsage }),
    ...(identity && { identity }),
    ...(identityObservation && { identityObservation }),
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

  /**
   * stops ticking and makes a final attempt to send what is queued, waiting at most until `deadline`. the final send, or a write
   * it waits on, is not cancelled and can still start or finish and replace the file whole after this returns.
   */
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

          const merged = mergeShared(
            current[agent],
            repairAccountClock(shared(local), Date.now()),
          );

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
