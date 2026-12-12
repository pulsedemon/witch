import { currentSlots, sameWindow } from '../types.js';
import { z } from 'zod';
import type { JsonRpc } from './json-rpc.js';
import type { AccountReading, Limit } from '../types.js';

const rateWindow = z
  .object({
    usedPercent: z.number(),
    windowDurationMins: z.number().nullish(),
    resetsAt: z.number().nullish(),
  })
  .nullish();

export const rateLimits = z.object({
  limitId: z.string().nullish(),
  primary: rateWindow,
  secondary: rateWindow,
  credits: z
    .object({
      balance: z.string().nullish(),
      hasCredits: z.boolean(),
      unlimited: z.boolean(),
    })
    .nullish()
    .catch(undefined),
  spendControlReached: z.boolean().nullish().catch(undefined),
  rateLimitReachedType: z.string().nullish().catch(undefined),
});

type ObservedWindow = NonNullable<z.infer<typeof rateWindow>> & {
  observedAt: number;
};

type Slot = 'primary' | 'secondary';

function mergeWindow(
  sample: ObservedWindow,
  prior?: ObservedWindow,
): ObservedWindow {
  const minutes = sample.windowDurationMins ?? prior?.windowDurationMins;
  const reset = prior?.resetsAt;

  return {
    ...sample,
    windowDurationMins: minutes,
    resetsAt:
      sample.resetsAt ??
      (minutes === prior?.windowDurationMins &&
      reset != null &&
      reset * 1000 > sample.observedAt
        ? reset
        : undefined),
  };
}

