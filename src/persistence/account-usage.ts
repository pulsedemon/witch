import { constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { AccountObservation, AccountReading } from '../agents/types.js';
import { unlessGone, writeJson } from './json.js';
import { openLocked, tryOpenLocked } from './lock.js';

/** what one process shares of a runtime's reading; refusal marks stay with the process that was refused. */
export type SharedReading = Omit<AccountReading, 'exhausted'>;

export type SharedReadings = Readonly<Record<string, SharedReading>>;

const observedAt = z.number();
const observation = { observedAt, requestStartedAt: z.number().optional() };

const limit = z.object({
  slot: z.enum(['primary', 'secondary']).optional(),
  window: z.string(),
  percent: z.number().nullable(),
  resetsAt: z.number().optional(),
  ...observation,
});

// catches an added required or retyped field; a new optional field isn't shared until it is added here
const readingSchema = z.object({
  limits: z.array(limit),
  limitsClearedAt: z.number().optional(),
  modelLimits: z.array(limit.extend({ model: z.string() })).optional(),
  modelLimitsObservedAt: z.number().optional(),
  funding: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('credits'),
        unlimited: z.boolean(),
        available: z.boolean(),
        ...observation,
      }),
      z.object({
        kind: z.literal('extra-usage'),
        enabled: z.boolean(),
        used: z.number().nullable(),
        limit: z.number().nullable(),
        currency: z.string().nullable(),
        decimalPlaces: z.number().nullable().optional(),
        ...observation,
      }),
      z.object({ kind: z.literal('unavailable'), ...observation }),
    ])
    .optional(),
  creditBalance: z
    .object({
      amount: z.string(),
      displayDecimals: z.number().int().min(0).max(100).optional(),
      ...observation,
    })
    .optional(),
  creditAccess: z
    .object({
      state: z.enum(['available', 'unavailable', 'unknown']),
      ...observation,
    })
    .optional(),
  ordinaryUsage: z
    .object({ allowed: z.boolean().nullable(), ...observation })
    .optional(),
  identity: z.string().optional(),
  identityObservation: z.object(observation).optional(),
}) satisfies z.ZodType<SharedReading>;

const windowVersion = 2;

const fileSchema = z.record(
  z.string(),
  readingSchema.extend({
    windowVersion: z.number().optional(),
  }),
);

/** future observations become stale. a future window clear, empty model list included, moves to now so older readings cannot restore cleared windows. */
export function repairAccountClock<T extends SharedReading>(
  reading: T,
  now: number,
): T {
  let changed = false;

  const time = (stamp: number, replacement = 0): number => {
    if (stamp <= now) return stamp;

    changed = true;

    return replacement;
  };

  const repair = <A extends AccountObservation>(entry: A): A => {
    const observedAt = time(entry.observedAt);

    const requestStartedAt =
      entry.requestStartedAt === undefined
        ? undefined
        : time(entry.requestStartedAt);

    if (
      observedAt === entry.observedAt &&
      requestStartedAt === entry.requestStartedAt
    )
      return entry;

    return { ...entry, observedAt: 0, requestStartedAt };
  };

  const result = {
    ...reading,
    limits: reading.limits.map(repair),
    ...(reading.limitsClearedAt !== undefined && {
      limitsClearedAt: time(reading.limitsClearedAt, now),
    }),
    ...(reading.modelLimits && {
      modelLimits: reading.modelLimits.map(repair),
    }),
    ...(reading.modelLimitsObservedAt !== undefined && {
      modelLimitsObservedAt: time(
        reading.modelLimitsObservedAt,
        reading.modelLimits?.length === 0 ? now : 0,
      ),
    }),
    ...(reading.funding && { funding: repair(reading.funding) }),
    ...(reading.creditBalance && {
      creditBalance: repair(reading.creditBalance),
    }),
    ...(reading.creditAccess && { creditAccess: repair(reading.creditAccess) }),
    ...(reading.ordinaryUsage && {
      ordinaryUsage: repair(reading.ordinaryUsage),
    }),
    ...(reading.identityObservation && {
      identityObservation: repair(reading.identityObservation),
    }),
  };

  return changed ? result : reading;
}

function repairReadings(readings: SharedReadings): SharedReadings {
  const now = Date.now();
  let repaired: Record<string, SharedReading> | undefined;

  for (const [agent, reading] of Object.entries(readings)) {
    const next = repairAccountClock(reading, now);

    if (next !== reading) (repaired ??= { ...readings })[agent] = next;
  }

  return repaired ?? readings;
}

/** each runtime's newest reading across the Witch processes on one state directory, one account per runtime. */
export class SharedUsageStore {
  constructor(readonly file: string) {}

  /** the file's text, so a caller can skip content it has seen, and its readings; a missing or unparseable file has none. */
  async read(): Promise<{ text: string; readings: SharedReadings }> {
    const snapshot = await this.snapshot();
    const sanitized = repairReadings(snapshot.readings);

    if (sanitized === snapshot.readings) return snapshot;

    const lock = await tryOpenLocked(
      `${this.file}.lock`,
      constants.O_RDWR | constants.O_CREAT,
      { mode: 0o600 },
    );

    if (!lock) return { text: snapshot.text, readings: sanitized };

    try {
      const current = await this.snapshot();
      const repaired = repairReadings(current.readings);

      if (repaired === current.readings) return current;

      await this.write(repaired);

      return await this.snapshot();
    } finally {
      await lock.close();
    }
  }

  private async snapshot(): Promise<{
    text: string;
    readings: SharedReadings;
  }> {
    const text = (await unlessGone(readFile(this.file, 'utf8'))) ?? '';

    return { text, readings: parse(text) };
  }

  /** `merge` returns the file's next readings, or undefined to leave the file as it is. */
  async update(
    merge: (current: SharedReadings) => SharedReadings | undefined,
  ): Promise<void> {
    await this.locked(async () => {
      const { readings } = await this.snapshot();
      const current = repairReadings(readings);
      const next = merge(current);

      if (next || current !== readings)
        await this.write(next ? repairReadings(next) : current);
    });
  }

  private write(readings: SharedReadings): Promise<void> {
    return writeJson(
      this.file,
      readings.codex
        ? { ...readings, codex: { ...readings.codex, windowVersion } }
        : readings,
    );
  }

  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    const lock = await openLocked(
      `${this.file}.lock`,
      constants.O_RDWR | constants.O_CREAT,
      { mode: 0o600 },
    );

    try {
      return await operation();
    } finally {
      await lock.close();
    }
  }
}

function parse(text: string): SharedReadings {
  if (!text) return {};

  try {
    const readings = fileSchema.parse(JSON.parse(text));

    if (!readings.codex) return readings;

    const { windowVersion: version, ...codex } = readings.codex;

    // legacy hour labels rounded minute windows, so only their day labels are unambiguous.
    if (version !== windowVersion)
      codex.limits = codex.limits.filter(({ window }) => !window.endsWith('H'));

    return { ...readings, codex };
  } catch {
    return {};
  }
}
