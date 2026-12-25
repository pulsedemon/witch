import { z } from 'zod';
import type { MemoryPressure } from '../../agents/local/host.js';
import type { AccountReading, Limit } from '../../agents/types.js';
import { modelName, row, type ModelChoice } from './models.js';
import { capacity } from './capacity.js';
import { demandText, type Demand } from './demand.js';
import {
  allowlistCatalog,
  cost,
  familiarOnlyIds,
  restriction,
} from './familiar-only.js';
import {
  activeRefusals,
  current,
  currentLimits,
  fundingObservation,
  fundingText,
  includedPermission,
  limitsFor,
  refused,
  untilReset,
} from './usage.js';

export const work = z.enum([
  'review',
  'planning',
  'implementation',
  'investigation',
]);

export type Work = z.infer<typeof work>;

export const tier = z.enum(['strong', 'standard', 'cheap']);

export type Tier = z.infer<typeof tier>;

/** `auto` balances single-runtime work; `same` and `other` use a review's producer when supplied, or the caller otherwise. `both` starts with each installed conversation runtime; `<runtime>[:<model-or-family>]` selects a placement. */
const target = z.string().regex(/^[a-z][\w-]*(:.+)?$/);

const reviewEfforts: Readonly<Record<string, string>> = {
  claude: 'high',
  codex: 'high',
  opencode: 'high',
};

/** defaults for older policies. local has a dynamic default determined from the served models. */
const familiarOnlyFamilies: Readonly<Record<string, string>> = {
  opencode: 'glm',
};

export const policySchema = z.object({
  /** reserve included allowance for active coordinators at this usage percent; `null` disables automatic movement. */
  shiftAt: z.number().int().min(1).max(100).nullable(),
  /** each runtime's family for work that names no model or tier. */
  families: z
    .record(z.string(), z.string())
    .transform((stored) => ({ ...familiarOnlyFamilies, ...stored })),
  work: z.partialRecord(work, target),
  /** each runtime's reasoning effort for review familiars, in place of its native config; a stored policy keeps the defaults it doesn't override. */
  efforts: z
    .record(z.string(), z.string())
    .default({})
    .transform((stored) => ({ ...reviewEfforts, ...stored })),
});

export type Policy = z.infer<typeof policySchema>;

export const reserveAt = 90;

export const defaultPolicy: Policy = {
  shiftAt: reserveAt,
  families: { claude: 'opus', codex: 'sol', ...familiarOnlyFamilies },
  work: {},
  efforts: { ...reviewEfforts },
};

interface Choice {
  runtime: string;
  model: string;
}

export type Routed = Choice & {
  reason: string;
  /** the runtime passed over when capacity moves the work. */
  from?: string;
  /** the reasoning effort for this placement, when supported. */
  effort?: string;
};

export type Route =
  | {
      routes: Routed[];
      /** shifted placements that landed on a runtime already routed the same model, so they run once. */
      folded?: Routed[];
      /** runtimes a review leaves out: one that ran out of usage with nowhere for its share to go, and a familiar-only runtime whose state kept it from a seat it would have taken. */
      dropped?: { runtime: string; reason: string }[];
      /** runtimes the request asked to sit out, whose routes were removed. */
      sittingOut?: { runtime: string; reason: string }[];
    }
  | { refused: string };

/** defaults request independent review coverage and balance other work by budget and demand. */
export function ruleFor(policy: Policy, kind: Work): string {
  return policy.work[kind] ?? (kind === 'review' ? 'both' : 'auto');
}

/** the usage at which an unruled review hands the fullest conversational runtime's seat to a familiar-only runtime. */
export const reviewSeatAt = 50;
export const reviewCreditFloor = 1;

/** families of comparable capability, per each catalog's own descriptions; a pinned rule's shift lands on a runtime's first listed family, and `--tier` tries a row in order, the policy family first when the row lists it, then the weaker rows on a runtime the tier leaves out. */
export const tiers: Readonly<
  Record<Tier, Readonly<Record<string, readonly string[]>>>
> = {
  strong: { claude: ['opus', 'fable'], codex: ['astra'] },
  standard: {
    claude: ['sonnet'],
    codex: ['sol', 'terra'],
    opencode: ['glmfull', 'kimi'],
  },
  cheap: { claude: ['haiku'], codex: ['luna'], opencode: ['glm', 'deepseek'] },
};

/** the family on `to` comparable to a model or family on `from`, matched by a name segment such as `astra` in `gpt-6-astra`. */
export function comparable(
  from: string,
  name: string,
  to: string,
): string | undefined {
  return comparableFamilies(from, name, to)[0];
}

export function comparableFamilies(
  from: string,
  name: string,
  to: string,
): readonly string[] {
  const segments = name.split('-');

  return (
    Object.values(tiers).find((row) =>
      row[from]?.some((family) => segments.includes(family)),
    )?.[to] ?? []
  );
}

export interface Catalog {
  models: readonly ModelChoice[];
  /** each runtime's family aliases and the concrete model each names; a runtime with aliases resolves every unversioned name through them. */
  latest: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** runtimes that run read-only familiars on their listed models. */
  familiarOnly?: readonly string[];
  localPressure?: MemoryPressure;
  /** per-model refusals recorded before launch. only the automatic cheap lookup reads them, and only Qwen3 Coder Next's entry; named models, rules that select a runtime and capacity fallback defer to the launch. */
  localRefused?: Readonly<Record<string, string>>;
  /** installed runtimes routing can't offer, each with why and what would change it. */
  unavailable?: Readonly<Record<string, string>>;
}

