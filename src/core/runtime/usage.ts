import type { AgentRegistration } from '../../agents/registry.js';
import type {
  SharedReading,
  SharedReadings,
  SharedUsageStore,
} from '../../persistence/account-usage.js';
import { currentSlots, pairWindows } from '../../agents/types.js';
import { repairAccountClock } from '../../persistence/account-usage.js';
import { NativeStop } from '../../agents/shutdown.js';
import type {
  AccountObservation,
  AccountReading,
  AgentSession,
  AgentStopOptions,
  ExhaustedLimit,
  Exhaustion,
  Funding,
  Limit,
  ModelLimit,
} from '../../agents/types.js';
import {
  evidenceAt,
  identityAt,
  laterEvidence,
  mergeLimitClear,
  mergeModelLimits,
  mergeShared,
  newerModelList,
  UsageSharing,
} from './shared-usage.js';

/** older account observations cannot establish current capacity. */
export const USAGE_CURRENT_MS = 10 * 60_000;
/** a probe that hasn't answered by then is stopped, so a hung CLI doesn't hold its runtime's read. */
export const USAGE_PROBE_MS = 30_000;

/** observed at or before `now`, within `USAGE_CURRENT_MS` and, when the window has a reset, before it. */
export function current(
  limit: Pick<Limit, 'observedAt' | 'resetsAt'>,
  now: number,
): boolean {
  return (
    limit.observedAt <= now &&
    now - limit.observedAt <= USAGE_CURRENT_MS &&
    (limit.resetsAt === undefined || limit.resetsAt * 1000 > now)
  );
}

/** what a percentage alone can't say: how soon the window resets, or `''` once it has. */
export function untilReset(resetsAt: number | undefined, now: number): string {
  const left = Math.floor((resetsAt ?? 0) - now / 1000);

  if (left <= 0) return '';

  if (left >= 86_400)
    return `${Math.floor(left / 86_400)}d${Math.floor((left % 86_400) / 3600)}h`;

  if (left >= 3600)
    return `${Math.floor(left / 3600)}h${Math.floor((left % 3600) / 60)}m`;

  return `${Math.floor(left / 60)}m`;
}

/** whether there are limits and every window is current. */
export function currentLimits(
  limits: readonly Limit[],
  now: number,
): limits is readonly (Limit & { percent: number })[] {
  return (
    limits.length > 0 &&
    limits.every((limit) => limit.percent !== null && current(limit, now))
  );
}

/** a missing, empty, stale or reset window never counts as room to work. */
export function headroom(
  limits: readonly Limit[],
  shiftAt: number,
  now: number,
): boolean {
  return (
    currentLimits(limits, now) &&
    limits.every((limit) => limit.percent < shiftAt)
  );
}

export function over(
  limits: readonly Limit[],
  shiftAt: number,
  now: number,
): boolean {
  return limits.some(
    (limit) =>
      current(limit, now) && limit.percent !== null && limit.percent >= shiftAt,
  );
}

/** a window at or over `level` whose known reset is still ahead, current or not, since a window's usage only rises until it resets. */
export function overUntilReset(
  limits: readonly Limit[],
  level: number,
  now: number,
): Limit | undefined {
  return limits.find(
    ({ percent, resetsAt }) =>
      percent !== null &&
      percent >= level &&
      resetsAt !== undefined &&
      resetsAt * 1000 > now,
  );
}

function words(text: string): string {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-');
}

/** a model-only window named for its models, as `7D Fable`. */
function named({ model, ...limit }: ModelLimit): Limit {
  return { ...limit, window: `${limit.window} ${model}` };
}

/** whether a runtime's model label names `model`, as `Fable` names `claude-fable-5-2`. */
function names(label: string, model: string | undefined): boolean {
  return `-${words(model ?? '')}-`.includes(`-${words(label)}-`);
}

/** the windows `model` runs under: those that block every model, then each model-only window whose label names it. */
export function limitsFor(
  account: AccountReading | undefined,
  model: string | undefined,
): readonly Limit[] {
  return [
    ...(account?.limits ?? []),
    ...(account?.modelLimits ?? [])
      .filter((limit) => names(limit.model, model))
      .map(named),
  ];
}

/** refresh windows, funding and eligibility independently within the existing attempt throttle. */
export function due(
  account: AccountReading | undefined,
  now: number,
  agent?: string,
): boolean {
  return (
    !account ||
    !currentLimits(account.limits, now) ||
    (!!account.modelLimits?.length &&
      !currentLimits(account.modelLimits, now)) ||
    !account.funding ||
    !current(account.funding, now) ||
    !current(fundingObservation(account.funding, account.creditBalance), now) ||
    (account.funding.kind === 'credits' && !account.creditAccess) ||
    (account.creditAccess !== undefined &&
      !current(account.creditAccess, now)) ||
    (agent === 'codex' &&
      (!account.ordinaryUsage || !current(account.ordinaryUsage, now)))
  );
}

