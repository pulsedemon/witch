import { turnNotice } from './conversation-output.js';
import { submitShell, turnSubmission } from './runtime/submission.js';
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
import type { ReviewAdmission } from './review/review-admission.js';
import type { FeedbackController } from './review/feedback-controller.js';
import {
  continuationInstruction,
  reviewInput,
  reviewReport,
  stoppedOnOrdinaryBlockers,
  type ReviewContinuation,
  type ReviewRecovery,
} from './review/review-continuation.js';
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
import {
  completeConflictRepair,
  repairInstruction,
  type Repair,
} from './repository/pr-repair.js';
import type { Conflict } from './repository/repository.js';
import type { SessionLink } from './session-link.js';
import { ReportInboxes } from './report-inbox.js';
import type { RuntimeSwitch } from './runtime-switch.js';
import { phaseTaskOpening, type TurnPlacement } from './handoff.js';
import type { Snapshot } from './snapshot.js';
import {
  lastTurnDetails,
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
import type { CompactOptions, TurnOptions } from './turn-options.js';
import type { ContinuationCallbacks } from './turn-options.js';
import { purposes, unsentInput, type TurnKind } from './turn-purposes.js';
import { sameProject } from './answer-project.js';

interface TurnHost {
  balance: RuntimeSwitch['balance'];

  /** the turn yielded to a phase change, so the user's task stays unfinished until its continuation settles. */
  phasePending(): boolean;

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
    ownsWrites: (save?: 'completed') => boolean;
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

function guardCompaction({ workPhase, reviewPrompt }: CompactOptions) {
  return !!workPhase || reviewPrompt !== undefined;
}

const headMoved = "its pull request's head changed";

/** runs the open conversation's turns and compactions, and holds the Witch context they have yet to deliver. */
export class TurnRunner {
  /** the repair, review-feedback, merge or /review continuation turn in flight, which takes the user's ordinary prompts; each pending steer settles to whether the agent took it. */
  steerable?: { pending: Promise<boolean>[]; taken: boolean };
  /** steers into the user's own turn in flight; the turn records its images only after their rows are shown. */
  private directSteers?: Promise<boolean>[];
  /** the prompt row of the last ordinary user turn, where its images and steers start; not saved across restarts. */
  lastPrompt?: { conversation: string; row: string };
  get reportPhaseReports() {
    return this.reports.phaseFor(this.coordination?.phaseTurn);
  }
  /** the turn in flight replies to a `!` command, so the prompts queued behind it wait for a later turn. */
  answeringCommand = false;
  private readonly pendingContext = new Map<string, string[]>();
  readonly reports: ReportInboxes;
  reviewAdmission?: Pick<ReviewAdmission, 'pending'>;
  private openTurns = 0;
  private readonly resends = new Set<Promise<void>>();

  /** settles once every pending post-compaction context resend has steered, given up or ended with its turn; steered input waits for it. */
  get contextResent(): Promise<void> | undefined {
    return this.resends.size
      ? Promise.all(this.resends).then(() => {})
      : undefined;
  }

  constructor(
    private readonly host: TurnHost,
    private readonly memory: Memory,
    private readonly link: SessionLink,
    private readonly compaction: Compaction,
    private readonly usage: AccountUsage,
    private readonly feedback: FeedbackController,
    private readonly coordination?: SessionCoordination,
  ) {
    this.reports = new ReportInboxes(host);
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
    checkRepairCheckout?: TurnOptions['checkRepairCheckout'],
    repairAttempt?: string,
    left?: () => Promise<void>,
  ): Promise<TurnResult | undefined> {
    let result: TurnResult | undefined;

    await this.steerableTurn(async () => {
      result = await this.run(repairInstruction(repair), 'repair', {
        repair,
        refused,
        checkRepairCheckout,
        repairAttempt,
        afterDelivery: left,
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
    owner: ContinuationCallbacks & {
      pending(): boolean;

      inputWaiting(): boolean;
      throughHold?: true;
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
    const stop = this.reports.signal;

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
        } else if (
          result?.status === 'completed' &&
          stoppedOnOrdinaryBlockers(continuation, owner) &&
          !pending &&
          !owner.pending()
        ) {
          this.host.notice(
            'Review stopped on blockers. No further /review is pending. If work remains and the follow-up gave no next step, ask Witch to resume from the blocker report.',
          );
        }
      }

      return { result };
    } finally {
      // the parked review owns the report until its instruction is current and can run.
      if (!parked) this.reports.retain(conversation, report);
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

    await this.host.operate(async () => {
      const requests = await this.coordination!.beginAnswer();

      if (!requests.length) return;

      const turn = await this.run(answerInstruction, 'answer', { requests });
      ran = !!turn && !turn.inputUnsent;
    });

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
      const setup = { ...options, queued };

      if (queued && options.reviewPrompt !== undefined)
        setup.canDispatch = () =>
          !input.some((line) => skillCall(line, this.host.snapshot().skills));

      const run = (placement?: TurnPlacement) =>
        this.runHere(prompt, kind, { ...setup, placement });

      if (kind === 'answer' || options.reviewPrompt !== undefined)
        return await run();

      return await this.host.balance(
        queued ? input : [],
        run,
        options.workPhase,
        options.workPhase ? options.canDispatch : undefined,
        options.phaseOrigin,
      );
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
      (guardCompaction(options) && options.canDispatch?.() === false) ||
      options.requests?.some(({ project }) => project !== scope.project) ||
      options.placement?.canStart() === false ||
      (options.queued && this.host.deliveryHeld());

    if (held()) return unsentInput();

    const session =
      this.link.live(this.host.conversation().agent) ??
      (await this.connectForTurn(scope, 'reconnect'));

    if (!session) return;

    if (options.workPhase) {
      const currentPhase = options.canDispatch;

      options = {
        ...options,
        images: options.placement ? options.images : undefined,
        canDispatch: () =>
          currentPhase?.() !== false &&
          !this.host.deliveryHeld() &&
          session === this.link.session,
      };
    }

    const checkUsage = kind !== 'answer' && session.info.hasHistory;
    const usage = checkUsage ? await session.contextUsage() : undefined;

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

      const compacted = await this.compact(scope, options).finally(() => {
        // a review prompt runs inside the review's operation, which resets the phase only when the review ends
        if (
          options.reviewPrompt !== undefined &&
          !this.host.cancelled() &&
          this.host.snapshot().phase === 'compacting'
        )
          this.host.publish({ phase: 'running' });
      });

      if (
        this.host.snapshot().phase === 'compacting' &&
        (compacted.status === 'completed' || compacted.inputUnsent)
      )
        this.host.publish({ phase: 'running' });

      if (compacted.status !== 'completed' || compacted.inputUnsent)
        return compacted;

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
      afterDelivery,
      showing,
      unsent,
      queued = false,
      requests,
      silent,
      workPhase,
      reviewPrompt,
      continuation,
      bound,
      throughHold,
      continues,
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

    const run = await this.host.beginActivity(
      kind === 'handoff' ? 'handoff' : 'turn',
      read,
    );

    const { activity, scope } = run;
    // a spell listed after the queue took the batch has to wait for the review to finish.
    let spell = false;

    const held = () =>
      (reviewPrompt !== undefined && (spell ||= canDispatch?.() === false)) ||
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

      await this.finishActivity(run, failed);

      return failed;
    }

    const over = () =>
      this.host.cancelled() ||
      session?.closed === true ||
      (reviewPrompt === undefined && canDispatch?.() === false);

    const closedBeforeStart = () =>
      session?.closed &&
      !this.host.cancelled() &&
      placement?.canStart(activity) === false;

    const interrupted = () =>
      answer || closedBeforeStart()
        ? unsentInput()
        : { status: 'interrupted' as const, text: '' };

    if (
      workPhase &&
      session &&
      !session.closed &&
      !this.host.cancelled() &&
      canDispatch?.() === false
    )
      return unsentInput();

    if (!session || over()) return interrupted();

    const command = kind === 'turn' ? shellCommand(prompt) : undefined;
    const typed = queued && command === undefined;

    const phases =
      !!workPhase ||
      (((typed && ordinary) ||
        (silent === 'reports' && !!conversation.lastTurn)) &&
        reviewPrompt === undefined &&
        !conversation.sessions[activity.agent]?.nextTurnChoice);

    if (!answer)
      this.coordination?.beginTurn(activity.id, typed || !!workPhase, phases);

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

      const interruptedPlans =
        kind === 'turn' && !silent && !reviewPrompt
          ? conversation.interruptedPlans
          : undefined;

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
          interruptedPlans,
          coordination: resent ? resent.coordination : initial,
          pendingContext: resent ? undefined : pendingContext,
          reviewPrompt,
          command: resent ? undefined : command,
          familiarCommand: familiarCommand(session, this.coordination),
          phaseCommand:
            phases && this.coordination
              ? `${this.coordination.commandPrefixes().control} --phase-turn ${activity.id} --phase`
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

      const stillOwned = (reason?: (why: string) => void) =>
        !owned ||
        (owned.owner === conversation.id &&
          this.coordination?.reviews.owns(
            owned.claim,
            owned.pullRequest,
            scope.project,
            undefined,
            reason,
            bound && (review ? 'feedback' : 'repair'),
          ));

      if (owned) {
        let refusal: string | undefined;
        let reason = '';

        try {
          if (!(await stillOwned(bound ? (why) => (reason = why) : undefined)))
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

      const phaseReports = this.reports.beginPhase(
        answer ? undefined : activity.id,
        session.info.id,
        options.phaseReports,
        ordinary && !command
          ? phaseTaskOpening(this.host.snapshot().items, row.id)
          : options.reportTask,
        silent === 'reports',
      );

      let result: TurnResult;
      let steering: Promise<void> | undefined;
      let sentContext: readonly string[] | undefined;
      let inputSent = false;
      let sentPlans: typeof interruptedPlans;
      let announced = false;
      const selected = conversation.sessions[activity.agent]?.nextTurnChoice;
      const choice = answer || kind === 'handoff' ? undefined : selected;
      let reserved: ReturnType<ReportInboxes['reserve']> | undefined;
      let shellHeld = false;
      // escape can clear the pending phase after recovery completed the turn for it
      let recoveryYielded = false;
      const yielded = () => recoveryYielded || this.host.phasePending();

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
          const checking = this.reports.signal;

          // a read published during an awaited check can have replaced the one that confirmed the pull request
          const lost = () =>
            bound && owned
              ? (this.coordination?.reviews.unconfirmed(
                  owned.pullRequest,
                  review ? 'feedback' : 'repair',
                ) ?? (headChanged() ? headMoved : undefined))
              : undefined;

          // the user's typed review checks past an earlier Escape's hold; a new Escape cancels it instead
          const heldBack = () => !throughHold && checking.aborted;

          const hasResult =
            review &&
            (() =>
              this.feedback.hasResult(
                review,
                throughHold ? undefined : checking,
              ));

          const checked = async (check = options.checkTip) => {
            // the checkout can change while the receipt lookup is pending.
            if (report?.handoff && hasResult && (await hasResult()))
              return false;

            const tip = !over() && !heldBack() ? await check?.() : undefined;
            const refusal = tip ?? lost();

            if (refusal !== undefined && !over() && !heldBack())
              refused?.(refusal);

            return refusal === undefined && !over() && !heldBack();
          };

          const needsCheck = options.checkTip || (bound && owned);

          const rebuild = async () => {
            input = await context();

            return !unavailable() && (!needsCheck || checked());
          };

          let ready = !unavailable() && (!needsCheck || (await checked()));

          while (ready && !contextCurrent()) ready = await rebuild();

          const eligible =
            kind === 'turn' &&
            reviewPrompt === undefined &&
            this.reports.available(options.phaseReports, session.info.id);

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
            const attach = (text?: string) => reserved?.context(text) ?? text;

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
                      text: attach(restored.context),
                      policy: current?.snapshot,
                    };
                  },
                  (policy) => watch?.delivered(policy),
                  contextCurrent,
                  async () =>
                    (await rebuild()) && (attach(input.context) ?? false),
                );

            try {
              if (eligible)
                reserved = this.reports.reserve(
                  conversation.id,
                  checking,
                  unavailable,
                  silent === 'reports',
                  phaseReports,
                  session.info.id,
                  !!workPhase,
                );

              const turnContext = attach(input.context);

              const dispatch = () => {
                if (unavailable() || (bound && heldBack())) return false;

                const current =
                  options.repairAttempt &&
                  this.coordination?.observedPullRequest(scope.project);

                // the status check refuses a checkout that left the branch but still follows its pull request.
                const why =
                  lost() ??
                  (options.repairAttempt && repair
                    ? this.coordination?.reviews.unconfirmed(
                        repair.pullRequest,
                        'repair',
                      )
                    : undefined) ??
                  (options.repairAttempt &&
                  repair &&
                  (!current ||
                    current.commit !== repair.pullRequest.commit ||
                    current.branch !== repair.pullRequest.branch ||
                    (current.mergeable !== 'CONFLICTING' &&
                      current.mergeable !== 'UNKNOWN'))
                    ? 'The pull request changed before the repair prompt was sent.'
                    : undefined);

                // GitHub reads UNKNOWN while it computes mergeability. like a moved head, the attempt goes back
                // undeclined and unspent, so the next CONFLICTING read selects the recovery again.
                const computing =
                  why === undefined &&
                  !!current &&
                  current.mergeable === 'UNKNOWN';

                if (why !== undefined) refused?.(why);
                else if (computing) refused?.('', true);

                return why === undefined && !computing;
              };

              const join = () => {
                if (typed) steering = this.host.steerQueued();
              };

              const submission =
                pendingHandoff || choice || workPhase || options.repairAttempt
                  ? turnSubmission(
                      files,
                      session,
                      placement,
                      dispatch,
                      turnContext === undefined ? 'input' : 'context',
                      {
                        submitted: join,
                        choice,
                        repairAttempt: options.repairAttempt,
                        beforeContext: reserved?.beforeContext,
                        guardWrite: !!workPhase,
                      },
                    )
                  : undefined;

              const stop = answer && AbortSignal.any([checking, answer.signal]);
              const waiting = this.reviewAdmission?.pending;

              // initial dispatch can park an unread report. recovery already owns a submitted receipt.
              const recoverCompaction =
                'replaceTurn' in recovery && session.info.agent === 'codex'
                  ? () => {
                      const build = recovery.replaceTurn();

                      const waitingForReview = () => {
                        const pending = this.reviewAdmission?.pending;

                        return !!pending && pending !== waiting;
                      };

                      const current = () =>
                        !this.host.halted() &&
                        !this.host.phasePending() &&
                        !waitingForReview() &&
                        !this.host.cancelled() &&
                        this.link.session === session &&
                        (!bound || !heldBack()) &&
                        lost() === undefined &&
                        !headChanged();

                      return {
                        current,
                        phasePending: () =>
                          (recoveryYielded =
                            !this.host.halted() && this.host.phasePending()),
                        waitingForReview,
                        hasResult,
                        async build() {
                          const prepared = await build();
                          const progress: ReviewRecovery = {};

                          if (
                            !prepared ||
                            !current() ||
                            !(await stillOwned()) ||
                            !current() ||
                            (await options.checkTip?.(progress)) !==
                              undefined ||
                            !current() ||
                            (hasResult && (await hasResult()))
                          )
                            return;

                          if (progress.instruction)
                            prepared.text += '\n\n' + progress.instruction;

                          if (typed)
                            prepared.text +=
                              "\n\nThe interrupted task is the user's latest request. Any earlier Witch request to summarize for a model switch applied only to that switch. If the user asked you to resume work, take the next authorized step now. If blocked, identify what prevents progress.";
                          else if (kind === 'handoff')
                            prepared.text +=
                              '\n\nThe interrupted task is only to finish the handoff summary for a model switch. Do not run tools or change files.';

                          return prepared;
                        },
                      };
                    }
                  : undefined;

              const sending = session.send(input.prompt, {
                recoverCompaction,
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
                handoffRange: () => input.handoffRange,
                refreshContext: recovery.refreshContext,
                beforeInput: options.checkRepairCheckout
                  ? () => checked(options.checkRepairCheckout)
                  : reviewPrompt !== undefined
                    ? async () => dispatch()
                    : undefined,
                canDispatch:
                  placement ||
                  canDispatch ||
                  typed ||
                  options.checkRepairCheckout
                    ? dispatch
                    : undefined,
                ...(reserved
                  ? {
                      familiarReports: reserved.prepare,
                      reportsAfterPlacement: reserved.retained,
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

              sentPlans = interruptedPlans;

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
      reserved?.settle(result);

      const vetoed =
        result.inputUnsent &&
        (spell || placement?.vetoed || closedBeforeStart());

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

      if (command === undefined && !result.inputUnsent) {
        delivered?.();
        await afterDelivery?.();
      }

      // before the save below, since a throw from the cleanup in `finally` loses a completed result
      if (repair && result.status === 'completed' && !result.inputUnsent)
        completeConflictRepair(conversation, repair);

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

      // an unread reply to a command stays sent, so only the context receipt gives its context back
      if (result.inputUnsent || result.contextUnread)
        this.retain(conversation.id, sentContext);
      else if (sentPlans && conversation.interruptedPlans === sentPlans)
        delete conversation.interruptedPlans;

      this.retain(conversation.id, result.unreadContext);

      if (ordinary && !back && !unreadAfterBackgroundExhaustion(result)) {
        const details = lastTurnDetails(this.host.snapshot().items, row.id);

        this.lastPrompt = details.row
          ? { conversation: conversation.id, row: details.row }
          : undefined;

        conversation.lastTurn = {
          id: activity.id,
          status: yielded() ? 'interrupted' : result.status,
          ...details,
        };
      } else if (workPhase && !back && conversation.lastTurn)
        // the yielding turn left the user's task to this continuation, whose outcome a later handoff reads
        conversation.lastTurn.status = yielded()
          ? 'interrupted'
          : result.status;
      else if (
        continuation === 'task' &&
        !back &&
        result.status === 'completed' &&
        conversation.lastTurn &&
        conversation.lastTurn.status !== 'completed'
      )
        conversation.lastTurn.continued = true;

      // rollback or operation settlement must keep the notes' author until the destination is quiet.
      if (!vetoed)
        await this.finishActivity(run, this.compaction.failure ?? result, {
          peerAnswer: !!answer,
          saveRefusal: queued && kind === 'turn' && !this.compaction.failure,
          bound: bound || continues,
          shellHeld: shellHeld && !this.host.cancelled(),
          pendingReviewPrompt: reviewPrompt !== undefined && back,
        });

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
        result.status === 'completed' &&
        !yielded()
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
    options: CompactOptions,
  ): Promise<TurnResult> {
    const { queued, bound, continues, placement, reviewPrompt, canDispatch } =
      options;

    const run = await this.host.beginActivity('turn', read);
    const { activity, scope } = run;
    const guardWrite = guardCompaction(options);

    const admitted = () =>
      ((read !== undefined && !guardWrite) || canDispatch?.() !== false) &&
      placement?.canStart(activity) !== false &&
      (!queued || !this.host.deliveryHeld(true));

    const result = await compactSession(
      () => this.connectForTurn(scope, queued ? admitted : 'turn'),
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
          { guardWrite },
        ),
    );

    if (result.inputUnsent && !result.exhausted && placement?.vetoed) {
      if (queued && placement.waitingForUsage && !this.host.cancelled())
        this.host.publish({ waitingForUsage: true });

      return unsentInput();
    }

    if (result.inputUnsent && result.status !== 'failed') return result;

    this.recordExhaustion(activity, result);

    // a compaction before a review prompt ends before the prompt is sent, so the prompt stays queued and the review keeps running; a stop halts below.
    if (result.status !== 'failed')
      this.host.failed(
        result.status !== 'completed' && reviewPrompt === undefined,
      );

    await this.finishActivity(run, result, {
      bound: bound || continues,
      pendingReviewPrompt: reviewPrompt !== undefined,
    });

    await this.host.save();

    if (!this.host.cancelled()) return result;

    this.host.failed(true);

    // a stopped correction keeps its confirmed refusal for the review's outcome
    return continues && result.status === 'failed' && result.exhausted
      ? result
      : { status: 'interrupted', text: '' };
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
    { activity, ownsWrites }: Awaited<ReturnType<TurnHost['beginActivity']>>,
    result: TurnResult,
    {
      peerAnswer = false,
      saveRefusal = false,
      bound = false,
      shellHeld = false,
      pendingReviewPrompt = false,
    }: {
      peerAnswer?: boolean;
      saveRefusal?: boolean;
      bound?: boolean;
      shellHeld?: boolean;
      pendingReviewPrompt?: boolean;
    } = {},
  ): Promise<void> {
    const conversation = this.host.conversation();
    const completed = result.status === 'completed';
    await this.host.files().flush();

    if (result.status === 'failed' || (!completed && !shellHeld)) {
      this.host.notice(result.error ?? 'Turn interrupted');

      // a terminal failure drops any successor review this follow-up has already admitted
      if (
        result.status === 'failed' &&
        !(bound && result.exhausted) &&
        !pendingReviewPrompt
      )
        this.host.failed(true);
    }

    // the answer runs separately. any drafts still belong to the owner's native session.
    if (!peerAnswer)
      await endActivity(
        this.host.workspace(),
        conversation,
        activity,
        completed,
        () => this.host.acceptMemory(activity.agent),
        () =>
          !result.mixedMemory &&
          !result.inputUnread &&
          ownsWrites(completed ? 'completed' : undefined),
        saveRefusal && result.status === 'failed' && result.exhausted
          ? () => this.host.save()
          : undefined,
      );

    if (completed) this.usage.others(activity.agent, conversation.cwd);
  }

  private async connectForTurn(
    scope: MemoryScope,
    admission: 'turn' | 'reconnect' | (() => boolean) = 'turn',
  ) {
    if (this.host.cancelled()) return;

    try {
      return await this.link.connect(undefined, scope, undefined, admission);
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
    this.reports.forget(id);
  }
}