/** ordinary shifts and tier preferences run before local fallback. */
export function hostedFamiliars(catalog: Catalog): readonly string[] {
  return (catalog.familiarOnly ?? []).filter((id) => id !== 'local');
}

const underPressure = (catalog: Catalog) =>
  catalog.localPressure === 'warning' || catalog.localPressure === 'critical';

/** Keep rule validation and actual routing consistent when discovery has no suitable default. */
export function missingFamily(
  runtime: string,
  kind: Work,
  tier?: Tier,
): string {
  if (runtime !== 'local') return `no family is set for ${runtime}`;

  // a routine investigation is the one bare local rule the 4B model can take
  return kind === 'investigation' && tier !== 'strong'
    ? `no suitable local model is available for ${kind}. Name a model or serve Qwen3.5 4B, Qwen4 35B or Laguna`
    : `no suitable local model is available for ${kind}. Name a model or serve Qwen4 35B or Laguna`;
}

/** Unpinned local investigations can use a smaller model. Do not infer a saved preference or downgrade a review. */
export function policyFamily(
  runtime: string,
  policy: Policy,
  catalog: Catalog,
  kind?: Work,
  tier?: Tier,
): string | undefined {
  const configured = policy.families[runtime];

  if (configured !== undefined || runtime !== 'local') return configured;

  const available = catalog.latest.local;

  if (
    kind === 'investigation' &&
    available?.['qwen-small'] &&
    (tier !== 'strong' || underPressure(catalog))
  )
    return 'qwen-small';

  return ['qwen', 'laguna'].find((name) => available?.[name]);
}

/**
 * the model an automatic cheap investigation runs on locally. Qwen3 Coder Next answered such lookups as accurately as
 * the hosted cheap models, so they run here first. a saved local family, memory pressure other than normal, local out
 * of usage, or a refusal for Coder in `catalog.localRefused` leaves them where they were. the launch can still fail.
 */
export function localLookupModel(
  policy: Policy,
  catalog: Catalog,
  accounts: Readonly<Record<string, AccountReading>>,
  now: number,
): string | undefined {
  const coder = catalog.latest.local?.coder;

  return coder !== undefined &&
    catalog.familiarOnly?.includes('local') &&
    policy.families.local === undefined &&
    catalog.localPressure === 'normal' &&
    catalog.localRefused?.[coder] === undefined &&
    !outOfUsage('local', accounts.local, undefined, now)
    ? coder
    : undefined;
}

/** the model capacity fallback can give local for this work, or why it can't, with rule set when a saved work rule is why. */
export function localCapacityModel(
  policy: Policy,
  catalog: Catalog,
  kind: Work,
  tier: Tier | undefined,
  accounts: Readonly<Record<string, AccountReading>>,
  now: number,
): { model: string } | { refused: string; rule?: true } {
  if (policy.work[kind] !== undefined)
    return { refused: 'saved rules place that work', rule: true };

  if (catalog.localPressure === 'critical')
    return { refused: 'macOS reports critical memory pressure' };

  const out = outOfUsage('local', accounts.local, undefined, now);

  if (out) return { refused: out };

  const preferred = policyFamily('local', policy, catalog, kind, tier);

  // under warning pressure fallback needs the 4B model, which only investigations select without a saved family
  if (!preferred)
    return {
      refused: underPressure(catalog)
        ? kind === 'investigation'
          ? 'no downloaded model can take it without a name. Serve Qwen3.5 4B, since larger models take fallback only once macOS memory pressure drops'
          : `macOS reports memory pressure, and larger models take fallback for ${kind} only once it drops`
        : kind === 'investigation' && tier !== 'strong'
          ? 'no downloaded model can take it without a name. Serve Qwen3.5 4B for routine investigations, or Qwen4 35B or Laguna for all read-only work'
          : `no downloaded model can take ${tier === 'strong' ? 'strong ' : ''}${kind} without a name. Serve Qwen4 35B or Laguna`,
    };

  const resolved = family('local', preferred, catalog);

  if ('refused' in resolved) return resolved;

  return underPressure(catalog) &&
    resolved.model !== catalog.latest.local?.['qwen-small']
    ? {
        refused: `macOS reports memory pressure and ${preferred} is larger than Qwen3.5 4B`,
      }
    : resolved;
}

/** a name with a version names one model, as does an unversioned id listed by a runtime without aliases; any other name is a family, which resolves to its newest model. */
function exact(runtime: string, name: string, catalog: Catalog): boolean {
  return (
    /\d/.test(name) ||
    (!catalog.latest[runtime] &&
      catalog.models.some(({ agent, id }) => agent === runtime && id === name))
  );
}

function version(text: string): number[] {
  return text.split('.').map(Number);
}

function newer(a: string, b: string): boolean {
  const [left, right] = [version(a), version(b)];

  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);

    if (difference) return difference > 0;
  }

  return false;
}