/**
 * post-refusal permission clears an account-wide refusal, and verified credit recovery clears either scope. runtimes that
 * allow window-based recovery can also recover at the refused limit's reset, or once the refused window is read after the
 * refusal while every window in its scope is current and has room; a refusal without a window needs all of them read after.
 */
function recovered(
  {
    limits,
    modelLimits,
    funding,
    creditBalance,
    creditAccess,
    ordinaryUsage,
  }: AccountReading,
  mark: Exhaustion,
  now: number,
): boolean {
  const { at, limit, balance, windowRecovery, balanceAt = at } = mark;

  if (
    windowRecovery !== false &&
    limit?.resetsAt !== undefined &&
    limit.resetsAt * 1000 <= now
  )
    return true;

  if (
    !limit?.model &&
    ordinaryUsage?.allowed === true &&
    evidenceAt(ordinaryUsage) > at &&
    current(ordinaryUsage, now)
  )
    return true;

  const scope = limit?.model;

  // a model refusal recovers from that model's windows; a full account window blocks work through headroom, not the mark
  const scoped = scope
    ? (modelLimits ?? []).filter(({ model }) => names(model, scope))
    : limits;

  const refusedWindows = scoped.filter(
    (reading) => !limit?.window || reading.window === limit.window,
  );

  if (
    windowRecovery !== false &&
    refusedWindows.length > 0 &&
    refusedWindows.every((window) => evidenceAt(window) > at) &&
    headroom(scoped, 100, now)
  )
    return true;

  return (
    funding?.kind === 'credits' &&
    evidenceAt(funding) > at &&
    current(funding, now) &&
    creditAccess?.state === 'available' &&
    evidenceAt(creditAccess) > at &&
    current(creditAccess, now) &&
    // Codex can report usable credits while refusing usage, so a finite balance has to rise
    (funding.unlimited ||
      (funding.available &&
        balance !== null &&
        creditBalance !== undefined &&
        current(creditBalance, now) &&
        evidenceAt(creditBalance) > balanceAt &&
        Number(creditBalance.amount) > Number(balance)))
  );
}

export function includedPermission(
  account: AccountReading | undefined,
  now: number,
): boolean | null {
  const permission = account?.ordinaryUsage;

  return permission && current(permission, now) ? permission.allowed : null;
}

/** active refusals that apply to the model, newest first. */
export function activeRefusals(
  account: AccountReading | undefined,
  model: string | undefined,
  now: number,
): readonly Exhaustion[] {
  return (
    account?.exhausted?.filter(
      (mark) =>
        (!mark.limit?.model || names(mark.limit.model, model)) &&
        !recovered(account, mark, now),
    ) ?? []
  );
}

/** whether a usage refusal still blocks `model`; with no model, only a refusal that blocks every model counts. */
export function refused(
  account: AccountReading | undefined,
  model: string | undefined,
  now: number,
): boolean {
  return activeRefusals(account, model, now).length > 0;
}

export function creditCapacity(
  account: AccountReading | undefined,
  now: number,
): 'available' | 'unavailable' | 'unknown' {
  if (refused(account, undefined, now)) return 'unavailable';

  const access = account?.creditAccess;

  if (!access || !current(access, now)) return 'unknown';

  if (access.state !== 'available') return access.state;

  const funding = account?.funding;

  return funding?.kind === 'credits' &&
    current(funding, now) &&
    (funding.available || funding.unlimited)
    ? 'available'
    : 'unknown';
}

function money(
  amount: number | null,
  currency: string | null,
  decimals: number | null | undefined,
): string {
  if (amount === null) return '?';

  if (decimals == null || !currency)
    return `${currency ? `${currency} ` : ''}${amount} minor units`;

  const [coefficient, exponent = '0'] = Math.abs(amount).toString().split('e');
  const [whole = '', fraction = ''] = coefficient!.split('.');
  const point = whole.length + Number(exponent) - decimals;
  const digits = whole + fraction;
  const integer = point > 0 ? digits.slice(0, point).padEnd(point, '0') : '0';

  const remainder =
    point < 0 ? '0'.repeat(-point) + digits : digits.slice(point);

  const tail = remainder.padEnd(decimals, '0');

  return `${currency} ${amount < 0 ? '-' : ''}${integer}${tail ? `.${tail}` : ''}`;
}

