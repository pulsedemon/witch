import type { AgentRegistration } from '../../agents/registry.js';
import type {
  SharedReading,
  SharedReadings,
  SharedUsageStore,
} from '../../persistence/account-usage.js';
import { currentSlots, sameWindow } from '../../agents/types.js';
import { repairAccountClock } from '../../persistence/account-usage.js';
import { NativeStop } from '../../agents/shutdown.js';
import type {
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

/** observed within `USAGE_CURRENT_MS` and, when the window has a reset, before it. */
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
  runtime?: string,
): boolean {
  return (
    !account ||
    !currentLimits(account.limits, now) ||
    !!account.modelLimits?.some(
      (limit) => limit.percent === null || !current(limit, now),
    ) ||
    !account.funding ||
    !current(account.funding, now) ||
    (account.funding.kind === 'credits' && !account.creditAccess) ||
    (account.creditAccess !== undefined &&
      !current(account.creditAccess, now)) ||
    (runtime === 'codex' &&
      (!account.ordinaryUsage || !current(account.ordinaryUsage, now)))
  );
}

/**
 * post-refusal permission or verified credit recovery clears a usage refusal. runtimes that allow window-based
 * recovery can also recover at the refused limit's reset or when a later reading shows room.
 */
function recovered(
  { limits, modelLimits, funding, creditAccess, ordinaryUsage }: AccountReading,
  { at, limit, balance, windowRecovery }: Exhaustion,
  now: number,
): boolean {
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

  const scoped = scope
    ? (modelLimits ?? []).filter(({ model }) => names(model, scope))
    : limits;

  const applicable = scope ? [...limits, ...scoped] : limits;

  if (
    windowRecovery !== false &&
    scoped.some(
      (reading) => !limit?.window || reading.window === limit.window,
    ) &&
    applicable.every((window) => window.observedAt > at) &&
    headroom(applicable, 100, now)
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
        funding.balance !== null &&
        Number(funding.balance) > Number(balance)))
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

export function fundingText(funding: Funding): string {
  if (funding.kind === 'unavailable') return 'credits unavailable';

  if (funding.kind === 'extra-usage')
    return `extra ${funding.enabled ? 'on' : 'off'}: ${money(funding.used, funding.currency, funding.decimalPlaces)} spent / ${funding.limit === null ? 'unlimited' : money(funding.limit, funding.currency, funding.decimalPlaces)} cap`;

  if (funding.unlimited) return 'unlimited credits';

  if (funding.balance !== null) return `${funding.balance} credits`;

  return funding.available
    ? 'credits available; balance unavailable'
    : 'no credits';
}

/**
 * window and funding ages remain separate so a new window cannot renew an old balance.
 * `reading` defaults to every window, model-only ones included; a claim of room passes one model's own.
 */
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

    return `${text}, not current (${age} minutes old)`;
  };

  if (windows) parts.push(describe(windows, reading));

  if (allowed !== null)
    parts.push(`included usage ${allowed ? 'allowed' : 'not allowed'}`);

  if (account.funding)
    parts.push(describe(fundingText(account.funding), [account.funding]));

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
    : `${name} is ${emphasis}out of usage`;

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

/** a mark's balance after `reading`: the lowest credit balance observed since the refusal. */
function settle(mark: Exhaustion, { funding }: AccountReading): Exhaustion {
  if (
    funding?.kind !== 'credits' ||
    funding.balance === null ||
    evidenceAt(funding) <= mark.at ||
    (mark.balance !== null && Number(funding.balance) >= Number(mark.balance))
  )
    return mark;

  return { ...mark, balance: funding.balance };
}