/** a family's newest model: a runtime that reports `latest` aliases resolves only through them, any other its highest-versioned `<prefix>-<version>-<family>` id. */
function newest(
  runtime: string,
  family: string,
  catalog: Catalog,
): string | undefined {
  const aliases = catalog.latest[runtime];

  if (aliases)
    return Object.hasOwn(aliases, family) ? aliases[family] : undefined;

  let best: { id: string; version: string } | undefined;

  for (const { agent, id } of catalog.models) {
    if (agent !== runtime) continue;

    const match = /^[a-z]+-(\d+(?:\.\d+)*)-(.+)$/.exec(id);

    if (match?.[2] !== family) continue;

    if (!best || newer(match[1]!, best.version))
      best = { id, version: match[1]! };
  }

  return best?.id;
}

/** an exact model passes through as named; a family resolves to its newest model, or the reason it can't. */
export function resolve(
  runtime: string,
  name: string,
  catalog: Catalog,
): { model: string } | { refused: string } {
  if (name === 'default')
    return { refused: `name a ${runtime} family or model, not default` };

  // Distinguish an unknown model from a known model absent from this LM Studio snapshot.
  const local = runtime === 'local' && catalog.familiarOnly?.includes(runtime);
  const source = local ? allowlistCatalog(runtime) : catalog;
  const isModel = exact(runtime, name, source);
  const model = isModel ? name : newest(runtime, name, source);

  if (!model) return { refused: `${runtime} lists no ${name} model to run` };

  if (isModel && catalog.familiarOnly?.includes(runtime)) {
    const listed = source.models
      .filter(({ agent }) => agent === runtime)
      .map(({ id }) => id);

    if (!listed.includes(model))
      return {
        refused: `${runtime} runs only ${new Intl.ListFormat('en-GB').format(listed)}, ${restriction(runtime)}`,
      };
  }

  if (local) {
    const served = catalog.models
      .filter(({ agent }) => agent === runtime)
      .map(({ id }) => id);

    if (!served.includes(model))
      return {
        refused: `LM Studio is not serving ${model}. It serves ${new Intl.ListFormat('en-GB').format(served)}`,
      };
  }

  return { model };
}

/** for a policy family, which must stay a family so it keeps resolving to the newest model. */
export function family(
  runtime: string,
  name: string,
  catalog: Catalog,
): { model: string } | { refused: string } {
  return exact(runtime, name, catalog)
    ? { refused: `${name} names a model, not a family` }
    : resolve(runtime, name, catalog);
}

export function standing(
  runtime: string,
  account: AccountReading,
  now: number,
  limits: readonly Limit[],
): string {
  const parts = limits.map(({ window, percent, resetsAt }) => {
    const left = untilReset(resetsAt, now);

    return `${window} ${percent === null ? 'unknown' : Math.round(percent) + '%'}${left && `, resets in ${left}`}`;
  });

  const { funding, creditBalance, ordinaryUsage } = account;

  if (ordinaryUsage?.allowed != null && current(ordinaryUsage, now))
    parts.push(
      `included usage ${ordinaryUsage.allowed ? 'allowed' : 'not allowed'}`,
    );

  if (funding) {
    const text = fundingText(funding, creditBalance, 2);
    const observation = fundingObservation(funding, creditBalance);
    parts.push(current(observation, now) ? text : `${text}, not current`);
  }

  return parts.length
    ? `${runtime} (${parts.join(', ')})`
    : `${runtime} has no usage reading`;
}

/** `''` unless a confirmed refusal still blocks `model`. */
function outOfUsage(
  runtime: string,
  account: AccountReading | undefined,
  model: string | undefined,
  now: number,
): string {
  const marks = activeRefusals(account, model, now);

  if (!marks.length) return '';

  const resets = marks.flatMap(({ limit }) => limit?.resetsAt ?? []);

  const left =
    resets.length === marks.length ? untilReset(Math.max(...resets), now) : '';

  return `${runtime} ran out of usage${left && `, resets in ${left}`}`;
}

function reading(
  runtime: string,
  account: AccountReading | undefined,
  model: string,
  now: number,
  limits: readonly Limit[],
): string {
  const stale = limits.filter((limit) => !current(limit, now));

  const state = !account
    ? `${runtime} has no usage reading`
    : stale.length
      ? `${runtime}'s ${stale.map(({ window }) => window).join(' and ')} reading is not current`
      : standing(runtime, account, now, limits);

  return [state, outOfUsage(runtime, account, model, now)]
    .filter(Boolean)
    .join('; ');
}

/** the ranked levels, weakest first; a level outside them, as opencode's `none`, only ever matches exactly. */
const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function automaticEffort(
  catalog: Catalog,
  runtime: string,
  model: string,
  tier: Tier,
  pinned?: string,
) {
  const listed = row(runtime, model.replace(/\[1m\]$/, ''), catalog)?.efforts;

  if (!listed?.length) return;

  if (pinned && listed.includes(pinned)) return pinned;

  const wanted = { strong: 'high', standard: 'medium', cheap: 'low' }[tier];

  return levels
    .slice(0, levels.indexOf(wanted) + 1)
    .findLast((level) => listed.includes(level));
}

