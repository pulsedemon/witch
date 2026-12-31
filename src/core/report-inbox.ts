import { randomUUID } from 'node:crypto';
import {
  contextSeparator,
  type ReportDelivery,
  type TurnResult,
} from '../agents/types.js';
import { errorMessage } from '../errors.js';
import type { ConversationStore } from '../persistence/store.js';
import {
  deferredInstruction,
  type ReviewReport,
} from './review/review-continuation.js';
import type { RetainedReview } from './review/retained-review.js';
import { interruptibleRead } from './review/review-files.js';
import type { ConversationRecord } from './state.js';

export interface FamiliarReport extends Pick<
  ReviewReport,
  'text' | 'deferred'
> {
  review?: RetainedReview;
  name: string;
}

export const fileReviewInstruction =
  'Present any completed file review findings to the user. Leave corrections and further file review to the user.';

export class PhaseReports {
  private readonly delivered = new Map<FamiliarReport, Set<string>>();
  private readonly steering = new Set<Promise<unknown>>();
  private readonly order = new WeakMap<FamiliarReport, number>();
  private next = 0;

  replay(session: string): FamiliarReport[] {
    return [...this.delivered]
      .filter(([, seen]) => !seen.has(session))
      .map(([entry]) => entry)
      .sort((a, b) => this.order.get(a)! - this.order.get(b)!);
  }

  sending(entries: readonly FamiliarReport[]): void {
    for (const entry of entries)
      if (!this.delivered.has(entry)) this.order.set(entry, this.next++);
  }

  received(session: string, entries: readonly FamiliarReport[]): void {
    for (const entry of entries) {
      const seen = this.delivered.get(entry) ?? new Set<string>();
      seen.add(session);
      this.delivered.set(entry, seen);
    }
  }

  async steer(
    session: string,
    entry: FamiliarReport,
    send: () => Promise<ReportDelivery>,
  ): Promise<ReportDelivery> {
    const receipt = Promise.resolve()
      .then(() => {
        this.sending([entry]);

        return send();
      })
      .then((outcome) => {
        if (outcome === 'consumed') this.received(session, [entry]);

        return outcome;
      });

    this.steering.add(receipt);

    try {
      return await receipt;
    } finally {
      this.steering.delete(receipt);
    }
  }

