import {
  familiarReportPrompt,
  pendingReportReceipt,
} from '../familiar-report.js';
import { randomUUID } from 'node:crypto';
import { contextSeparator } from '../types.js';
import { Placement } from '../placement.js';
import { TurnText } from '../turn-text.js';
import { errorMessage } from '../../errors.js';
import { z } from 'zod';
import { object } from './config.js';
import { readTurnStart, turnErrorCodes } from './items.js';
import {
  recordReviewAnswer,
  recordReviewStart,
  reviewCompletes,
  reviewTurnResult,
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

class Messages extends TurnText {
  private correction?: ReviewTurn & { id: string };
  completedAnswer = '';

  recordAnswer(message: Parameters<typeof recordReviewAnswer>[1]): void {
    const correction = (this.correction ??= {
      id: message.turnId,
      reviewAnswers: new Map(),
    });

    recordReviewAnswer(correction, message);
  }

  confirmAnswer(turn: Record<string, unknown>): void {
    const { correction } = this;

    if (correction && reviewCompletes(correction, turn))
      this.completedAnswer =
        correction.reviewAnswers?.get(correction.id)?.text ?? '';
  }
}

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

  readonly messages: Messages;
  messagesFor(turnId: unknown): Messages | undefined;
  requireFinalAnswer?: true;
  interrupted: boolean;
  /** the `turn/interrupt` request in flight, which a user's stop and Witch's own share. */
  interruptRequest?: Promise<void>;
  /** Codex accepted an interrupt of this turn, recorded as that reply's line arrives. */
  interruptAccepted?: true;
  submitted: boolean;
  /** only turn/start carries this id. a context steer can complete a userMessage first. */
  pendingInput?: string;
  recover?: SendOptions['recoverCompaction'];
  continuation?: Turn;
  compaction?: { item?: string; completed: boolean };
  /** automatic compactions in a row with no model item between them. */
  compactions: number;
  /** the compaction and model items already counted, so an item's later frames count once. */
  counted: Set<string>;
  /** why Witch stops the turn itself, reported as its failure when that stop is what ends it. */
  stalled?: string;
  /** the user's `!` command this turn runs, as typed. */
  command?: string;
}

export function createTurn(
  reviewModel?: string,
  /** runs once the dispatch reply names the turn. */
  onBind?: () => void,
): Turn {
  // notifications can precede the dispatch reply that identifies this turn
  const pending = new Map<string, Messages>();
  const messages = new Messages();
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

      if (!pending.has(turnId)) pending.set(turnId, new Messages());

      return pending.get(turnId);
    },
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
  if (turn.interruptAccepted) return Promise.resolve();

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

export async function waitForInterrupt(
  rpc: JsonRpc,
  turn: Turn,
  currentThread: () => string | undefined,
): Promise<void> {
  const id = await turn.started.promise;
  const thread = currentThread();

  if (id && thread !== undefined && !rpc.inputEnded)
    try {
      await requestInterrupt(rpc, thread, turn);
    } catch (error) {
      // a completion or exit can precede the refusal in the same chunk.
      if (currentThread() !== undefined) throw error;
    }

  await turn.finished.promise;
}

export interface SteeringInput {
  text: string;
  images?: readonly string[];
  report?: true;
  onWrite?: () => void;
}

export async function sendInput(
  rpc: JsonRpc,
  turn: Turn,
  prompt: string,
  options: SendOptions,
  {
    path,
    review,
    answer,
    ready,
    info,
    active,
    recordHistory,
    finish,
  }: {
    path?: string;
    review?: string;
    answer: SessionOptions['answer'];
    ready(): Promise<void>;

    info(): SessionInfo;

    active(): boolean;

    recordHistory(): void;

    finish(status: 'failed' | 'interrupted', error?: string): boolean;
  },
): Promise<TurnResult> {
  const receipt: Pick<TurnResult, 'familiarReportDelivery' | 'contextUnread'> =
    pendingReportReceipt(options.familiarReports);

  turn.requireFinalAnswer = options.requireFinalAnswer;

  if (!review && !answer && options.recoverCompaction) {
    turn.recover = options.recoverCompaction;
    turn.pendingInput = randomUUID();
  }

  try {
    await ready();
    // a reload of a thread without history replaces it, and its ID
    const threadId = info().id;
    const { placement } = turn;

    const check = (options: SendOptions) =>
      prepare(
        rpc,
        threadId,
        options,
        receipt,
        placement,
        active,
        recordHistory,
      );

    let reports = active() && (await check(options));

    if (reports !== false && options.context === undefined && active()) {
      const refresh = options.refreshContext?.();

      if (refresh) {
        const context = await placement.wait(() => refresh);

        reports =
          context !== false &&
          active() &&
          (await check({ ...options, context }));
      }
    }

    if (
      reports === false ||
      !active() ||
      (options.beforeInput && !(await placement.wait(options.beforeInput))) ||
      !active() ||
      options.canDispatch?.() === false
    ) {
      finish('interrupted');
    } else {
      await startInput(rpc, turn, {
        thread: threadId,
        prompt,
        input: options,
        path,
        reports,
        receipt,
        info: info(),
        review,
        answer,
      });

      recordHistory();
    }
  } catch (error) {
    if (error instanceof RpcResponseError && error.refused)
      turn.submitted = false;

    if (receipt.familiarReportDelivery === 'unconfirmed')
      receipt.familiarReportDelivery = reportErrorDelivery(error);

    if (!finish('failed', errorMessage(error)) && review) throw error;
  }

  const original = await turn.finished.promise;
  let result = original;

  if (turn.continuation) {
    const next = await turn.continuation.finished.promise;
    const final = next.final || original.final;

    result = {
      ...next,
      text: [original.text, next.text].filter(Boolean).join('\n\n'),
      ...(final && { final }),
    };
  }

  const reviewed = review && reviewTurnResult(turn, result);

  if (reviewed) return { ...reviewed, ...receipt };

  return {
    ...result,
    ...(options.requireFinalAnswer && {
      final: (turn.continuation ?? turn).messages.completedAnswer,
    }),
    ...(!turn.submitted && { inputUnsent: true }),
    ...receipt,
  };
}

