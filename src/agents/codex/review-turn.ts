import { z } from 'zod';
import type { TurnResult } from '../types.js';

/** what a review turn records about which turn Codex started, answered and completed. */
export interface ReviewTurn {
  id?: string;
  /** the dispatch reply and start notification, which must name the same turn. */
  repliedId?: string;
  notifiedId?: string;
  completedId?: string;
  reviewAnswers?: Map<
    string,
    { text: string; model?: string; explicit: boolean }
  >;
  reviewModels?: Map<string, string>;
  reviewInitialModel?: string;
}

const reviewTurn = z.object({
  threadId: z.string().min(1),
  turn: z.object({
    id: z.string().min(1),
    status: z.unknown().optional(),
    error: z.unknown().optional(),
  }),
});

const reviewTurnStatus = z.enum([
  'inProgress',
  'completed',
  'interrupted',
  'failed',
]);

export function checkReviewTurn(
  data: unknown,
  method: 'turn/started' | 'turn/completed',
  reviewedTurn?: string,
): void {
  const parsed = reviewTurn.safeParse(data);

  if (!parsed.success)
    throw new Error(
      `Codex did not identify the ${method.slice('turn/'.length)} review thread and turn.`,
    );

  const { turn } = parsed.data;
  const status = reviewTurnStatus.safeParse(turn.status);
  const starting = method === 'turn/started';

  if (!status.success || starting !== (status.data === 'inProgress'))
    throw new Error(
      `Codex did not report ${starting ? 'an in-progress' : 'a terminal'} review turn status.`,
    );

  const failure =
    (starting || status.data === 'completed') && turn.error != null
      ? `Codex reported a native error on a ${starting ? 'started' : 'completed'} review turn.`
      : turn.id === reviewedTurn && (starting || status.data !== 'completed')
        ? 'Codex changed the outcome of an already completed review turn.'
        : undefined;

  if (failure) {
    const native = z.object({ message: z.string() }).safeParse(turn.error);

    throw new Error([failure, native.data?.message].filter(Boolean).join(' '));
  }
}

/** the dispatch reply and the start notification each name the review turn once, and the same one. */
export function recordReviewStart(
  turn: ReviewTurn,
  source: 'repliedId' | 'notifiedId',
  id: string,
): void {
  if (
    [turn.repliedId, turn.notifiedId].some(
      (known) => known !== undefined && known !== id,
    ) ||
    turn[source] !== undefined
  )
    throw new Error('Codex identified more than one dispatched review turn.');

  turn[source] = id;
}

const summaryMessage = z.object({
  type: z.literal('agentMessage'),
  text: z.string(),
  phase: z.string().nullish(),
});

/** Codex's completion summary repeats the turn's last answer; a different one contradicts the answer Witch captured. */
function checkReviewSummary(
  items: unknown,
  captured?: { text: string; explicit: boolean },
): void {
  const summary = Array.isArray(items)
    ? items.flatMap((item) => summaryMessage.safeParse(item).data ?? []).at(-1)
    : undefined;

  // Codex summarizes a later unphased message over an explicit final answer, which Witch keeps
  if (
    summary &&
    captured &&
    (summary.phase === 'final_answer' || !captured.explicit) &&
    summary.text !== captured.text
  )
    throw new Error(
      'Codex completed the review with a different final answer than it sent.',
    );
}

/** a review reroute names its model, thread and turn. */
export function readReviewReroute(data: Record<string, unknown>) {
  const { threadId, turnId, toModel } = data;

  if (typeof toModel !== 'string' || !toModel)
    throw new Error('Witch could not read the model in Codex’s reroute.');

  if (
    typeof threadId !== 'string' ||
    !threadId ||
    typeof turnId !== 'string' ||
    !turnId
  )
    throw new Error(
      'Codex did not identify the thread and turn for its reroute.',
    );

  return { threadId, turnId, toModel };
}

const reviewMessage = z.object({
  text: z.string(),
  phase: z.enum(['commentary', 'partial_answer', 'final_answer']).nullish(),
});

const messageTurn = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
});

/** a completed review message with its thread and turn, or undefined when Codex sent a malformed one. */
export function readReviewMessage(
  item: Record<string, unknown>,
  id: string,
  data: Record<string, unknown>,
) {
  const message = reviewMessage.safeParse(item);
  const turn = messageTurn.safeParse(data);

  return id && message.success && turn.success
    ? { ...message.data, ...turn.data }
    : undefined;
}

/** an explicit final answer wins; an unphased nonblank message counts until one arrives. */
export function recordReviewAnswer(
  turn: ReviewTurn,
  { text, phase, turnId }: NonNullable<ReturnType<typeof readReviewMessage>>,
): void {
  if (
    phase === 'final_answer' ||
    (phase == null && text.trim() && !turn.reviewAnswers?.get(turnId)?.explicit)
  )
    turn.reviewAnswers?.set(turnId, {
      text,
      model: turn.reviewModels?.get(turnId) ?? turn.reviewInitialModel,
      explicit: phase === 'final_answer',
    });
}

/** a completed review returns its answer only when its start, answer and completion name the dispatched turn. */
export function reviewTurnResult(
  turn: ReviewTurn,
  result: TurnResult,
): TurnResult | undefined {
  if (result.status !== 'completed') return;

  if (turn.notifiedId === undefined)
    return {
      ...result,
      status: 'failed',
      error: 'Codex did not report starting the dispatched review turn.',
    };

  const answer =
    turn.id && turn.id === turn.completedId
      ? turn.reviewAnswers?.get(turn.id)
      : undefined;

  return (
    answer && {
      ...result,
      reviewAnswer: { text: answer.text, model: answer.model },
    }
  );
}

/** whether a completion ends the dispatched review turn, which Witch must already know. */
export function reviewCompletes(
  turn: ReviewTurn,
  completed: Record<string, unknown>,
): boolean {
  if (!turn.id)
    throw new Error(
      'Codex completed a turn before identifying the dispatched review turn.',
    );

  if (completed.id !== turn.id) return false;

  if (completed.status === 'completed')
    checkReviewSummary(completed.items, turn.reviewAnswers?.get(turn.id));

  return true;
}
