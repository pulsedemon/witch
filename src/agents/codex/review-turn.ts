import { z } from 'zod';
import type { AgentEvent, TurnResult } from '../types.js';

/** what a review turn records about which turn Codex started, answered and completed. */
export interface ReviewTurn {
  id?: string;
  /** the dispatch reply and start notification, which must name the same turn. */
  repliedId?: string;
  notifiedId?: string;
  reviewAnswers?: Map<
    string,
    { text: string; model?: string; explicit: boolean }
  >;
  reviewModels?: Map<string, string>;
  reviewInitialModel?: string;
}

/** a read-only review fails when Codex leaves its dispatch unacknowledged this long. */
export const reviewDispatchDeadline = {
  milliseconds: 120_000,
  message: 'Codex did not acknowledge the review turn within 120 seconds.',
};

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

const answerPhase = z
  .enum(['commentary', 'partial_answer', 'final_answer'])
  .nullish();

const summaryItems = z.array(
  z.union([
    z.object({
      type: z.literal('agentMessage'),
      text: z.string(),
      phase: answerPhase,
    }),
    z.object({ type: z.string().refine((type) => type !== 'agentMessage') }),
  ]),
);

/**
 * Codex's completion summary repeats the turn's last unphased or final answer. a summarized final answer, or an
 * unphased one when Witch kept no explicit answer, must match the captured answer; Witch keeps an explicit answer
 * over a later unphased message.
 */
function checkReviewSummary(
  items: unknown,
  captured?: { text: string; explicit: boolean },
): void {
  const parsed = summaryItems.safeParse(items);

  if (!parsed.success)
    throw new Error('Witch could not read Codex’s completion summary.');

  const summary = parsed.data
    .flatMap((item) => ('text' in item ? [item] : []))
    .at(-1);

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

/** Codex retries an error only when it says so; a final one fails the turn, so a review that still completes contradicts it. */
export function reportReviewError(
  data: Record<string, unknown>,
  emit: (event: AgentEvent) => void,
): void {
  const { message } = z.object({ message: z.string() }).parse(data.error);

  if (typeof data.willRetry !== 'boolean')
    throw new Error('Codex did not say whether it retries the review error.');

  emit(
    data.willRetry
      ? { type: 'notice', text: message }
      : {
          type: 'notice',
          text: `Codex reported a native error during the review: ${message}`,
          protocolError: true,
        },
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

const reviewMessage = z.object({ text: z.string(), phase: answerPhase });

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

type ReviewMessage = NonNullable<ReturnType<typeof readReviewMessage>>;

/** an explicit final answer wins; an unphased nonblank message counts until one arrives. */
function answers(turn: ReviewTurn, { text, phase, turnId }: ReviewMessage) {
  return (
    phase === 'final_answer' ||
    (phase == null &&
      !!text.trim() &&
      !turn.reviewAnswers?.get(turnId)?.explicit)
  );
}

export function recordReviewAnswer(turn: ReviewTurn, message: ReviewMessage) {
  const { text, phase, turnId } = message;

  if (answers(turn, message))
    turn.reviewAnswers?.set(turnId, {
      text,
      model: turn.reviewModels?.get(turnId) ?? turn.reviewInitialModel,
      explicit: phase === 'final_answer',
    });
}

/** a completed review's answer cannot change afterward, though Codex may repeat it. */
export function checkLateReviewAnswer(
  turn: ReviewTurn,
  message: ReviewMessage,
): void {
  if (
    answers(turn, message) &&
    message.text !== turn.reviewAnswers?.get(message.turnId)?.text
  )
    throw new Error(
      'Codex changed the answer of an already completed review turn.',
    );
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

  const answer = turn.id ? turn.reviewAnswers?.get(turn.id) : undefined;

  return (
    answer && {
      ...result,
      reviewAnswer: { text: answer.text, model: answer.model },
    }
  );
}

/** whether a completion ends the dispatched review turn, which Witch must already know; a later completion of the reviewed turn must still agree with its answer. */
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
