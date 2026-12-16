import { settleMemory } from './memory-settlement.js';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { aborted, errorMessage } from '../errors.js';
import type { AgentSession, TurnPurpose, TurnResult } from '../agents/types.js';
import { unreadAfterBackgroundExhaustion } from '../agents/types.js';
import type { Memory, MemoryScope } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import type { ConversationStore } from '../persistence/store.js';
import { endActivity, type Activity } from './activity.js';
import { compactSession, type Compaction } from './compaction.js';
import type { SessionCoordination } from './coordination/coordination.js';
import {
  watchClaimPolicy,
  type ClaimPolicyWatch,
} from './coordination/coordination-policy.js';
import type { CoordinationSnapshot } from './coordination/coordination-state.js';
import type { FeedbackController } from './review/feedback-controller.js';
import {
  continuationInstruction,
  reviewReport,
  type ReviewContinuation,
} from './review/review-continuation.js';
import type { RetainedReview } from './review/review-run.js';
import type { Correction } from './review/review.js';
import {
  reviewInstruction,
  type ReviewBatch,
} from './review/feedback-receipts.js';
import {
  answerInstruction,
  answerNotice,
  type PeerRequest,
} from './coordination/peer-requests.js';
import {
  preparePeerAnswers,
  recordPeerAnswers,
  peerAnswerOutputSchema,
  type PeerAnswerBatch,
} from './coordination/peer-answers.js';
import { nativePrompt, shellCommand, skillCall } from './prompts.js';
import {
  mergeInstruction,
  type MergeFollowup,
} from './repository/merge-continuation.js';
import {
  checkLabel,
  repairInstruction,
  type Repair,
} from './repository/pr-repair.js';
import type { Conflict } from './repository/repository.js';
import type { SessionLink } from './session-link.js';
import type { Snapshot } from './snapshot.js';
import {
  recordDelivery,
  unreadRows,
  untitled,
  type ConversationRecord,
  type DisplayUpdate,
} from './state.js';
import type { AccountUsage } from './runtime/usage.js';
import {
  compactionThreshold,
  defaultCompactionPercent,
} from './compaction-policy.js';

type TurnKind =
  | 'turn'
  | 'handoff'
  | 'answer'
  | 'review'
  | 'repair'
  | 'merge'
  | 'continuation'
  | 'correction';

const purposes = {
  turn: 'user',
  handoff: 'user',
  answer: 'peer-answer',
  review: 'pr-review',
  repair: 'pr-repair',
  merge: 'pr-merge',
  continuation: 'review-continuation',
  correction: 'review-correction',
} as const satisfies Record<TurnKind, TurnPurpose>;

interface TurnOptions {
  /** after setup, cancel dispatch for a superseding switch or review, or input a retry must yield to. */
  canDispatch?: () => boolean;
  delivered?: () => void;
  /** the user row is shown, just before the save that records it. */
  showing?: () => void;
  /** the agent never read the prompt, before the unread prompts go back to the queue. */
  unsent?: () => void;
  queued?: boolean;
  requests?: readonly PeerRequest[];
  /** a turn Witch composed, such as a /review correction, adds no user row and doesn't title the conversation. */
  silent?: 'correction' | 'reports';
  continuation?: 'review' | 'task';
  /** the turn continues its repair's or feedback batch's /review, whose binding a read dropped for a moved commit still confirms. */
  bound?: true;
  review?: ReviewBatch;
  repair?: Repair;
  /**
   * a repair or /review continuation refused before native input, with the ownership check's error when it threw.
   * `moved` marks a blocked repair whose pull request head changed, which spends no attempt.
   */
  refused?: (error: string, moved?: boolean) => void;
  checkTip?: () => Promise<string | undefined>;
  merge?: MergeFollowup;
  /** untrusted review text sent through the familiar-report channel. */
  report?: {
    text: string;
    /** the native result once a bound turn sends the report, used to settle or retain it. */
    receipt?: TurnResult;
    /** recheck the checkout at dispatch before sending a retry or successor's report. */
    handoff?: boolean;
  };
  /** saved images the turn sends as they are, as a handoff's continuation resends its unfinished turn's. */
  images?: readonly string[];
}

interface FamiliarReport {
  text: string;
  review?: RetainedReview;
  name: string;
}

interface ReportInbox {
  heldOnLeave?: boolean;
  conversation: string;
  pending: FamiliarReport[];
  notices: string[];
  inFlight: number;
}

function turnNotice(
  prompt: string,
  {
    requests,
    review,
    repair,
    merge,
  }: Pick<TurnOptions, 'requests' | 'review' | 'repair' | 'merge'>,
): string {
  if (requests) return answerNotice(requests);

  if (review)
    return `Handling ${review.items.length} review findings on #${review.pullRequest.number}.`;

  if (repair) {
    if (repair.failed)
      return `Repairing failed checks on #${repair.pullRequest.number}: ${repair.failed.map((check) => checkLabel(check)).join(', ')}.`;

    if (repair.blocked)
      return `Repairing the blocked merge on #${repair.pullRequest.number} into ${repair.pullRequest.base}.`;

    return `Repairing the conflict on #${repair.pullRequest.number} with ${repair.pullRequest.base}.`;
  }

  if (merge)
    return merge.release?.only
      ? `Releasing finished work for #${merge.pullRequest.number}.`
      : `Continuing after #${merge.pullRequest.number} merged.`;

  return prompt;
}

