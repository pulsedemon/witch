import { familiarReportPrompt } from '../familiar-report.js';
import { randomUUID } from 'node:crypto';
import { Placement } from '../placement.js';
import { TurnText } from '../turn-text.js';
import { errorMessage } from '../../errors.js';
import { z } from 'zod';
import { object } from './config.js';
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
  readonly resultId?: string;
  /** whether the result carries this native turn's error; undefined until the dispatch reply names the send's turn. */
  carries(id: string): boolean | undefined;

  bindReply(id: string): void;

  /** live usage can precede the dispatch reply that identifies a send; a shell command's turn is named by its item instead. */
  observeStart(id: string): void;

  /** a shell command's turn is the one that ran its `userShell` item. */
  bindCommand(id: string): void;

  deferCompletion(id: string, finish: () => void): boolean;

  readonly messages: TurnText;
  messagesFor(turnId: unknown): TurnText | undefined;
  interrupted: boolean;
  submitted: boolean;
  compaction?: { item?: string; completed: boolean };
  /** the user's `!` command this turn runs, as typed. */
  command?: string;
}

export function createTurn(
  reviewModel?: string,
  /** runs once the dispatch reply names the turn. */
  onBind?: () => void,
): Turn {
  // notifications can precede the dispatch reply that identifies this turn
  const pending = new Map<string, TurnText>();
  const messages = new TurnText();
  const completions = new Map<string, () => void>();
  let repliedId: string | undefined;

  const ordinary = (turn: Turn) =>
    turn.command === undefined && !turn.compaction && !turn.reviewAnswers;

  return {
    placement: new Placement(),
    started: Promise.withResolvers<string>(),
    finished: Promise.withResolvers<TurnResult>(),
    bindReply(id) {
      repliedId = id;
      this.id = id;
      this.started.resolve(id);
      completions.get(id)?.();
      completions.clear();
      onBind?.();
    },
    observeStart(id) {
      if (!this.submitted || this.command !== undefined || this.id) return;

      this.id = id;

      if (this.resultId) this.started.resolve(id);
    },
    bindCommand(id) {
      if (this.command === undefined || !this.submitted || this.id) return;

      this.id = id;
      this.started.resolve(id);
      completions.get(id)?.();
      completions.clear();
    },
    deferCompletion(id, finish) {
      if (!this.submitted) return true;

      // a shell turn settles only on the completion of the turn its item ran in
      if (this.command !== undefined) {
        if (!this.id) completions.set(id, finish);

        return id !== this.id;
      }

      if (!ordinary(this)) return false;

      if (!repliedId) completions.set(id, finish);

      return id !== repliedId;
    },
    carries(id) {
      if (this.resultId !== undefined) return id === this.resultId;

      return this.submitted && ordinary(this) ? undefined : false;
    },
    get resultId() {
      return ordinary(this) ? repliedId : this.id;
    },
    get messages() {
      return (this.resultId && pending.get(this.resultId)) || messages;
    },
    messagesFor(turnId) {
      if (!this.submitted) return undefined;

      if (typeof turnId !== 'string') return this.messages;

      if (this.resultId)
        return this.resultId === turnId ? this.messages : undefined;

      if (!pending.has(turnId)) pending.set(turnId, new TurnText());

      return pending.get(turnId);
    },
    ...(reviewModel !== undefined && {
      reviewAnswers: new Map(),
      reviewModels: new Map(),
      reviewInitialModel: reviewModel,
    }),
    interrupted: false,
    submitted: false,
  };
}

export function completionResult(
  turn: Record<string, unknown>,
): [TurnResult['status'], string | undefined, string | undefined, unknown?] {
  const id = typeof turn.id === 'string' ? turn.id : undefined;
  const status = z.string().parse(turn.status);
  const error = turn.error == null ? undefined : object.parse(turn.error);

  if (status !== 'completed' && status !== 'interrupted' && status !== 'failed')
    return ['failed', `Codex ended the turn with status ${status}`, id];

  return [
    status,
    typeof error?.message === 'string' ? error.message : undefined,
    id,
    error?.codexErrorInfo,
  ];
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

        turn.bindReply(id);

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
