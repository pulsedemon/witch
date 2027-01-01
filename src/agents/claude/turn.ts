import { z } from 'zod';
import type {
  Query,
  SDKControlInterruptResponse,
  SDKMessage,
  SDKResultMessage,
  SDKSessionStateChangedMessage,
  SDKSystemMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { errorMessage } from '../../errors.js';
import type { InputQueue } from '../input-queue.js';
import { TurnText } from '../turn-text.js';
import { Placement } from '../placement.js';
import type {
  AgentEvent,
  ExhaustedLimit,
  ReportDelivery,
  TurnResult,
} from '../types.js';

export interface Turn {
  placement: Placement;
  started: ReturnType<typeof Promise.withResolvers<boolean>>;
  finished: ReturnType<typeof Promise.withResolvers<TurnResult>>;
  result?: TurnResult;
  interrupted: boolean;
  messages: TurnText;
  /** pending until acknowledged, so a result from Claude Code's own run can't settle the turn; generated context never returns unread. */
  inputs: Map<
    string,
    { prompt?: string; pending: boolean; contextOnly?: true; unread?: true }
  >;
  inputError?: string;
  /** a result arrived and only context-only input has started since, so the run that took it is Claude Code's own. */
  spent?: boolean;
  commandRecords: Map<string, { records: string[]; writeAttempted: boolean }>;
  initialInput?: string;
  /** Witch context precedes typed input and shares the initial input for automatic turns. */
  context?: string;
  initialReportDelivery?: ReportDelivery;
  /** keep native idle from settling the turn before the steered command's reply is queued. */
  held: boolean;
  /** the turn owns a steered shell reply through native settlement, even after the queue hold lifts. */
  shellReply?: true;
  /** native idle can precede delivery of input this turn already accepted. */
  idle: boolean;
  answer?: string;
  compaction?: true;
  recovering?: boolean;
  mixedMemory?: 'uncertain' | 'foreign';
}

interface ProvisionalRun {
  turn: Turn;
  session: string;
  inputs: Map<string, boolean>;
  owned: boolean;
}

function provisionalRun(
  turn: Turn,
  session: string,
  compact: string | undefined,
): ProvisionalRun {
  const inputs = new Map<string, boolean>();

  for (const [uuid, { pending }] of turn.inputs)
    if (pending) inputs.set(uuid, false);

  if (compact) inputs.set(compact, false);

  return { turn, session, inputs, owned: false };
}

/** a run init lists its initial batch before Claude can fold any queued input into the run. */
function confirmRunStart(
  start: ProvisionalRun,
  init: SDKSystemMessage,
): boolean {
  const uuids = 'user_message_uuids' in init && init.user_message_uuids;

  start.owned =
    init.session_id === start.session &&
    Array.isArray(uuids) &&
    uuids.length === 1 &&
    typeof uuids[0] === 'string' &&
    start.inputs.get(uuids[0]) === true;

  return start.owned;
}

export class NativeRun {
  running = false;
  lifecycle = false;
  private sessionEstablished = false;
  private acknowledgedBeforeRunning?: Turn;
  private frame?: 'init' | 'result';
  private start?: ProvisionalRun;

  constructor(private readonly pendingCompact: () => string | undefined) {}

  private checkInputs(turn: Turn, uuids: unknown): void {
    if (
      Array.isArray(uuids) &&
      uuids.some(
        (id: unknown) =>
          typeof id === 'string' &&
          !turn.inputs.has(id) &&
          id !== this.pendingCompact(),
      )
    )
      turn.mixedMemory = 'foreign';
  }

  state(
    message: SDKSessionStateChangedMessage,
    session: string,
    turn: Turn | undefined,
    ended: { succeeded: boolean; failed: boolean } | undefined,
    background: boolean,
  ): Extract<AgentEvent, { type: 'running' }> {
    const starting = message.state === 'running' && !this.running;
    this.running = message.state !== 'idle';
    this.lifecycle = true;

    if (this.running) this.sessionEstablished = true;

    if (!this.running) {
      this.acknowledgedBeforeRunning = undefined;
      this.start = undefined;
      this.frame = undefined;
    }

    const owned = turn && this.acknowledgedBeforeRunning === turn;

    const event: Extract<AgentEvent, { type: 'running' }> = {
      type: 'running',
      running: this.running,
      ...(owned && { turnOwned: true }),
      ...(ended && {
        run: ended.succeeded && !ended.failed ? 'completed' : 'unfinished',
        ...(background && { background: true }),
      }),
    };

    if (
      starting &&
      turn &&
      !owned &&
      !turn.interrupted &&
      message.session_id === session
    ) {
      const start = provisionalRun(turn, session, this.pendingCompact());

      if (start.inputs.size) {
        this.start = start;
        event.pendingTurnOwnership = () => start.owned;
      }
    }

    return event;
  }

  acknowledge(
    turn: Turn,
    uuid: string,
    state: z.infer<typeof commandLifecycle>['state'],
  ): void {
    if (state === 'started' && !this.running)
      this.acknowledgedBeforeRunning = turn;

    const start = this.start;

    if (start?.turn !== turn) return;

    if (state !== 'started') start.inputs.delete(uuid);
    else if (
      start.inputs.has(uuid) ||
      (this.frame === 'result' &&
        (turn.inputs.get(uuid)?.pending || uuid === this.pendingCompact()))
    )
      start.inputs.set(uuid, true);
  }

  private initialized(turn: Turn | undefined, message: SDKSystemMessage): void {
    if (turn && 'user_message_uuids' in message)
      this.checkInputs(turn, message.user_message_uuids);

    if (!this.running) return;

    const start = this.start;
    this.start = undefined;

    const owned =
      turn &&
      !turn.interrupted &&
      start?.turn === turn &&
      confirmRunStart(start, message);

    // Claude can open another batch without reporting idle between batches.
    if (this.frame && turn && !owned) turn.mixedMemory = 'foreign';

    this.frame = 'init';
  }

  /** only the first init can establish a different session ID. idle can leave a steer pending. */
  receive(
    turn: Turn | undefined,
    message: SDKMessage,
    session: string | undefined,
  ): boolean {
    const init = message.type === 'system' && message.subtype === 'init';

    if (init || message.type === 'result') {
      const foreign = session !== undefined && message.session_id !== session;

      if (foreign && (!init || this.sessionEstablished)) return false;

      this.sessionEstablished = true;

      if (foreign) return true;
    }

    if (init) this.initialized(turn, message);

    if (turn && message.type === 'result')
      this.checkInputs(turn, resultInputs(message));

    if (!this.running) return true;

    if (message.type === 'result') {
      if (this.frame === 'result' && turn) turn.mixedMemory ??= 'uncertain';

      this.start = undefined;
      this.frame = 'result';
    } else if (
      this.start &&
      (message.type === 'assistant' ||
        (message.type === 'stream_event' &&
          message.event.type === 'message_start') ||
        (message.type === 'user' &&
          Array.isArray(message.message.content) &&
          message.message.content.some(
            ({ type }) => type === 'tool_result',
          ))) &&
      message.parent_tool_use_id === null
    )
      this.start = undefined;

    return true;
  }

  nextBatch(turn: Turn, session: string): void {
    if (this.running && !turn.interrupted)
      this.start = provisionalRun(turn, session, this.pendingCompact());
  }
}

export function createTurn(): Turn {
  return {
    placement: new Placement(),
    started: Promise.withResolvers<boolean>(),
    finished: Promise.withResolvers<TurnResult>(),
    interrupted: false,
    messages: new TurnText(),
    inputs: new Map(),
    commandRecords: new Map(),
    held: false,
    idle: false,
  };
}

export function claudeResult(
  message: SDKResultMessage,
  answer: boolean,
  text: string,
): TurnResult {
  const success = message.subtype === 'success' && !message.is_error;

  if (success && answer && message.structured_output === undefined)
    return {
      status: 'failed',
      text: message.result,
      error: message.result || 'Claude returned no structured answer.',
    };

  return {
    status: success ? 'completed' : 'failed',
    text:
      message.subtype === 'success'
        ? answer
          ? (JSON.stringify(message.structured_output) ?? '')
          : message.result
        : text,
    ...(!success
      ? {
          error:
            message.subtype === 'success'
              ? message.result
              : message.errors.join('\n'),
        }
      : {}),
  };
}

/** an interrupt receipt can repeat a lifecycle refusal. keep each frame's records once, in submission order. */
function unreadRecords(
  turn: Turn,
  include?: (uuid: string, written: boolean) => boolean,
) {
  const unreadContext = [...turn.commandRecords].flatMap(
    ([uuid, { records, writeAttempted }]) =>
      turn.inputs.get(uuid)?.unread || include?.(uuid, writeAttempted)
        ? records
        : [],
  );

  return unreadContext.length ? { unreadContext } : {};
}

export function hasPendingInputs(turn: Turn): boolean {
  return [...turn.inputs.values()].some(({ pending }) => pending);
}

export function unreadInput(
  turn: Turn,
  cancelled: readonly string[],
): Pick<
  TurnResult,
  'unread' | 'unreadContext' | 'inputUnread' | 'contextUnread'
> {
  if (cancelled.includes(reportInput(turn)!)) reportsUnread(turn);

  return {
    unread: [...turn.inputs].flatMap(([uuid, { prompt }]) =>
      prompt !== undefined && cancelled.includes(uuid) ? [prompt] : [],
    ),
    ...(turn.context && cancelled.includes(turn.context)
      ? { contextUnread: true }
      : {}),
    ...(cancelled.includes(turn.initialInput!) ? { inputUnread: true } : {}),
    ...unreadRecords(turn, (uuid) => cancelled.includes(uuid)),
  };
}

/** the native interrupt still owns the context receipt when only the typed prompt was stopped. */
export function awaitingContextReceipt(turn: Turn): boolean {
  return (
    turn.interrupted &&
    !!turn.context &&
    turn.commandRecords.get(turn.context)?.writeAttempted === true &&
    turn.commandRecords.get(turn.initialInput!)?.writeAttempted === false
  );
}

export function interruptResult(
  turn: Turn,
  receipt?: SDKControlInterruptResponse,
): TurnResult {
  return {
    status: 'interrupted',
    text: turn.messages.text,
    ...(receipt?.still_queued.some((uuid) => turn.inputs.has(uuid)) && {
      error: unverifiedInput,
    }),
    ...unreadInput(turn, receipt?.cancelled ?? []),
    ...(awaitingContextReceipt(turn) && unwrittenInput(turn)),
  };
}

export function unwrittenInput(
  turn: Turn,
): Pick<TurnResult, 'unread' | 'unreadContext' | 'inputUnsent'> {
  const inputUnsent =
    turn.initialInput !== undefined &&
    turn.commandRecords.get(turn.initialInput)?.writeAttempted === false;

  if (turn.commandRecords.get(reportInput(turn)!)?.writeAttempted === false)
    reportsUnread(turn);

  // input goes in order, so what was steered behind unwritten input is unwritten too
  const unread = inputUnsent
    ? [...turn.inputs.values()].flatMap(({ prompt, pending }) =>
        pending && prompt !== undefined ? [prompt] : [],
      )
    : [];

  return {
    ...(unread.length ? { unread } : {}),
    ...unreadRecords(turn, (_, written) => !written),
    ...(inputUnsent ? { inputUnsent } : {}),
  };
}

/** an interrupt receipt proves which waiting prompts can move without replaying consumed input. */
export async function recoverInput(
  turn: Turn,
  input: InputQueue<SDKUserMessage>,
  interrupt: (turn: Turn) => ReturnType<Query['interrupt']>,
): Promise<TurnResult> {
  try {
    await input.flush();
    const receipt = await interrupt(turn);
    const unread = unreadInput(turn, receipt?.cancelled ?? []);
    const inputUnread = unread.inputUnread;

    if (!inputUnread && !turn.result)
      return {
        status: 'failed',
        text: turn.messages.text,
        error: unknownInput,
        ...unread,
      };

    return {
      ...(inputUnread
        ? {
            status: 'failed' as const,
            text: '',
            exhausted: true as const,
          }
        : idleResult(turn, undefined)),
      ...unread,
    };
  } catch (error) {
    return {
      status: 'failed',
      text: turn.messages.text,
      error: errorMessage(error),
    };
  }
}

export function resultInputs(
  message: SDKResultMessage,
): (string | undefined)[] {
  return message.user_message_uuids ?? [message.user_message_uuid];
}

/** an unrelated result can belong to a writer sharing the open turn’s memory checkout. */
export function correlateResult(
  turn: Turn | undefined,
  uuids: (string | undefined)[],
): boolean {
  if (!turn) return false;

  const matched = uuids.filter(
    (uuid) => uuid !== undefined && turn.inputs.has(uuid),
  ).length;

  if (!matched || matched !== uuids.length) turn.mixedMemory ??= 'uncertain';

  return matched > 0;
}

/** familiar reports ride on the context message when a typed send has one. */
function reportInput(turn: Turn): string | undefined {
  return turn.context ?? turn.initialInput;
}

/** reports whose receipt is unconfirmed are unread when the message carrying them was unsent or confirmed cancelled. */
function reportsUnread(turn: Turn): void {
  if (turn.initialReportDelivery === 'unconfirmed')
    turn.initialReportDelivery = 'unread';
}

export function recordResult(
  turn: Turn,
  result: TurnResult,
  uuids: (string | undefined)[],
  messageLifecycle: boolean,
): void {
  if (turn.initialReportDelivery && uuids.includes(reportInput(turn)))
    turn.initialReportDelivery = 'consumed';

  if (messageLifecycle)
    for (const uuid of uuids) {
      const input = uuid === undefined ? undefined : turn.inputs.get(uuid);

      if (!input) continue;

      input.pending = false;

      if (result.status !== 'completed' && !turn.interrupted)
        turn.inputError ??= result.error;
    }

  if (
    turn.context &&
    turn.context !== turn.initialInput &&
    uuids.every((uuid) => uuid === turn.context)
  )
    return;

  // Claude Code answers an interrupt with an error result whose text is its own diagnostic
  turn.result =
    turn.interrupted && result.status !== 'completed'
      ? { status: 'interrupted', text: result.text }
      : result;
}

export function idleResult(
  turn: Turn,
  rejected: ExhaustedLimit | undefined,
): TurnResult {
  return {
    ...(turn.inputError !== undefined
      ? {
          status: 'failed',
          text: turn.result?.text ?? '',
          error: turn.inputError,
        }
      : turn.result!),
    ...(turn.result?.status === 'failed' && !turn.interrupted && rejected
      ? { exhausted: true, limit: rejected }
      : {}),
  };
}

export const commandLifecycle = z.object({
  type: z.literal('command_lifecycle'),
  session_id: z.string(),
  command_uuid: z.string(),
  state: z.enum([
    'queued',
    'started',
    'completed',
    'cancelled',
    'discarded',
    'refused',
  ]),
});

export function reportDisposition(
  state: Exclude<z.infer<typeof commandLifecycle>['state'], 'queued'>,
): ReportDelivery {
  if (state === 'started' || state === 'completed') return 'consumed';

  // Claude can cancel an input it already consumed.
  return state === 'cancelled' ? 'unconfirmed' : 'unread';
}

/** the launch can acknowledge its first input before init advertises acknowledgements. */
export function acknowledgeInput(
  turn: Turn,
  uuid: string,
  state: z.infer<typeof commandLifecycle>['state'],
  run: NativeRun,
): boolean {
  const input = turn.inputs.get(uuid);

  if (!input || state === 'queued') return false;

  run.acknowledge(turn, uuid, state);
  const delivery = reportDisposition(state);

  if (delivery === 'unread' && input.pending) input.unread = true;

  if (
    uuid === reportInput(turn) &&
    turn.initialReportDelivery &&
    turn.initialReportDelivery !== 'consumed'
  )
    turn.initialReportDelivery = delivery;

  if (state === 'started' && input.pending) {
    turn.spent =
      input.contextOnly === true && (turn.spent === true || !!turn.result);

    turn.result = undefined;
  }

  input.pending = false;

  if (
    delivery !== 'consumed' &&
    !turn.interrupted &&
    !input.contextOnly &&
    !(turn.recovering && state === 'cancelled')
  )
    turn.inputError ??= `Claude ${state} a prompt`;

  return true;
}

/** an interrupt decides the outcome while the report receipt and memory ownership describe the native result. */
export function resolveTurn(
  turn: Turn,
  result: TurnResult,
  sessionLifecycle: boolean,
): void {
  const delivery = turn.initialReportDelivery;
  turn.placement.stop();

  turn.finished.resolve({
    ...result,
    ...(!result.unreadContext && unreadRecords(turn)),
    ...(turn.inputs.get(turn.initialInput!)?.unread && { inputUnread: true }),
    ...(turn.inputs.get(turn.context!)?.unread && { contextUnread: true }),
    ...(turn.interrupted && { status: 'interrupted' }),
    ...(((result.exhausted && (turn.mixedMemory || !sessionLifecycle)) ||
      (result.status === 'completed' && turn.mixedMemory === 'foreign')) && {
      mixedMemory: true,
    }),
    ...(delivery && { familiarReportDelivery: delivery }),
  });
}

const unverifiedInput =
  'Queued input consumption could not be verified. Resume explicitly.';

const unknownInput = `Claude ran out of usage. ${unverifiedInput}`;

/** names usage only for a run whose exhaustion was confirmed; otherwise the end reason says why the turn ended. */
export const unverifiedEnd = (
  { exhausted }: { exhausted: boolean },
  reason: string,
) => `${exhausted ? unknownInput : unverifiedInput} ${reason}`;

export function pendingInput(turn: Turn | undefined): boolean {
  return (
    !!turn?.initialInput && turn.inputs.get(turn.initialInput)?.pending === true
  );
}

export function uncertainInput(turn: Turn | undefined): boolean {
  return (
    pendingInput(turn) &&
    turn!.commandRecords.get(turn!.initialInput!)?.writeAttempted !== false
  );
}