interface TurnHost {
  conversation(): ConversationRecord;

  workspace(): Workspace;

  files(): ConversationStore;

  snapshot(): Snapshot;

  conflict(): Conflict | undefined;

  cancelled(): boolean;

  halted(): boolean;

  deliveryHeld(joiningCompaction?: boolean): boolean;

  publish(update: Partial<Snapshot>): void;

  display(update: DisplayUpdate): void;

  notice(text: string): void;

  report(error: unknown): void;

  save(): Promise<void>;

  persist(operation: Promise<void>): void;

  beginActivity(
    kind: Activity['kind'],
    scope?: MemoryScope,
  ): Promise<{ activity: Activity; scope: MemoryScope }>;

  steerQueued(): Promise<void>;

  /** saves the images the prompt's markers name into the conversation. */
  prepareImages(prompt: string): Promise<string[]>;

  /** sets whether a failed turn holds the queue for the composer. */
  failed(failed: boolean): void;

  acceptMemory(agent: string): boolean;

  operate(operation: () => Promise<void>): Promise<void>;
}

/** a Codex steer's reply can land after its turn completes, and another steer can start while one settles. */
async function settleSteers(
  pending: readonly Promise<boolean>[] = [],
): Promise<void> {
  for (let index = 0; index < pending.length; index++) await pending[index];
}

const headMoved = "its pull request's head changed";

/** runs the open conversation's turns and compactions, and holds the Witch context they have yet to deliver. */
export class TurnRunner {
  /** the repair, review-feedback, merge or /review continuation turn in flight, which takes the user's ordinary prompts; each pending steer settles to whether the agent took it. */
  steerable?: { pending: Promise<boolean>[]; taken: boolean };
  /** steers into the user's own turn in flight; the turn records its images only after their rows are shown. */
  private directSteers?: Promise<boolean>[];
  /** the turn in flight replies to a `!` command, so the prompts queued behind it wait for a later turn. */
  answeringCommand = false;
  private readonly pendingContext = new Map<string, string[]>();
  private readonly familiarReports = new Map<string, ReportInbox>();
  private reportPause = new AbortController();
  private openTurns = 0;
  private readonly resends = new Set<Promise<void>>();

  /** settles once every pending post-compaction context resend has steered, given up or ended with its turn; steered input waits for it. */
  get contextResent(): Promise<void> | undefined {
    return this.resends.size
      ? Promise.all(this.resends).then(() => {})
      : undefined;
  }

  get reportSignal(): AbortSignal {
    return this.reportPause.signal;
  }

  holdReports(held: boolean): void {
    if (held) this.reportPause.abort();
    else if (this.reportPause.signal.aborted)
      this.reportPause = new AbortController();
  }

  selectReportInbox(previous: string | undefined, next: string): void {
    const leaving = previous && this.familiarReports.get(previous);

    if (leaving) leaving.heldOnLeave = this.reportSignal.aborted;

    this.holdReports(this.familiarReports.get(next)?.heldOnLeave === true);
  }

  get pendingFamiliarReports(): readonly FamiliarReport[] {
    return this.familiarReports.get(this.host.conversation().id)?.pending ?? [];
  }

  beginReport(id: string): ReportInbox {
    let inbox = this.familiarReports.get(id);

    if (!inbox) {
      inbox = { conversation: id, pending: [], notices: [], inFlight: 0 };
      this.familiarReports.set(id, inbox);
    }

    inbox.inFlight++;

    return inbox;
  }

  endReport(inbox: ReportInbox): void {
    inbox.inFlight--;
    this.releaseReportInbox(inbox);
  }

  private releaseReportInbox(inbox: ReportInbox): void {
    if (
      !inbox.inFlight &&
      !inbox.pending.length &&
      !inbox.notices.length &&
      this.familiarReports.get(inbox.conversation) === inbox
    )
      this.familiarReports.delete(inbox.conversation);
  }

  reviewContextCleanup(id: string) {
    const inbox = this.beginReport(id);

    return (removing: Promise<void>) =>
      removing
        .catch((error: unknown) =>
          this.reportNotice(
            inbox,
            `Could not remove the committed review context: ${errorMessage(error)}`,
          ),
        )
        .finally(() => this.endReport(inbox));
  }

  reportNotice(inbox: ReportInbox, notice: string): void {
    // clear detaches the inbox, including receipts still waiting on the native session.
    if (this.familiarReports.get(inbox.conversation) !== inbox) return;

    if (
      this.host.conversation().id === inbox.conversation &&
      !this.host.files().closed
    )
      this.host.notice(notice);
    else inbox.notices.push(notice);
  }

  showReportNotices(id: string): void {
    const inbox = this.familiarReports.get(id);

    if (inbox?.notices.length) {
      for (const notice of inbox.notices.splice(0)) this.host.notice(notice);

      this.releaseReportInbox(inbox);
    }
  }