/** `5H` for 300 minutes, `7D` for 10080. */
function windowName(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440}D`;

  if (minutes % 60 === 0) return `${minutes / 60}H`;

  return `${minutes}M`;
}

function windowMinutes(name: string): number {
  const minutes = Number.parseInt(name);

  if (name.endsWith('D')) return minutes * 1440;

  return name.endsWith('H') ? minutes * 60 : minutes;
}

function readRateLimits(rpc: JsonRpc, accept?: (reply: unknown) => void) {
  return rpc.request(
    'account/rateLimits/read',
    { excludeResetCreditDetails: true },
    {
      accept,
      deadline: {
        milliseconds: 30_000,
        message: 'Codex account read timed out',
        optionalReply: true,
      },
    },
  );
}

function accountReply(reply: unknown) {
  const { ordinaryUsageAllowed, ...response } = z
    .object({
      rateLimits,
      accountId: z.string().nullish(),
      ordinaryUsageAllowed: z.boolean().nullish().catch(undefined),
    })
    .parse(reply);

  return {
    ...response,
    ordinaryUsage: {
      allowed: ordinaryUsageAllowed ?? null,
      observedAt: Date.now(),
    },
  };
}

function workspaceDenied(reason: string | null | undefined): boolean {
  return reason != null && reason !== 'rate_limit_reached';
}

/** rolling credit metadata cannot clear a spending denial; a complete account read can. */
function accountFunding(
  update: z.infer<typeof rateLimits>,
  complete: boolean,
  previous?: AccountReading['funding'],
): Pick<AccountReading, 'funding' | 'creditAccess'> {
  const observedAt = Date.now();
  const { credits, spendControlReached, rateLimitReachedType } = update;

  const keepBalance =
    !complete &&
    credits &&
    credits.balance == null &&
    previous?.kind === 'credits' &&
    previous.balance !== null &&
    credits.hasCredits === previous.available &&
    credits.unlimited === previous.unlimited;

  const funding = keepBalance
    ? previous
    : credits
      ? {
          kind: 'credits' as const,
          balance: credits.balance ?? null,
          available: credits.hasCredits,
          unlimited: credits.unlimited,
          observedAt,
        }
      : complete && credits === null
        ? { kind: 'unavailable' as const, observedAt }
        : undefined;

  const denied =
    spendControlReached === true ||
    workspaceDenied(rateLimitReachedType) ||
    (credits && !credits.unlimited && !credits.hasCredits);

  const state = denied
    ? 'unavailable'
    : complete &&
        credits &&
        spendControlReached === false &&
        (rateLimitReachedType === null ||
          rateLimitReachedType === 'rate_limit_reached')
      ? 'available'
      : complete
        ? 'unknown'
        : undefined;

  return {
    ...(funding ? { funding } : {}),
    ...(state ? { creditAccess: { state, observedAt } } : {}),
  };
}

/** shortest window first; a window of unknown length has no name to show. */
function windowLimits(
  windows: Partial<Record<Slot, ObservedWindow | null>>,
): Limit[] {
  return (['primary', 'secondary'] as const)
    .flatMap((slot) => {
      const window = windows[slot];

      return window?.windowDurationMins == null
        ? []
        : [{ ...window, slot, minutes: window.windowDurationMins }];
    })
    .sort((a, b) => a.minutes - b.minutes)
    .map(({ minutes, usedPercent, resetsAt, observedAt, slot }) => ({
      slot,
      window: windowName(minutes),
      percent: usedPercent,
      ...(resetsAt != null ? { resetsAt } : {}),
      observedAt,
    }));
}

const defaultLimit = 'codex';

function accountIdentity(
  accountId: string | null | undefined,
  limitId: string | null | undefined,
): string | undefined {
  return accountId ? `${accountId}:${limitId ?? defaultLimit}` : undefined;
}

/** a window the read leaves out keeps its `previous` entry, as a session's sparse updates do. */
export async function probeAccountUsage(
  rpc: JsonRpc,
  previous: AccountReading,
): Promise<AccountReading> {
  const {
    rateLimits: update,
    accountId,
    ordinaryUsage,
  } = accountReply(await readRateLimits(rpc));

  const { primary, secondary, limitId } = update;
  const identity = accountIdentity(accountId, limitId) ?? previous.identity;

  if (identity !== previous.identity) previous = { limits: [] };

  const observedAt = Date.now();

  const limits = windowLimits({
    primary: primary && { ...primary, observedAt },
    secondary: secondary && { ...secondary, observedAt },
  });

  return {
    ...previous,
    ...(identity ? { identity } : {}),
    ...accountFunding(update, true),
    ordinaryUsage,
    limits: currentSlots(
      [
        ...limits,
        ...previous.limits.filter(
          (entry) => !limits.some((limit) => sameWindow(limit, entry)),
        ),
      ].sort((a, b) => windowMinutes(a.window) - windowMinutes(b.window)),
    ),
  };
}

/** merges native account slots without borrowing observations from another account or quota. */
export class CodexAccount {
  // account reads select codex; an earlier notification can belong to another quota.
  private limitId = defaultLimit;
  private windows: { primary?: ObservedWindow; secondary?: ObservedWindow } =
    {};
  private readonly pendingUpdates = new Set<
    (slot: Slot, sample: ObservedWindow) => void
  >();
  private reading: AccountReading = { limits: [] };

  /** a reply cannot replace observations delivered while its request was pending. */
  async read(rpc: JsonRpc): Promise<AccountReading | undefined> {
    const previous = this.reading;
    const updates: [Slot, ObservedWindow][] = [];

    const capture = (slot: Slot, sample: ObservedWindow) => {
      updates.push([slot, sample]);
    };

    this.pendingUpdates.add(capture);
    let accepted = false;

    await readRateLimits(rpc, (reply) => {
      const { rateLimits, accountId, ordinaryUsage } = accountReply(reply);
      const current = this.reading;
      const updated = this.update(rateLimits, true, accountId);

      if (!updated) return;

      accepted = true;
      const reading = { ...updated, ordinaryUsage };
      this.reading = reading;

      if (current.identity && current.identity !== reading.identity) return;

      for (const [slot, sample] of updates)
        this.windows[slot] = mergeWindow(sample, this.windows[slot]);

      const rolling = current.funding;
      const snapshot = reading.funding;

      const keepSnapshot =
        rolling?.kind === 'credits' &&
        rolling.balance === null &&
        snapshot?.kind === 'credits' &&
        snapshot.balance !== null &&
        rolling.available === snapshot.available &&
        rolling.unlimited === snapshot.unlimited;

      this.reading = {
        ...reading,
        limits: windowLimits(this.windows),
        ...(current.funding !== previous.funding && !keepSnapshot
          ? { funding: current.funding }
          : {}),
        ...(current.creditAccess !== previous.creditAccess
          ? { creditAccess: current.creditAccess }
          : {}),
      };
    }).finally(() => this.pendingUpdates.delete(capture));

    return accepted ? this.reading : undefined;
  }

  update(
    update: z.infer<typeof rateLimits>,
    complete = false,
    accountId?: string | null,
  ): AccountReading | undefined {
    const identity = accountIdentity(accountId, update.limitId);

    if (identity && identity !== this.reading.identity) {
      this.windows = {};
      this.limitId = update.limitId ?? defaultLimit;
      this.reading = { limits: [], identity };
    }

    if (update.limitId && update.limitId !== this.limitId) {
      if (workspaceDenied(update.rateLimitReachedType)) {
        this.reading = {
          ...this.reading,
          creditAccess: { state: 'unavailable', observedAt: Date.now() },
        };

        return this.reading;
      }

      return;
    }

    const observedAt = Date.now();

    for (const slot of ['primary', 'secondary'] as const) {
      const sample = update[slot];

      if (!sample) continue;

      const observed = { ...sample, observedAt };

      this.windows[slot] = mergeWindow(
        observed,
        complete ? undefined : this.windows[slot],
      );

      if (!complete)
        for (const capture of this.pendingUpdates) capture(slot, observed);
    }

    this.reading = {
      ...this.reading,
      ...accountFunding(update, complete, this.reading.funding),
      limits: windowLimits(this.windows),
    };

    return this.reading;
  }
}