/** a reading's observed entries, by reference. */
function entries(reading: SharedReading | undefined): object[] {
  return [
    ...(reading?.limits ?? []),
    reading?.modelLimits,
    reading?.funding,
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
  private readonly probes = new Map<AbortController, Promise<void>>();
  private closed = false;
  private session?: AgentSession;
  private sharing?: UsageSharing;
  /** entries taken from the shared file, which an older local report or a concurrent probe can't replace. */
  private readonly adopted = new WeakSet<object>();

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

  /** omitted fields retain their observation; an empty Codex window list also retains known windows. */
  report(agent: string, account: AccountReading | undefined): void {
    if (!account) return;

    const cached = this.accounts[agent];
    const stored = cached && repairAccountClock(cached, Date.now());

    if (
      stored?.identity &&
      account.identity &&
      account.identity !== stored.identity &&
      account.identityObservation &&
      identityAt(account) < identityAt(stored)
    )
      return;

    const previous =
      account.identity && account.identity !== stored?.identity
        ? undefined
        : stored;

    const guarded = account.limits.map((limit) =>
      this.fresher(
        previous?.limits.find((prior) => sameWindow(prior, limit)),
        limit,
        agent === 'codex',
      ),
    );

    const limits = guarded.every(
      (limit, index) => limit === account.limits[index],
    )
      ? account.limits
      : guarded;

    // a session's first report knows only its own windows, so one it leaves out keeps the earlier reading
    const kept =
      limits.length ||
      agent === 'claude' ||
      agent === 'codex' ||
      account.limitsClearedAt !== undefined
        ? (previous?.limits ?? []).filter(
            (entry) => !limits.some((limit) => sameWindow(limit, entry)),
          )
        : [];

    const reading = currentSlots(kept.length ? [...limits, ...kept] : limits);

    this.store(agent, {
      ...previous,
      ...account,
      ...mergeLimitClear(
        reading,
        previous?.limitsClearedAt,
        account.limitsClearedAt,
      ),
      ...this.modelWindows(previous, account),
      ...(account.funding && {
        funding: laterEvidence(previous?.funding, account.funding),
      }),
      ...(account.creditAccess && {
        creditAccess: laterEvidence(
          previous?.creditAccess,
          account.creditAccess,
        ),
      }),
      ...(account.ordinaryUsage && {
        ordinaryUsage: laterEvidence(
          previous?.ordinaryUsage,
          account.ordinaryUsage,
        ),
      }),
      ...(account.identityObservation && {
        identityObservation: laterEvidence(
          previous?.identityObservation,
          account.identityObservation,
        ),
      }),
      // a refusal recorded before the account identified itself still belongs to it
      exhausted: stored?.identity ? previous?.exhausted : stored?.exhausted,
    });
  }

  private modelWindows(
    stored: AccountReading | undefined,
    incoming: AccountReading,
  ): Pick<AccountReading, 'modelLimits' | 'modelLimitsObservedAt'> {
    const retain =
      stored?.modelLimits &&
      (!incoming.modelLimits ||
        ((this.adopted.has(stored.modelLimits) ||
          stored.modelLimitsObservedAt !== undefined ||
          incoming.modelLimitsObservedAt !== undefined) &&
          !newerModelList(incoming, stored)));

    const membership = retain ? stored : incoming;

    if (!membership?.modelLimits) return {};

    const other = retain ? incoming : stored;

    const modelLimits = mergeModelLimits(
      membership.modelLimits,
      other?.modelLimits,
    );

    if (this.adopted.has(membership.modelLimits)) this.adopted.add(modelLimits);

    return {
      modelLimits,
      modelLimitsObservedAt: membership.modelLimitsObservedAt,
    };
  }

  /** keep newer shared evidence. Codex also orders local reports because its account reads can overlap. */
  private fresher<T extends { observedAt: number }>(
    stored: T | undefined,
    incoming: T,
    orderLocal = false,
  ): T {
    return stored &&
      (orderLocal || this.adopted.has(stored)) &&
      evidenceAt(stored) > evidenceAt(incoming)
      ? stored
      : incoming;
  }

  /** whether `entry`, a change made during a probe, came from the shared file and is older than the probe's `incoming`. */
  private yields(
    entry: { observedAt: number } | undefined,
    incoming: { observedAt: number } | undefined,
  ): boolean {
    return (
      !!entry &&
      !!incoming &&
      this.adopted.has(entry) &&
      evidenceAt(incoming) > evidenceAt(entry)
    );
  }

  private adopt(readings: SharedReadings): void {
    for (const [agent, reading] of Object.entries(readings)) {
      const stored = this.accounts[agent];

      const merged = mergeShared(
        stored && repairAccountClock(stored, Date.now()),
        reading,
      );

      if (merged === stored) continue;

      const own = new Set<object>(entries(stored));

      for (const entry of entries(merged))
        if (!own.has(entry)) this.adopted.add(entry);

      this.store(
        agent,
        {
          ...merged,
          exhausted:
            stored?.identity && stored.identity !== merged.identity
              ? undefined
              : stored?.exhausted,
        },
        true,
      );
    }
  }

  /** records a usage refusal for this window and model scope. */
  exhausted(agent: string, cwd: string, limit?: ExhaustedLimit): void {
    const at = Date.now();
    const reading = this.accounts[agent] ?? { limits: [] };

    const marks =
      reading.exhausted?.filter(
        ({ limit: prior }) =>
          prior?.window !== limit?.window ||
          words(prior?.model ?? '') !== words(limit?.model ?? ''),
      ) ?? [];

    this.store(agent, {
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
    });

    // a top-up before the next throttled read would otherwise become the floor
    void this.refresh(agent, cwd, {
      force: true,
      after: this.accounts[agent]?.exhausted?.[0]?.at,
    });
  }

  /** `shared` marks a reading taken from the shared file, which isn't sent back to it. */
  private store(agent: string, reading: AccountReading, shared = false): void {
    const previous = this.accounts[agent];
    const { exhausted, ...rest } = reading;
    const now = Date.now();

    const marks = exhausted
      ?.map((mark) => settle(mark, rest))
      .filter((mark) => !recovered(rest, mark, now));

    const next: AccountReading = marks?.length
      ? {
          ...rest,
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
      previous.modelLimits === next.modelLimits &&
      previous.limitsClearedAt === next.limitsClearedAt &&
      previous.modelLimitsObservedAt === next.modelLimitsObservedAt &&
      previous.funding === next.funding &&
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

    if (running) return this.afterRead(agent, cwd, after, running);

    const now = Date.now();
    const account = this.accounts[agent];

    const windows = [
      ...(account?.limits ?? []),
      ...(account?.modelLimits ?? []),
    ];

    const evidence = [
      account?.funding,
      account?.creditAccess,
      account?.ordinaryUsage,
    ];

    if (
      this.closed ||
      (!due(account, now, agent) &&
        windows.every(({ observedAt }) => observedAt > after) &&
        evidence.every((item) => !item || evidenceAt(item) > after)) ||
      (!force &&
        now - (this.attempts.get(agent) ?? -Infinity) <= USAGE_CURRENT_MS)
    )
      return Promise.resolve();

    const read = this.readAccount(agent, cwd);

    return read ? this.afterRead(agent, cwd, after, read) : Promise.resolve();
  }

  /** a joined Codex read can answer after the refusal with a decision made before it. */
  private afterRead(
    agent: string,
    cwd: string,
    after: number,
    read: Promise<void>,
  ): Promise<void> {
    if (agent !== 'codex' || after === -Infinity) return read;

    const attempt = this.attempts.get(agent) ?? -Infinity;

    return read.then(() => {
      const account = this.accounts[agent];
      const permission = account?.ordinaryUsage;

      if (
        !this.closed &&
        account?.exhausted?.some(({ at }) => at >= after) &&
        (attempt <= after || (permission && evidenceAt(permission) <= after))
      )
        return this.reads.get(agent) ?? this.readAccount(agent, cwd);
    });
  }

  private readAccount(agent: string, cwd: string): Promise<void> | undefined {
    const live =
      this.session?.info.agent === agent && !this.session.closed
        ? this.session
        : undefined;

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
        const current = cached && repairAccountClock(cached, Date.now());
        const changedAccount = current?.identity !== previous?.identity;

        if (
          changedAccount &&
          (!reading.identity ||
            (reading.identity === previous?.identity &&
              reading.identityObservation === previous?.identityObservation))
        )
          return;

        if (
          current === previous ||
          changedAccount ||
          (reading.identity && reading.identity !== current?.identity)
        ) {
          this.report(agent, reading);

          return;
        }

        const changed = (limit: Limit) =>
          current?.limits.find((entry) => sameWindow(entry, limit)) !==
          previous?.limits.find((entry) => sameWindow(entry, limit));

        const limits = reading.limits.length
          ? reading.limits.flatMap((limit) => {
              const newer = current?.limits.find((entry) =>
                sameWindow(entry, limit),
              );

              if (agent === 'codex' && newer)
                return [laterEvidence(newer, limit)!];

              if (!changed(limit)) return [limit];

              return newer ? [this.yields(newer, limit) ? limit : newer] : [];
            })
          : (current?.limits ?? []).filter(
              (limit) =>
                agent === 'codex' ||
                agent === 'claude' ||
                reading.limitsClearedAt !== undefined ||
                changed(limit),
            );

        this.store(agent, {
          ...current,
          ...reading,
          ...mergeLimitClear(
            currentSlots(
              reading.limits.length
                ? [
                    ...limits,
                    ...(current?.limits ?? []).filter(
                      (entry) =>
                        !reading.limits.some((limit) =>
                          sameWindow(limit, entry),
                        ),
                    ),
                  ]
                : limits,
            ),
            current?.limitsClearedAt,
            reading.limitsClearedAt,
          ),
          funding: laterEvidence(current?.funding, reading.funding),
          creditAccess: laterEvidence(
            current?.creditAccess,
            reading.creditAccess,
          ),
          identityObservation: laterEvidence(
            current?.identityObservation,
            reading.identityObservation,
          ),
          ordinaryUsage: laterEvidence(
            current?.ordinaryUsage,
            reading.ordinaryUsage,
          ),
          ...(current?.modelLimits !== previous?.modelLimits &&
          current?.modelLimitsObservedAt === undefined &&
          reading.modelLimitsObservedAt === undefined &&
          (!current?.modelLimits || !this.adopted.has(current.modelLimits))
            ? { modelLimits: current?.modelLimits }
            : this.modelWindows(current, reading)),
          // the adapter echoes the reading the probe started from, which can hold an older mark
          exhausted: current?.exhausted,
        });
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