  async freshReports(
    inbox: ReportInbox,
    reports: readonly FamiliarReport[],
    signal: AbortSignal,
  ): Promise<FamiliarReport[]> {
    const checked = new Map<
      RetainedReview['checkTargets'],
      Awaited<ReturnType<RetainedReview['checkTargets']>>
    >();

    for (const { review } of reports) {
      if (review && !checked.has(review.checkTargets) && !signal.aborted)
        checked.set(review.checkTargets, await review.checkTargets(signal));
    }

    for (const [check, verdict] of checked) {
      if (typeof verdict === 'function' && !signal.aborted)
        checked.set(check, await verdict());
    }

    return reports.filter(({ name, review }) => {
      if (!review) return true;

      const problem = checked.get(review.checkTargets);

      if (typeof problem !== 'string') return true;

      this.reportNotice(
        inbox,
        `Review stopped: ${name} ${problem} · report ${review.reportFile}`,
      );

      return false;
    });
  }

  private reserveFamiliarReports(
    inbox: ReportInbox,
    signal: AbortSignal,
    blocked: () => boolean,
    reportsOnly: boolean,
  ) {
    inbox.inFlight++;
    let batch = inbox.pending.splice(0);
    let prepared = false;

    return {
      prepare: async (): Promise<readonly string[] | false> => {
        if (signal.aborted || blocked()) return false;

        batch = await this.freshReports(inbox, batch, signal);

        if (signal.aborted || blocked() || (reportsOnly && !batch.length))
          return false;

        prepared = true;

        return batch.map(({ text }) => text);
      },
      settle: (result: TurnResult) => {
        try {
          if (!prepared) inbox.pending.unshift(...batch);
          else if (batch.length)
            this.settleFamiliarReports(inbox, batch, result);
        } finally {
          this.endReport(inbox);
        }
      },
    };
  }

  private settleFamiliarReports(
    inbox: ReportInbox,
    sent: FamiliarReport[],
    result: TurnResult,
  ): void {
    const delivery =
      result.familiarReportDelivery ??
      (result.inputUnsent || result.inputUnread
        ? 'unread'
        : result.status === 'completed'
          ? 'consumed'
          : 'unconfirmed');

    if (delivery === 'unread') inbox.pending.unshift(...sent);
    else if (delivery === 'unconfirmed')
      this.reportNotice(
        inbox,
        `Could not confirm delivery of the completed familiar reports.\n${sent.map(({ text }) => text).join('\n\n')}`,
      );
  }

  constructor(
    private readonly host: TurnHost,
    private readonly memory: Memory,
    private readonly link: SessionLink,
    private readonly compaction: Compaction,
    private readonly usage: AccountUsage,
    private readonly feedback: FeedbackController,
    private readonly coordination?: SessionCoordination,
  ) {}

  /** the turn's final answer once it and its memory publication settle. */
  async reviewCorrection(
    { instruction, report }: Correction,
    delivered?: () => void,
  ): Promise<string | undefined> {
    const conversation = this.host.conversation();

    const done = await this.run(instruction, 'correction', {
      silent: 'correction',
      delivered,
      report: { text: report },
    });

    if (
      done?.status !== 'completed' ||
      this.host.cancelled() ||
      this.host.halted() ||
      conversation.activity
    )
      return;

    const { recovery, failure } = await settleMemory(this.host.workspace());

    if (failure) this.host.notice(`Memory publication failed: ${failure}`);

    if (!recovery && !failure) return done.final ?? done.text;
  }

  /** a turn that never delivered its input returns its batch unsent, so the batch waits for a later attempt. */
  async handleFeedback(batch: ReviewBatch): Promise<TurnResult | undefined> {
    let result: TurnResult | undefined;
    let delivered = false;
    this.host.publish({ reviewing: true });

    try {
      await this.steerableTurn(async () => {
        result = await this.run(reviewInstruction(batch), 'review', {
          review: batch,
          delivered: () => (delivered = true),
        });
      });
    } finally {
      this.host.publish({ reviewing: false });
    }

    return delivered
      ? result
      : { status: 'interrupted', text: '', inputUnsent: true };
  }

  async repairPullRequest(
    repair: Repair,
    refused: (error: string, moved?: boolean) => void,
  ): Promise<TurnResult | undefined> {
    let result: TurnResult | undefined;

    await this.steerableTurn(async () => {
      result = await this.run(repairInstruction(repair), 'repair', {
        repair,
        refused,
      });
    });

    return result;
  }

  async continueAfterMerge(
    merge: MergeFollowup,
  ): Promise<TurnResult | undefined> {
    let result: TurnResult | undefined;

    await this.steerableTurn(async () => {
      result = await this.run(mergeInstruction(merge), 'merge', { merge });
    });

    return result;
  }