/** preserve native precision unless the provider or the view requests a fixed number of decimals. */
export function fundingText(
  funding: Funding,
  creditBalance?: AccountReading['creditBalance'],
  decimals = creditBalance?.displayDecimals,
): string {
  if (funding.kind === 'unavailable') return 'credits unavailable';

  if (funding.kind === 'extra-usage')
    return `extra ${funding.enabled ? 'on' : 'off'}: ${money(funding.used, funding.currency, funding.decimalPlaces)} spent / ${funding.limit === null ? 'unlimited' : money(funding.limit, funding.currency, funding.decimalPlaces)} cap`;

  if (funding.unlimited) return 'unlimited credits';

  if (creditBalance && fundingObservation(funding, creditBalance) !== funding) {
    const { amount } = creditBalance;

    return `${decimals === undefined ? amount : Number(amount).toFixed(decimals)} credits`;
  }

  return funding.available
    ? 'credits available; balance unavailable'
    : 'no credits';
}

/** the observation whose age `fundingText` reports: the balance's for limited credits that are available or show no positive amount, otherwise the funding's. */
export function fundingObservation(
  funding: Funding,
  creditBalance: AccountReading['creditBalance'],
): AccountObservation {
  return funding.kind === 'credits' &&
    !funding.unlimited &&
    creditBalance &&
    (funding.available || Number(creditBalance.amount) <= 0)
    ? creditBalance
    : funding;
}

/** pass the model's windows when describing its room. the default includes every model's windows. */
export function describeReading(
  name: string,
  account: AccountReading | undefined,
  now: number,
  reading: readonly Limit[] = [
    ...(account?.limits ?? []),
    ...(account?.modelLimits ?? []).map(named),
  ],
): string | undefined {
  const allowed = includedPermission(account, now);

  if (!account || (!reading.length && !account.funding && allowed === null))
    return;

  const windows = reading
    .map(
      ({ window, percent }) =>
        `${window} ${percent === null ? 'unknown' : Math.round(percent) + '%'}`,
    )
    .join(', ');

  const parts: string[] = [];

  const describe = (
    text: string,
    observed: readonly { observedAt: number; resetsAt?: number }[],
  ) => {
    if (observed.every((entry) => current(entry, now))) return text;

    const age = Math.floor(
      (now - Math.min(...observed.map(({ observedAt }) => observedAt))) /
        60_000,
    );

    if (age < 0)
      return `${text}, not current (observed after the clock's time)`;

    return `${text}, not current (${age} minute${age === 1 ? '' : 's'} old)`;
  };

  if (windows) parts.push(describe(windows, reading));

  if (allowed !== null)
    parts.push(`included usage ${allowed ? 'allowed' : 'not allowed'}`);

  const { funding, creditBalance } = account;

  if (funding)
    parts.push(
      describe(fundingText(funding, creditBalance), [
        fundingObservation(funding, creditBalance),
      ]),
    );

  return `${name} ${parts.join(', ')}`;
}

/** the clause a switch notice opens with, including any native recovery details. */
export function describeExhaustion(
  name: string,
  limit: ExhaustedLimit | undefined,
  now: number,
  also = false,
): string {
  const emphasis = also ? 'also ' : '';

  const subject = limit?.window
    ? `${name}'s ${limit.model ? `${limit.model} ` : ''}${limit.window} limit is ${emphasis}used up`
    : `${name} is ${emphasis}out of ${limit?.model ? `${limit.model} ` : ''}usage`;

  const left = untilReset(limit?.resetsAt, now);

  const details = [
    ...(left ? [`resets in ${left}`] : []),
    ...(limit?.credits ? [`credits unavailable: ${limit.credits}`] : []),
  ];

  return `${subject}${details.length ? ` (${details.join('; ')})` : ''}`;
}

/** dynamic account observations for the next turn. */
export function usageContext(
  accounts: Readonly<Record<string, AccountReading>>,
  agents: readonly { id: string; label: string }[],
  now: number,
): string | undefined {
  const readings = agents.flatMap(({ id, label }) => {
    const account = accounts[id];
    const reading = describeReading(label, account, now);

    const scopes = new Set(
      account?.exhausted
        ?.filter((mark) => !recovered(account, mark, now))
        .map(({ limit }) => limit?.model),
    );

    if (!reading && !scopes.size) return [];

    const details = [...scopes].map((model) =>
      model ? `${model} usage refusal active` : 'account-wide refusal active',
    );

    if (account?.creditAccess)
      details.push(`credit execution ${creditCapacity(account, now)}`);

    return [[reading ?? label, ...details].join(', ')];
  });

  return readings.length
    ? `Account usage: ${readings.join('; ')}. A reading older than ${USAGE_CURRENT_MS / 60_000} minutes or past its reset is not current.`
    : undefined;
}