/** a model without a catalog row keeps `wanted`, since an unlisted model or a failed catalog read leaves nothing to check it against. */
function reviewEffort(
  runtime: string,
  model: string,
  wanted: string,
  catalog: Catalog,
): { effort: string; note?: string } | { refused: string } {
  const listed = row(runtime, model, catalog)?.efforts;

  if (!listed || listed.includes(wanted)) return { effort: wanted };

  const name = modelName(catalog, runtime, model);

  if (!listed.length)
    return {
      refused: `${name} takes no effort setting; route the review to another model with /delegation family ${runtime} <family> or /delegation review <runtime>`,
    };

  const rank = levels.indexOf(wanted);

  const lower =
    rank < 0
      ? undefined
      : levels.slice(0, rank).findLast((level) => listed.includes(level));

  return lower
    ? {
        effort: lower,
        note: `${name} lists no ${wanted} effort; using ${lower}`,
      }
    : {
        refused: `${name} lists no ${wanted} effort or a lower one; change it with /delegation effort ${runtime} <effort>`,
      };
}

export function readOnlyRefusal(runtime: string): string {
  return `${runtime} runs only read-only familiars, so it can't take implementation`;
}

/** why routing can't offer a runtime it doesn't list as installed. */
export function missing(runtime: string, catalog: Catalog): string {
  return catalog.unavailable?.[runtime] ?? `${runtime} is not installed`;
}

/** a review's routes each carry the policy effort of the runtime they landed on, after any capacity shift, lowered to one the routed model lists. Runtimes in `sitOut` lose their routes unless that would leave none. */
export function route(input: Parameters<typeof placement>[0]): Route {
  const decided = placement(input);

  if ('refused' in decided) return decided;

  if (input.work !== 'review') {
    const tier =
      input.tier ??
      (input.work === 'planning'
        ? 'strong'
        : input.work === 'implementation'
          ? 'standard'
          : undefined);

    if (tier)
      for (const placed of decided.routes) {
        const effort = automaticEffort(
          input.catalog,
          placed.runtime,
          placed.model,
          tier,
        );

        if (effort) placed.effort = effort;
      }

    return decided;
  }

  const routes: Routed[] = [];

  for (const routed of decided.routes) {
    const wanted = input.policy.efforts[routed.runtime];

    if (!wanted) {
      routes.push(routed);

      continue;
    }

    const chosen = reviewEffort(
      routed.runtime,
      routed.model,
      wanted,
      input.catalog,
    );

    if ('refused' in chosen) return chosen;

    routes.push({
      ...routed,
      effort: chosen.effort,
      ...(chosen.note && { reason: `${routed.reason}; ${chosen.note}` }),
    });
  }

  const remaining = routes.filter(
    ({ runtime }) => !input.sitOut?.includes(runtime),
  );

  if (!remaining.length || remaining.length === routes.length)
    return { ...decided, routes };

  const sittingOut = [
    ...new Set(
      routes
        .filter(({ runtime }) => input.sitOut!.includes(runtime))
        .map(({ runtime }) => runtime),
    ),
  ].map((runtime) => ({
    runtime,
    reason: 'the request asked it to sit out this round',
  }));

  const { folded, ...rest } = decided;

  const kept = folded?.filter(
    ({ runtime }) => !input.sitOut!.includes(runtime),
  );

  return {
    ...rest,
    routes: remaining,
    ...(kept?.length ? { folded: kept } : {}),
    sittingOut,
  };
}

/** only a file review can retry a refused seat. unlike public sit-outs, these exclusions are mandatory. */
export interface ReviewRetry {
  seat: string;
  used: readonly string[];
}