  /**
   * the turn after an agent-requested /review. a repair's or review-feedback batch's continuation runs as that work's
   * turn, so its binding is rechecked before native input.
   */
  async continueReview(
    continuation: ReviewContinuation,
    owner: {
      checkTip?: () => Promise<string | undefined>;
      pending(): boolean;

      inputWaiting(): boolean;
      review?: ReviewBatch;
      repair?: Repair;
      refused: (error: string) => void;
    },
  ) {
    const kind = owner.repair
      ? 'repair'
      : owner.review
        ? 'review'
        : 'continuation';

    const conversation = this.host.conversation().id;
    const pending = owner.pending();
    let recompose = false;
    let yieldedToInput = false;

    // the outcome quotes reviewer output, so it goes as an untrusted report beside Witch's own instruction
    const report: NonNullable<TurnOptions['report']> = {
      text: reviewReport(continuation),
      handoff: !!continuation.handoff,
    };

    let result: TurnResult | undefined;
    let parked = false;
    let feedbackFinished = false;
    const stop = this.reportSignal;

    try {
      await this.steerableTurn(async () => {
        // queued work may have finished the batch. expanded verification has its own result path.
        if (
          report.handoff &&
          owner.review &&
          (await this.feedback.hasResult(owner.review, stop))
        )
          return;

        result = await this.run(
          continuationInstruction(continuation, { ...owner, pending }),
          kind,
          {
            ...owner,
            canDispatch: () => {
              if (this.host.halted()) return false;

              if (!pending && owner.pending()) recompose = true;

              if (report.handoff && owner.inputWaiting()) yieldedToInput = true;

              return !recompose && !yieldedToInput;
            },
            report,
            bound: true,
            silent: 'correction',
          },
        );

        // a pending successor has its own receipt check. otherwise a written result leaves only reconciliation.
        if (
          result?.status === 'failed' &&
          result.exhausted &&
          owner.review &&
          !owner.pending() &&
          (await this.feedback.hasResult(owner.review, stop))
        ) {
          feedbackFinished = true;
          this.host.failed(true);
        }
      });

      if (!feedbackFinished && !this.host.snapshot().error) {
        const exhausted =
          result?.status === 'failed' && result.exhausted ? result : undefined;

        const started =
          !!report.receipt &&
          !result?.inputUnsent &&
          report.receipt.familiarReportDelivery !== 'unread';

        if (this.host.cancelled()) {
          // no switch holds the queue after source settlement or during destination setup.
          if (exhausted || (report.handoff && !started)) this.host.failed(true);
        } else if (
          result?.status === 'interrupted' &&
          (yieldedToInput || (recompose && owner.pending()))
        ) {
          parked = true;

          return { recompose: true };
        } else if (exhausted) {
          parked = true;

          return { exhausted, started };
        }
      }

      return { result };
    } finally {
      // the parked review owns the report until its instruction is current and can run.
      if (!parked) {
        if (report.receipt && !feedbackFinished)
          this.settleReport(conversation, report.text, report.receipt);
        else this.retainReport(conversation, report.text);
      }
    }
  }

  /** settled as inbox reports are: unread waits for a later turn, unconfirmed shows in a notice. */
  private settleReport(id: string, text: string, result: TurnResult): void {
    const inbox = this.beginReport(id);

    try {
      this.settleFamiliarReports(inbox, [{ text, name: '/review' }], result);
    } finally {
      this.endReport(inbox);
    }
  }

  /** untrusted text, such as a /review outcome, that waits in the report inbox for a later turn. */
  retainReport(id: string, text: string): void {
    const inbox = this.beginReport(id);
    inbox.pending.push({ text, name: '/review' });
    this.endReport(inbox);
  }

  /** a steer into the steerable turn in flight; the first one taken clears an earlier turn's completion, as a user turn's start does. */
  steered(steer: Promise<boolean>): void {
    const turn = this.steerable;

    if (!turn) {
      this.directSteers?.push(steer.catch(() => false));

      return;
    }

    turn.pending.push(
      steer.then(
        (taken) => {
          if (taken && !turn.taken) {
            turn.taken = true;
            this.host.publish({ completedTurn: undefined });
          }

          return taken;
        },
        () => false,
      ),
    );
  }

  private async steerableTurn(run: () => Promise<void>): Promise<void> {
    this.steerable = { pending: [], taken: false };

    try {
      await this.host.operate(run);
    } finally {
      this.steerable = undefined;
    }
  }

  async answerPeers(): Promise<boolean> {
    let ran = false;
    this.host.publish({ answering: true });

    await this.host
      .operate(async () => {
        const requests = await this.coordination!.beginAnswer();
        ran = requests.length > 0;

        if (ran) await this.run(answerInstruction, 'answer', { requests });
      })
      .finally(() => this.host.publish({ answering: false }));

    return ran;
  }

  /** admitted automatic turns have already spent their attempt, so only queued user input waits behind delivery holds. */
  async run(
    prompt: string,
    kind: Exclude<TurnKind, 'handoff'>,
    options: TurnOptions,
  ): Promise<TurnResult | undefined> {
    if (kind !== 'answer') this.admit();

    try {
      const scope = await this.memory.scopePaths(this.host.conversation().cwd);

      if (options.queued && this.host.deliveryHeld()) return;

      const session =
        this.link.live(this.host.conversation().agent) ??
        (await this.connectForTurn(scope));

      if (!session) return;

      const usage = session.info.hasHistory
        ? await session.contextUsage()
        : undefined;

      if (
        this.host.cancelled() ||
        session.closed ||
        this.link.session !== session
      )
        return;

      if (options.queued && this.host.deliveryHeld()) return;

      const window = session.usage.contextWindow;

      const compactAt =
        window !== undefined && window > 0
          ? compactionThreshold(window).percent
          : defaultCompactionPercent;

      if (usage !== undefined && usage >= compactAt) {
        this.host.publish({ phase: 'compacting' });
        const compacted = await this.compact(scope, options);

        if (compacted.status !== 'completed') return compacted;

        this.host.publish({ phase: 'running' });
      }

      if (options.queued && this.host.deliveryHeld()) return;

      return await this.performTurn(prompt, kind, options, scope);
    } catch (error) {
      this.host.report(error);
    } finally {
      if (kind !== 'answer') this.openTurns--;
    }
  }

