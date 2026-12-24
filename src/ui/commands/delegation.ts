import {
  localModels,
  localOverrides,
  localSettings,
} from '../../agents/local/models.js';
import type { AccountReading } from '../../agents/types.js';
import { refreshWait } from '../../core/runtime/router.js';
import {
  hostedFamiliars,
  defaultPolicy,
  policyFamily,
  family,
  localCapacityModel,
  localLookupModel,
  missing,
  missingFamily,
  readOnlyRefusal,
  reviewSeatAt,
  reviewCreditFloor,
  resolve,
  ruleFor,
  work,
} from '../../core/runtime/routing.js';
import {
  checkConnections,
  familiarOnlyInstalled,
  launchReason,
  routingView,
  withSeen,
} from '../../core/runtime/familiar-only.js';
import type {
  Connections,
  LaunchCheck,
} from '../../core/runtime/familiar-only.js';
import { modelName } from '../../core/runtime/models.js';
import type { Catalog, Policy } from '../../core/runtime/routing.js';
import type { Coordinator } from '../../core/coordinator.js';
import { describeReading } from '../../core/runtime/usage.js';
import { errorMessage } from '../../errors.js';
import type {
  DelegationStore,
  LocalPolicy,
  PolicyAccess,
} from '../../persistence/delegation.js';

const delegationUsage =
  '/delegation <kind> <auto|same|other|both|runtime[:model or family]|clear>, /delegation family <runtime> <family>, /delegation family local clear, /delegation local <model-id> <setting value ...|clear>, /delegation effort <runtime> <effort> or /delegation shift <1-100|off>';

/** why a runtime isn't offered, as a sentence; a launch refusal already ends in a period. */
const absent = (runtime: string, catalog: Catalog) =>
  missing(runtime, catalog).replace(/\.?$/, '.');

function changeLocal(
  argument: string,
  saved: LocalPolicy,
): LocalPolicy | string {
  const [, model, third, ...rest] = argument.trim().split(/\s+/);

  if (!model || !third) return `Use ${delegationUsage}.`;

  if (!localModels.some(({ id }) => id === model))
    return `Unknown local model: ${model}.`;

  const local = { ...saved };

  if (third === 'clear' && !rest.length) {
    delete local[model];
  } else {
    const pairs = [third, ...rest];
    const values: Record<string, number> = {};

    for (let i = 0; i < pairs.length; i += 2) {
      const key = pairs[i]!;

      if (!Object.hasOwn(localOverrides.shape, key))
        return `Unknown local setting: ${key}. Use ${Object.keys(localOverrides.shape).join(', ')}.`;

      if (Object.hasOwn(values, key)) return `Repeated local setting: ${key}.`;

      values[key] = Number(pairs[i + 1]);
    }

    const parsed = localOverrides.safeParse(values);

    if (!parsed.success)
      return `Invalid ${parsed.error.issues[0]!.path.join('.')}. ${parsed.error.issues[0]!.message}.`;

    local[model] = { ...local[model], ...parsed.data };
  }

  return local;
}

