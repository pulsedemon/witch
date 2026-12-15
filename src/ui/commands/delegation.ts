import {
  checkOpencodeConnection,
  opencodeConnected,
} from '../../agents/opencode/connection.js';
import type { AccountReading } from '../../agents/types.js';
import { refreshWait } from '../../core/runtime/router.js';
import {
  defaultPolicy,
  family,
  missing,
  readOnlyRefusal,
  resolve,
  ruleFor,
  work,
} from '../../core/runtime/routing.js';
import { routingView } from '../../core/runtime/familiar-only.js';
import { modelName } from '../../core/runtime/models.js';
import type { Catalog, Policy } from '../../core/runtime/routing.js';
import type { Coordinator } from '../../core/coordinator.js';
import { describeReading } from '../../core/runtime/usage.js';
import type { DelegationStore } from '../../persistence/delegation.js';

const delegationUsage =
  '/delegation <kind> <auto|same|other|both|runtime[:model or family]|clear>, /delegation family <runtime> <family>, /delegation effort <runtime> <effort> or /delegation shift <1-100|off>';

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
    if (!installed.includes(second)) return `${missing(second, catalog)}.`;

    const resolved = family(second, third, catalog);

    return 'refused' in resolved
      ? `${resolved.refused}.`
      : { ...policy, families: { ...policy.families, [second]: third } };
  }

  if (first === 'effort' && second && third) {
    if (!installed.includes(second)) return `${missing(second, catalog)}.`;

    return catalog.models.some(
      ({ agent, efforts }) => agent === second && efforts.includes(third),
    )
      ? { ...policy, efforts: { ...policy.efforts, [second]: third } }
      : `No ${second} model lists ${third} effort.`;
  }

  const kind = work.safeParse(first);

  if (!kind.success || !second || third) return `Use ${delegationUsage}.`;

  if (kind.data === 'review' && second === 'auto')
    return 'Use both for automatic review coverage; auto is for planning, implementation and investigation.';

  const rules = { ...policy.work };

  if (second === 'clear') {
    delete rules[kind.data];

    return { ...policy, work: rules };
  }

  if (!['auto', 'same', 'other', 'both'].includes(second)) {
    const [runtime = '', model] = second.split(/:(.*)/s);

    if (!runtime || model === '') return `Use ${delegationUsage}.`;

    if (!installed.includes(runtime)) return `${missing(runtime, catalog)}.`;

    if (
      kind.data === 'implementation' &&
      catalog.familiarOnly?.includes(runtime)
    )
      return `${readOnlyRefusal(runtime)}.`;

    const resolved = model
      ? resolve(runtime, model, catalog)
      : policy.families[runtime]
        ? family(runtime, policy.families[runtime], catalog)
        : { refused: `no family is set for ${runtime}` };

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
): string {
  const families = installed.map((runtime) => {
    const name = policy.families[runtime];

    if (!name) return `${runtime}  no family`;

    const resolved = family(runtime, name, catalog);

    return `${runtime}  ${name} → ${'refused' in resolved ? 'unavailable' : modelName(catalog, runtime, resolved.model)}`;
  });

  const usage = installed.map(
    (runtime) =>
      describeReading(runtime, accounts[runtime], now) ??
      `${runtime} no reading`,
  );

  const familiarOnly = catalog.familiarOnly?.join(' or ');

  return [
    `With no rule, review requests a familiar on every runtime that drives conversations; other work ${policy.shiftAt === null ? 'is not moved for capacity' : 'balances remaining allowance, reset timing and active workload where their readings are known'}. Explicit rules set the intended placement.`,
    '',
    ...work.options.map((kind) => `${kind.padEnd(16)}${ruleFor(policy, kind)}`),
    '',
    'Families, each at its newest model',
    ...families,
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
            `Automatic planning and investigation at the cheap tier start on ${familiarOnly} unless it ran out.`,
          ]
        : []),
    ].join(' '),
    '',
    "Review effort preferences, in place of each runtime's own setting; a listed model that lacks one gets a lower listed effort or a refusal",
    ...installed.map(
      (runtime) => `${runtime}  ${policy.efforts[runtime] ?? 'native setting'}`,
    ),
    '',
    'Usage',
    ...usage,
    '',
    delegationUsage,
  ].join('\n');
}

/** the policy page after applying the argument's change, or `undefined` once a notice says why it was refused. */
export async function delegation(
  argument: string,
  policy: Pick<DelegationStore, 'read' | 'write'> | undefined,
  coordinator: Pick<Coordinator, 'snapshot' | 'notice'>,
  checkConnection: (
    signal: AbortSignal,
  ) => Promise<boolean | undefined> = checkOpencodeConnection,
): Promise<string | undefined> {
  const connected = await checkConnection(AbortSignal.timeout(refreshWait));

  /** built at each use: the snapshot can change, and the shared check can succeed, during the file reads and writes. */
  const view = () =>
    routingView(coordinator.snapshot, opencodeConnected() || connected);

  // read after the connection wait, so a change another Witch saves during it isn't written back
  let current = (await policy?.read()) ?? defaultPolicy;

  if (argument) {
    const { catalog, installed } = view();
    const changed = changeDelegation(argument, current, catalog, installed);

    if (typeof changed === 'string' || !policy) {
      coordinator.notice(
        typeof changed === 'string'
          ? changed
          : 'This Witch has no policy file.',
        { save: false },
      );

      return;
    }

    await policy.write(changed);
    current = changed;
  }

  const { catalog, installed } = view();

  return delegationPage(
    current,
    catalog,
    coordinator.snapshot.accounts,
    installed,
    Date.now(),
  );
}