  /** a Witch turn other than a peer answer is admitted, from before its first setup await until it ends. */
  get turnOpen(): boolean {
    return this.openTurns > 0;
  }

  /** an admitted turn owns the next completion, so a self-started run's earlier one can't announce after it. */
  private admit(): void {
    // a publish that throws leaves no count for the caller's finally to miss
    this.host.publish({ completedRun: undefined });
    this.openTurns++;
  }

  async perform(
    prompt: string,
    kind: Exclude<TurnKind, 'answer'>,
    options: TurnOptions,
  ): Promise<TurnResult> {
    this.admit();

    try {
      return await this.performTurn(prompt, kind, options);
    } finally {
      this.openTurns--;
    }
  }

  private async performTurn(
    prompt: string,
    kind: TurnKind,
    {
      canDispatch,
      delivered,
      showing,
      unsent,
      queued = false,
      requests,
      silent,
      continuation,
      bound,
      review,
      repair,
      refused,
      merge,
      report,
      ...options
    }: TurnOptions,
    read?: MemoryScope,
  ): Promise<TurnResult> {
    const conversation = this.host.conversation();
    const answer = kind === 'answer';
    const automatic = purposes[kind] !== 'user';
    const steerable = this.steerable;
    // a familiar-report turn announces its completion, but only the user's own turn becomes the one a handoff resends
    const ordinary = kind === 'turn' && !silent && !continuation;

    if (kind === 'turn') this.host.publish({ completedTurn: undefined });

    const ownsWrites =
      queued && kind === 'turn' ? this.link.memoryOwner() : undefined;

    const { activity, scope } = await this.host.beginActivity(
      kind === 'handoff' ? 'handoff' : 'turn',
      read,
    );

    if (queued && this.host.deliveryHeld())
      return { status: 'interrupted', text: '', inputUnsent: true };

    let session: AgentSession | undefined;

    try {
      session = await this.connectForTurn(scope);
    } catch (error) {
      if (kind !== 'handoff') throw error;

      // a source that can't reconnect fails its summary, so the handoff rebuilds context from the transcript
      const failed: TurnResult = {
        status: 'failed',
        text: '',
        error: errorMessage(error),
      };

      await this.finishActivity(activity, failed);

      return failed;
    }

    const over = () =>
      this.host.cancelled() ||
      session?.closed === true ||
      canDispatch?.() === false;

    if (!session || over()) return { status: 'interrupted', text: '' };

    const command = kind === 'turn' ? shellCommand(prompt) : undefined;

    if (!answer)
      this.coordination?.beginTurn(
        activity.id,
        queued && command === undefined,
      );

    let batch: PeerAnswerBatch | undefined;
    const direct: Promise<boolean>[] = [];

    try {
      if (ordinary) this.directSteers = direct;

      batch = requests && (await preparePeerAnswers(requests));

      // plan reviews stay listed so a late failure amends their row
      this.host.publish({
        subagents: this.host
          .snapshot()
          .subagents.filter(
            ({ status, planReview }) => status === 'running' || planReview,
          ),
      });

      this.answeringCommand = command !== undefined;
      const handoff = conversation.handoff;

      const pendingHandoff =
        !answer && handoff?.activated && handoff.to === conversation.agent
          ? handoff
          : undefined;

      const coordination = await this.coordination?.context(scope.project);

      const pendingContext = automatic
        ? undefined
        : this.pendingContext.get(conversation.id);

      // a resend inside the turn carries its own read of the claim policy and omits the parts that describe output above its prompt
      const context = async (resent?: { coordination: typeof coordination }) =>
        nativePrompt({
          prompt,
          memory: this.memory,
          workspace: this.host.workspace(),
          scope,
          revision: activity.baseRevision,
          reference: conversation.sessions[conversation.agent]!,
          forceContext: !!resent,
          pendingHandoff,
          coordination: resent ? resent.coordination : coordination,
          pendingContext: resent ? undefined : pendingContext,
          command: resent ? undefined : command,
          familiarCommand:
            session.familiar && this.coordination
              ? {
                  command: this.coordination.commandPrefixes().familiar,
                  runtime: session.info.agent,
                }
              : undefined,
          familiarLaunchCommand: this.coordination?.familiarLaunchCommand(
            activity.id,
          ),
          merges: this.coordination?.events.mergeEvents(conversation.id),
          requests: batch,
          answers:
            kind === 'turn' || kind === 'correction'
              ? this.coordination?.events.answered(conversation.id)
              : undefined,
          // a conflict repair's instruction carries it, and this context denies authorization to act on it
          conflict:
            repair && !repair.failed && !repair.blocked
              ? undefined
              : this.host.conflict(),
          blockedRepair: repair?.blocked,
          usage: this.usage.context(this.host.snapshot().agents),
          reviewWatch: this.feedback.context(bound && !!review),
          pullRequest: this.coordination?.observedPullRequest(scope.project),
        });

      let input = await context();
      const owned = review ?? repair;

      // its receipt has no head, so a blocked repair dispatched for a head already replaced would spend the new one's
      const headChanged = () =>
        !!repair?.blocked &&
        this.coordination?.observedPullRequest(scope.project, bound)?.commit !==
          repair.pullRequest.commit;

      if (owned) {
        let refusal: string | undefined;
        let reason = '';

        try {
          if (
            owned.owner !== conversation.id ||
            !(await this.coordination?.reviews.owns(
              owned.claim,
              owned.pullRequest,
              scope.project,
              undefined,
              // an initial turn's refusal keeps its general notice
              bound && ((why) => (reason = why)),
              bound && (review ? 'feedback' : 'repair'),
            ))
          )
            refusal = reason;
        } catch (error) {
          if (!refused) throw error;

          refusal = errorMessage(error);
        }

        const moved = refusal === undefined && headChanged();

        if (refusal !== undefined || moved) {
          // a stop or restart also fails the check, and leaves the repair attempted
          if (!over()) refused?.(refusal ?? (bound ? headMoved : ''), moved);

          return { status: 'interrupted', text: '' };
        }
      }

      // from `prompt`, since handoff text in the input can quote old markers.
      // a stop aborts a conversion, and the check below reports it as the stop it is; a stop already made would have
      // aborted an earlier controller, so a cancelled turn starts none
      const images = options.images
        ? [...options.images]
        : queued && command === undefined && !over()
          ? await this.host.prepareImages(prompt).catch((error: unknown) => {
              if (over()) return [];

              throw error;
            })
          : [];

      // a stop during an awaited check must prevent native input.
      if (over() || (queued && this.host.deliveryHeld()))
        return { status: 'interrupted', text: '' };

      if (kind === 'turn' && !silent && conversation.title === untitled)
        conversation.title = prompt.trim().replace(/\s+/g, ' ').slice(0, 80);

      const row = randomUUID();

      if (!silent)
        this.host.display({
          id: row,
          kind: ordinary ? 'user' : 'notice',
          text: turnNotice(prompt, { requests, review, repair, merge }),
          cwd: conversation.cwd,
          ...(images.length ? { images } : {}),
        });

      showing?.();
      this.host.persist(this.host.save());

      if (command !== undefined) delivered?.();

      let result: TurnResult;
      let steering: Promise<void> | undefined;
      let generation = this.link.generation;
      let sentContext: readonly string[] | undefined;
      let inputSent = false;
      let reports: ReturnType<TurnRunner['reserveFamiliarReports']> | undefined;

      try {
        const ran =
          command === undefined ? undefined : await session.shell(command);

        if (ran && ran.status !== 'completed') result = ran;
        else {
          if (generation !== this.link.generation) input = await context();

          // a listener can stop the turn as its row publishes; the review's batch then stays retryable.
          // a command that ran is already delivered, so a hold taken meanwhile doesn't stop its reply
          const held = () =>
            queued && command === undefined && this.host.deliveryHeld();

          const inbox = this.familiarReports.get(conversation.id);
          const checking = this.reportSignal;

          const eligible =
            kind === 'turn' && !!inbox?.pending.length && !checking.aborted;

          if (silent === 'reports' && !eligible)
            return { status: 'interrupted', text: '', inputUnsent: true };

          // a read published during an awaited check can have replaced the one that confirmed the pull request
          const lost = () =>
            bound && owned
              ? (this.coordination?.reviews.unconfirmed(
                  owned.pullRequest,
                  review ? 'feedback' : 'repair',
                ) ?? (headChanged() ? headMoved : undefined))
              : undefined;

          const checked = async () => {
            // the checkout can change while the receipt lookup is pending.
            if (
              report?.handoff &&
              review &&
              (await this.feedback.hasResult(review, checking))
            )
              return false;

            const tip =
              options.checkTip && !over() && !checking.aborted
                ? await options.checkTip()
                : undefined;

            const refusal = tip ?? lost();

            if (refusal !== undefined && !over() && !checking.aborted)
              refused?.(refusal);

            return refusal === undefined && !over() && !checking.aborted;
          };

          if (
            over() ||
            held() ||
            ((options.checkTip || (bound && owned)) && !(await checked()))
          )
            result = {
              status: 'interrupted',
              text: '',
              ...((review || held() || eligible) && {
                inputUnsent: true,
              }),
            };
          else {
            if (!automatic) this.pendingContext.delete(conversation.id);

            sentContext = pendingContext;
            generation = this.link.generation;
            let watch: ClaimPolicyWatch | undefined = undefined;

            const stopResend = this.resendAfterCompaction(
              session,
              async () => {
                const current = await this.coordination?.context(scope.project);

                return {
                  text: (await context({ coordination: current })).context,
                  policy: current?.snapshot,
                };
              },
              (policy) => watch?.delivered(policy),
            );

            if (eligible && inbox)
              reports = this.reserveFamiliarReports(
                inbox,
                checking,
                () => over() || held(),
                silent === 'reports',
              );

            const sending = session.send(input.prompt, {
              skill: skillCall(prompt, this.host.snapshot().skills),
              context: input.context,
              ...(report?.handoff && { canInjectContext: checked }),
              ...((canDispatch || (queued && command === undefined)) && {
                // the adapter awaits its own setup before it sends
                canDispatch: () => {
                  if (over() || held() || (bound && checking.aborted))
                    return false;

                  const why = lost();

                  if (why !== undefined) refused?.(why);

                  return why === undefined;
                },
              }),
              ...(reports
                ? { familiarReports: reports.prepare }
                : report && {
                    familiarReports: report.handoff
                      ? async () => ((await checked()) ? [report.text] : false)
                      : [report.text],
                  }),
              purpose: purposes[kind],
              answer: batch && {
                outputSchema: peerAnswerOutputSchema,
                requestFile: batch.file,
              },
              images,
              ...(queued && command === undefined && { typed: true as const }),
            });

            inputSent = true;

            watch = watchClaimPolicy(
              this.coordination,
              kind === 'turn' || kind === 'correction' || steerable
                ? coordination?.snapshot
                : undefined,
              (text) =>
                !this.host.cancelled() && this.link.session === session
                  ? session.steer(text, { contextOnly: true })
                  : Promise.resolve(false),
            );

            // before any await, so these steers go ahead of a prompt sent once the turn runs, whose steer can wait for this turn to end
            if (queued && command === undefined)
              steering = this.host.steerQueued();

            result = await sending.finally(() => {
              watch?.stop();
              stopResend();
            });

            if (requests)
              await recordPeerAnswers(result, requests, this.coordination!);
          }
        }
      } catch (error) {
        result = { status: 'failed', text: '', error: errorMessage(error) };
      }

      this.recordExhaustion(activity, result);
      reports?.settle(result);

      // a later memory failure cannot undo delivery of the outcome
      if (bound && report && inputSent) report.receipt = result;

      // first, so the prompts the turn left unread go ahead of those a refused steer gives back
      await steering;
      await settleSteers(steerable?.pending);
      await settleSteers(direct);
      await this.compaction.busy;

      // unread input settles as unsent, so an automatic instruction never reaches the user queue; the drain reruns a
      // user prompt itself
      if (result.inputUnread && command === undefined)
        result = { ...result, inputUnsent: true };

      // a stop or failure before the send leaves input the agent never saw
      if (command === undefined && !inputSent)
        result = { ...result, inputUnsent: true };

      if (command === undefined && !result.inputUnsent) delivered?.();

      // a `!` command was delivered before it ran
      const back = command === undefined && result.inputUnsent;

      if (back) unsent?.();

      // one publish, so the batch and the prompts it left unread are saved together
      if (back || result.unread?.length)
        this.host.publish({
          queue: [...(result.unread ?? []), ...this.host.snapshot().queue],
        });

      // a `!` command ran, so only its reply can go unread
      const shown = ordinary && command === undefined ? [prompt] : [];

      for (const item of unreadRows(this.host.snapshot().items, shown, result))
        this.host.display({ ...item, text: '', images: [], unread: true });

      if (result.inputUnsent) this.retain(conversation.id, sentContext);

      this.retain(conversation.id, result.unreadContext);

      if (ordinary && !back && !unreadAfterBackgroundExhaustion(result)) {
        const { items } = this.host.snapshot();
        // the turn's own row and the steers accepted after it; an unread row's images were cleared above
        const start = items.findIndex(({ id }) => id === row);

        const sent =
          start < 0
            ? []
            : items
                .slice(start)
                .flatMap((item) => (item.kind === 'user' && item.images) || []);

        conversation.lastTurn = {
          id: activity.id,
          status: result.status,
          ...(sent.length ? { images: sent } : {}),
        };
      } else if (
        continuation === 'task' &&
        !back &&
        result.status === 'completed' &&
        conversation.lastTurn &&
        conversation.lastTurn.status !== 'completed'
      )
        conversation.lastTurn.continued = true;

      await this.finishActivity(
        activity,
        this.compaction.failure ?? result,
        this.compaction.failure ? undefined : ownsWrites,
        bound,
      );

      if (result.status === 'completed' && !answer) {
        if (generation === this.link.generation) {
          const reference = conversation.sessions[activity.agent]!;
          reference.deliveredRevision = activity.baseRevision;
          reference.deliveredInstructionsRevision = input.instructionsRevision;
          recordDelivery(reference, input);
        }

        if (
          kind !== 'handoff' &&
          (!automatic || report?.handoff) &&
          pendingHandoff === conversation.handoff
        )
          delete conversation.handoff;
      }

      await this.host.save();

      if (
        (kind === 'turn' || steerable?.taken) &&
        result.status === 'completed'
      )
        this.host.publish({ completedTurn: activity.id });

      return result;
    } finally {
      this.answeringCommand = false;

      if (this.directSteers === direct) this.directSteers = undefined;

      try {
        await this.coordination?.endTurn(activity.id);
      } finally {
        if (batch) await rm(batch.file, { force: true });
      }
    }
  }

