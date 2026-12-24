import { randomUUID } from 'node:crypto';
import type { AgentSession } from '../../agents/types.js';
import { Refusal } from '../../errors.js';
import type { SwitchHost } from '../runtime-switch.js';
import { phaseRoom, phaseTarget, type WorkPhase } from './balancing.js';
import { modelEffort, row, type ModelSelection } from './models.js';

/** refused before any native change, so the turn can still run on the current model. */
export class PhaseIneligible extends Refusal {}

/** new input overtook the change, and the prior model, effort and window are back. */
export class PhaseSuperseded extends Refusal {}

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
  const priorModel = previous
    ? previous.modelBeforeFallback ||
      session.info.modelBeforeFallback ||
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
    id !== session.info.model + '[1m]' &&
    (session.usage.account?.identity !==
      host.snapshot().accounts[agent]?.identity ||
      !phaseRoom(session.usage.account, selection, Date.now()) ||
      !phaseRoom(host.snapshot().accounts[agent], selection, Date.now()))
  )
    throw new PhaseIneligible('The phase change is no longer eligible.');

  const before = session.info.model;
  // Codex can't clear an effort, so a rollback with no override restores the native one explicitly
  const beforeEffort = session.info.effort ?? session.info.nativeEffort;
  const beforeWindow = session.info.contextWindow;
  const effort = modelEffort(selection, host.snapshot().models);

  await session.selectModel(
    id,
    selection.automatic ? (effort ?? null) : effort,
    selection.contextWindow,
  );

  if (current && !current()) {
    await session.selectModel(
      before,
      beforeEffort ?? null,
      beforeWindow ?? null,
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

  if (choice.id === id) return { ...choice, automatic: true };

  // a phase model never shrinks the window the conversation runs on
  const manual = conversation.sessions[agent]?.contextWindow;
  const current = session.usage.contextWindow;

  if (agent === 'claude') {
    // a session already at 1M, by id or natively, keeps 1M on the phase model's `[1m]` form
    if (
      manual === 'maximum' ||
      id.endsWith('[1m]') ||
      (current !== undefined && current >= 1_000_000)
    )
      return { ...choice, automatic: true, id: choice.id + '[1m]' };
  } else {
    const windows = row(agent, choice.id, snapshot)?.contextWindows;
    const capacity = manual === 'maximum' ? windows?.maximum : windows?.default;

    // an unverified capacity could be the smaller one
    if (current && !(capacity && capacity >= current)) return;

    if (manual) return { ...choice, automatic: true, contextWindow: manual };
  }

  return { ...choice, automatic: true };
}