/** the lowest balance requested after the refusal, timed by the latest reading of that amount. a floor read after `now` predates a clock rollback, so the next balance replaces it. */
function settle(
  mark: Exhaustion,
  creditBalance: AccountReading['creditBalance'],
  now: number,
): Exhaustion {
  if (!creditBalance) return mark;

  const { amount, observedAt } = creditBalance;
  const balance = Number(amount);
  const { balanceAt = mark.at } = mark;

  if (evidenceAt(creditBalance) <= mark.at) return mark;

  // a reply can carry an amount sampled as late as its arrival
  if (
    mark.balance === null ||
    balance < Number(mark.balance) ||
    balanceAt > now
  )
    return { ...mark, balance: amount, balanceAt: observedAt };

  return balance === Number(mark.balance) && observedAt > balanceAt
    ? { ...mark, balanceAt: observedAt }
    : mark;
}

/** the refusals recorded after a timed switch to another account was observed, which belong to it; an untimed switch, at `-Infinity`, keeps none. their floors came from the old account. */
function carried(
  exhausted: AccountReading['exhausted'],
  switchedAt: number,
): Exhaustion[] | undefined {
  return exhausted
    ?.filter(({ at }) => switchedAt > -Infinity && at > switchedAt)
    .map((mark) => ({ ...mark, balance: null, balanceAt: undefined }));
}

/** a reading's observed entries, by reference. */
function entries(reading: SharedReading | undefined): object[] {
  return [
    ...(reading?.limits ?? []),
    reading?.modelLimits,
    reading?.funding,
    reading?.creditBalance,
    reading?.creditAccess,
    reading?.ordinaryUsage,
  ].filter((entry) => entry !== undefined);
}

/** an account read for a runtime that has no adapter, such as a familiar-only one. */
export interface AccountSource {
  id: string;
  read(signal: AbortSignal): Promise<AccountReading>;
}

/** each runtime's latest reading, and the reads Witch starts for it; one read per runtime runs at a time. */
export class AccountUsage {
  private accounts: Record<string, AccountReading> = {};
  private readonly sources = new Map<string, AccountSource['read']>();
  private readonly attempts = new Map<string, number>();
  private readonly reads = new Map<string, Promise<void>>();
  /** readings stored per runtime outside the shared file, so a read can tell whether it delivered one. */
  private readonly stores = new Map<string, number>();
  private readonly probes = new Map<AbortController, Promise<void>>();
  private closed = false;
  private session?: AgentSession;
  private sharing?: UsageSharing;
  /** entries taken from the shared file, which an older local report or a concurrent probe can't replace. */
  private readonly adopted = new WeakSet<object>();
  /** the unrepaired entry each clock-repaired copy descends from, so a probe doesn't count a repair as a change made while it ran. */
  private readonly repairs = new WeakMap<object, object>();

  constructor(
    private readonly agents: readonly AgentRegistration[],
    private readonly publish: (
      accounts: Record<string, AccountReading>,
    ) => void,
  ) {}

  /** shares readings with the other Witch processes on `store`'s state directory, before any read starts. */
  share(store: SharedUsageStore): void {
    this.sharing = new UsageSharing(store, {
      readings: () => this.accounts,
      adopt: (readings) => this.adopt(readings),
      closed: () => this.closed,
    });
  }

  /** reads `source`'s account alongside the adapters', on the same triggers and throttle. */
  register({ id, read }: AccountSource): void {
    this.sources.set(id, read);
  }

