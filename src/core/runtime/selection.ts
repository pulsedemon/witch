import { randomUUID } from 'node:crypto';
import type { AgentSession } from '../../agents/types.js';
import { Refusal } from '../../errors.js';
import type { SwitchHost } from '../switch-host.js';
import type { ConversationRecord } from '../state.js';
import { phaseRoom, phaseTarget, type WorkPhase } from './balancing.js';
import {
  longContext,
  modelEffort,
  row,
  type ModelSelection,
} from './models.js';

/** refused before any native change, so the turn can still run on the current model. */
export class PhaseIneligible extends Refusal {}

/** new input overtook the change, and the prior model, effort and window are back. */
export class PhaseSuperseded extends Refusal {}

/** both a superseded selection and a superseded save need the window from before the switch. */
export function phaseRestore(
  session: AgentSession,
  saved: Parameters<typeof selectedModel>[1],
): ModelSelection {
  const { agent, grownFor, effort, nativeEffort, contextWindow } = session.info;

  // Codex cannot clear an effort, so restore its native value when there was no override.
  return {
    agent,
    id: grownFor ?? selectedModel(session, saved),
    effort: effort ?? nativeEffort ?? undefined,
    contextWindow,
    restoreGrowth: grownFor ? true : undefined,
    automatic: true,
  };
}

export async function applyModel(
  host: SwitchHost,
  session: AgentSession,
  selection: ModelSelection,
  manual: boolean,
  current?: () => boolean,
) {
  const { agent, id } = selection;
  const previous = host.conversation().sessions[agent];

  // a refusal fallback's model is transient, so /clear returns to the one before it. a runtime's first visit
  // has no prior choice, and an empty model lets /clear start on its native default
  // a live phase keeps the window the session was selected at, which its bare report can't name. a staged handoff
  // has no live session of this runtime yet, so it keeps the saved model
  const priorModel = previous
    ? previous.modelBeforeFallback ||
      session.info.modelBeforeFallback ||
      (current && selectedModel(session, previous)) ||
      previous.model ||
      session.info.model
    : '';

  try {
    await session.checkModel?.(id);
  } catch (error) {
    if (!current) throw error;

    throw new PhaseIneligible(
      error instanceof Error ? error.message : String(error),
    );
  }

  if (current && (!current() || host.session() !== session))
    throw new PhaseSuperseded('The phase change was superseded.');

  if (
    current &&
    id !== session.info.model &&
    selectedModel(session, previous) !== id &&
    (session.usage.account?.identity !==
      host.snapshot().accounts[agent]?.identity ||
      !phaseRoom(session.usage.account, selection, Date.now()) ||
      !phaseRoom(host.snapshot().accounts[agent], selection, Date.now()))
  )
    throw new PhaseIneligible('The phase change is no longer eligible.');

  const before = phaseRestore(session, previous);
  const effort = modelEffort(selection, host.snapshot().models);

  await session.selectModel(
    id,
    selection.automatic ? (effort ?? null) : effort,
    selection.restoreGrowth
      ? (selection.contextWindow ?? null)
      : selection.contextWindow,
    selection.restoreGrowth,
  );

  if (current && !current()) {
    await session.selectModel(
      before.id,
      before.effort ?? null,
      before.contextWindow ?? null,
      before.restoreGrowth,
    );

    throw new PhaseSuperseded('The phase change was superseded.');
  }

  return {
    ...host.conversation().sessions[agent]!,
    model: session.info.model,
    requestedModel: selection.automatic ? previous?.requestedModel : id,
    automatic: selection.automatic
      ? {
          ...(previous?.automatic ?? { priorModel }),
          model: id,
          effort: session.info.effort,
        }
      : undefined,
    nextTurnChoice: manual ? randomUUID() : undefined,
    // a phase's effort lives in the automatic record, so it never becomes the user's pin
    effort: selection.automatic ? previous?.effort : session.info.effort,
    // Claude's window is its model id, so a manual pick replaces the saved one
    contextWindow: selection.automatic
      ? previous?.contextWindow
      : agent === 'claude'
        ? id.endsWith('[1m]')
          ? 'maximum'
          : undefined
        : (selection.contextWindow ??
          session.info.contextWindow ??
          previous?.contextWindow),
  };
}

/**
 * the id that reselects the session's model at the window it was selected at, which a bare Claude report can't name.
 * the `[1m]` id a reconnect would apply counts while no fallback has replaced it.
 */
export function selectedModel(
  session: AgentSession,
  saved:
    | Pick<
        ConversationRecord['sessions'][string],
        'automatic' | 'model' | 'requestedModel' | 'modelBeforeFallback'
      >
    | undefined,
): string {
  const { agent, model, modelBeforeFallback } = session.info;

  if (agent !== 'claude' || model.endsWith('[1m]')) return model;

  const chosen = saved?.automatic
    ? (saved.automatic.model ?? saved.model)
    : saved?.requestedModel;

  return chosen === longContext(model) &&
    !saved?.modelBeforeFallback &&
    !modelBeforeFallback
    ? chosen
    : model;
}

/**
 * a Claude session selected at 1M keeps 1M on the next model's `[1m]` form, even when only the effort changes.
 * a native 1M window carries over only to another model, since a bare same-model write keeps Claude's cached reading.
 */
export function keepsLongContext(
  session: AgentSession,
  saved: Parameters<typeof selectedModel>[1],
  toAnotherModel: boolean,
): boolean {
  return (
    session.info.agent === 'claude' &&
    (selectedModel(session, saved).endsWith('[1m]') ||
      (toAnotherModel && (session.usage.contextWindow ?? 0) >= 1_000_000))
  );
}

export function phaseChoice(
  host: SwitchHost,
  phase: WorkPhase,
): ModelSelection | undefined {
  const session = host.session();
  const conversation = host.conversation();

  if (!session || session.closed) return;

  const snapshot = host.snapshot();
  const { agent, model: id } = session.info;
  const effort = session.info.effort ?? session.info.nativeEffort ?? undefined;
  const now = Date.now();
  const choice = phaseTarget(phase, snapshot, { agent, id, effort }, now);

  if (
    !choice ||
    session.usage.account?.identity !== snapshot.accounts[agent]?.identity ||
    !phaseRoom(session.usage.account, choice, now)
  )
    return;

  if (keepsLongContext(session, conversation.sessions[agent], choice.id !== id))
    return { ...choice, automatic: true, id: longContext(choice.id) };

  if (choice.id === (session.info.grownFor ?? id))
    return { ...choice, automatic: true };

  // a phase model never shrinks the window the conversation runs on
  if (agent !== 'claude') {
    const manual = conversation.sessions[agent]?.contextWindow;
    const current = session.usage.contextWindow;
    const windows = row(agent, choice.id, snapshot)?.contextWindows;
    const capacity = manual === 'maximum' ? windows?.maximum : windows?.default;

    // an unverified capacity could be the smaller one
    if (current && !(capacity && capacity >= current)) return;

    if (manual) return { ...choice, automatic: true, contextWindow: manual };
  }

  return { ...choice, automatic: true };
}