  /** native hooks restore context before continuation; a context-only steer covers missing hook restoration. */
  private resendAfterCompaction(
    session: AgentSession,
    context: () => Promise<{ text?: string; policy?: CoordinationSnapshot }>,
    delivered: (policy: CoordinationSnapshot) => void,
  ): () => void {
    let stopped = false;
    let restored: { policy?: CoordinationSnapshot } | undefined;
    const ended = Promise.withResolvers<void>();

    const live = () =>
      !stopped && !this.host.cancelled() && this.link.session === session;

    const stopHook = session.restoreCompactionContext?.(async () => {
      const { text, policy } = await context();

      if (!live()) return;

      restored = text === undefined ? undefined : { policy };

      return text;
    });

    const resend = async () => {
      const { text, policy } = await context();

      if (!text || !live()) return;

      const steer = () =>
        session.steer(
          `Witch context, sent again after the conversation compacted:\n\n${text}`,
          { contextOnly: true },
        );

      // Claude takes no steer until a manual compaction completes
      let accepted = await steer();

      if (!accepted) {
        await this.compaction.busy;
        accepted = live() && (await steer());
      }

      if (accepted && policy) delivered(policy);
    };

    const unsubscribe = this.link.onCompacted(() => {
      if (restored) {
        const { policy } = restored;
        restored = undefined;

        // the hook's context is in place by now, and Claude takes no correction until a manual compaction completes
        if (policy)
          void Promise.resolve(this.compaction.busy).then(() => {
            if (live()) delivered(policy);
          });

        return;
      }

      const resending: Promise<void> = Promise.race([
        resend().catch((error: unknown) =>
          this.host.notice(errorMessage(error)),
        ),
        ended.promise,
      ]).finally(() => this.resends.delete(resending));

      this.resends.add(resending);
    });

    return () => {
      stopped = true;
      ended.resolve();
      stopHook?.();
      unsubscribe();
    };
  }

