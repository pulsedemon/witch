import { turnNotice, type TurnNotice } from './conversation-output.js';
import { submitShell, turnSubmission } from './runtime/submission.js';
import { settleMemory } from './memory-settlement.js';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { aborted, errorMessage } from '../errors.js';
import type { AgentSession, TurnResult } from '../agents/types.js';
import { unreadAfterBackgroundExhaustion } from '../agents/types.js';
import type { Memory, MemoryScope } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import type { ConversationStore } from '../persistence/store.js';
import { endActivity, type Activity } from './activity.js';
import {
  compactSession,
  resendAfterCompaction,
  type Compaction,
} from './compaction.js';
import type { SessionCoordination } from './coordination/coordination.js';
import {
  watchClaimPolicy,
  type ClaimPolicyWatch,
} from './coordination/coordination-policy.js';
import type { FeedbackController } from './review/feedback-controller.js';
import {
  continuationInstruction,
  deferredInstruction,
  reviewInput,
  reviewReport,
  type ReviewContinuation,
  type ReviewReport,
} from './review/review-continuation.js';
import type { RetainedReview } from './review/retained-review.js';
import type { Correction } from './review/review.js';
import {
  reviewInstruction,
  type ReviewBatch,
} from './review/feedback-receipts.js';
import { answerInstruction } from './coordination/peer-requests.js';
import {
  preparePeerAnswers,
  recordPeerAnswers,
  peerAnswerOutputSchema,
  type PeerAnswerBatch,
} from './coordination/peer-answers.js';
import {
  familiarCommand,
  nativePrompt,
  shellCommand,
  skillCall,
} from './prompts.js';
import {
  mergeInstruction,
  type MergeFollowup,
} from './repository/merge-continuation.js';
import { repairInstruction, type Repair } from './repository/pr-repair.js';
import type { Conflict } from './repository/repository.js';
import type { SessionLink } from './session-link.js';
import type { RuntimeSwitch } from './runtime-switch.js';
import type { TurnPlacement } from './handoff.js';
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
import { purposes, unsentInput, type TurnKind } from './turn-purposes.js';
import { sameProject } from './answer-project.js';

interface TurnOptions extends TurnNotice {
  placement?: TurnPlacement;
  /** after setup, cancel dispatch for a superseding switch or review, or input a retry must yield to. */
  canDispatch?: () => boolean;
  delivered?: () => void;
  /** takes the batch out of the saved queue when publishing its row. */
  showing?: (row: string) => void;
  /** the agent never read the prompt, before the unread prompts go back to the queue. */
  unsent?: () => void;
  queued?: boolean;
  /** a turn Witch composed, such as a /review correction, adds no user row and doesn't title the conversation. */
  silent?: 'correction' | 'reports';
  continuation?: 'review' | 'task';
  /** the turn continues its repair's or feedback batch's /review, whose binding a read dropped for a moved commit still confirms. */
  bound?: true;
  /** a repair or /review continuation refused before native input, with the ownership check's error when it threw. `moved` marks a blocked repair whose pull request head changed, which spends no attempt. */
  refused?: (error: string, moved?: boolean) => void;
  checkTip?: () => Promise<string | undefined>;
  report?: ReviewReport;
  /** saved images the turn sends as they are, as a handoff's continuation resends its unfinished turn's. */
  images?: readonly string[];
}

type CompactOptions = Pick<TurnOptions, 'queued' | 'bound' | 'placement'>;

interface FamiliarReport extends Pick<ReviewReport, 'text' | 'deferred'> {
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

interface TurnHost {
  balance: RuntimeSwitch['balance'];

  conversation(): ConversationRecord;

  workspace(): Workspace;

  files(): ConversationStore;

  snapshot(): Snapshot;

  conflict(): Conflict | undefined;

  cancelled(): boolean;

  halted(): boolean;

  deliveryHeld(joiningCompaction?: boolean): boolean;

  publish(update: Partial<Snapshot>): void;

  display(update: DisplayUpdate, save?: boolean): void;

  notice(text: string): void;

  report(error: unknown): void;

  save(): Promise<void>;

  persist(operation: Promise<void>): void;

