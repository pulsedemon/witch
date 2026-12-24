import type { AccountReading, AgentSession } from '../../agents/types.js';
import { agentLabel, type Snapshot } from '../snapshot.js';
import { capacity } from './capacity.js';
import { demandText, type Demand } from './demand.js';
import { modelName, reportsModel, type ModelSelection } from './models.js';
import {
  automaticEffort,
  comparableFamilies,
  reserveAt,
  resolve,
  standing,
  tiers,
} from './routing.js';
import {
  current,
  headroom,
  includedPermission,
  limitsFor,
  refused,
} from './usage.js';

type Choice = Pick<ModelSelection, 'agent' | 'id'>;

export type WorkPhase = 'plan' | 'execute';

export function phaseTarget(
  phase: WorkPhase,
  snapshot: Snapshot,
  from: Pick<ModelSelection, 'agent' | 'effort'> & { id?: string },
  now: number,
): ModelSelection | undefined {
  const { agent } = from;
  const tier = phase === 'plan' ? 'strong' : 'standard';
  const families = tiers[tier][agent];

  if (!families || (agent !== 'claude' && agent !== 'codex')) return;

  const parts = (from.id ?? '').replace(/\[1m\]$/, '').split('-');
  const stored = snapshot.conversation?.sessions[agent];
  const pinned = stored?.effort;

  const room = (id: string) =>
    phaseRoom(snapshot.accounts[agent], { agent, id }, now);

  const select = (id: string) => {
    const effort = automaticEffort(snapshot, agent, id, tier, pinned);

    if (id === from.id && (!effort || effort === from.effort)) return;

    return { agent, id, ...(effort && { effort }) };
  };

  if (
    phase === 'execute' &&
    from.id &&
    room(from.id) &&
    families.some((family) => parts.includes(family))
  )
    return select(from.id);

  for (const family of families.toSorted(
    (a, b) => Number(b === 'fable') - Number(a === 'fable'),
  )) {
    if (from.id && parts.includes(family)) {
      if (room(from.id)) return select(from.id);

      continue;
    }

    const match = resolve(agent, family, snapshot);

    if ('model' in match && room(match.model)) return select(match.model);
  }
}

export function phaseRoom(
  account: AccountReading | undefined,
  target: Choice,
  now: number,
) {
  return (
    included(account, target, now) &&
    !capacity(target.agent, target.id, account, undefined, reserveAt, now).high
  );
}

export function otherRuntime(snapshot: Snapshot, from: Choice) {
  const agent = from.agent === 'claude' ? 'codex' : 'claude';

  if (
    !snapshot.agents.some((entry) => entry.id === agent && entry.installed) ||
    !snapshot.models.some((entry) => entry.agent === agent)
  )
    return;

  return agent;
}

export function alternatives(
  snapshot: Snapshot,
  from: Choice,
  phase?: WorkPhase,
): ModelSelection[] {
  const agent = otherRuntime(snapshot, from);

  if (!agent) return [];

  const comparable = comparableFamilies(from.agent, from.id, agent).flatMap(
    (name) => {
      const match = resolve(agent, name, snapshot);

      return 'model' in match ? [{ agent, id: match.model }] : [];
    },
  );

  // the phase's models lead at their phase effort, and ordinary placement applies its usage and reserve rules
  const preferred = phaseModels(snapshot, agent, phase).map((id) =>
    phaseSelection(snapshot, agent, id, phase),
  );

  return [
    ...preferred,
    ...comparable
      .filter(({ id }) => !preferred.some((p) => p.id === id))
      .map(({ id }) => phaseSelection(snapshot, agent, id, phase)),
  ];
}

/** the merged reading guards against a refusal or account change in another session. the connection must also confirm its own permission. */
export function included(
  account: AccountReading | undefined,
  { agent, id }: Choice,
  now: number,
): boolean {
  if (!account || refused(account, id, now)) return false;

  return agent === 'codex'
    ? includedPermission(account, now) === true
    : agent === 'claude' &&
        account.limits.length > 0 &&
        headroom(limitsFor(account, id), 100, now);
}

export function confirmed(
  snapshot: Snapshot,
  session: AgentSession,
  target: Choice,
  now: number,
): boolean {
  const live = session.usage.account;
  const shared = snapshot.accounts[target.agent];

  return (
    !session.closed &&
    session.info.agent === target.agent &&
    reportsModel(session.info.model, target.id, session.usage.contextWindow) &&
    live?.identity === shared?.identity &&
    included(live, target, now) &&
    included(shared, target, now)
  );
}