  compact(
    read?: MemoryScope,
    options: Pick<TurnOptions, 'queued' | 'bound'> = {},
  ): Promise<TurnResult> {
    return this.compaction.automatic(() => this.compactActivity(read, options));
  }

  private async compactActivity(
    read: MemoryScope | undefined,
    { queued, bound }: Pick<TurnOptions, 'queued' | 'bound'>,
  ): Promise<TurnResult> {
    const { activity, scope } = await this.host.beginActivity('turn', read);
    const admitted = () => !queued || !this.host.deliveryHeld(true);

    const result = await compactSession(
      () => this.connectForTurn(scope, queued ? admitted : undefined),
      () => this.host.cancelled(),
      (text) => this.host.notice(text),
      admitted,
    );

    if (result.inputUnsent) return result;

    this.recordExhaustion(activity, result);

    if (result.status !== 'failed')
      this.host.failed(result.status !== 'completed');

    await this.finishActivity(activity, result, undefined, bound);
    await this.host.save();

    if (this.host.cancelled()) this.host.failed(true);

    return this.host.cancelled() ? { status: 'interrupted', text: '' } : result;
  }

  private recordExhaustion(activity: Activity, result: TurnResult): void {
    if (
      result.status === 'failed' &&
      result.exhausted &&
      !unreadAfterBackgroundExhaustion(result)
    )
      this.usage.exhausted(
        activity.agent,
        this.host.conversation().cwd,
        result.limit,
      );
  }