function placement({
  work,
  caller,
  of,
  named,
  tier,
  policy,
  installed: available,
  catalog,
  accounts,
  demand,
  now,
  retry,
  sitOut = [],
}: {
  /** runtimes whose routes `route` removes afterwards; a review that sits one out hands over no seat. */
  sitOut?: readonly string[];
  retry?: ReviewRetry;
  work: Work;
  /** the runtime asking. */
  caller: string;
  /** the runtime and model that produced the work under review. */
  of?: Choice;
  /** a model the user or the agent named, which runs as named, or a family, at its newest. */
  named?: Choice;
  /** the capability tier for work that names no model; a pinned rule keeps its model. */
  tier?: Tier;
  policy: Policy;
  installed: readonly string[];
  catalog: Catalog;
  accounts: Readonly<Record<string, AccountReading>>;
  demand?: Demand;
  now: number;
}): Route {
  const installed = retry
    ? available.filter((id) => !retry.used.includes(id))
    : available;

  const evidence = (runtime: string, model: string) => {
    const limits = limitsFor(accounts[runtime], model);
    const state = reading(runtime, accounts[runtime], model, now, limits);

    return currentLimits(limits, now) &&
      !accounts[runtime]!.funding &&
      !refused(accounts[runtime], model, now)
      ? ''
      : `; ${state}`;
  };

  const familiarOnly = catalog.familiarOnly ?? [];

  /** an active account-wide refusal blocks every model on a familiar-only runtime, and so does a current reading that its balance is gone or its key can't spend. */
  const spent = (id: string) => {
    if (!familiarOnly.includes(id)) return '';

    const { funding, creditAccess } = accounts[id] ?? {};

    const unfunded =
      (funding?.kind === 'credits' &&
        !funding.available &&
        current(funding, now)) ||
      (creditAccess?.state === 'unavailable' && current(creditAccess, now));

    const out = outOfUsage(id, accounts[id], undefined, now);

    if (out) return out;

    if (unfunded) return `${id} has no usable credits`;

    const balance = accounts[id]?.creditBalance;

    if (
      id === 'opencode' &&
      !named &&
      work === 'review' &&
      policy.work.review?.split(':')[0] !== id &&
      balance &&
      current(balance, now) &&
      Number(balance.amount) < reviewCreditFloor
    )
      return `opencode has less than $${reviewCreditFloor} for an automatic review`;

    return '';
  };

  if (named) {
    if (!installed.includes(named.runtime))
      return { refused: missing(named.runtime, catalog) };

    if (work === 'implementation' && familiarOnly.includes(named.runtime))
      return { refused: readOnlyRefusal(named.runtime) };

    const resolved = resolve(named.runtime, named.model, catalog);

    if ('refused' in resolved) return resolved;

    const out = spent(named.runtime);

    return {
      routes: [
        {
          runtime: named.runtime,
          model: resolved.model,
          reason: `named explicitly${familiarOnly.includes(named.runtime) ? out && `; ${out}` : evidence(named.runtime, resolved.model)}`,
        },
      ],
    };
  }

  // automatic placement, `other` and `both` choose among the runtimes that drive conversations; a capacity shift can also move read-only work onto a familiar-only runtime
  const conversational = installed.filter((id) => !familiarOnly.includes(id));
  const base = work === 'review' && of ? of.runtime : caller;
  const subject = `${work}${work === 'review' && of ? ` of ${of.runtime} work` : ''}`;
  // read-only automatic work at the cheap tier goes to a familiar-only runtime that has a cheap family, unless it ran out
  const unprompted = hostedFamiliars(catalog);

  const cheapest =
    tier === 'cheap' && work !== 'implementation'
      ? unprompted.find(
          (id) => installed.includes(id) && tiers.cheap[id]?.length,
        )
      : undefined;

  const unavailable = Object.entries(catalog.unavailable ?? {}).filter(
    ([id]) => id !== 'local',
  );

  // a runtime the cheap tier would have preferred, left out of the catalog, says why
  const cheapLeftOut =
    tier === 'cheap' && work !== 'implementation'
      ? unavailable.find(([id]) => tiers.cheap[id]?.length)?.[1]
      : undefined;

  const cheapOut = cheapest ? spent(cheapest) : (cheapLeftOut ?? '');

  const lookup =
    work === 'investigation' &&
    tier === 'cheap' &&
    installed.includes('local') &&
    localLookupModel(policy, catalog, accounts, now) !== undefined;

  /** the model each runtime places its own share on, which a share keeps naming after capacity moves or drops it. */
  const ownModels = new Map<string, string>();

  const place = (
    rule: string,
    why: string,
    mixed = false,
  ): Routed | { refused: string; out?: true } => {
    const [kind, pinned] = rule.split(/:(.*)/s) as [string, string?];

    if (kind === 'auto' && work === 'review')
      return {
        refused:
          'auto is for planning, implementation and investigation; use /delegation review clear for default review coverage, or both to skip its seat handover',
      };

    if (
      kind === 'same' &&
      (familiarOnly.includes(base) || familiarOnlyIds.includes(base))
    )
      return {
        refused:
          'same requires a conversational runtime. Choose other, both, or an explicit runtime.',
      };

    const cheap = kind === 'auto' && !cheapOut ? cheapest : undefined;
    const local = lookup && kind === 'auto';

    const runtime = local
      ? 'local'
      : (cheap ??
        (kind === 'same' || kind === 'auto'
          ? base
          : kind === 'other'
            ? conversational.find((id) => id !== base)
            : kind));

    if (!runtime || !installed.includes(runtime))
      return {
        refused:
          kind === 'other'
            ? `no runtime besides ${base} is installed`
            : missing(runtime ?? kind, catalog),
      };

    /** the model for `id`, with a note on how the tier applied, which only that runtime's reason carries. */
    const choose = (
      id: string,
    ): { model: string; note?: string } | { refused: string } => {
      const out = spent(id);

      if (out) return { refused: out };

      if (pinned) {
        const match = id === runtime ? pinned : comparable(runtime, pinned, id);

        if (!match)
          return { refused: `${id} has no model comparable to ${pinned}` };

        const resolved = resolve(id, match, catalog);

        return tier && 'model' in resolved
          ? {
              ...resolved,
              note: `the policy pins ${pinned}; the ${tier} tier ${work === 'review' ? 'does not apply' : 'does not choose the model'}`,
            }
          : resolved;
      }

      const preferred =
        id === 'local' && local
          ? 'coder'
          : policyFamily(id, policy, catalog, work, tier);

      if (id === 'local') {
        if (!preferred) return { refused: missingFamily(id, work, tier) };

        const resolved = family(id, preferred, catalog);

        if (
          'refused' in resolved ||
          policy.families.local !== undefined ||
          preferred !== 'qwen-small'
        )
          return resolved;

        return {
          ...resolved,
          note:
            tier === 'strong' && underPressure(catalog)
              ? 'using the smaller model under memory pressure'
              : 'using the smaller model for a routine investigation',
        };
      }

      let note: string | undefined;

      if (tier) {
        const row = tiers[tier][id];

        const ordered = (names: readonly string[]) =>
          preferred && names.includes(preferred)
            ? [preferred, ...names.filter((name) => name !== preferred)]
            : names;

        if (row) {
          let refusal = '';

          for (const name of ordered(row)) {
            const resolved = family(id, name, catalog);

            if ('model' in resolved) return resolved;

            refusal ||= resolved.refused;
          }

          note = `${id} has no ${tier} family it can run: ${refusal}; using its policy family`;
        } else {
          const order = Object.keys(tiers) as Tier[];

          for (const below of order.slice(order.indexOf(tier) + 1))
            for (const name of ordered(tiers[below][id] ?? [])) {
              const resolved = family(id, name, catalog);

              if ('model' in resolved)
                return {
                  ...resolved,
                  note: `${id} has no ${tier} family; using its ${below} family`,
                };
            }

          note = `${id} has no ${tier} family; using its policy family`;
        }
      }

      if (!preferred) return { refused: missingFamily(id, work, tier) };

      const resolved = family(id, preferred, catalog);

      return note && 'model' in resolved ? { ...resolved, note } : resolved;
    };

    if (work === 'implementation' && familiarOnly.includes(runtime))
      return { refused: readOnlyRefusal(runtime) };

    const chosen = choose(runtime);

    if ('refused' in chosen) {
      const out =
        mixed && outOfUsage(runtime, accounts[runtime], undefined, now);

      return out ? { refused: `${out}; ${chosen.refused}`, out: true } : chosen;
    }

    ownModels.set(runtime, chosen.model);

    // a familiar-only runtime reports at most a credit balance, with no windows, so there is no capacity to weigh or shift
    if (familiarOnly.includes(runtime))
      return {
        runtime,
        model: chosen.model,
        reason: [
          local
            ? `${work} at the cheap tier goes to ${runtime} on ${modelName(catalog, runtime, chosen.model)}`
            : cheap
              ? `${work} at the cheap tier goes to ${runtime}`
              : why,
          cost(runtime),
          chosen.note,
        ]
          .filter(Boolean)
          .join('; '),
      };

    const { shiftAt } = policy;

    const describe = (id: string, model: string) => {
      const limits = limitsFor(accounts[id], model);
      const fresh = limits.filter((limit) => current(limit, now));

      const partial =
        fresh.length && fresh.length < limits.length
          ? `${standing(id, accounts[id]!, now, fresh)}; `
          : '';

      return `${partial}${reading(id, accounts[id], model, now, limits)}; ${demandText(id, demand)}`;
    };

    const keep = (reason: string): Routed => ({
      runtime,
      model: chosen.model,
      reason: [why, describe(runtime, chosen.model), reason, chosen.note]
        .filter(Boolean)
        .join('; '),
    });

    const account = accounts[runtime];
    const access = account?.creditAccess;

    const denial =
      includedPermission(account, now) === false &&
      access?.state === 'unavailable' &&
      current(access, now)
        ? `${runtime} allows no included usage; ${runtime} has no usable credits`
        : '';

    const unable = (reason: string) => ({
      refused: `${describe(runtime, chosen.model)}; ${reason}`,
      out: true as const,
    });

    if (shiftAt === null)
      return refused(account, chosen.model, now) || denial
        ? unable(
            [denial, 'automatic movement is off'].filter(Boolean).join('; '),
          )
        : keep('automatic movement is off');

    const candidate = (
      id: string,
      { model, note }: { model: string; note?: string },
    ) => ({
      runtime: id,
      model,
      note,
      capacity: capacity(id, model, accounts[id], demand, shiftAt, now),
    });

    const own = candidate(runtime, chosen);
    const state = own.capacity;

    if (state.high && state.credits)
      return keep('its usable credits keep the work here');

    const automatic = kind === 'auto' && state.comparableLoad && state.included;

    if (!automatic && !state.reserved && !state.spent)
      return keep(
        state.high
          ? 'no active coordinator needs a reserve'
          : kind === 'auto' && !state.comparableLoad
            ? 'comparative workload is unknown; retaining the caller'
            : '',
      );

    const candidates = automatic ? [own] : [];
    const blocked: string[] = [];

    // a review the policy sent away from its producer never shifts back onto it, unless the producer reviews too
    const producer =
      !mixed && work === 'review' && of?.runtime !== runtime
        ? of?.runtime
        : undefined;

    for (const id of conversational) {
      if (id === runtime) continue;

      if (id === producer) {
        blocked.push(`${id} produced the work`);

        continue;
      }

      const shifted = choose(id);

      if ('refused' in shifted) {
        blocked.push(shifted.refused);

        continue;
      }

      const next = candidate(id, shifted);
      const { priority } = next.capacity;

      if (
        priority === undefined ||
        (priority === 2 && !automatic && !state.spent)
      ) {
        blocked.push(
          `${describe(id, shifted.model)}${priority === 2 ? '; coordinator capacity is reserved' : '; no verified destination capacity'}`,
        );

        continue;
      }

      candidates.push(next);
    }

    const unscoredPriorities = new Set(
      candidates
        .filter(({ capacity }) => capacity.score === undefined)
        .map(({ capacity }) => capacity.priority),
    );

    candidates.sort(
      (left, right) =>
        left.capacity.priority! - right.capacity.priority! ||
        (unscoredPriorities.has(left.capacity.priority)
          ? 0
          : right.capacity.score! - left.capacity.score!),
    );

    const ranked = candidates[0];
    // familiar-only models take read-only work before conversational credits or reserved allowance; at a tier with no family there they run a weaker one, so they take it only from reserved allowance or nowhere
    let cheaper: { runtime: string; model: string; note?: string } | undefined;
    let weaker: typeof cheaper;

    for (const id of work === 'implementation' ? [] : unprompted) {
      if (!installed.includes(id) || id === producer) continue;

      const shifted = choose(id);

      if ('model' in shifted) {
        if (tier && !pinned && !tiers[tier][id]) {
          weaker ??= { runtime: id, ...shifted };

          continue;
        }

        cheaper = { runtime: id, ...shifted };

        break;
      }

      // says so once: not when included room outranks it anyway, nor when the cheap tier's fallback already does
      if (
        spent(id) &&
        ranked?.capacity.priority !== 0 &&
        !(kind === 'auto' && cheapOut)
      )
        blocked.push(shifted.refused);
    }

    // says so once, as above, for a familiar-only runtime the catalog left out
    if (
      work !== 'implementation' &&
      ranked?.capacity.priority !== 0 &&
      !(kind === 'auto' && cheapOut)
    )
      blocked.push(...unavailable.map(([, reason]) => reason));

    const selected =
      ranked?.capacity.priority === 0
        ? ranked
        : (cheaper ??
          (ranked?.capacity.priority === 1 ? ranked : (weaker ?? ranked)));

    const last = state.lastReading;

    // describe() already says a refused runtime ran out, and shows a stale window only as not current
    const protection = state.out
      ? ''
      : state.spent
        ? state.allowed === false
          ? `${runtime} allows no included usage`
          : `${runtime} has a full applicable usage window`
        : state.reserved
          ? `${
              !demand || demand.unknown.includes(runtime)
                ? `${runtime} needs a capacity reserve while coordinator activity is unknown`
                : `${runtime} needs a capacity reserve for its active coordinator${(demand.coordinators[runtime] ?? 0) === 1 ? '' : 's'}`
            }${last && last.percent !== null ? ` per its last ${last.window} reading of ${Math.round(last.percent)}%` : ''}`
          : '';

    if (!selected) {
      const reasons = blocked.join(', ') || 'no other runtime is installed';

      return state.out || denial
        ? unable([denial, reasons].filter(Boolean).join('; '))
        : keep(`${protection}; ${reasons}`);
    }

    const onFamiliar = familiarOnly.includes(selected.runtime);

    const compared = automatic
      ? candidates
      : onFamiliar
        ? [own, ...candidates]
        : [own, selected];

    const explanation = [
      automatic ? `automatic ${work}` : `${subject} prefers ${runtime}`,
      ...compared.map(({ runtime: id, model }) => describe(id, model)),
      ...(protection ? [protection] : []),
      ...blocked,
      onFamiliar
        ? `no eligible runtime has verified unreserved included usage, and ${cost(selected.runtime)}`
        : ranked?.capacity.priority === 1
          ? `${selected.runtime} has usable credits for ${ranked.capacity.allowed === false ? 'the work' : 'its full window'}`
          : !unscoredPriorities.has(ranked?.capacity.priority)
            ? `${selected.runtime} has the most remaining allowance per worker among runtimes with the same coordinator protection, accounting for known reset times`
            : ranked?.capacity.allowed === true
              ? `${selected.runtime} allows included usage`
              : `${selected.runtime} has included usage left`,
      ...(pinned && selected.runtime !== runtime
        ? [
            `${modelName(catalog, selected.runtime, selected.model)} is comparable to ${pinned}`,
          ]
        : []),
      ...(selected.note ? [selected.note] : []),
    ];

    return {
      runtime: selected.runtime,
      model: selected.model,
      ...(selected.runtime === runtime ? {} : { from: runtime }),
      reason: explanation.join('; '),
    };
  };

  const rule = ruleFor(policy, work);

  const localFallback = (from: string) => {
    if (
      policy.shiftAt === null ||
      work === 'implementation' ||
      sitOut.includes('local') ||
      !installed.includes('local') ||
      !familiarOnly.includes('local') ||
      'refused' in
        localCapacityModel(policy, catalog, work, tier, accounts, now)
    )
      return;

    const local = place('local', `no hosted capacity for ${from}'s ${work}`);

    return 'refused' in local ? undefined : { ...local, from };
  };

  if (rule === 'both') {
    const placements: Routed[] = [];
    const dropped: { runtime: string; reason: string }[] = [];

    for (const runtime of conversational) {
      if (retry && retry.seat !== runtime) continue;

      const placed = place(
        runtime,
        `${subject} requests a familiar on each runtime`,
        true,
      );

      if (!('refused' in placed)) placements.push(placed);
      // a runtime that ran out leaves the review to the others
      else if (placed.out) dropped.push({ runtime, reason: placed.refused });
      else return placed;
    }

    // an explicit `both` skips the handover, and so do a policy with shifts off and a request that sits out a conversational runtime, whose seat needs no other reviewer
    if (
      policy.work[work] === undefined &&
      policy.shiftAt !== null &&
      !conversational.some((id) => sitOut.includes(id))
    ) {
      const seatOf = ({ runtime, from }: Routed) => from ?? runtime;

      /** why a runtime's seat counts toward the handover: it can't run the review on included usage, which counts as full, or the highest current window its review would run under. */
      const usage = (id: string) => {
        const full = refused(accounts[id], ownModels.get(id), now)
          ? 'ran out of usage'
          : includedPermission(accounts[id], now) === false
            ? 'allows no included usage'
            : '';

        if (full)
          return { percent: 100, why: `${id} ${full} and counts as full` };

        const top = limitsFor(accounts[id], ownModels.get(id))
          .filter((limit) => current(limit, now) && limit.percent !== null)
          .sort((left, right) => right.percent! - left.percent!)[0];

        const percent = top?.percent ?? 0;

        return {
          percent,
          why: `${id}'s ${top?.window} usage of ${Math.round(percent)}% is the highest at or over ${reviewSeatAt}%`,
        };
      };

      const full = conversational
        .map((id) => ({ id, ...usage(id) }))
        // rounded as the usage rows show it, so a reading shown at the level meets it; the ranking keeps the reading
        .filter(({ percent }) => Math.round(percent) >= reviewSeatAt)
        .sort((left, right) => right.percent - left.percent)[0];

      // another seat has to stay on a conversational runtime, or the familiar-only model would review alone
      const kept =
        full &&
        placements.some(
          (placed) =>
            seatOf(placed) !== full.id &&
            conversational.includes(placed.runtime),
        );

      if (full && kept) {
        /** the tier's first family `id` lists in `from` that resolves and can run the review effort, which a model that can't would refuse the whole review for. */
        const reviewModel = (id: string, from: Catalog) => {
          const row = tiers[tier ?? 'standard'][id] ?? [];
          const preferred = policy.families[id];
          const wanted = policy.efforts[id];

          return (
            preferred && row.includes(preferred)
              ? [preferred, ...row.filter((name) => name !== preferred)]
              : row
          )
            .map((name) => family(id, name, from))
            .find(
              (resolved): resolved is { model: string } =>
                'model' in resolved &&
                !(
                  wanted &&
                  'refused' in reviewEffort(id, resolved.model, wanted, from)
                ),
            );
        };

        // only a runtime that could run the review, once offered and funded, is kept out by its state
        const left = unavailable
          .filter(
            ([id]) =>
              !sitOut.includes(id) && reviewModel(id, allowlistCatalog(id)),
          )
          .map(([runtime, reason]) => ({ runtime, reason }));

        let taken = false;

        for (const id of unprompted) {
          if (!installed.includes(id) || sitOut.includes(id)) continue;

          const model = reviewModel(id, catalog);

          if (!model) continue;

          const out = spent(id);

          if (out) {
            left.push({ runtime: id, reason: out });

            continue;
          }

          const taker: Routed = {
            runtime: id,
            model: model.model,
            from: full.id,
            reason: `${subject} requests a familiar on each runtime; ${full.why}, so ${id} takes its seat; ${cost(id)}`,
          };

          const seat = placements.findIndex(
            (placed) => seatOf(placed) === full.id,
          );

          if (seat >= 0) placements.splice(seat, 1, taker);
          else placements.push(taker);

          const gone = dropped.findIndex(({ runtime }) => runtime === full.id);

          if (gone >= 0) dropped.splice(gone, 1);

          taken = true;

          break;
        }

        // a capacity shift that skipped the same runtime already says why in its seat's reason
        if (!taken)
          dropped.push(
            ...left.filter(
              ({ reason }) =>
                ![...placements, ...dropped].some((held) =>
                  held.reason.includes(reason),
                ),
            ),
          );
      }
    }

    const routes = placements.filter(({ from }) => !from);
    const folded: Routed[] = [];

    // a shift can land on a runtime that has its own route; one familiar per model is enough
    for (const placed of placements.filter(({ from }) => from)) {
      const taken = routes.some(
        ({ runtime, model }) =>
          runtime === placed.runtime && model === placed.model,
      );

      (taken ? folded : routes).push(placed);
    }

    // an exhausted seat shifted to a reviewer already on the round still lacks independent coverage
    const duplicate = folded.find(
      ({ from }) =>
        from &&
        !sitOut.includes(from) &&
        (refused(accounts[from], ownModels.get(from), now) ||
          includedPermission(accounts[from], now) === false),
    );

    const missing = dropped.findIndex(
      ({ runtime }) =>
        conversational.includes(runtime) && !sitOut.includes(runtime),
    );

    const missingSeat = duplicate?.from ?? dropped[missing]?.runtime;

    if (missingSeat) {
      const local = localFallback(missingSeat);

      if (local) {
        if (duplicate) folded.splice(folded.indexOf(duplicate), 1);
        else dropped.splice(missing, 1);

        routes.push(local);
      }
    }

    if (!routes.length)
      return { refused: dropped.map(({ reason }) => reason).join('; ') };

    return {
      routes,
      ...(folded.length ? { folded } : {}),
      ...(dropped.length ? { dropped } : {}),
    };
  }

  const why =
    rule === 'same' || rule === 'auto'
      ? work === 'review' && of
        ? `${work} stays on ${of.runtime}, which produced it`
        : `${work} stays on ${caller}`
      : `the policy sends ${subject} to ${rule}`;

  let placed = place(rule, why);

  if ('refused' in placed && placed.out) placed = localFallback(base) ?? placed;

  const fallback =
    rule === 'auto' && cheapOut && !lookup ? `; ${cheapOut}` : '';

  return 'refused' in placed
    ? { refused: `${placed.refused}${fallback}` }
    : { routes: [{ ...placed, reason: `${placed.reason}${fallback}` }] };
}
