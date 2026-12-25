import { z } from 'zod';
import { findingsReceipt } from '../../core/review/findings-tool.js';
import type { AgentEvent, TurnResult } from '../types.js';

/** what a review turn records about which turn Codex started, answered and completed. */
export interface ReviewTurn {
  id?: string;
  /** the dispatch reply and start notification, which must name the same turn. */
  repliedId?: string;
  notifiedId?: string;
  reviewAnswers?: Map<
    string,
    { id: string; text: string; model?: string; explicit: boolean }
  >;
  reviewModels?: Map<string, string>;
  reviewInitialModel?: string;
  /** the model each findings tool call started on, by item ID, which a later reroute doesn't change. */
  reviewCallModels?: Map<string, string | undefined>;
  /** the findings tool calls of this turn that Witch's tool answered with a receipt, by that receipt. */
  reviewReports?: { receipt: string; model: string }[];
  /** the last message per turn that Codex repeats in its completion summary. */
  summaries?: Map<string, CompletedMessage>;
  /** every completed message by item ID, which a repeat cannot change. */
  completedMessages?: Map<string, CompletedMessage>;
}

interface CompletedMessage {
  id: string;
  text: string;
  phase: NonNullable<z.infer<typeof answerPhase>> | null;
}

const dispatchDeadlineMs = 120_000;

/** a read-only review fails when Codex leaves its dispatch unacknowledged this long. */
export const reviewDispatchDeadline = {
  milliseconds: dispatchDeadlineMs,
  message: `Codex did not acknowledge the review turn within ${dispatchDeadlineMs / 1000} seconds.`,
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

/** Codex summarizes a completed turn with its last final or unphased nonblank message as sent, or with nothing when it sent none. */
const summaryItems = z
  .array(
    z.object({
      type: z.literal('agentMessage'),
      id: z.string(),
      text: z.string(),
      phase: answerPhase,
    }),
  )
  .max(1);

function checkReviewSummary(items: unknown, expected?: CompletedMessage): void {
  const parsed = summaryItems.safeParse(items);

  if (!parsed.success)
    throw new Error('Witch could not read Codex’s completion summary.');

  const [summary] = parsed.data;

  if (summary ? !sameMessage(expected, summary) : expected)
    throw new Error(
      'Codex completed the review with a different final answer than it sent.',
    );
}

function sameMessage(
  expected: CompletedMessage | undefined,
  { id, text, phase }: { id: string; text: string; phase?: string | null },
) {
  return (
    expected?.id === id &&
    expected.text === text &&
    expected.phase === (phase ?? null)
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
    ? { id, ...message.data, ...turn.data }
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

/** the message Codex would repeat in its summary: the last final or unphased one with text. */
function summarizes({ text, phase }: ReviewMessage) {
  return (phase === 'final_answer' || phase == null) && !!text.trim();
}

/** a new message's record, or undefined for a repeat, which must match its record and changes nothing. */
function recordMessage(turn: ReviewTurn, message: ReviewMessage) {
  const { id, text, phase } = message;
  const earlier = turn.completedMessages?.get(id);

  if (earlier) {
    if (!sameMessage(earlier, message))
      throw new Error('Codex changed a completed review message.');

    return;
  }

  const recorded = { id, text, phase: phase ?? null };
  (turn.completedMessages ??= new Map()).set(id, recorded);

  return recorded;
}

export function recordReviewAnswer(turn: ReviewTurn, message: ReviewMessage) {
  const { text, phase, turnId } = message;
  const recorded = recordMessage(turn, message);

  if (!recorded) return;

  if (summarizes(message)) (turn.summaries ??= new Map()).set(turnId, recorded);

  if (answers(turn, message))
    turn.reviewAnswers?.set(turnId, {
      id: message.id,
      text,
      model: turn.reviewModels?.get(turnId) ?? turn.reviewInitialModel,
      explicit: phase === 'final_answer',
    });
}

/** after completion a repeat must match its message, and a new final or summarized message contradicts the answer. */
export function checkLateReviewAnswer(
  turn: ReviewTurn,
  message: ReviewMessage,
): void {
  if (
    recordMessage(turn, message) &&
    (summarizes(message) || message.phase === 'final_answer')
  )
    throw new Error(
      'Codex changed the answer of an already completed review turn.',
    );
}

const findingsCall = z.object({
  server: z.string(),
  tool: z.literal('report_findings'),
  status: z.string().optional(),
  result: z
    .object({ content: z.array(z.object({ text: z.unknown() }).passthrough()) })
    .nullish(),
});

/** records a findings tool call at its start and, once Witch's tool acknowledged it, with the model it started on. */
export function recordReviewCall(
  turn: ReviewTurn,
  item: Record<string, unknown>,
  id: string,
  turnId: unknown,
  method: string,
  server: string | undefined,
): void {
  const call = findingsCall.safeParse(item);

  if (
    !call.success ||
    call.data.server !== server ||
    typeof turnId !== 'string' ||
    turnId !== turn.id
  )
    return;

  if (method !== 'item/completed') {
    (turn.reviewCallModels ??= new Map()).set(
      id,
      turn.reviewModels?.get(turnId) ?? turn.reviewInitialModel,
    );

    return;
  }

  // a call that failed or that the tool rejected carries no receipt
  const receipt =
    call.data.status === 'completed'
      ? call.data.result?.content
          .map(({ text }) => findingsReceipt(text))
          .find(Boolean)
      : undefined;

  // a call Witch saw complete without its start has no known model
  const model = turn.reviewCallModels?.get(id);

  if (receipt && model) (turn.reviewReports ??= []).push({ receipt, model });
}

/** a completed review returns its captured answer once Codex reported starting the dispatched turn; reviewCompletes matched its completion. */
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

  const answer = turn.reviewAnswers?.get(turn.id!);
  const reviewReports = turn.reviewReports;

  if (!answer && !reviewReports) return;

  return {
    ...result,
    ...(answer && { reviewAnswer: { text: answer.text, model: answer.model } }),
    ...(reviewReports && { reviewReports }),
  };
}

/** whether a completion ends the review turn, which Witch must already know, and agrees with the turn's last answer. */
export function reviewCompletes(
  turn: ReviewTurn,
  completed: Record<string, unknown>,
): boolean {
  if (!turn.id)
    throw new Error(
      'Codex completed a turn before identifying the dispatched review turn.',
    );

  if (completed.id !== turn.id) return false;

  if (completed.status === 'completed') {
    const summary = turn.summaries?.get(turn.id);
    checkReviewSummary(completed.items, summary);

    // the receipt carries the captured answer, so Codex must confirm that message
    if (summary && turn.reviewAnswers?.get(turn.id)?.id !== summary.id)
      throw new Error(
        'Codex completed the review with a different final answer than it sent.',
      );
  }

  return true;
}