  async settleSteering(signal: AbortSignal): Promise<void> {
    if (!this.steering.size) return;

    try {
      await interruptibleRead(() => Promise.allSettled(this.steering), signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}

interface ReportInbox {
  heldOnLeave?: boolean;
  conversation: string;
  pending: FamiliarReport[];
  notices: string[];
  inFlight: number;
}

interface ReportHost {
  conversation(): ConversationRecord;

  files(): ConversationStore;

  notice(text: string): void;
}

function reportDelivery(result: TurnResult) {
  return (
    result.familiarReportDelivery ??
    (result.inputUnsent || result.inputUnread
      ? 'unread'
      : result.status === 'completed'
        ? 'consumed'
        : 'unconfirmed')
  );
}

/** holds each conversation's reports until a turn takes them as familiar reports, its notices until that conversation is open, and the stop hold. */
export class ReportInboxes {
  private readonly inboxes = new Map<string, ReportInbox>();
  private pause = new AbortController();
  private phase?: {
    turn: string;
    session: string;
    reports: PhaseReports;
    reportDriven: boolean;
  };
  private readonly tasks = new Map<
    string,
    { opening: string; reports: PhaseReports }
  >();

  constructor(private readonly host: ReportHost) {}

  get signal(): AbortSignal {
    return this.pause.signal;
  }

  hold(held: boolean): void {
    if (held) this.pause.abort();
    else if (this.pause.signal.aborted) this.pause = new AbortController();
  }

  select(previous: string | undefined, next: string): void {
    const leaving = previous && this.inboxes.get(previous);

    if (leaving) leaving.heldOnLeave = this.signal.aborted;

    this.hold(this.inboxes.get(next)?.heldOnLeave === true);
  }

  get pending(): readonly FamiliarReport[] {
    return this.inboxes.get(this.host.conversation().id)?.pending ?? [];
  }

  beginPhase(
    turn: string | undefined,
    session: string,
    reports: PhaseReports | undefined,
    opening: string | undefined,
    reportDriven: boolean,
  ): PhaseReports | undefined {
    if (!turn) return;

    const conversation = this.host.conversation().id;

    if (opening && this.tasks.get(conversation)?.opening !== opening)
      this.tasks.set(conversation, { opening, reports: new PhaseReports() });

    const history =
      reports ?? (opening ? this.tasks.get(conversation)?.reports : undefined);

    this.phase = history && { turn, session, reports: history, reportDriven };

    return history;
  }

  phaseFor(turn: string | undefined) {
    if (this.phase?.turn === turn) return this.phase;
  }

  steer(
    turn: string | undefined,
    session: string,
    entry: FamiliarReport,
    send: () => Promise<ReportDelivery>,
  ) {
    const phase = this.phase;

    return phase && phase.turn === turn && phase.session === session
      ? phase.reports.steer(session, entry, send)
      : send();
  }

  available(phase: PhaseReports | undefined, session: string): boolean {
    return (
      !this.signal.aborted &&
      (!!this.pending.length || !!phase?.replay(session).length)
    );
  }

  forget(id: string): void {
    this.inboxes.delete(id);
    this.tasks.delete(id);
  }

  begin(id: string): ReportInbox {
    let inbox = this.inboxes.get(id);

    if (!inbox) {
      inbox = { conversation: id, pending: [], notices: [], inFlight: 0 };
      this.inboxes.set(id, inbox);
    }

    inbox.inFlight++;

    return inbox;
  }

  end(inbox: ReportInbox): void {
    inbox.inFlight--;
    this.release(inbox);
  }

  private release(inbox: ReportInbox): void {
    if (
      !inbox.inFlight &&
      !inbox.pending.length &&
      !inbox.notices.length &&
      this.inboxes.get(inbox.conversation) === inbox
    )
      this.inboxes.delete(inbox.conversation);
  }

  contextCleanup(id: string) {
    const inbox = this.begin(id);

    return (removing: Promise<void>, directory: string) =>
      removing
        .catch((error: unknown) =>
          this.notice(
            inbox,
            `Could not remove the staged review directory ${directory}: ${errorMessage(error)}`,
          ),
        )
        .finally(() => this.end(inbox));
  }

  notice(inbox: ReportInbox, notice: string): void {
    // clear detaches the inbox, including receipts still waiting on the native session.
    if (this.inboxes.get(inbox.conversation) !== inbox) return;

    if (
      this.host.conversation().id === inbox.conversation &&
      !this.host.files().closed
    )
      this.host.notice(notice);
    else inbox.notices.push(notice);
  }

  showNotices(id: string): void {
    const inbox = this.inboxes.get(id);

    if (inbox?.notices.length) {
      for (const notice of inbox.notices.splice(0)) this.host.notice(notice);

      this.release(inbox);
    }
  }

  async fresh(
    inbox: ReportInbox,
    reports: readonly FamiliarReport[],
    signal: AbortSignal,
  ): Promise<FamiliarReport[]> {
    type Check = RetainedReview['checkTargets'];

    const checked = new Map<Check, Awaited<ReturnType<Check>>>();

    for (const { review } of reports)
      if (review && !checked.has(review.checkTargets) && !signal.aborted)
        checked.set(review.checkTargets, await review.checkTargets(signal));

    for (const [check, verdict] of checked)
      if (typeof verdict === 'function' && !signal.aborted)
        checked.set(check, await verdict());

    return reports.filter(({ name, review }) => {
      if (!review) return true;

      const problem = checked.get(review.checkTargets);

      if (typeof problem !== 'string') return true;

      this.notice(
        inbox,
        `Review stopped: ${name} ${problem} · report ${review.reportFile}`,
      );

      return false;
    });
  }

  reserve(
    id: string,
    signal: AbortSignal,
    blocked: () => boolean,
    reportsOnly: boolean,
    phaseReports: PhaseReports | undefined,
    session: string,
    replayPhase: boolean,
  ) {
    const inbox = this.begin(id);
    let batch = inbox.pending.splice(0);
    const replay = replayPhase ? (phaseReports?.replay(session) ?? []) : [];

    const fileReview =
      replayPhase && [...replay, ...batch].some(({ review }) => review);

    let prepared = false;

    // context can arrive before stale reports drop out, so positions cannot identify the deferred outcomes.
    const tag = [...replay, ...batch].some(({ deferred }) => deferred)
      ? `deferred-review-${randomUUID()}`
      : undefined;

    const refresh = async () => {
      if (signal.aborted || blocked()) return false;

      batch = await this.fresh(inbox, batch, signal);

      return (
        !signal.aborted && (!reportsOnly || batch.length > 0) && !blocked()
      );
    };

    return {
      context: (text?: string) =>
        [
          text,
          fileReview && fileReviewInstruction,
          tag &&
            `Apply this rule only to review outcomes enclosed in <${tag}> and </${tag}> in the attached reports. ${deferredInstruction}`,
        ]
          .filter(Boolean)
          .join(contextSeparator) || undefined,
      retained: batch.some(({ review }) => review),
      // a report-only move can write context before it asks for reports.
      beforeContext: reportsOnly ? () => prepared || refresh() : undefined,
      prepare: async (): Promise<readonly string[] | false> => {
        if (!(await refresh())) return false;

        prepared = true;
        phaseReports?.sending(batch);

        return [...replay, ...batch].map(({ text, deferred }) =>
          deferred ? `<${tag}>\n${text}\n</${tag}>` : text,
        );
      },
      settle: (result: TurnResult) => {
        try {
          if (!prepared) inbox.pending.unshift(...batch);
          else if (batch.length) this.settle(inbox, batch, result);

          if (prepared && reportDelivery(result) === 'consumed')
            phaseReports?.received(session, [...replay, ...batch]);
        } finally {
          this.end(inbox);
        }
      },
    };
  }

  private settle(
    inbox: ReportInbox,
    sent: FamiliarReport[],
    result: TurnResult,
  ): void {
    const delivery = reportDelivery(result);

    if (delivery === 'unread') inbox.pending.unshift(...sent);
    else if (delivery === 'unconfirmed')
      this.notice(
        inbox,
        `Could not confirm delivery of the completed familiar reports.\n${sent.map(({ text }) => text).join('\n\n')}`,
      );
  }

  /** unsent and unread outcomes stay in the inbox with their deferral rule. */
  retain(id: string, { text, deferred, receipt }: ReviewReport): void {
    const inbox = this.begin(id);
    const entry = { text, deferred, name: '/review' };

    try {
      if (receipt) this.settle(inbox, [entry], receipt);
      else inbox.pending.push(entry);
    } finally {
      this.end(inbox);
    }
  }
}