  /** omitted fields retain their observation; an empty window list keeps Claude's and Codex's windows until an explicit clear or an account switch, and another runtime's only beside a clear, which drops windows requested before it. */
  report(agent: string, reported: AccountReading | undefined): void {
    if (!reported) return;

    // a live update echoes cached observations, whose times can predate a clock rollback; a repaired echo keeps its identity
    const account = this.repaired(reported)!;
    const stored = this.repaired(this.accounts[agent]);
    const switched = account.identity && account.identity !== stored?.identity;

    // a delayed reply for an account seen before the stored one must not replace it
    if (
      switched &&
      stored?.identity &&
      identityAt(account) < identityAt(stored)
    )
      return;

    // observations made before the account first identified itself belong to it, like its refusals
    const previous = switched && stored?.identity ? undefined : stored;

    const { matches, unmatched } = pairWindows(
      previous?.limits ?? [],
      account.limits,
    );

    const guarded = account.limits.map((limit, index) =>
      this.slotted(
        this.fresher(matches[index], limit, agent === 'codex'),
        limit,
      ),
    );

    const limits = guarded.every(
      (limit, index) => limit === account.limits[index],
    )
      ? account.limits
      : guarded;

    // an omitted window keeps its reading: Claude's and Codex's until an explicit clear or an account switch, another runtime's only beside listed windows or a clear
    const kept =
      limits.length ||
      agent === 'claude' ||
      agent === 'codex' ||
      account.limitsClearedAt !== undefined
        ? unmatched
        : [];

    const reading = currentSlots(kept.length ? [...limits, ...kept] : limits);

    const identityObservation = laterEvidence(
      previous?.identityObservation,
      account.identityObservation,
    );

    this.store(
      agent,
      {
        ...previous,
        ...account,
        ...mergeLimitClear(
          reading,
          previous?.limitsClearedAt,
          account.limitsClearedAt,
        ),
        ...(identityObservation && { identityObservation }),
        ...(account.modelLimits &&
          previous?.modelLimits &&
          this.adopted.has(previous.modelLimits) &&
          this.models(previous, account)),
        ...(account.funding && {
          funding: this.fresher(previous?.funding, account.funding, true),
        }),
        ...(account.creditBalance && {
          creditBalance: this.fresher(
            previous?.creditBalance,
            account.creditBalance,
            true,
          ),
        }),
        ...(account.creditAccess && {
          creditAccess: this.fresher(
            previous?.creditAccess,
            account.creditAccess,
            true,
          ),
        }),
        ...(account.ordinaryUsage && {
          ordinaryUsage: this.fresher(
            previous?.ordinaryUsage,
            account.ordinaryUsage,
            true,
          ),
        }),
        // a refusal recorded before the account identified itself, or after a timed switch was observed, belongs to it
        exhausted:
          switched && stored?.identity
            ? carried(stored.exhausted, identityAt(account))
            : stored?.exhausted,
      },
      false,
      account.creditBalance,
    );
  }

  /**
   * `stored` when it came from the shared file and isn't older than `incoming`, as the shared merge keeps it on a tie.
   * `orderLocal` also keeps a newer local `stored`, since account reads can overlap; a tie keeps the later delivery.
   */
  private fresher<T extends AccountObservation>(
    stored: T | undefined,
    incoming: T,
    orderLocal: boolean,
  ): T {
    return stored &&
      ((orderLocal && evidenceAt(stored) > evidenceAt(incoming)) ||
        (this.adopted.has(stored) &&
          evidenceAt(stored) >= evidenceAt(incoming)))
      ? stored
      : incoming;
  }

  /** the newer membership of `shared`'s adopted model list and `incoming`'s, each window at its latest sample; a list that keeps a shared sample stays adopted. */
  private models(
    shared: AccountReading,
    incoming: AccountReading,
  ): Pick<AccountReading, 'modelLimits' | 'modelLimitsObservedAt'> {
    const [membership, other] = newerModelList(shared, incoming)
      ? [shared, incoming]
      : [incoming, shared];

    const modelLimits = mergeModelLimits(
      membership.modelLimits!,
      other.modelLimits,
    );

    if (modelLimits !== incoming.modelLimits) this.adopted.add(modelLimits);

    return {
      modelLimits,
      modelLimitsObservedAt: membership.modelLimitsObservedAt,
    };
  }

  /** `kept` with the native slot `incoming` names, staying adopted when `kept` was. */
  private slotted(kept: Limit, incoming: Limit): Limit {
    if (kept.slot || !incoming.slot) return kept;

    const clone = { ...kept, slot: incoming.slot };

    if (this.adopted.has(kept)) this.adopted.add(clone);

    return clone;
  }

  /** whether `entry`, a change made during a probe, came from the shared file and is older than the probe's `incoming`. */
  private yields(
    entry: AccountObservation | undefined,
    incoming: AccountObservation | undefined,
  ): boolean {
    return (
      !!entry &&
      !!incoming &&
      this.adopted.has(entry) &&
      evidenceAt(incoming) > evidenceAt(entry)
    );
  }

  /** the stored reading with future timestamps cleared; repaired copies keep their shared-file provenance. */
  private repaired(
    reading: AccountReading | undefined,
  ): AccountReading | undefined {
    const copy = reading && repairAccountClock(reading, Date.now());

    if (copy !== reading) {
      const originals = entries(reading);

      for (const [index, entry] of entries(copy).entries()) {
        const original = originals[index]!;

        if (entry === original) continue;

        this.repairs.set(entry, this.repairs.get(original) ?? original);

        if (this.adopted.has(original)) this.adopted.add(entry);
      }
    }

    return copy;
  }

