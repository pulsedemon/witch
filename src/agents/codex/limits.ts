import { currentSlots, pairWindows } from '../types.js';
import { z } from 'zod';
import type { JsonRpc } from './json-rpc.js';
import type { AccountObservation, AccountReading, Limit } from '../types.js';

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

type ObservedWindow = NonNullable<z.infer<typeof rateWindow>> &
  AccountObservation;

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

function accountReply(reply: unknown, requestStartedAt: number) {
  const { ordinaryUsageAllowed, ...response } = z
    .object({
      rateLimits,
      accountId: z.string().nullish(),
      ordinaryUsageAllowed: z.boolean().nullish().catch(undefined),
    })
    .parse(reply);

  const observation = { observedAt: Date.now(), requestStartedAt };

  return {
    ...response,
    observation,
    ordinaryUsage: {
      allowed: ordinaryUsageAllowed ?? null,
      ...observation,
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
  observation: AccountObservation,
): Pick<AccountReading, 'funding' | 'creditBalance' | 'creditAccess'> {
  const { credits, spendControlReached, rateLimitReachedType } = update;

  const funding = credits
    ? {
        kind: 'credits' as const,
        available: credits.hasCredits,
        unlimited: credits.unlimited,
        ...observation,
      }
    : complete && credits === null
      ? { kind: 'unavailable' as const, ...observation }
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
    ...(typeof credits?.balance === 'string' && {
      creditBalance: { amount: credits.balance, ...observation },
    }),
    ...(state ? { creditAccess: { state, ...observation } } : {}),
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
    .map(
      ({
        minutes,
        usedPercent,
        resetsAt,
        observedAt,
        requestStartedAt,
        slot,
      }) => ({
        slot,
        window: windowName(minutes),
        percent: usedPercent,
        ...(resetsAt != null ? { resetsAt } : {}),
        observedAt,
        ...(requestStartedAt !== undefined && { requestStartedAt }),
      }),
    );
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
  const requestStartedAt = Date.now();

  const {
    rateLimits: update,
    accountId,
    ordinaryUsage,
    observation,
  } = accountReply(await readRateLimits(rpc), requestStartedAt);

  const { primary, secondary, limitId } = update;
  const identity = accountIdentity(accountId, limitId);

  if (identity && identity !== previous.identity) previous = { limits: [] };

  const limits = windowLimits({
    primary: primary && { ...primary, ...observation },
    secondary: secondary && { ...secondary, ...observation },
  });

  const { creditBalance, ...prior } = previous;
  void creditBalance;

  return {
    ...prior,
    ...(identity && { identity, identityObservation: observation }),
    ...accountFunding(update, true, observation),
    ordinaryUsage,
    limits: currentSlots(
      [...limits, ...pairWindows(previous.limits, limits).unmatched].sort(
        (a, b) => windowMinutes(a.window) - windowMinutes(b.window),
      ),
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
  private reading: Omit<AccountReading, 'creditBalance'> = { limits: [] };
  /** a pending read can keep an intervening amount even if a subsequent update omitted it. */
  private creditBalance?: AccountReading['creditBalance'];

  /** a reply cannot replace observations delivered while its request was pending. */
  async read(rpc: JsonRpc): Promise<AccountReading | undefined> {
    const previous = this.reading;
    const previousBalance = this.creditBalance;
    const updates: [Slot, ObservedWindow][] = [];

    const capture = (slot: Slot, sample: ObservedWindow) => {
      updates.push([slot, sample]);
    };

    this.pendingUpdates.add(capture);
    let accepted = false;
    const requestStartedAt = Date.now();

    await readRateLimits(rpc, (reply) => {
      const { rateLimits, accountId, ordinaryUsage, observation } =
        accountReply(reply, requestStartedAt);

      const current = this.reading;
      const currentBalance = this.creditBalance;

      if (!this.update(rateLimits, true, accountId, observation)) return;

      accepted = true;
      const reading = { ...this.reading, ordinaryUsage };
      this.reading = reading;

      if (current.identity && current.identity !== reading.identity) return;

      for (const [slot, sample] of updates)
        this.windows[slot] = mergeWindow(sample, this.windows[slot]);

      if (currentBalance && currentBalance !== previousBalance)
        this.creditBalance = currentBalance;

      this.reading = {
        ...reading,
        limits: windowLimits(this.windows),
        ...(current.funding !== previous.funding
          ? { funding: current.funding }
          : {}),
        ...(current.creditAccess !== previous.creditAccess
          ? { creditAccess: current.creditAccess }
          : {}),
      };
    }).finally(() => this.pendingUpdates.delete(capture));

    if (!accepted) return;

    const { creditBalance } = this;

    return creditBalance && creditBalance !== previousBalance
      ? { ...this.reading, creditBalance }
      : this.reading;
  }

  update(
    update: z.infer<typeof rateLimits>,
    complete = false,
    accountId?: string | null,
    observation: AccountObservation = { observedAt: Date.now() },
  ): AccountReading | undefined {
    const identity = accountIdentity(accountId, update.limitId);

    if (identity && identity !== this.reading.identity) {
      this.windows = {};
      this.limitId = update.limitId ?? defaultLimit;
      this.reading = { limits: [], identity };
      this.creditBalance = undefined;
    }

    if (update.limitId && update.limitId !== this.limitId) {
      if (workspaceDenied(update.rateLimitReachedType)) {
        this.reading = {
          ...this.reading,
          creditAccess: { state: 'unavailable', ...observation },
        };

        return this.reading;
      }

      return;
    }

    for (const slot of ['primary', 'secondary'] as const) {
      const sample = update[slot];

      if (
        !sample ||
        (complete &&
          sample.windowDurationMins == null &&
          this.windows[slot]?.windowDurationMins != null)
      )
        continue;

      const observed = { ...sample, ...observation };

      this.windows[slot] = mergeWindow(
        observed,
        complete ? undefined : this.windows[slot],
      );

      if (!complete)
        for (const capture of this.pendingUpdates) capture(slot, observed);
    }

    const { creditBalance, ...observations } = accountFunding(
      update,
      complete,
      observation,
    );

    this.reading = {
      ...this.reading,
      ...(identity && { identityObservation: observation }),
      ...observations,
      limits: windowLimits(this.windows),
    };

    if (!creditBalance) return this.reading;

    this.creditBalance = creditBalance;

    return { ...this.reading, creditBalance };
  }
}
