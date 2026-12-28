import { familiarReportPrompt } from '../familiar-report.js';
import { randomUUID } from 'node:crypto';
import { Placement } from '../placement.js';
import { TurnText } from '../turn-text.js';
import { errorMessage } from '../../errors.js';
import { readTurnStart } from './items.js';
import {
  recordReviewStart,
  reviewDispatchDeadline,
  type ReviewTurn,
} from './review-turn.js';
import type {
  AgentEvent,
  ReportDelivery,
  SendOptions,
  SessionInfo,
  SessionOptions,
  TurnResult,
} from '../types.js';
import { RpcResponseError, type JsonRpc } from './json-rpc.js';

export interface Turn extends ReviewTurn {
  placement: Placement;
  started: PromiseWithResolvers<string>;
  finished: PromiseWithResolvers<TurnResult>;
  messages: TurnText;
  interrupted: boolean;
  /** the `turn/interrupt` request in flight, which a user's stop and Witch's own share. */
  interruptRequest?: Promise<void>;
  /** Codex accepted an interrupt of this turn, recorded as that reply's line arrives. */
  interruptAccepted?: true;
  submitted: boolean;
  compaction?: { item?: string; completed: boolean };
  /** automatic compactions in a row with no model item between them. */
  compactions: number;
  /** the compaction and model items already counted, so an item's later frames count once. */
  counted: Set<string>;
  /** why Witch stops the turn itself, reported as its failure when that stop is what ends it. */
  stalled?: string;
  /** the compaction guard initiated process shutdown for this turn. */
  stallEscalated?: true;
  /** the user's `!` command this turn runs, as typed. */
  command?: string;
}

export function createTurn(reviewModel?: string): Turn {
  return {
    placement: new Placement(),
    started: Promise.withResolvers<string>(),
    finished: Promise.withResolvers<TurnResult>(),
    messages: new TurnText(),
    ...(reviewModel !== undefined && {
      reviewAnswers: new Map(),
      reviewModels: new Map(),
      reviewInitialModel: reviewModel,
    }),
    interrupted: false,
    submitted: false,
    compactions: 0,
    counted: new Set(),
  };
}

/** whether a stop, the user's or Witch's own, is ending the turn. */
export function stopping(turn: Turn): boolean {
  return turn.interrupted || turn.stalled !== undefined;
}

/**
 * asks Codex to interrupt the turn, joining a request already in flight. rejects only with Codex's refusal.
 * `interruptAccepted` records an acceptance before the next frame.
 */
export function requestInterrupt(
  rpc: JsonRpc,
  threadId: string,
  turn: Turn,
): Promise<void> {
  return (turn.interruptRequest ??= rpc
    .request(
      'turn/interrupt',
      { threadId, turnId: turn.id },
      {
        accept: () => {
          turn.interruptAccepted = true;
        },
        // a stop waiting on a running turn still gets a late refusal. once the turn ends Codex may never answer
        deadline: {
          until: turn.finished.promise,
          message: 'Codex did not answer turn/interrupt.',
          optionalReply: true,
        },
      },
    )
    .then(
      () => {},
      (error: unknown) => {
        if (error instanceof RpcResponseError) throw error;
      },
    )
    .finally(() => {
      turn.interruptRequest = undefined;
    }));
}

export interface SteeringInput {
  text: string;
  images?: readonly string[];
  report?: true;
  onWrite?: () => void;
}

/** context injection persists even when a later check cancels turn/start. */
export async function prepareInput(
  rpc: JsonRpc,
  threadId: string,
  options: SendOptions,
  receipt: Pick<TurnResult, 'contextUnread'>,
  placement: Placement,
  active: () => boolean,
  recordHistory: () => void,
): Promise<readonly string[] | false> {
  const { canStart, canInjectContext, onWrite } = options;
  let { context } = options;

  if (context !== undefined) {
    if (canStart && !(await placement.wait(() => canStart('context'))))
      return false;

    for (;;) {
      if (!active()) return false;

      if (canInjectContext && !(await placement.wait(canInjectContext)))
        return false;

      if (!active() || options.canDispatch?.() === false) return false;

      const refresh = options.refreshContext?.();

      if (!refresh) break;

      const rebuilt = await placement.wait(() => refresh);

      if (rebuilt === false) return false;

      context = rebuilt;
    }

    await rpc
      .request(
        'thread/inject_items',
        {
          threadId,
          items: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: context }],
            },
          ],
        },
        { onWrite: () => onWrite?.('context') },
      )
      .catch((error: unknown) => {
        if (error instanceof RpcResponseError && error.refused)
          receipt.contextUnread = true;

        throw error;
      });

    recordHistory();
  }

  const { familiarReports, canStart: start } = placement.reports(
    options,
    context !== undefined,
  );

  const reports =
    typeof familiarReports === 'function'
      ? await familiarReports()
      : (familiarReports ?? []);

  if (reports !== false && start && !(await placement.wait(start)))
    return false;

  return reports;
}