  /**
   * merges a probe's `incoming` observation with the stored one: `before` at the probe's start, `stored` at its end, `kept`
   * repaired. Codex stamps its requests, so later evidence wins, and a tie goes to the probe unless the field changed
   * while it ran. another runtime keeps a change made during the probe unless it came from the shared file and is older.
   */
  private during<T extends AccountObservation>(
    agent: string,
    { before, stored, kept }: { before?: T; stored?: T; kept?: T },
    incoming: T | undefined,
  ): T | undefined {
    const unchanged = stored === before;

    if (agent === 'codex')
      return unchanged
        ? laterEvidence(incoming, kept)
        : laterEvidence(kept, incoming);

    return !unchanged && !this.yields(kept, incoming)
      ? kept
      : (incoming ?? kept);
  }

  private adopt(readings: SharedReadings): void {
    for (const [agent, reading] of Object.entries(readings)) {
      const stored = this.accounts[agent];
      const base = this.repaired(stored);
      const merged = mergeShared(base, reading);

      // a peer's balance can floor a refusal while the local one stays current
      if (merged === stored && !stored.exhausted) continue;

      const own = new Set<object>(entries(base));

      for (const entry of entries(merged))
        if (!own.has(entry)) this.adopted.add(entry);

      this.store(
        agent,
        {
          ...merged,
          exhausted:
            stored?.identity && stored.identity !== merged.identity
              ? carried(stored.exhausted, identityAt(merged))
              : stored?.exhausted,
        },
        true,
        // another account's balance never floors this one's refusal
        base?.identity && reading.identity && base.identity !== reading.identity
          ? merged.creditBalance
          : reading.creditBalance,
      );
    }
  }

  /** records a confirmed usage refusal for its window and model scope; the lowest balance requested after it, or the first read after a clock rollback, is the floor recovery must beat. */
  exhausted(agent: string, cwd: string, limit?: ExhaustedLimit): void {
    const at = Date.now();
    const reading = this.accounts[agent] ?? { limits: [] };

    const marks =
      reading.exhausted?.filter(
        ({ limit: prior }) =>
          prior?.window !== limit?.window ||
          words(prior?.model ?? '') !== words(limit?.model ?? ''),
      ) ?? [];

    this.store(
      agent,
      {
        ...reading,
        exhausted: [
          {
            at,
            ...(limit && { limit }),
            ...(agent === 'codex' && { windowRecovery: false }),
            balance: null,
          },
          ...marks,
        ],
      },
      false,
      undefined,
    );

    // a top-up before the next throttled read would otherwise become the floor
    void this.refresh(agent, cwd, {
      force: true,
      after: this.accounts[agent]?.exhausted?.[0]?.at,
    });
  }

  /**
   * `shared` marks a reading taken from the shared file, which isn't sent back to it. `sample` is the balance the update
   * delivered, which floors refusals even when a balance with later evidence stays current.
   */
  private store(
    agent: string,
    reading: AccountReading,
    shared: boolean,
    sample: AccountReading['creditBalance'],
  ): void {
    if (!shared) this.stores.set(agent, (this.stores.get(agent) ?? 0) + 1);

    const previous = this.accounts[agent];
    const { exhausted, ...rest } = reading;
    const now = Date.now();

    const marks = exhausted
      ?.map((mark) => settle(mark, sample, now))
      .filter((mark) => !recovered(rest, mark, now));

    const next: AccountReading = marks?.length
      ? {
          ...rest,
          // the stored array stays when no mark changed, so the sameness check below skips the publish
          exhausted:
            marks.length === exhausted?.length &&
            marks.every((mark, index) => mark === exhausted[index])
              ? exhausted
              : marks,
        }
      : rest;

    const same =
      previous?.limits.length === next.limits.length &&
      next.limits.every((limit, index) => limit === previous.limits[index]) &&
      previous.limitsClearedAt === next.limitsClearedAt &&
      previous.modelLimits === next.modelLimits &&
      previous.modelLimitsObservedAt === next.modelLimitsObservedAt &&
      previous.funding === next.funding &&
      previous.creditBalance === next.creditBalance &&
      previous.creditAccess === next.creditAccess &&
      previous.ordinaryUsage === next.ordinaryUsage &&
      previous.identity === next.identity &&
      previous.identityObservation === next.identityObservation;

    if (same && previous.exhausted === next.exhausted) return;

    this.accounts = { ...this.accounts, [agent]: next };
    this.publish(this.accounts);

    if (!same && !shared) this.sharing?.changed(agent);
  }