/** the policy with one change from `/delegation`'s argument, or what is wrong with it. */
export function changeDelegation(
  argument: string,
  policy: Policy,
  catalog: Catalog,
  installed: readonly string[],
): Policy | string {
  const [first = '', second, third, ...rest] = argument.trim().split(/\s+/);

  if (rest.length) return `Use ${delegationUsage}.`;

  if (first === 'shift' && second && !third) {
    if (second === 'off') return { ...policy, shiftAt: null };

    const level = Number(second);

    return Number.isInteger(level) && level >= 1 && level <= 100
      ? { ...policy, shiftAt: level }
      : 'Use a whole percent from 1 to 100, or off.';
  }

  if (first === 'family' && second && third) {
    if (second === 'local' && third === 'clear') {
      const families = { ...policy.families };
      delete families.local;

      return { ...policy, families };
    }

    if (!installed.includes(second)) return absent(second, catalog);

    const resolved = family(second, third, catalog);

    return 'refused' in resolved
      ? `${resolved.refused}.`
      : { ...policy, families: { ...policy.families, [second]: third } };
  }

  if (first === 'effort' && second && third) {
    if (!installed.includes(second)) return absent(second, catalog);

    return catalog.models.some(
      ({ agent, efforts }) => agent === second && efforts.includes(third),
    )
      ? { ...policy, efforts: { ...policy.efforts, [second]: third } }
      : `No ${second} model lists ${third} effort.`;
  }

  const kind = work.safeParse(first);

  if (!kind.success || !second || third) return `Use ${delegationUsage}.`;

  if (kind.data === 'review' && second === 'auto')
    return 'Use /delegation review clear for default review coverage; both skips its seat handover, and auto is for planning, implementation and investigation.';

  const rules = { ...policy.work };

  if (second === 'clear') {
    delete rules[kind.data];

    return { ...policy, work: rules };
  }

  if (!['auto', 'same', 'other', 'both'].includes(second)) {
    const [runtime = '', model] = second.split(/:(.*)/s);

    if (!runtime || model === '') return `Use ${delegationUsage}.`;

    if (!installed.includes(runtime)) return absent(runtime, catalog);

    if (
      kind.data === 'implementation' &&
      catalog.familiarOnly?.includes(runtime)
    )
      return `${readOnlyRefusal(runtime)}.`;

    const preferred = policyFamily(runtime, policy, catalog, kind.data);

    const resolved = model
      ? resolve(runtime, model, catalog)
      : preferred
        ? family(runtime, preferred, catalog)
        : { refused: missingFamily(runtime, kind.data) };

    if ('refused' in resolved) return `${resolved.refused}.`;
  }

  return { ...policy, work: { ...rules, [kind.data]: second } };
}

