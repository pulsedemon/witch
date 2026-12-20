import type { AccountReading, AgentSession } from '../../agents/types.js';
import { agentLabel, type Snapshot } from '../snapshot.js';
import { capacity } from './capacity.js';
import { demandText, type Demand } from './demand.js';
import { modelName, type ModelSelection } from './models.js';
import { comparableFamilies, reserveAt, resolve, standing } from './routing.js';
import {
  current,
  headroom,
  includedPermission,
  limitsFor,
  refused,
} from './usage.js';

type Choice = Pick<ModelSelection, 'agent' | 'id'>;

export function alternatives(snapshot: Snapshot, from: Choice): Choice[] {
  const agent = from.agent === 'claude' ? 'codex' : 'claude';

  if (
    !snapshot.agents.some((entry) => entry.id === agent && entry.installed) ||
    !snapshot.models.some((entry) => entry.agent === agent)
  )
    return [];

  return comparableFamilies(from.agent, from.id, agent).flatMap((name) => {
    const match = resolve(agent, name, snapshot);

    return 'model' in match ? [{ agent, id: match.model }] : [];
  });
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
    session.info.model === target.id &&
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