/** routingDemand already counted this running coordinator. capacity adds it back on whichever runtime takes the turn. */
export function otherWork(demand: Demand, runtime: string): Demand {
  const count = demand.coordinators[runtime] ?? 0;

  return count
    ? {
        ...demand,
        coordinators: { ...demand.coordinators, [runtime]: count - 1 },
      }
    : demand;
}

export function placement(
  snapshot: Snapshot,
  from: Choice,
  candidates: readonly Choice[],
  demand: Demand | undefined,
  now: number,
  hold?: string,
): { target?: Choice; reason: string } | undefined {
  const account = snapshot.accounts[from.agent];
  const source = capacity(from.agent, from.id, account, demand, reserveAt, now);
  const funding = account?.funding;
  let cap: string | undefined;

  if (
    source.high &&
    funding?.kind === 'extra-usage' &&
    funding.enabled &&
    current(funding, now) &&
    funding.limit !== null &&
    funding.limit > 0 &&
    funding.used !== null &&
    funding.used * 100 >= reserveAt * funding.limit
  )
    cap =
      funding.used >= funding.limit
        ? 'the extra-usage cap has been reached'
        : 'the extra-usage cap is nearly spent';

  const describe = ({ agent, id }: Choice) => {
    const reading = snapshot.accounts[agent];
    const label = `${agentLabel(snapshot.agents, agent)} · ${modelName(snapshot, agent, id)}`;

    if (!reading) return label;

    const limits = limitsFor(reading, id);
    const stale = limits.some((limit) => !current(limit, now));

    return (
      standing(label, reading, now, limits) +
      (stale ? ' (last reported windows)' : '')
    );
  };

  if (!hold) {
    for (const target of candidates) {
      const { agent, id } = target;
      const next = snapshot.accounts[agent];

      if (!included(next, target, now)) continue;

      const destination = capacity(agent, id, next, demand, reserveAt, now);
      let why: string;

      if (source.out) why = 'the source refused work at its usage limit';
      else if (source.allowed === false)
        why = 'the source denied included usage';
      else if (cap) why = cap;
      else if (source.spent) why = 'a usage window is full';
      else if (destination.high) continue;
      else if (source.high) why = `usage reached the ${reserveAt}% reserve`;
      else if (
        source.score !== undefined &&
        destination.score !== undefined &&
        destination.score >= source.score * 1.25
      )
        why = `the destination has at least 25% more reset-adjusted allowance per worker (${demandText(from.agent, demand)}, ${demandText(agent, demand)}, excluding this turn)`;
      else continue;

      return {
        target,
        reason: `Moving the coordinator from ${describe(from)} to ${describe(target)} for included usage because ${why}.`,
      };
    }
  }

  if (!source.high) return;

  const why =
    hold ??
    (candidates.length
      ? 'No comparable alternative has verified included usage with enough room.'
      : 'No other comparable model is available.');

  return {
    reason: `Keeping the coordinator on ${describe(from)}${cap ? ` even though ${cap}` : ''}. ${why}`,
  };
}

const phaseTier = (phase: WorkPhase) =>
  phase === 'plan' ? ('strong' as const) : ('standard' as const);

/** the phase tier's models on `agent`, Fable first as phaseTarget orders them. */
export function phaseModels(
  snapshot: Snapshot,
  agent: string,
  phase?: WorkPhase,
): string[] {
  if (!phase) return [];

  return (tiers[phaseTier(phase)][agent] ?? [])
    .toSorted((a, b) => Number(b === 'fable') - Number(a === 'fable'))
    .flatMap((family) => {
      const match = resolve(agent, family, snapshot);

      return 'model' in match ? [match.model] : [];
    });
}

/** `id` on `agent` at the phase's effort, keeping a supported effort the conversation set. */
export function phaseSelection(
  snapshot: Snapshot,
  agent: string,
  id: string,
  phase?: WorkPhase,
): ModelSelection {
  const stored = snapshot.conversation?.sessions[agent];
  const pinned = stored?.effort;

  const effort =
    phase && automaticEffort(snapshot, agent, id, phaseTier(phase), pinned);

  return { agent, id, ...(effort && { effort }) };
}