  beginActivity(
    kind: Activity['kind'],
    scope?: MemoryScope,
  ): Promise<{
    activity: Activity;
    scope: MemoryScope;
    ownsWrites: () => boolean;
  }>;

  steerQueued(): Promise<void>;

  /** saves the images the prompt's markers name into the conversation. */
  prepareImages(prompt: string): Promise<string[]>;

  /** sets whether a failed turn holds the queue for the composer. */
  failed(failed: boolean): void;

  acceptMemory(agent: string): boolean;

  operate(operation: () => Promise<void>): Promise<void>;
}

/** a Codex steer's reply can land after its turn completes, and another steer can start while one settles. */
async function settleSteers(pending: readonly Promise<boolean>[] = []) {
  for (const steer of pending) await steer;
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

    return (removing: Promise<void>, directory: string) =>
      removing
        .catch((error: unknown) =>
          this.reportNotice(
            inbox,
            `Could not remove the staged review directory ${directory}: ${errorMessage(error)}`,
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

    // context can arrive before stale reports drop out, so positions cannot identify the deferred outcomes.
    const tag = batch.some(({ deferred }) => deferred)
      ? `deferred-review-${randomUUID()}`
      : undefined;

    const refresh = async () => {
      if (signal.aborted || blocked()) return false;

      batch = await this.freshReports(inbox, batch, signal);

      return (
        !signal.aborted && (!reportsOnly || batch.length > 0) && !blocked()
      );
    };

    return {
      instruction:
        tag &&
        `Apply this rule only to review outcomes enclosed in <${tag}> and </${tag}> in the attached reports. ${deferredInstruction}`,
      retained: batch.some(({ review }) => review),
      // a report-only move can write context before it asks for reports.
      beforeContext: reportsOnly ? () => prepared || refresh() : undefined,
      prepare: async (): Promise<readonly string[] | false> => {
        if (!(await refresh())) return false;

        prepared = true;

        return batch.map(({ text, deferred }) =>
          deferred ? `<${tag}>\n${text}\n</${tag}>` : text,
        );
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
    { instruction, report, check }: Correction,
    delivered?: () => void,
  ): Promise<string | undefined> {
    const conversation = this.host.conversation();

    const done = await this.run(instruction, 'correction', {
      silent: 'correction',
      delivered,
      report: { text: report, check },
    });

    if (
      done?.status !== 'completed' ||
      this.host.cancelled() ||
      this.host.halted() ||
      conversation.activity
    )
      return;

    const settled = await this.link.settlement.run((beside) =>
      settleMemory(this.host.workspace(), beside),
    );

    if (!settled) return;

    const { recovery, failure } = settled;

    if (failure) this.host.notice(`Memory publication failed: ${failure}`);

    // a stop or error during memory settlement also ends the review.
    if (!recovery && !failure && !this.host.cancelled() && !this.host.halted())
      return done.final ?? done.text;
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

    return delivered ? result : unsentInput();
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

  /** recheck the originating repair or feedback batch's binding before sending its /review continuation. */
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
    const report = reviewReport(continuation);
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
          report.receipt = undefined;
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
      if (!parked) this.retainReport(conversation, report);
    }
  }

  /** unsent and unread outcomes stay in the inbox with their deferral rule. */
  retainReport(id: string, { text, deferred, receipt }: ReviewReport): void {
    const inbox = this.beginReport(id);
    const entry = { text, deferred, name: '/review' };

    try {
      if (receipt) this.settleFamiliarReports(inbox, [entry], receipt);
      else inbox.pending.push(entry);
    } finally {
      this.endReport(inbox);
    }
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

        if (!requests.length) return;

        const turn = await this.run(answerInstruction, 'answer', { requests });
        ran = !!turn && !turn.inputUnsent;
      })
      .finally(() => this.host.publish({ answering: false }));

    return ran;
  }

  /** admitted automatic turns have already spent their attempt, so only queued user input waits behind delivery holds. */
  async run(
    input: string | readonly string[],
    kind: Exclude<TurnKind, 'handoff'>,
    options: Omit<TurnOptions, 'queued' | 'placement'>,
  ): Promise<TurnResult | undefined> {
    if (kind !== 'answer') this.admit();

    try {
      const queued = typeof input !== 'string';
      const prompt = queued ? input.join('\n') : input;

      const run = (placement?: TurnPlacement) =>
        this.runHere(prompt, kind, { ...options, queued, placement });

      if (kind === 'answer') return await run();

      return await this.host.balance(queued ? input : [], run);
    } catch (error) {
      this.host.report(error);
    } finally {
      if (kind !== 'answer') this.openTurns--;
    }
  }

  private async runHere(
    prompt: string,
    kind: TurnKind,
    options: TurnOptions,
  ): Promise<TurnResult | undefined> {
    const scope = await this.memory.scopePaths(this.host.conversation().cwd);

    const held = () =>
      options.requests?.some(({ project }) => project !== scope.project) ||
      options.placement?.canStart() === false ||
      (options.queued && this.host.deliveryHeld());

    if (held()) return unsentInput();

    const session =
      this.link.live(this.host.conversation().agent) ??
      (await this.connectForTurn(scope));

    if (!session) return;

    const usage = session.info.hasHistory
      ? await session.contextUsage()
      : undefined;

    if (this.host.cancelled() || this.link.session !== session) return;

    if (held()) return unsentInput();

    if (session.closed) return;

    const window = session.usage.contextWindow;

    const compactAt =
      window !== undefined && window > 0
        ? compactionThreshold(window).percent
        : defaultCompactionPercent;

    if (usage !== undefined && usage >= compactAt) {
      this.host.publish({ phase: 'compacting' });
      const compacted = await this.compact(scope, options);

      if (compacted.status !== 'completed' && !compacted.inputUnsent)
        return compacted;

      this.host.publish({ phase: 'running' });

      if (compacted.inputUnsent) return compacted;

      if (held()) return unsentInput();
    }

    return this.performTurn(prompt, kind, options, scope);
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
      placement,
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
    const answer = kind === 'answer' ? new AbortController() : undefined;
    const automatic = purposes[kind] !== 'user';
    const steerable = this.steerable;
    // a familiar-report turn announces its completion, but only the user's own turn becomes the one a handoff resends
    const ordinary = kind === 'turn' && !silent && !continuation;

    if (kind === 'turn') this.host.publish({ completedTurn: undefined });

    const { activity, scope, ownsWrites } = await this.host.beginActivity(
      kind === 'handoff' ? 'handoff' : 'turn',
      read,
    );

    const held = () =>
      placement?.canStart(activity) === false ||
      (queued && this.host.deliveryHeld());

    if (held()) return unsentInput();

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

    // a closed adapter can return unsent without ever reaching its first-write check.
    const closedBeforeStart = () =>
      session?.closed &&
      !this.host.cancelled() &&
      placement?.canStart(activity) === false;

    const interrupted = () =>
      closedBeforeStart()
        ? unsentInput()
        : { status: 'interrupted' as const, text: '' };

    if (!session || over()) return interrupted();

    const command = kind === 'turn' ? shellCommand(prompt) : undefined;
    const typed = queued && command === undefined;

    if (!answer) this.coordination?.beginTurn(activity.id, typed);

    let batch: PeerAnswerBatch | undefined;
    const direct: Promise<boolean>[] = [];

    try {
      if (ordinary) this.directSteers = direct;

      batch = requests && (await preparePeerAnswers(requests));
      // plan reviews stay listed so a late failure amends their row
      const runs = this.host.snapshot().subagents;
      const keep = runs.filter((s) => s.planReview || s.status === 'running');
      this.host.publish({ subagents: keep });
      this.answeringCommand = command !== undefined;
      const handoff = conversation.handoff;

      const pendingHandoff =
        !answer && handoff?.to === conversation.agent ? handoff : undefined;

      const readCoordination = () => this.coordination?.context(scope.project);
      const initial = await readCoordination();

      const pendingContext = automatic
        ? undefined
        : this.pendingContext.get(conversation.id);

      // a resend refreshes claim policy. only the first context refers to the preceding shell output.
      const context = async (resent?: { coordination: typeof initial }) => {
        const generation = this.link.generation;
        const hadSummary = pendingHandoff?.contextSession === session.info.id;

        const input = await nativePrompt({
          prompt,
          memory: this.memory,
          workspace: this.host.workspace(),
          scope,
          revision: activity.baseRevision,
          reference: conversation.sessions[conversation.agent]!,
          forceContext: !!resent,
          pendingHandoff: !resent && hadSummary ? undefined : pendingHandoff,
          coordination: resent ? resent.coordination : initial,
          pendingContext: resent ? undefined : pendingContext,
          command: resent ? undefined : command,
          familiarCommand: familiarCommand(session, this.coordination),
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
          ...this.feedback.prompt(bound && !!review),
          pullRequest: this.coordination?.observedPullRequest(scope.project),
        });

        return { ...input, generation, hadSummary };
      };

      let input = await context();
      const contextCurrent = () => input.generation === this.link.generation;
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

      // only the prompt owns image markers. a handoff can quote old ones.
      // a prior stop aborted the previous controller, so don't start a new conversion after it.
      const images = options.images
        ? [...options.images]
        : typed && !over()
          ? await this.host.prepareImages(prompt).catch((error: unknown) => {
              if (over()) return [];

              throw error;
            })
          : [];

      if (over()) return interrupted();

      if (held()) return unsentInput();

      const { cwd, title } = conversation;
      const role = ordinary ? 'user' : 'notice';
      const row = { id: randomUUID(), kind: role, cwd } as const;
      const text = turnNotice(prompt, { requests, review, repair, merge });
      const item = { ...row, text, ...(images.length ? { images } : {}) };
      const provisional = queued && pendingHandoff?.balanced;

      const saveRow = () => {
        showing?.(row.id);
        this.host.persist(this.host.save());
      };

      if (kind === 'turn' && !silent && title === untitled)
        conversation.title = prompt.trim().replace(/\s+/g, ' ').slice(0, 80);

      if (provisional) saveRow(); // recovery needs the row id before the history append

      if (command !== undefined && !provisional && !silent) {
        const shown = { ...item, at: new Date().toISOString() };
        this.host.publish({ items: [...this.host.snapshot().items, shown] });

        // listeners can stop or hold delivery here. even a retracted row would make the session resumable.
        if (over() || held()) {
          conversation.title = title;
          this.host.display({ ...row, text: '', retracted: true }, false);

          return over() ? interrupted() : unsentInput();
        }

        this.host.persist(this.host.files().append(shown));
      } else if (!silent && !answer) this.host.display(item);

      if (!provisional) saveRow();

      let result: TurnResult;
      let steering: Promise<void> | undefined;
      let sentContext: readonly string[] | undefined;
      let inputSent = false;
      let announced = false;
      const selected = conversation.sessions[activity.agent]?.nextTurnChoice;
      const choice = answer || kind === 'handoff' ? undefined : selected;
      let reports: ReturnType<TurnRunner['reserveFamiliarReports']> | undefined;
      let shellHeld = false;

      try {
        const files = this.host.files();
        const admit = () => !over() && !(shellHeld = held());

        const ran =
          command === undefined
            ? undefined
            : await submitShell(files, session, command, admit, () => {
                inputSent = true;
                delivered?.();
              });

        if (ran && ran.status !== 'completed') result = ran;
        else {
          // a hold can't stop the reply to a command that already ran
          const blocked = () => command === undefined && held();
          const unavailable = () => over() || blocked();
          const checking = this.reportSignal;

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

          const needsCheck = options.checkTip || (bound && owned);

          const rebuild = async () => {
            input = await context();

            return !unavailable() && (!needsCheck || checked());
          };

          let ready = !unavailable() && (!needsCheck || (await checked()));

          while (ready && !contextCurrent()) ready = await rebuild();

          const inbox = this.familiarReports.get(conversation.id);

          const eligible =
            kind === 'turn' && !!inbox?.pending.length && !checking.aborted;

          if (silent === 'reports' && !eligible) return unsentInput();

          if (!ready)
            result =
              review || blocked() || eligible
                ? unsentInput()
                : { status: 'interrupted', text: '' };
          else {
            if (!automatic) this.pendingContext.delete(conversation.id);

            sentContext = pendingContext;
            let watch: ClaimPolicyWatch | undefined;

            const withReportInstruction = (text?: string) =>
              reports?.instruction
                ? [text, reports.instruction].filter(Boolean).join('\n\n')
                : text;

            const recovery = answer // answers run in a separate process, so only their project check needs cleanup here
              ? { finish: () => answer.abort(), refreshContext: undefined }
              : resendAfterCompaction(
                  session,
                  {
                    link: this.link,
                    compaction: this.compaction,
                    host: this.host,
                    resends: this.resends,
                  },
                  async () => {
                    const current = await readCoordination();
                    const restored = await context({ coordination: current });

                    return {
                      text: withReportInstruction(restored.context),
                      policy: current?.snapshot,
                    };
                  },
                  (policy) => watch?.delivered(policy),
                  contextCurrent,
                  async () =>
                    (await rebuild()) &&
                    (withReportInstruction(input.context) ?? false),
                );

            try {
              if (eligible)
                reports = this.reserveFamiliarReports(
                  inbox,
                  checking,
                  unavailable,
                  silent === 'reports',
                );

              const turnContext = withReportInstruction(input.context);
              const beforeContext = reports?.beforeContext;

              const dispatch = () => {
                if (unavailable() || (bound && checking.aborted)) return false;

                const why = lost();

                if (why !== undefined) refused?.(why);

                return why === undefined;
              };

              const join = () => {
                if (typed) steering = this.host.steerQueued();
              };

              const submission =
                pendingHandoff || choice
                  ? turnSubmission(
                      files,
                      session,
                      placement,
                      dispatch,
                      turnContext === undefined ? 'input' : 'context',
                      { submitted: join, choice, beforeContext },
                    )
                  : undefined;

              const stop = answer && AbortSignal.any([checking, answer.signal]);

              const sending = session.send(input.prompt, {
                ...submission,
                ...(stop && {
                  canStart: () =>
                    sameProject(this.memory, cwd, scope.project, stop),
                  onWrite: (part) => {
                    if (part !== 'input' || silent) return;

                    announced = true;
                    this.host.display(item);
                  },
                }),
                skill: skillCall(prompt, this.host.snapshot().skills),
                context: turnContext,
                refreshContext: recovery.refreshContext,
                canDispatch:
                  placement || canDispatch || typed ? dispatch : undefined,
                ...(reports
                  ? {
                      familiarReports: reports.prepare,
                      reportsAfterPlacement: reports.retained,
                    }
                  : report && reviewInput(report, checked)),
                purpose: purposes[kind],
                answer: batch && {
                  outputSchema: peerAnswerOutputSchema,
                  requestFile: batch.file,
                },
                images,
                ...(typed && { typed }),
              });

              if (command === undefined) inputSent = true;

              watch = watchClaimPolicy(
                this.coordination,
                kind === 'turn' || kind === 'correction' || steerable
                  ? initial?.snapshot
                  : undefined,
                (text) =>
                  !this.host.cancelled() && this.link.session === session
                    ? session.steer(text, { contextOnly: true })
                    : Promise.resolve(false),
              );

              // a moved turn must spend its own batch before any follower can replace its receipt.
              if (!submission?.onWrite) join();

              result = await sending.finally(() => watch?.stop());

              if (requests)
                await recordPeerAnswers(result, requests, this.coordination!);
            } finally {
              recovery.finish();
            }
          }
        }
      } catch (error) {
        result = { status: 'failed', text: '', error: errorMessage(error) };
      }

      if (pendingHandoff && result.contextUnread && !input.hadSummary)
        delete pendingHandoff.contextSession;

      if (pendingHandoff?.submission && !pendingHandoff.submission.steer)
        delete pendingHandoff.submission;

      const unsubmitted = pendingHandoff?.unsubmitted?.row === row.id;

      if (placement?.unwritten(result) || unsubmitted)
        result = { ...result, inputUnsent: true };

      this.recordExhaustion(activity, result);
      reports?.settle(result);

      const vetoed =
        result.inputUnsent && (placement?.vetoed || closedBeforeStart());

      // a later memory failure cannot undo delivery of the outcome
      if (bound && report && inputSent && !vetoed) report.receipt = result;

      // first, so the prompts the turn left unread go ahead of those a refused steer gives back
      await steering;
      await settleSteers(steerable?.pending);
      await settleSteers(direct);
      await this.compaction.busy;

      // the drain requeues user input. an unread automatic instruction stays out of that queue.
      if (!inputSent || (command === undefined && result.inputUnread))
        result = { ...result, inputUnsent: true };

      if (command === undefined && !result.inputUnsent) delivered?.();

      const reference = conversation.sessions[activity.agent];

      // the old receipt must not consume a restored choice on reopen.
      if (choice && reference && (result.inputUnsent || result.inputUnread))
        reference.nextTurnChoice ??= randomUUID();

      // an unread reply cannot put an executed command back on the queue.
      const back = command === undefined ? result.inputUnsent : !inputSent;

      if (back) {
        placement?.restoreInput();

        if (pendingHandoff?.unsubmitted)
          pendingHandoff.unsubmitted.prompts = [];

        unsent?.();
      }

      // one publish, so the batch and the prompts it left unread are saved together
      if (back || result.unread?.length)
        this.host.publish({
          queue: [...(result.unread ?? []), ...this.host.snapshot().queue],
        });

      // the store must save the restored batch before it removes the only other copy.
      if (!silent && (vetoed || (back && (announced || command !== undefined))))
        this.host.display({ ...row, text: '', retracted: true });

      // matching a retracted row by text would mark an earlier identical prompt unread.
      const shown =
        ordinary && command === undefined && !vetoed ? [prompt] : [];

      for (const item of unreadRows(this.host.snapshot().items, shown, result))
        this.host.display({ ...item, text: '', images: [], unread: true });

      if (result.inputUnsent) this.retain(conversation.id, sentContext);

      this.retain(conversation.id, result.unreadContext);

      if (ordinary && !back && !unreadAfterBackgroundExhaustion(result)) {
        const { items } = this.host.snapshot();
        // the turn's own row and the steers accepted after it; an unread row's images were cleared above
        const start = items.findIndex(({ id }) => id === row.id);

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

      // rollback or operation settlement must keep the notes' author until the destination is quiet.
      if (!vetoed)
        await this.finishActivity(
          activity,
          this.compaction.failure ?? result,
          queued && kind === 'turn' && !this.compaction.failure
            ? ownsWrites
            : undefined,
          bound,
          shellHeld && !this.host.cancelled(),
        );

      if (result.status === 'completed' && !answer && !back) {
        if (contextCurrent()) {
          const reference = conversation.sessions[activity.agent]!;
          reference.deliveredRevision = activity.baseRevision;
          reference.deliveredInstructionsRevision = input.instructionsRevision;
          recordDelivery(reference, input);
        }

        if (
          kind !== 'handoff' &&
          (!automatic || pendingHandoff?.balanced || report?.handoff) &&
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

  compact(
    read?: MemoryScope,
    options: CompactOptions = {},
  ): Promise<TurnResult> {
    return this.compaction.automatic(() => this.compactActivity(read, options));
  }

  private async compactActivity(
    read: MemoryScope | undefined,
    { queued, bound, placement }: CompactOptions,
  ): Promise<TurnResult> {
    const { activity, scope } = await this.host.beginActivity('turn', read);

    const admitted = () =>
      placement?.canStart(activity) !== false &&
      (!queued || !this.host.deliveryHeld(true));

    const result = await compactSession(
      () => this.connectForTurn(scope, queued ? admitted : undefined),
      () => this.host.cancelled(),
      (text) => this.host.notice(text),
      admitted,
      (session) =>
        turnSubmission(
          this.host.files(),
          session,
          placement,
          admitted,
          'compact',
        ),
    );

    if (result.inputUnsent && !result.exhausted && placement?.vetoed) {
      if (queued && placement.waitingForUsage && !this.host.cancelled())
        this.host.publish({ waitingForUsage: true });

      return unsentInput();
    }

    if (result.inputUnsent && result.status !== 'failed') return result;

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
    shellHeld = false,
  ): Promise<void> {
    const conversation = this.host.conversation();
    const completed = result.status === 'completed';
    await this.host.files().flush();

    if (result.status === 'failed' || (!completed && !shellHeld)) {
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