/** the policy as it routes now, with each runtime's usage and age. */
export function delegationPage(
  policy: Policy,
  catalog: Catalog,
  accounts: Readonly<Record<string, AccountReading>>,
  installed: readonly string[],
  now: number,
  local: LocalPolicy | string = {},
): string {
  const families = installed.map((runtime) => {
    const name = policyFamily(runtime, policy, catalog);

    if (
      runtime === 'local' &&
      policy.families.local === undefined &&
      catalog.latest.local?.['qwen-small']
    ) {
      const larger = name
        ? modelName(catalog, runtime, catalog.latest.local[name]!)
        : 'unavailable';

      const small = modelName(
        catalog,
        runtime,
        catalog.latest.local['qwen-small'],
      );

      return `local  ${small} for routine investigations and investigations under memory pressure. Otherwise ${larger}.`;
    }

    if (!name) return `${runtime}  no family`;

    const resolved = family(runtime, name, catalog);

    return `${runtime}  ${name} → ${'refused' in resolved ? 'unavailable' : modelName(catalog, runtime, resolved.model)}`;
  });

  const hosted = installed.filter((runtime) => runtime !== 'local');

  const usage = hosted.map(
    (runtime) =>
      describeReading(runtime, accounts[runtime], now) ??
      `${runtime} no reading`,
  );

  const familiarOnly = hostedFamiliars(catalog).join(' or ');

  // an unreadable local policy fails the wrapper before it prepares any model
  const lookup =
    ruleFor(policy, 'investigation') === 'auto' && typeof local !== 'string'
      ? localLookupModel(policy, catalog, accounts, now)
      : undefined;

  // what capacity fallback can give local, from the check routing makes
  const capacity = (
    [
      ['reviews', 'review'],
      ['planning', 'planning'],
      ['routine investigations', 'investigation'],
      ['strong investigations', 'investigation', 'strong'],
    ] as const
  ).map(([label, kind, tier]) => ({
    label,
    placed: localCapacityModel(policy, catalog, kind, tier, accounts, now),
  }));

  const takes = capacity.filter(({ placed }) => !('refused' in placed));

  // a model refusal says more than a rule, and routine investigations need the least
  const refusals = capacity.flatMap(({ placed }) =>
    'refused' in placed ? [placed] : [],
  );

  const routine = capacity[2]?.placed;

  const why =
    (routine && 'refused' in routine && !routine.rule ? routine : undefined) ??
    refusals.find((refusal) => !refusal.rule) ??
    refusals[0];

  const localFallback =
    takes.length === capacity.length
      ? 'explicit requests and can take read-only work without a rule when hosted capacity runs out'
      : takes.length > 0
        ? `explicit requests and can take ${new Intl.ListFormat('en').format(takes.map(({ label }) => label))} without a rule when hosted capacity runs out`
        : lookup
          ? `explicit requests for read-only work, and hosted-capacity fallback takes no work without a rule, since ${why?.refused ?? ''}`
          : `only explicit requests for read-only work, since ${why?.refused ?? ''}`;

  return [
    `With no rule, review requests a familiar on every runtime that drives conversations; other work ${policy.shiftAt === null ? 'is not moved for capacity' : 'balances remaining allowance, reset timing and active workload where their readings are known'}. Explicit rules set the intended placement.`,
    '',
    // an unset review rule isn't the explicit `both`, which skips the seat handover
    ...work.options.map(
      (kind) =>
        `${kind.padEnd(16)}${ruleFor(policy, kind)}${kind === 'review' && policy.work.review === undefined ? ' (default)' : ''}`,
    ),
    '',
    'Families, each at its newest model',
    ...families,
    ...(installed.includes('local')
      ? [
          typeof local === 'string'
            ? `local cannot launch until its settings file reads: ${local}`
            : `local takes ${policy.shiftAt === null ? `${lookup ? '' : 'only '}explicit requests for read-only work` : localFallback}. It takes no effort setting and uses no account.`,
          ...(lookup
            ? [
                `Automatic cheap investigations also run on ${modelName(catalog, 'local', lookup)} first while macOS memory pressure is normal, whether or not hosted capacity has run out.`,
              ]
            : []),
        ]
      : []),
    ...Object.entries(catalog.unavailable ?? {}).map(
      ([runtime, reason]) => `${runtime}  ${reason}`,
    ),
    '',
    [
      policy.shiftAt === null
        ? 'Capacity shifts are off: work stays where its rule places it, and a runtime that ran out refuses it.'
        : `At ${policy.shiftAt}% usage, protect the remaining allowance for active coordinators. Unknown activity keeps that protection. Usable credits keep a runtime's own work; shifted model rules use a comparable model.${familiarOnly ? ` When no eligible runtime has verified unreserved included usage, work other than implementation can move to ${familiarOnly} ahead of another runtime's credits or protected allowance; an unpinned request at a tier ${familiarOnly} has no family for takes those credits first.` : ''}`,
      ...(familiarOnly
        ? [
            lookup
              ? `Automatic planning at the cheap tier starts on ${familiarOnly} unless it ran out or a current reading shows it can't spend, and so does automatic investigation when ${modelName(catalog, 'local', lookup)} can't take it.`
              : `Automatic planning and investigation at the cheap tier start on ${familiarOnly} unless it ran out or a current reading shows it can't spend.`,
            ...(policy.shiftAt === null || policy.work.review !== undefined
              ? []
              : [
                  `A review with no rule gives ${familiarOnly} the seat of the conversational runtime with the highest usage at or over ${reviewSeatAt}% in the current windows that apply to the model its own review seat runs, counting one that ran out of usage or allows no included usage as full whatever its percentage, when the request sits out neither a conversational runtime nor ${familiarOnly}, another seat stays on a conversational runtime and ${familiarOnly} has a model at the request's tier, the standard tier when it names none, that runs the review effort, even from a runtime whose usable credits would keep its work, unless ${familiarOnly} ran out of usage, can't spend or has less than $${reviewCreditFloor} in current credits; /delegation review both turns this off, and capacity shifts still apply.`,
                ]),
          ]
        : []),
    ].join(' '),
    '',
    "Review effort preferences, in place of each runtime's own setting; a listed model that lacks one gets a lower listed effort or a refusal",
    ...hosted.map(
      (runtime) => `${runtime}  ${policy.efforts[runtime] ?? 'native setting'}`,
    ),
    '',
    'Local settings per model',
    ...(typeof local === 'string'
      ? [local]
      : localModels.map(({ id }) =>
          [
            id,
            ...Object.entries(localSettings(id, local)).map(
              ([key, value]) => `${key} ${value}`,
            ),
          ].join('  '),
        )),
    '',
    'Usage',
    ...usage,
    '',
    delegationUsage,
  ].join('\n');
}