/** context injection persists even when a later check cancels turn/start. */
async function prepare(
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

    // native approval history can truncate a capacity handoff inside a large context message.
    const range = options.handoffRange?.();

    const messages = range
      ? [
          ...(range.start
            ? [context.slice(0, range.start - contextSeparator.length)]
            : []),
          context.slice(range.start, range.end),
          ...(range.end < context.length
            ? [context.slice(range.end + contextSeparator.length)]
            : []),
        ]
      : [context];

    await rpc
      .request(
        'thread/inject_items',
        {
          threadId,
          items: messages.map((text) => ({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }],
          })),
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

function reportErrorDelivery(error: unknown): ReportDelivery {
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

function startInput(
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
      ...(turn.pendingInput && { clientUserMessageId: turn.pendingInput }),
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

export function resolveTurn(
  turn: Turn,
  {
    status,
    error,
    errorInfo,
    closed,
    timeout,
    guardShutdown,
    answer,
  }: {
    status: TurnResult['status'];
    error?: string;
    errorInfo?: unknown;
    closed: boolean;
    timeout: boolean;
    guardShutdown?: { joined: boolean };
    answer: boolean;
  },
) {
  let recover: Turn['recover'];

  if (turn.interrupted && (turn.compaction || timeout)) status = 'interrupted';
  else if (
    turn.compaction &&
    status === 'completed' &&
    !turn.compaction.completed
  ) {
    status = 'failed';
    error = 'Codex ended compaction without confirming history replacement';
  }

  const guardInterrupted = guardShutdown
    ? !guardShutdown.joined
    : turn.interruptAccepted;

  // only an accepted interrupt leaves a live thread for recovery. escalation ends the process.
  if (
    turn.stalled &&
    !turn.interrupted &&
    (status === 'interrupted' ? guardInterrupted : closed && guardShutdown)
  ) {
    if (!closed && !guardShutdown && !turn.pendingInput && turn.submitted)
      recover = turn.recover;

    status = 'failed';
    error = turn.stalled;
    errorInfo = undefined;
  }

  turn.placement.stop();
  // a shell command's turn may end without ever reporting its start.
  turn.started.resolve('');

  turn.finished.resolve({
    status,
    text: turn.compaction
      ? ''
      : answer
        ? turn.messages.last
        : turn.messages.text,
    ...(!turn.compaction && turn.messages.final
      ? { final: turn.messages.final }
      : {}),
    ...(error ? { error } : {}),
    ...(status === 'failed' && turnErrorCodes(errorInfo)),
  });

  return { status, recover };
}

export async function continueInput(
  rpc: JsonRpc,
  turn: Turn,
  recover: NonNullable<Turn['recover']>,
  {
    grow,
    active,
    stalled,
    finish,
  }: {
    grow(
      recovery: ReturnType<typeof recover>,
    ): Promise<SessionInfo | undefined>;

    active(): boolean;

    stalled?: string;
    finish(status: TurnResult['status'], reason?: string): void;
  },
) {
  let failure: string | undefined;
  let recovery: ReturnType<typeof recover> | undefined;

  try {
    recovery = recover();
    const { build, current, hasResult } = recovery;

    if (!current()) return;

    if (
      hasResult &&
      ((await turn.placement.wait(hasResult)) || !active() || !current())
    )
      return;

    const info = await grow(recovery);

    if (!info || !active() || !current()) return;

    const context = await turn.placement.wait(build);

    if (!context || !active() || !current()) return;

    await startInput(rpc, turn, {
      thread: info.id,
      prompt:
        context.text +
        '\n\nContinue the interrupted task from its last completed step. Keep the original constraints and do not repeat completed actions.',
      input: { onWrite: context.written },
      reports: [],
      receipt: {},
      info,
      review: undefined,
      answer: undefined,
    });
  } catch (error) {
    turn.submitted = false;
    failure = errorMessage(error);
  } finally {
    if (!turn.submitted) {
      if (turn.interrupted || (!failure && !active())) finish('interrupted');
      else if (recovery?.waitingForReview?.())
        finish('interrupted', 'The turn yielded to its pending /review.');
      else if (!failure && recovery?.phasePending?.()) finish('completed');
      else finish('failed', failure ? `${stalled} ${failure}` : stalled);
    }
  }
}
