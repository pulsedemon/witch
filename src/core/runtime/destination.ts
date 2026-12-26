import type { AgentSession } from '../../agents/types.js';
import { agentLabel, type Snapshot } from '../snapshot.js';
import type { ConversationRecord } from '../state.js';
import { phaseModels, phaseSelection, type WorkPhase } from './balancing.js';
import { longContext, modelName, type ModelSelection } from './models.js';
import {
  automaticEffort,
  comparable,
  resolve,
  tier,
  tiers,
} from './routing.js';
import { keepsLongContext } from './selection.js';
import { evidenceAt } from './shared-usage.js';
import {
  activeRefusals,
  creditCapacity,
  currentLimits,
  describeReading,
  headroom,
  includedPermission,
  limitsFor,
} from './usage.js';

export type Destination = { selection: ModelSelection } | { reason: string };

/** the selected model must have included usage or credit capacity each time it could take over. */
export function destinationCapacity(
  snapshot: Snapshot,
  to: string,
  target: string | undefined,
): { capacity: string } | { reason: string } {
  const { accounts, agents } = snapshot;
  const now = Date.now();
  const name = agentLabel(agents, to);
  const account = accounts[to];
  const limits = limitsFor(account, target);
  const mark = activeRefusals(account, target, now)[0];
  const allowed = includedPermission(account, now);
  const room = !mark && (allowed ?? headroom(limits, 100, now));
  const credits = creditCapacity(account, now);

  if (!room && (mark || credits !== 'available')) {
    if (allowed === false && !mark)
      return {
        reason: `${name} allows no included usage and has no verified usable credits`,
      };

    if (!limits.length && account?.funding?.kind === 'unavailable')
      return { reason: `${name} reports no usage limits` };

    const unseen = mark && limits.some((limit) => evidenceAt(limit) <= mark.at);

    if (!currentLimits(limits, now) || unseen)
      return {
        reason: mark
          ? `${name} has no reading since it ran out`
          : `${name} has no current reading`,
      };

    if (account?.funding && credits === 'unknown')
      return { reason: `${name}'s credits can't be verified` };

    return {
      reason: `${describeReading(name, account, now, limits)} has no room${mark ? ' since it ran out' : ''}`,
    };
  }

  return {
    capacity:
      allowed === true
        ? `${name} allows included usage`
        : `${describeReading(name, account, now, limits)} has ${room ? 'room' : 'usable credits'}`,
  };
}

/** a phase move tries its tier's models first, then the source model's match at the phase effort, after checking the destination account, credits included. */
export function destination(
  snapshot: Snapshot,
  conversation: ConversationRecord,
  from: string,
  to: string,
  phase?: WorkPhase,
): Destination {
  const { agents, models, latest } = snapshot;
  const name = agentLabel(agents, to);

  const preferred = phaseModels(snapshot, to, phase).find(
    (id) => 'capacity' in destinationCapacity(snapshot, to, id),
  );

  if (preferred)
    return { selection: phaseSelection(snapshot, to, preferred, phase) };

  const model = conversation.sessions[from]?.model;
  const family = model && comparable(from, model, to);
  const resolved = family ? resolve(to, family, { models, latest }) : undefined;
  const target = resolved && 'model' in resolved ? resolved.model : undefined;
  const capacity = destinationCapacity(snapshot, to, target);

  if ('reason' in capacity) return capacity;

  if (!models.some(({ agent }) => agent === to))
    return { reason: `${name} lists no models` };

  if (!resolved)
    return {
      reason: `${name} has no model comparable to ${model ? modelName({ models }, from, model) : 'the current one'}`,
    };

  if ('refused' in resolved) return { reason: resolved.refused };

  return { selection: phaseSelection(snapshot, to, resolved.model, phase) };
}

/** whether any choice names a selection. */
export function qualifies(choices: readonly Destination[]): boolean {
  return choices.some((choice) => 'selection' in choice);
}

/** another runtime comes first. when none qualifies, `refused`, the source of a limit that names a model, leaves its runtime's other models. */
export function candidates(
  snapshot: Snapshot,
  conversation: ConversationRecord,
  agent: string,
  others: readonly string[],
  phase: WorkPhase | undefined,
  refused: AgentSession | undefined,
): Destination[] {
  const choices = others.map((id) =>
    destination(snapshot, conversation, agent, id, phase),
  );

  if (refused && !qualifies(choices)) {
    const saved = conversation.sessions[agent];

    choices.push(
      otherModel(
        snapshot,
        {
          agent,
          id: refused.info.model,
          long: keepsLongContext(refused, saved, true),
        },
        saved?.effort,
      ),
    );
  }

  return choices;
}

/**
 * the refused model's tier leads, then the others from strongest down. a model limit names a family,
 * so none of the refused model's family counts.
 */
export function otherModel(
  snapshot: Snapshot,
  { agent, id, long }: { agent: string; id: string; long: boolean },
  pinned?: string,
): Destination {
  const { agents, models, latest } = snapshot;
  const parts = id.replace(/\[1m\]$/, '').split('-');
  const rows = tier.options.filter((row) => tiers[row][agent]);

  const own = rows.find((row) =>
    tiers[row][agent]!.some((family) => parts.includes(family)),
  );

  const ordered = own ? [own, ...rows.filter((row) => row !== own)] : rows;
  let reason: string | undefined;

  for (const row of ordered)
    for (const family of tiers[row][agent]!) {
      if (parts.includes(family)) continue;

      const match = resolve(agent, family, { models, latest });

      if (!('model' in match)) continue;

      const capacity = destinationCapacity(snapshot, agent, match.model);

      if ('reason' in capacity) {
        reason ??= capacity.reason;

        continue;
      }

      const effort = automaticEffort(snapshot, agent, match.model, row, pinned);

      return {
        selection: {
          agent,
          id: long ? longContext(match.model) : match.model,
          automatic: true,
          ...(effort && { effort }),
        },
      };
    }

  return {
    reason: reason ?? `${agentLabel(agents, agent)} lists no other model`,
  };
}