  /** a live session's connect read counts as its first attempt; later reads use its method or existing polling. */
  connected(session: AgentSession, cwd: string): void {
    this.session = session;
    this.attempts.set(session.info.agent, Date.now());
    this.others(session.info.agent, cwd);
  }

  context(
    agents: readonly { id: string; label: string }[],
  ): string | undefined {
    return usageContext(this.accounts, agents, Date.now());
  }

  others(live: string, cwd: string): void {
    for (const { adapter } of this.agents)
      if (adapter.id !== live) void this.refresh(adapter.id, cwd);

    for (const id of this.sources.keys()) void this.refresh(id, cwd);
  }

  /** `force` skips only the attempt throttle, for a decision that can't wait for it. `after` also rereads a reading with an observation from before it. */
  refresh(
    agent: string,
    cwd: string,
    { force = false, after = -Infinity } = {},
  ): Promise<void> {
    // a reading another process already shared can make this read unnecessary
    if (this.sharing?.loading)
      return this.sharing.loaded.then(() =>
        this.refresh(agent, cwd, { force, after }),
      );

    const running = this.reads.get(agent);

    if (running) return this.afterRead(agent, cwd, after, running, true);

    const now = Date.now();
    const account = this.accounts[agent];

    const observed = [
      ...(account?.limits ?? []),
      ...(account?.modelLimits ?? []),
      account?.funding,
      account?.funding &&
        fundingObservation(account.funding, account.creditBalance),
      account?.creditAccess,
      account?.ordinaryUsage,
    ];

    if (
      this.closed ||
      (!due(account, now, agent) &&
        observed.every((item) => !item || evidenceAt(item) > after)) ||
      (!force &&
        now - (this.attempts.get(agent) ?? -Infinity) <= USAGE_CURRENT_MS)
    )
      return Promise.resolve();

    const read = this.readAccount(agent, cwd);

    return read
      ? this.afterRead(agent, cwd, after, read, false)
      : Promise.resolve();
  }

  /** a read can answer after the refusal with evidence requested before it: Codex's permission, or its attempt when it reports none, or the funding of another runtime's read already running. */
  private afterRead(
    agent: string,
    cwd: string,
    after: number,
    read: Promise<void>,
    joined: boolean,
  ): Promise<void> {
    if (after === -Infinity || (agent !== 'codex' && !joined)) return read;

    const attempt = this.attempts.get(agent) ?? -Infinity;
    const stored = this.stores.get(agent);

    return read.then(() => {
      const account = this.accounts[agent];
      const permission = account?.ordinaryUsage;
      const funding = account?.funding;

      if (
        !this.closed &&
        // a read that stored nothing failed, and repeating it would wait out another timeout
        this.stores.get(agent) !== stored &&
        account?.exhausted?.some(({ at }) => at >= after) &&
        (agent === 'codex'
          ? permission
            ? evidenceAt(permission) <= after
            : attempt <= after
          : funding !== undefined && evidenceAt(funding) <= after)
      )
        return this.reads.get(agent) ?? this.readAccount(agent, cwd);
    });
  }

  /** the live session's read in flight, waited for up to `wait` ms, or nothing when none is. it starts no read, and later refreshes keep their own bound. */
  pending(agent: string, wait: number): Promise<void> | undefined {
    return this.live(agent)?.joinAccountUsage?.(wait);
  }

  private live(agent: string): AgentSession | undefined {
    return this.session?.info.agent === agent && !this.session.closed
      ? this.session
      : undefined;
  }

  private readAccount(agent: string, cwd: string): Promise<void> | undefined {
    const live = this.live(agent);
    const now = Date.now();
    const read = live ? live.readAccountUsage?.() : this.probe(agent, cwd);

    if (!read) return;

    this.attempts.set(agent, now);
    const settled = read.finally(() => this.reads.delete(agent));
    this.reads.set(agent, settled);

    return settled;
  }

  async close(stop: AgentStopOptions): Promise<void> {
    this.closed = true;

    for (const abort of this.probes.keys()) abort.abort(new NativeStop(stop));

    await Promise.allSettled(this.probes.values());
    await this.sharing?.close(stop.deadline);
  }