  private async finishActivity(
    activity: Activity,
    result: TurnResult,
    ownsWrites?: () => boolean,
    bound = false,
  ): Promise<void> {
    const conversation = this.host.conversation();
    const completed = result.status === 'completed';
    await this.host.files().flush();

    if (!completed) {
      this.host.notice(result.error ?? 'Turn interrupted');

      // a terminal failure drops any successor review this follow-up has already admitted
      if (result.status === 'failed' && !(bound && result.exhausted))
        this.host.failed(true);
    }

    await endActivity(
      this.host.workspace(),
      conversation,
      activity,
      completed,
      () => this.host.acceptMemory(activity.agent),
      result.status === 'failed' && result.exhausted && ownsWrites
        ? {
            ownsWrites: () =>
              !result.mixedMemory && !result.inputUnread && ownsWrites(),
            persist: () => this.host.save(),
          }
        : undefined,
    );

    if (completed) this.usage.others(activity.agent, conversation.cwd);
  }

  private async connectForTurn(scope: MemoryScope, ready?: () => boolean) {
    try {
      return await this.link.connect(
        undefined,
        scope,
        undefined,
        ready ?? 'opening',
      );
    } catch (error) {
      if (!this.host.cancelled() || !aborted(error)) throw error;
    }
  }

  retain(id: string, context?: readonly string[]): void {
    if (!context?.length) return;

    const pending = this.pendingContext.get(id) ?? [];
    this.pendingContext.set(id, [...pending, ...context]);
  }

  forget(id: string): void {
    this.pendingContext.delete(id);
    this.familiarReports.delete(id);
  }
}
