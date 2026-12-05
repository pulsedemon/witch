import { z } from 'zod';
import type {
  Query,
  SDKResultMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { errorMessage } from '../../errors.js';
import type { InputQueue } from '../input-queue.js';
import { TurnText } from '../turn-text.js';
import type {
  AgentEvent,
  ExhaustedLimit,
  ReportDelivery,
  TurnResult,
} from '../types.js';

export interface Turn {
  started: ReturnType<typeof Promise.withResolvers<boolean>>;
  finished: ReturnType<typeof Promise.withResolvers<TurnResult>>;
  result?: TurnResult;
  interrupted: boolean;
  messages: TurnText;
  /** pending until acknowledged, so a result from Claude Code's own run can't settle the turn; generated context never returns unread. */
  inputs: Map<
    string,
    { prompt?: string; pending: boolean; contextOnly?: true }
  >;
  inputError?: string;
  commandRecords: Map<string, { records: string[]; writeAttempted: boolean }>;
  initialInput?: string;
  initialReportDelivery?: ReportDelivery;
  /** keep native idle from settling the turn before the steered command's reply is queued. */
  held: boolean;
  /** native idle can precede delivery of input this turn already accepted. */
  idle: boolean;
  answer?: string;
  compaction?: true;
  exhausting?: boolean;
  mixedMemory?: true;
  /** a Witch input was acknowledged as started before this native run. */
  ownsRun?: boolean;
}

export function createTurn(): Turn {
  return {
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

export function unreadInput(
  turn: Turn,
  queued: readonly string[],
): Pick<TurnResult, 'unread' | 'unreadContext' | 'inputUnread'> {
  const unreadContext = queued.flatMap(
    (uuid) => turn.commandRecords.get(uuid)?.records ?? [],
  );

  return {
    unread: queued.flatMap((uuid) => turn.inputs.get(uuid)?.prompt ?? []),
    ...(queued.includes(turn.initialInput!) ? { inputUnread: true } : {}),
    ...(unreadContext.length ? { unreadContext } : {}),
  };
}

export function unwrittenInput(
  turn: Turn,
): Pick<TurnResult, 'unread' | 'unreadContext' | 'inputUnsent'> {
  const unreadContext = [...turn.commandRecords.values()].flatMap(
    ({ records, writeAttempted }) => (writeAttempted ? [] : records),
  );

  const inputUnsent =
    turn.initialInput !== undefined &&
    turn.commandRecords.get(turn.initialInput)?.writeAttempted === false;

  // input goes in order, so what was steered behind unwritten input is unwritten too
  const unread = inputUnsent
    ? [...turn.inputs.values()].flatMap(({ prompt, pending }) =>
        pending && prompt !== undefined ? [prompt] : [],
      )
    : [];

  return {
    ...(unread.length ? { unread } : {}),
    ...(unreadContext.length ? { unreadContext } : {}),
    ...(inputUnsent ? { inputUnsent } : {}),
  };
}

/** an interrupt receipt proves which waiting prompts can move without replaying consumed input. */
export async function recoverInput(
  turn: Turn,
  input: InputQueue<SDKUserMessage>,
  interrupt: Query['interrupt'],
): Promise<TurnResult> {
  try {
    await input.flush();
    const receipt = await interrupt();
    const unread = unreadInput(turn, receipt?.still_queued ?? []);
    const inputUnread = unread.inputUnread;

    if (!inputUnread && !turn.result) throw new Error(unknownInput);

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

  const correlated = uuids.some(
    (uuid) => uuid !== undefined && turn.inputs.has(uuid),
  );

  if (!correlated) turn.mixedMemory = true;

  return correlated;
}

export function recordResult(
  turn: Turn,
  result: TurnResult,
  uuids: (string | undefined)[],
  messageLifecycle: boolean,
): void {
  if (turn.initialReportDelivery && uuids.includes(turn.initialInput))
    turn.initialReportDelivery = 'consumed';

  if (messageLifecycle)
    for (const uuid of uuids) {
      const input = uuid === undefined ? undefined : turn.inputs.get(uuid);

      if (!input) continue;

      input.pending = false;

      if (result.status !== 'completed' && !turn.interrupted)
        turn.inputError ??= result.error;
    }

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

export function acknowledgeInput(
  turn: Turn,
  uuid: string,
  state: z.infer<typeof commandLifecycle>['state'],
  running: boolean,
): boolean {
  const input = turn.inputs.get(uuid);

  if (!input || state === 'queued') return false;

  const delivery = reportDisposition(state);

  if (
    uuid === turn.initialInput &&
    turn.initialReportDelivery &&
    turn.initialReportDelivery !== 'consumed'
  )
    turn.initialReportDelivery = delivery;

  if (state === 'started') {
    if (!running) turn.ownsRun = true;

    if (input.pending) turn.result = undefined;
  }

  input.pending = false;

  if (delivery !== 'consumed' && !turn.interrupted && !input.contextOnly)
    turn.inputError ??= `Claude ${state} a prompt`;

  return true;
}

export function runningEvent(
  running: boolean,
  owned: boolean,
  ended: { succeeded: boolean; failed: boolean } | undefined,
  background: boolean,
): Extract<AgentEvent, { type: 'running' }> {
  return {
    type: 'running',
    running,
    ...(running && owned && { turnOwned: true }),
    ...(ended && {
      run: ended.succeeded && !ended.failed ? 'completed' : 'unfinished',
      ...(background && { background: true }),
    }),
  };
}

/** an interrupt decides the outcome while the report receipt and memory ownership describe the native result. */
export function resolveTurn(
  turn: Turn,
  result: TurnResult,
  sessionLifecycle: boolean,
): void {
  const delivery = turn.initialReportDelivery;

  turn.finished.resolve({
    ...result,
    ...(turn.interrupted && { status: 'interrupted' }),
    ...(result.exhausted &&
      (turn.mixedMemory || !sessionLifecycle) && { mixedMemory: true }),
    ...(delivery && {
      familiarReportDelivery:
        delivery === 'unconfirmed' && (result.inputUnsent || result.inputUnread)
          ? 'unread'
          : delivery,
    }),
  });
}

export const unknownInput =
  'Claude ran out of usage; queued input consumption could not be verified. Resume explicitly.';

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