  private probe(agent: string, cwd: string): Promise<void> | undefined {
    const registration = this.agents.find(
      ({ adapter, executable }) => adapter.id === agent && executable,
    );

    const previous = this.accounts[agent];

    const read: AccountSource['read'] | undefined = registration
      ? (signal) =>
          registration.adapter.accountUsage(
            { cwd, executable: registration.executable!, signal },
            previous ?? { limits: [] },
          )
      : this.sources.get(agent);

    if (!read) return;

    const abort = new AbortController();

    const timer = setTimeout(
      () => abort.abort(new Error(`${agent} usage read timed out`)),
      USAGE_PROBE_MS,
    );

    timer.unref();

    const probe = read(abort.signal)
      .then((reading) => {
        if (this.closed) return;

        const cached = this.accounts[agent];
        const changedAccount = cached?.identity !== previous?.identity;

        if (
          changedAccount &&
          (!reading.identity ||
            (reading.identity === previous?.identity &&
              reading.identityObservation === previous?.identityObservation))
        )
          return;

        // a sparse reply echoes the snapshot the probe started from, whose times can predate a clock rollback
        reading = repairAccountClock(reading, Date.now());

        if (
          cached === previous ||
          changedAccount ||
          (reading.identity && reading.identity !== cached?.identity)
        ) {
          this.report(agent, reading);

          return;
        }

        // entries changed during the probe are found by identity, then compared by their repaired clocks
        const current = this.repaired(cached);
        const copies = entries(current);
        const originals = entries(cached);

        const copyOf = <T extends object>(entry: T): T =>
          (copies[originals.indexOf(entry)] as T | undefined) ?? entry;

        const unrepaired = <T extends object>(entry: T | undefined) =>
          entry && ((this.repairs.get(entry) as T | undefined) ?? entry);

        const fromCurrent = pairWindows(cached?.limits ?? [], reading.limits);

        const fromPrevious = pairWindows(
          previous?.limits ?? [],
          reading.limits,
        ).matches;

        const limits = reading.limits.length
          ? reading.limits.flatMap((limit, index) => {
              const newer = fromCurrent.matches[index];

              const unchanged =
                unrepaired(newer) === unrepaired(fromPrevious[index]);

              if (agent === 'codex' && newer) {
                const kept = copyOf(newer);

                return [
                  this.slotted(
                    (unchanged
                      ? laterEvidence(limit, kept)
                      : laterEvidence(kept, limit))!,
                    limit,
                  ),
                ];
              }

              if (unchanged) return [limit];

              if (!newer) return [];

              const kept = copyOf(newer);

              return [
                this.yields(kept, limit) ? limit : this.slotted(kept, limit),
              ];
            })
          : (cached?.limits ?? [])
              .filter(
                (limit) =>
                  agent === 'codex' ||
                  agent === 'claude' ||
                  reading.limitsClearedAt !== undefined ||
                  !previous?.limits.some(
                    (entry) => unrepaired(entry) === unrepaired(limit),
                  ),
              )
              .map(copyOf);

        const identityObservation = laterEvidence(
          current?.identityObservation,
          reading.identityObservation,
        );

        this.store(
          agent,
          {
            ...current,
            ...reading,
            ...mergeLimitClear(
              currentSlots(
                reading.limits.length
                  ? [...limits, ...fromCurrent.unmatched.map(copyOf)]
                  : limits,
              ),
              current?.limitsClearedAt,
              reading.limitsClearedAt,
            ),
            ...(identityObservation && { identityObservation }),
            funding: this.during(
              agent,
              {
                before: unrepaired(previous?.funding),
                stored: unrepaired(cached?.funding),
                kept: current?.funding,
              },
              reading.funding,
            ),
            creditBalance: this.during(
              agent,
              {
                before: unrepaired(previous?.creditBalance),
                stored: unrepaired(cached?.creditBalance),
                kept: current?.creditBalance,
              },
              reading.creditBalance,
            ),
            creditAccess: this.during(
              agent,
              {
                before: unrepaired(previous?.creditAccess),
                stored: unrepaired(cached?.creditAccess),
                kept: current?.creditAccess,
              },
              reading.creditAccess,
            ),
            ordinaryUsage: this.during(
              agent,
              {
                before: unrepaired(previous?.ordinaryUsage),
                stored: unrepaired(cached?.ordinaryUsage),
                kept: current?.ordinaryUsage,
              },
              reading.ordinaryUsage,
            ),
            ...(unrepaired(cached?.modelLimits) !==
              unrepaired(previous?.modelLimits) &&
              (current?.modelLimits &&
              reading.modelLimits &&
              this.adopted.has(current.modelLimits)
                ? this.models(current, reading)
                : {
                    modelLimits: current?.modelLimits,
                    modelLimitsObservedAt: current?.modelLimitsObservedAt,
                  })),
            // the adapter echoes the reading the probe started from, which can hold an older mark
            exhausted: current?.exhausted,
          },
          false,
          reading.creditBalance,
        );
      })
      // a failed read leaves the reading to age until the next attempt
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        this.probes.delete(abort);
      });

    this.probes.set(abort, probe);

    return probe;
  }
}
