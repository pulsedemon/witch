import { constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { AccountReading } from '../agents/types.js';
import { unlessGone, writeJson } from './json.js';
import { openLocked } from './lock.js';

/** what one process shares of a runtime's reading; refusal marks stay with the process that was refused. */
export type SharedReading = Omit<AccountReading, 'exhausted'>;

export type SharedReadings = Readonly<Record<string, SharedReading>>;

const observedAt = z.number();

const limit = z.object({
  slot: z.enum(['primary', 'secondary']).optional(),
  window: z.string(),
  percent: z.number(),
  resetsAt: z.number().optional(),
  observedAt,
});

// catches an added required or retyped field; a new optional field isn't shared until it is added here
const readingSchema = z.object({
  limits: z.array(limit),
  modelLimits: z.array(limit.extend({ model: z.string() })).optional(),
  funding: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('credits'),
        balance: z.string().nullable(),
        unlimited: z.boolean(),
        available: z.boolean(),
        observedAt,
      }),
      z.object({
        kind: z.literal('extra-usage'),
        enabled: z.boolean(),
        used: z.number().nullable(),
        limit: z.number().nullable(),
        currency: z.string().nullable(),
        decimalPlaces: z.number().nullable().optional(),
        observedAt,
      }),
      z.object({ kind: z.literal('unavailable'), observedAt }),
    ])
    .optional(),
  creditAccess: z
    .object({
      state: z.enum(['available', 'unavailable', 'unknown']),
      observedAt,
    })
    .optional(),
  ordinaryUsage: z
    .object({ allowed: z.boolean().nullable(), observedAt })
    .optional(),
  identity: z.string().optional(),
}) satisfies z.ZodType<SharedReading>;

const windowVersion = 2;

const fileSchema = z.record(
  z.string(),
  readingSchema.extend({
    windowVersion: z.number().optional(),
  }),
);

/** each runtime's newest reading across the Witch processes on one state directory, one account per runtime. */
export class SharedUsageStore {
  constructor(readonly file: string) {}

  /** the file's text, so a caller can skip content it has seen, and its readings; a missing or unparseable file has none. */
  async read(): Promise<{ text: string; readings: SharedReadings }> {
    const text = (await unlessGone(readFile(this.file, 'utf8'))) ?? '';

    return { text, readings: parse(text) };
  }

  /** `merge` returns the file's next readings, or undefined to leave the file as it is. */
  async update(
    merge: (current: SharedReadings) => SharedReadings | undefined,
  ): Promise<void> {
    const lock = await openLocked(
      `${this.file}.lock`,
      constants.O_RDWR | constants.O_CREAT,
      { mode: 0o600 },
    );

    try {
      const { readings } = await this.read();
      const next = merge(readings);

      if (next)
        await writeJson(
          this.file,
          next.codex
            ? { ...next, codex: { ...next.codex, windowVersion } }
            : next,
        );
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