/** the policy page after applying the argument's change, or `undefined` once a notice says why it was refused or `active` stopped holding before the change saved. */
export async function delegation(
  argument: string,
  policy: Pick<DelegationStore, 'read' | 'update' | 'local'> | undefined,
  coordinator: Pick<Coordinator, 'snapshot' | 'notice'>,
  checkConnection: (
    signal: AbortSignal,
  ) => Promise<Connections> = checkConnections,
  checkLaunch?: LaunchCheck,
  active: () => boolean = () => true,
): Promise<string | undefined> {
  const deadline = AbortSignal.timeout(refreshWait);
  const cwd = coordinator.snapshot.conversation?.cwd;

  const [connected, refusal] = await Promise.all([
    checkConnection(deadline),
    checkLaunch && cwd && familiarOnlyInstalled()
      ? launchReason(checkLaunch, cwd, deadline)
      : undefined,
  ]);

  /** built at each use: the snapshot can change, and the shared check can succeed, during the file reads and writes. */
  const view = () =>
    routingView(coordinator.snapshot, withSeen(connected), undefined, refusal);

  if (!active()) return;

  const apply = async <T extends object>(
    file: PolicyAccess<T> | undefined,
    current: T,
    change: (saved: T) => T | string,
  ) => {
    const warn = (error: unknown) => {
      if (active())
        coordinator.notice(
          `Delegation policy saved, but closing its lock failed: ${errorMessage(error)}`,
          { save: false, warning: true },
        );
    };

    // a refusal comes before waiting on other Witches; the locked change checks again against what they saved and the catalog then
    const checked = change(current);

    const changed =
      typeof checked === 'string' || !file
        ? checked
        : await file
            .update(change, () => !active(), warn)
            .catch((error) => {
              if (active()) throw error;
            });

    if (!changed || !active()) return;

    if (typeof changed === 'string' || !file) {
      coordinator.notice(
        typeof changed === 'string'
          ? changed
          : 'This Witch has no policy file.',
        { save: false },
      );

      return;
    }

    return changed;
  };

  let current = (await policy?.read()) ?? defaultPolicy;

  if (!active()) return;

  const editingLocal = /^local(?:\s|$)/.test(argument.trim());

  if (argument && !editingLocal) {
    const changed = await apply(policy, current, (saved) => {
      const { catalog, installed } = view();

      return changeDelegation(argument, saved, catalog, installed);
    });

    if (!changed) return;

    current = changed;
  }

  let local = (await policy?.local.read().catch(errorMessage)) ?? {};

  if (!active()) return;

  if (editingLocal) {
    if (typeof local === 'string') {
      coordinator.notice(local, { save: false });

      return;
    }

    const changed = await apply(policy?.local, local, (saved) =>
      changeLocal(argument, saved),
    );

    if (!changed) return;

    local = changed;
  }

  const { catalog, installed } = view();

  return delegationPage(
    current,
    catalog,
    coordinator.snapshot.accounts,
    installed,
    Date.now(),
    local,
  );
}