/** Codex bounds each context value at 4000 UTF-8 bytes. a Unicode scalar takes at most four. */
function reportContext(reports: readonly string[]) {
  if (!reports.length) return undefined;

  const batch = randomUUID();
  const entries: Record<string, { kind: 'untrusted'; value: string }> = {};
  let part = 0;

  for (const report of reports) {
    for (const [value] of report.matchAll(/.{1,1000}/gsu)) {
      // Codex sorts opaque keys and deduplicates unchanged entries across turns.
      const index = String(++part).padStart(10, '0');

      entries[`familiar_report_${batch}_${index}`] = {
        kind: 'untrusted',
        value,
      };
    }
  }

  return entries;
}

export function reportErrorDelivery(error: unknown): ReportDelivery {
  return error instanceof RpcResponseError && error.refused
    ? 'unread'
    : 'unconfirmed';
}

function turnInput(
  text: string,
  images: readonly string[],
  skill?: { name: string; path: string },
) {
  return [
    { type: 'text', text, text_elements: [] },
    ...(skill ? [{ type: 'skill', ...skill }] : []),
    ...images.map((path) => ({ type: 'localImage', path })),
  ];
}

export function startInput(
  rpc: JsonRpc,
  turn: Turn,
  {
    thread,
    prompt,
    input,
    path,
    reports,
    receipt,
    info,
    review,
    answer,
  }: {
    thread: string;
    prompt: string;
    input: SendOptions;
    path?: string;
    reports: readonly string[];
    receipt: Pick<TurnResult, 'familiarReportDelivery'>;
    info: SessionInfo;
    review?: string;
    answer: SessionOptions['answer'];
  },
) {
  return rpc.request(
    'turn/start',
    {
      threadId: thread,
      additionalContext: reportContext(reports),
      input: turnInput(
        prompt,
        input.images ?? [],
        input.skill && path ? { name: input.skill.name, path } : undefined,
      ),
      effort: info.effort,
      ...(answer && { outputSchema: answer.outputSchema }),
    },
    {
      onWrite() {
        input.onWrite?.('input');
        turn.submitted = true;

        if (reports.length) receipt.familiarReportDelivery = 'unconfirmed';
        else delete receipt.familiarReportDelivery;
      },
      // a notification in the reply's chunk must already see the turn id.
      accept(reply) {
        const id = readTurnStart(reply, review && info.id);

        if (review) recordReviewStart(turn, 'repliedId', id);

        turn.id = id;
        turn.started.resolve(id);

        if (reports.length) receipt.familiarReportDelivery = 'consumed';
      },
      ...(review && { deadline: reviewDispatchDeadline }),
    },
  );
}

export async function steerTurn(
  rpc: JsonRpc,
  threadId: string,
  expectedTurnId: string,
  { text, images = [], report, onWrite }: SteeringInput,
  onEvent: (event: AgentEvent) => void,
): Promise<ReportDelivery> {
  // Codex expands tool and plugin mentions in steers. defer these reports to the next turn.
  if (report && /[$@]/u.test(text)) return 'unread';

  const kind = report ? 'report steer' : 'steer';
  let attempted = false;

  try {
    const reply = await rpc.request(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        ...(report && { additionalContext: reportContext([text]) }),
        input: turnInput(report ? familiarReportPrompt : text, images),
      },
      {
        deadline: {
          milliseconds: 10_000,
          message: `Codex did not acknowledge the ${kind}.`,
        },
        onWrite: () => {
          onWrite?.();
          attempted = true;
        },
      },
    );

    if (
      !reply ||
      typeof reply !== 'object' ||
      !('turnId' in reply) ||
      reply.turnId !== expectedTurnId
    )
      throw new Error('Codex did not confirm the expected turn ID.');

    return 'consumed';
  } catch (error) {
    const outcome = reportErrorDelivery(error);

    if (!attempted) {
      if (onWrite) throw error;

      return 'unread';
    }

    if (outcome === 'unconfirmed')
      onEvent({
        type: 'notice',
        text: `Codex did not confirm the ${kind}: ${errorMessage(error)}`,
        transient: true,
      });

    return outcome;
  }
}
