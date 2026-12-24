import { dirname } from 'node:path';
import { joinStops, NativeStop, stopDeadline } from '../agents/shutdown.js';
import type { AgentStopOptions, TurnResult } from '../agents/types.js';
import { errorMessage } from '../errors.js';
import { captureExpandedCheckout } from './review/expanded-review.js';
import {
  dispatchCheck,
  expandedReview,
  reviewAtPublishedHead,
  reviewCheckoutLost,
  reviewOrigin,
  type BoundReview,
  type ReviewOrigin,
} from './review/request-binding.js';
import {
  droppedLines,
  reviewDescription,
  ReviewPreflights,
} from './review/review-lifetime.js';
import { ReviewAdmission } from './review/review-admission.js';
import type { Attachments } from './attachments.js';
import { deliverFamiliarReport } from './familiar-report-delivery.js';
import type { Compaction } from './compaction.js';
import type { SessionCoordination } from './coordination/coordination.js';
import type { ConversationPauses } from './coordination/conversation-pauses.js';
import type { FeedbackController } from './review/feedback-controller.js';
import {
  reviewReport,
  runRequestedReview,
  type ReviewContinuation,
} from './review/review-continuation.js';
import type { RetainedReview } from './review/retained-review.js';
import { ReviewStreak } from './review/review-streak.js';
import { ReviewTurns, type QueuedTurn } from './review/review-turns.js';
import type { MergeContinuation } from './repository/merge-continuation.js';
import type { PullRequestRepair } from './repository/pr-repair.js';
import { unbound } from './repository/review-ownership.js';
import { shellCommand, skillCall } from './prompts.js';
import {
  heldAnswer,
  QueueComposer,
  alone,
  joining,
  nextTurn,
  reviewInputWaiting,
  steerInOrder,
  waitsBehind,
  recordQueue,
  without,
  type Pending,
} from './queue.js';
import { steerPrompt } from './runtime/submission.js';
import { confirmed } from './runtime/balancing.js';
import type { DeliveryHost } from './delivery-host.js';
import type { FamiliarReport } from './report-inbox.js';
import type { RuntimeSwitch } from './runtime-switch.js';
import type { SessionLink } from './session-link.js';
import { holdsForNativeRun, type Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';
import type { TurnRunner } from './turn-runner.js';

export type TypedReviewResult = boolean | 'parked';

export class PromptDelivery {
  readonly composer: QueueComposer;
  readonly reviewTurns: ReviewTurns;
  /** prompts taken from the queue's head whose user row isn't saved yet. */
  private taken: Pending[] = [];
  /** prompts `send` is admitting, which neither steered nor queued yet. */
  private arriving: Pending[] = [];
  /** a queue saved before a restart or crash waits for the user, not for delivery. */
  private restoredQueue = false;
  private draining?: PromiseWithResolvers<void>;
  private readonly deliveryHolds = new Set<{ compacting?: () => boolean }>();
  private admissions = 0;
  private admitting: Promise<unknown> = Promise.resolve();
  /** the native run start whose end was last reported or seen. */
  private settledStart = 0;
  /** a wake a native run outside a turn deferred. `submission` is the halt count when the user submitted into it: that submission runs past an earlier halt, as `send` would, and a later halt leaves it for the composer. */
  private deferred?: { submission?: number };
  private halts = 0;
  /** errors reported so far; a drain stops at one reported after it began, while the failures its own turns raise don't stop it. */
  private reports = 0;
  /** after an interrupted review or deferred wake, only the user's next send delivers the held queue. */
  private relinquished = false;
  /** the halt count of an idle submission waiting for an older drain to settle before it drains again. */
  private waiting?: number;
  private continuing?: BoundReview;
  private readonly streak = new ReviewStreak();
  private readonly reviewPreflights = new ReviewPreflights((id, text) =>
    this.turns.retain(id, [text]),
  );
  private readonly admission: ReviewAdmission;
  readonly requestReview: ReviewAdmission['request'];
  readonly typedReview: ReviewAdmission['typed'];
  /** the drain owns the queue through reconciliation, even after the turn that can request a successor ends. */
  private reviewStep?: { turn?: ReviewOrigin };
  private readonly openConversation = () => this.host.record()?.id;
  /** a drop during a requested review prevents its continuation from dispatching. */
  private reviewEpoch = 0;

  constructor(
    private readonly host: DeliveryHost,
    private readonly attachments: Attachments,
    private readonly link: SessionLink,
    private readonly turns: TurnRunner,
    private readonly runtimes: RuntimeSwitch,
    private readonly compaction: Compaction,
    private readonly pauses: ConversationPauses,
    private readonly feedback: FeedbackController,
    private readonly repair: PullRequestRepair,
    private readonly merges: MergeContinuation,
    private readonly coordination?: SessionCoordination,
  ) {
    this.composer = new QueueComposer(host, (resume) => {
      const restored = this.restoredQueue;
      this.restoredQueue = false;

      if (!this.admissions) this.relinquished = false;

      if (resume || restored) this.drainAfter(true);
    });

    this.reviewTurns = new ReviewTurns(
      { ...host, conversation: host.current, held: () => host.reviews.hold },
      turns,
      link,
      {
        ready: () => {
          const { queue, skills, nativeRunning } = host.snapshot();

          return (
            this.steerable() &&
            !nativeRunning &&
            queue.length > 0 &&
            !alone(queue[0]!, skills)
          );
        },
        run: (line) => this.runNext((turn) => turn(), line),
      },
    );

    this.admission = new ReviewAdmission(
      host,
      turns,
      link,
      feedback,
      repair,
      pauses,
      this,
      this.reviewControl,
      () => this.reviewStep?.turn,
      () => this.continuing,
    );

    this.requestReview = this.admission.request;
    this.typedReview = this.admission.typed;

    if (coordination) coordination.requestReview = this.requestReview;
  }

  get admitted(): Promise<unknown> {
    return this.admitting;
  }

  /** a stop holds automatic work and interrupts target checks until the next user prompt. a conversation switch restores the selected inbox's hold. */
  get automaticHeld(): boolean {
    return this.turns.reports.signal.aborted;
  }

  set automaticHeld(held: boolean) {
    this.turns.reports.hold(held);
  }

  get drained(): Promise<void> | undefined {
    return this.draining?.promise;
  }

  get commandsPending(): boolean {
    return this.deliveryHolds.size > 0;
  }

  get compactionOnly(): boolean {
    return [...this.deliveryHolds].every(({ compacting }) => compacting?.());
  }

  restore(queue: readonly string[]): void {
    this.restoredQueue = queue.length > 0;
    this.deferred = undefined;
    this.waiting = undefined;
    this.relinquished = false;
    this.reviewStep = undefined;
    this.streak.reset();
  }

  /** idle is published before the follow-up returns its refusal and again at activation. */
  get reviewFollowUpActive(): boolean {
    return !!(
      this.reviewStep?.turn ||
      this.continuing?.handoff ||
      this.admission.pending?.priorOutcome
    );
  }

  queueSnapshot(snapshot: Snapshot): Snapshot {
    const record = this.host.record();
    const commandsPending = this.commandsPending;
    const pendingCompaction = this.compaction.pending;

    const waitingForUsage =
      !snapshot.error &&
      record?.handoff?.awaitingInput &&
      snapshot.waitingForUsage;

    const answer =
      record &&
      snapshot.phase === 'idle' &&
      !commandsPending &&
      !pendingCompaction
        ? heldAnswer(record, snapshot.queue)
        : undefined;

    return {
      ...snapshot,
      commandsPending,
      pendingCompaction,
      waitingForUsage,
      heldAnswer: answer,
      queueOwned: !!waitingForUsage || this.queueOwned(snapshot),
    };
  }

  /** whether delivery will send `snapshot`'s queue without the user acting, so the composer leaves it queued. */
  private queueOwned(snapshot: Snapshot): boolean {
    const { queue, phase, error, nativeRunning, sourceReserved } = snapshot;

    if (
      !queue.length ||
      phase !== 'idle' ||
      this.restoredQueue ||
      this.relinquished
    )
      return false;

    if (this.reviewStep || this.reviewFollowUpActive)
      return !error && !this.host.halted() && !this.automaticHeld;

    if (this.deliveryHeld) return false;

    if (this.deferred?.submission === this.halts || this.waiting === this.halts)
      return true;

    if (error) return false;

    if (this.runtimes.backgroundPending) return true;

    return (
      !!(nativeRunning || sourceReserved || this.deferred) &&
      !this.host.halted()
    );
  }

  /** halts raised so far, so work waiting across one can tell it was halted. */
  get haltCount(): number {
    return this.halts;
  }

  /** a turn failed, a switch found nowhere to go or an error was reported, so a submission a native run held goes back to the composer. */
  haltRaised(reported = false): void {
    this.halts++;

    if (reported) {
      this.reports++;
      this.runtimes.haltExhaustion();
    } else this.dropReviewRequest(this.revokedReview() ?? 'a turn failed');
  }

  /** a native run's reported end, or with no outcome `nativeRunning` going false. `start` counts native run starts, so a run outside a turn that ended unfinished, or never reported its end, drops the request as a failed turn does. */
  nativeRunEnded(start: number, outcome?: 'completed' | 'unfinished'): void {
    const unreported = !outcome && this.settledStart !== start;
    this.settledStart = start;
    this.reviewTurns.wake();

    if (this.turns.turnOpen || (!unreported && outcome !== 'unfinished'))
      return;

    if (
      unreported &&
      this.continuing &&
      this.runtimes.closingReviewSource(this.continuing.refusal)
    )
      return;

    this.dropRequested('a native run did not finish');
  }

  /** a pause stops work as Escape does, so the waiting /review it would restart goes too; its delivery hold stays the pause's. */
  pauseStop(stop: (options: AgentStopOptions) => Promise<void>): Promise<void> {
    const owner = this.host.record()?.id;
    const checked = this.reviewPreflights.get(owner)?.checked;
    const deadline = stopDeadline();
    const captures = this.admission.captures.stopping(owner, deadline);
    this.dropReviewRequest('a peer paused the work', undefined, { deadline });

    return joinStops([checked, captures, stop({ deadline })]);
  }

  /** a request that hasn't started, or a finished review's continuation, doesn't outlive the work that asked for it, so it can't run after an unrelated prompt. */
  dropReviewRequest(
    why: string,
    argument?: string,
    options: AgentStopOptions = {},
  ): void {
    const stop = new NativeStop({
      ...options,
      deadline: stopDeadline(options.deadline),
    });

    this.stopTyped(stop);
    this.dropRequested(why, argument, stop);
  }

  stopTyped(reason: Error): void {
    this.admission.stopTyped(reason);
  }

  private dropRequested(
    why: string,
    argument = this.host.reviews.takeRequest()?.argument,
    stop = new NativeStop({ deadline: stopDeadline() }),
  ): void {
    this.reviewEpoch++;
    const continuing = this.continuing;
    this.continuing = undefined;

    // a refusal the drain hasn't taken yet leaves the source exhausted, so the queue and reports wait for the user
    if (continuing?.refusal || this.runtimes.reviewSwitchWaiting) {
      this.relinquished = true;
      this.automaticHeld = true;
    }

    if (this.runtimes.reviewSwitchWaiting) this.runtimes.haltExhaustion();

    this.reviewPreflights.stop(this.host.record()?.id, stop, why);
    const report = (error: unknown) => this.host.report(error);

    if (continuing) this.endReview(undefined).catch(report);

    const priorOutcome = this.admission.pending?.priorOutcome;

    if (argument !== undefined) {
      this.admission.pending?.capture.abort(stop);
      this.admission.pending = undefined;
      this.repair.reviewDropped();
      this.feedback.reviewDropped().catch(report);
    }

    const record = this.host.record();
    const dropped = droppedLines(why, argument, continuing);

    if (!dropped.length || !record || this.host.closed()) return;

    if (continuing)
      this.turns.reports.retain(record.id, reviewReport(continuing));

    if (priorOutcome)
      this.turns.reports.retain(record.id, { text: priorOutcome });

    this.turns.retain(
      record.id,
      dropped.map(({ retained }) => retained),
    );

    for (const { shown } of dropped) this.host.notice(shown);
  }

  /** takes a waiting request and a parked continuation before `clear` disconnects, which would drop them, and drops them once `clear` has forgotten conversation `id`'s old context, so their lines and report reach the fresh session; a clear that ends before forgetting gives its own reason. */
  async clearing(
    id: string,
    clear: (forget: () => void) => Promise<void>,
  ): Promise<void> {
    const argument = this.host.reviews.takeRequest()?.argument;
    const { continuing } = this;
    this.continuing = undefined;
    let why: string | undefined;

    try {
      await clear(() => {
        this.turns.forget(id);
        this.streak.reset();
        why = 'the context was cleared';
      });
    } catch (error) {
      why ??= errorMessage(error);

      throw error;
    } finally {
      this.continuing = continuing;
      this.dropReviewRequest(why ?? 'the work was stopped', argument);
    }
  }

  automaticTurnReady(): boolean {
    return this.automaticReady() && !this.host.snapshot().queue.length;
  }

  dropHeldSwitch(): void {
    if (this.runtimes.backgroundPending) this.runtimes.haltExhaustion();
  }

  /** a typed correction's background refusal still starts its switch under an earlier Escape's hold. */
  get exhaustionHeld(): boolean {
    return this.automaticHeld && !this.admission.typedCorrecting;
  }

  private async runReviewRequest(): Promise<boolean> {
    if (this.continuing) return this.continueReview(this.continuing);

    const request = this.host.reviews.requested;

    if (!request || !this.automaticTurnReady()) return false;

    const record = this.host.record();
    const epoch = this.reviewEpoch;
    const pending = this.admission.pending;
    // the request stays pending through this read, so a stop, a pause or a prompt meanwhile still finds it
    const captured = await pending?.read;

    const continuation: BoundReview = {
      argument: request.argument,
      outcome: [],
      binding: captured?.binding,
      publishedHead: pending?.publishedHead,
      handoff: pending?.resumed ? { kind: 'successor' } : undefined,
    };

    const binding = await this.checkReviewBinding(continuation);

    if (
      this.host.record() !== record ||
      this.host.reviews.requested !== request ||
      epoch !== this.reviewEpoch ||
      !this.automaticTurnReady()
    )
      return true;

    const lost =
      binding ??
      this.revokedReview() ??
      (pending?.batch && this.feedback.reviewBinding() !== pending.batch
        ? 'the review lost its feedback batch'
        : undefined);

    if (lost) {
      this.dropReviewRequest(lost);

      return true;
    }

    this.host.reviews.takeRequest();
    this.feedback.reviewTaken();
    this.repair.reviewTaken();

    if (pending?.priorOutcome)
      this.reviewStep = { turn: reviewOrigin(pending.batch, continuation) };

    this.admission.pending = undefined;
    let exhausted: TurnResult | undefined;

    try {
      const result = await runRequestedReview(
        continuation,
        request,
        reviewAtPublishedHead(pending),
        captured,
        (options) => this.host.review(request.argument, options),
        // a blocked-merge repair can push only merges, so it cannot publish corrections
        this.repair.reviewBinding()?.blocked
          ? undefined
          : // hold the queue through the idle phase before the switch
            () => (this.reviewStep ??= {}),
      );

      // no switch holds the queue once a stop has won.
      if (result.exhausted && this.host.cancelled()) this.host.failed(true);

      if (
        this.host.cancelled() ||
        this.host.halted() ||
        epoch !== this.reviewEpoch
      )
        return true;

      const repair = this.repair.reviewBinding();

      // a blocked-merge repair pushes only its merges, so no loop end has it commit fixes
      if (
        this.streak.record(
          !pending?.batch && !repair?.blocked && continuation.binding,
          result.settled,
          result.blocked,
          repair,
        )
      )
        continuation.limit = true;

      this.parkReview(continuation);
      ({ exhausted } = result);
    } finally {
      if (this.reviewStep) this.reviewStep.turn = undefined;

      if (this.continuing !== continuation) {
        if (record && this.host.record() === record)
          this.turns.reports.retain(record.id, reviewReport(continuation));

        await this.endReview(undefined);
      }
    }

    if (!exhausted) return this.continueReview(continuation);

    return this.switchReview(continuation, exhausted, pending?.resumed);
  }

  private async switchReview(
    continuation: BoundReview,
    exhausted: TurnResult,
    resumed = false,
  ): Promise<boolean> {
    if (this.continuing !== continuation) return false;

    /** before activation, and again after a memory decision, since the checkout can leave the requesting branch meanwhile. */
    const bound = async () => {
      const lost =
        (await this.checkReviewBinding(continuation)) ?? this.revokedReview();

      if (lost && this.continuing === continuation)
        this.dropReviewRequest(lost);

      return this.continuing === continuation;
    };

    await this.runtimes.continueAfterExhaustion(exhausted, {
      // a successor shares the first switch even if memory recovery started a new drain
      phase: resumed ? 'resumed' : 'initial',
      current: () =>
        (continuation.typed || !this.automaticHeld) &&
        this.continuing === continuation &&
        !this.revokedReview(),
      prepare: bound,
      recheck: bound,
    });

    return true;
  }

  parkReview(continuation: BoundReview): void {
    this.feedback.reviewParked();
    this.repair.reviewParked();
    this.continuing = continuation;
  }

  /** recheck the binding after delivery holds, since a stop or /clear can drop the continuation. a queued prompt can restore the branch or claim, so the binding is judged only once the queue has drained. */
  private async continueReview(continuation: BoundReview): Promise<boolean> {
    const { typed } = continuation;

    const ready = () =>
      typed
        ? this.automaticReady(true) &&
          (this.relinquished || !this.host.snapshot().queue.length)
        : this.automaticTurnReady();

    if (!ready()) return false;

    const { handoff } = continuation;

    const lost =
      (await this.checkReviewBinding(continuation)) ?? this.revokedReview();

    if (this.continuing !== continuation) return true;

    // an operation begun during the read, such as /clear, drops the continuation itself once it has forgotten the old inbox
    if (!ready()) return false;

    const { id, cwd } = this.host.current();

    if (lost || this.host.cancelled() || this.host.halted()) {
      this.continuing = undefined;
      this.turns.reports.retain(id, reviewReport(continuation));

      if (lost) this.stopNotice(continuation, lost);

      await this.endReview(undefined);

      return true;
    }

    this.continuing = undefined;
    this.feedback.reviewResumed();
    this.repair.reviewResumed();
    const review = this.feedback.reviewBinding();
    const expanded = expandedReview(continuation);
    const control = expanded ? this.reviewControl() : undefined;
    const check = dispatchCheck(continuation, cwd, control);
    const waiting = this.admission.pending;
    this.reviewStep = { turn: reviewOrigin(review, continuation) };
    let attempt: Awaited<ReturnType<TurnRunner['continueReview']>> | undefined;

    try {
      attempt = await this.turns.continueReview(continuation, {
        checkTip:
          check &&
          (() => this.reviewPreflights.run(id, check, this.openConversation)),
        pending: () => !continuation.typed && !!this.host.reviews.requested,
        inputWaiting: () => {
          const { queue, skills } = this.host.snapshot();
          // a queue Escape returned waits for the user, not for the typed review
          const waiting = typed && this.relinquished ? [] : queue;

          return reviewInputWaiting({ queue: waiting, skills }, this.arriving);
        },
        ...(typed && { throughHold: true }),
        review,
        repair: review ? undefined : this.repair.reviewBinding(),
        refused: (error) => this.stopNotice(continuation, error || unbound),
      });
    } finally {
      if (this.reviewStep) this.reviewStep.turn = undefined;

      // a turn can request its next review before exhausting. a request already waiting belongs to other work.
      if (
        this.admission.pending &&
        this.admission.pending !== waiting &&
        (handoff || attempt?.exhausted)
      )
        this.admission.pending.resumed = true;

      if (attempt?.recompose) this.parkReview(continuation);
      else if (!attempt?.exhausted)
        await this.endReview(
          attempt?.result,
          !!this.admission.pending?.expansion,
        );
    }

    if (attempt.exhausted) {
      const { exhausted, started } = attempt;
      const pending = this.admission.pending;
      const successor = review && pending?.batch === review;

      if (successor) {
        pending.priorOutcome = reviewReport(continuation).text;
        await this.endReview(undefined, !!pending.expansion);

        if (
          this.admission.pending === pending &&
          this.feedback.reviewBinding() !== review
        )
          this.dropReviewRequest('the feedback batch already settled');
      } else {
        this.parkReview(continuation);
        continuation.handoff ??= { kind: 'retry' };
      }

      await this.runtimes.continueAfterExhaustion(exhausted, {
        phase: handoff ? 'resumed' : 'initial',
        current: () =>
          !this.automaticHeld &&
          this.admission.pending === pending &&
          (successor || this.continuing === continuation) &&
          this.feedback.reviewBinding() === review &&
          !this.revokedReview(),
        prepare: async () => {
          if (!successor && started && !handoff && expanded) {
            const why = await this.reviewPreflights.run(
              id,
              (signal) =>
                captureExpandedCheckout(continuation, cwd, control, signal),
              this.openConversation,
            );

            if (this.continuing !== continuation) return false;

            if (why) {
              this.dropReviewRequest(why);

              return false;
            }
          }

          // the capture holds delivery like a command until its own deadline.
          if (pending) await pending.read;

          return true;
        },
      });
    }

    return true;
  }

  private stopNotice(review: ReviewContinuation, why: string): void {
    const record = this.host.record();

    if (record)
      this.turns.retain(record.id, [
        `Witch stopped ${reviewDescription(review)} before its continuation: ${why}`,
      ]);

    this.host.notice(
      `Witch stopped /review ${review.argument} before its continuation: ${why}`,
    );
  }

  private endReview(result: TurnResult | undefined, verificationDue = false) {
    this.repair.reviewEnded();

    return this.feedback.reviewEnded(result, verificationDue);
  }

  private readonly reviewControl = () =>
    this.coordination && dirname(this.coordination.familiarBinding().directory);

  private get reviewWaiting(): boolean {
    return (this.host.reviews.requested ?? this.continuing) !== undefined;
  }

  /** a queued prompt can change the branch or claim before the repository watcher catches up. */
  private checkReviewBinding(continuation: ReviewContinuation) {
    const { id, cwd } = this.host.record() ?? {};

    return this.reviewPreflights.run(
      id,
      async (signal) =>
        (await this.bindingLost(signal)) ??
        (cwd === undefined
          ? undefined
          : reviewCheckoutLost(cwd, signal, continuation, this.reviewControl)),
      this.openConversation,
    );
  }

  private revokedReview() {
    if (this.feedback.reviewRevoked() || this.repair.reviewRevoked())
      return 'its review handling was revoked';
  }

  private async bindingLost(signal: AbortSignal): Promise<string | undefined> {
    const batch = this.feedback.reviewBinding();
    const binding = batch ?? this.repair.reviewBinding();
    const record = this.host.record();

    if (!binding || !record) return;

    if (!this.coordination) return unbound;

    return this.coordination.reviews.lost(
      binding,
      batch ? 'feedback' : 'repair',
      record.id,
      signal,
    );
  }

  interrupted(options: AgentStopOptions): Promise<void> {
    const owner = this.host.record()?.id;
    const checked = this.reviewPreflights.get(owner)?.checked;
    const deadline = stopDeadline(options.deadline);
    const { captures: all } = this.admission;

    const captures = this.host.closed()
      ? all.closing(deadline)
      : all.stopping(owner, deadline);

    const { phase, waitingForUsage } = this.host.snapshot();

    // dropping a parked review can publish idle before an earlier admission finishes.
    if (
      waitingForUsage ||
      this.admission.readingTyped ||
      this.deferred ||
      (this.admissions && holdsForNativeRun(this.host.snapshot())) ||
      (this.reviewFollowUpActive && phase === 'idle')
    )
      this.relinquished = true;

    this.dropReviewRequest('the work was stopped', undefined, options);
    this.automaticHeld = true;

    if (this.relinquished) {
      this.deferred = undefined;
      this.host.publish({ waitingForUsage: undefined });
    }

    return joinStops([checked, captures]);
  }

  /** replays the wake a native run deferred, once the run has ended and no delivery hold remains. an operation that took the phase meanwhile, such as the run's own save, wakes delivery itself. */
  replayDeferred(): void {
    const deferred = this.deferred;

    if (!deferred) return;

    if (this.host.snapshot().phase !== 'idle') {
      this.defer(undefined);

      return;
    }

    if (this.deliveryHeld) return;

    const replay = () => {
      // a hold taken while a drain unwound replays it on release, and a newer run at its own end
      if (
        this.deferred !== deferred ||
        this.deliveryHeld ||
        holdsForNativeRun(this.host.snapshot())
      )
        return;

      this.defer(undefined);

      if (this.host.closed()) return;

      if (
        deferred.submission === this.halts &&
        !this.runtimes.backgroundPending
      )
        this.drain().catch((error: unknown) => this.host.report(error));
      else this.drainAfter();
    };

    // a drain still unwinding would drop this wake, as it does any other
    if (this.draining) void this.draining.promise.then(replay);
    else replay();
  }

  /** publishes, since the composer reads the queue's ownership from the snapshot. */
  private defer(deferred: { submission?: number } | undefined): void {
    this.deferred = deferred;
    this.host.publish({});
  }

  /** steers the turn in flight, or queues the prompt for a later turn; a queued turn that never reaches the agent leaves its prompts queued. */
  async send(
    prompt: string,
    { composer = false }: { composer?: boolean } = {},
  ): Promise<void> {
    if (!prompt.trim()) return;

    // only a restart leaves the error phase, so nothing would run what waits
    if (this.host.snapshot().phase === 'error')
      throw new Error(this.host.snapshot().error);

    if (this.host.opening())
      throw new Error('Wait for the next conversation to open');

    // one sent during an operation runs after it only as drainAfter would, even when its steer is refused once it has ended
    const during = this.host.snapshot().phase !== 'idle';
    // a halt raised while this prompt is admitted came after it, even when the run that held it ends meanwhile
    const halts = this.halts;
    const reports = this.reports;
    const reserved = this.host.snapshot().sourceReserved;
    const held = holdsForNativeRun(this.host.snapshot());
    this.automaticHeld = false;
    this.relinquished = false;
    this.feedback.resume();
    this.repair.resume();
    this.merges.resume();
    // counted before the pause releases, so the automatic work its release wakes can't run ahead of this prompt
    this.admissions++;
    this.pauses.resumeForPrompt();
    const arriving = { prompt };
    this.arriving.push(arriving);
    const record = this.host.record();

    // the composer clears once this returns, so the prompt leaves the draft in the same save
    if (composer && record) delete record.draft;

    this.saveQueue();

    // a steer can wait on the agent, so each prompt steers or queues only after those sent before it
    const admitted = this.admitting
      .then(async () => {
        const steered =
          !reserved &&
          !waitsBehind(
            this.host.snapshot().queue,
            this.host.snapshot().skills,
          ) &&
          (await this.steer(arriving, true));

        this.arriving = without(this.arriving, [arriving]);

        if (steered) this.saveQueue();
        else
          this.host.publish({ queue: [...this.host.snapshot().queue, prompt] });

        return steered;
      })
      .finally(() => {
        this.admissions--;

        if (this.arriving.includes(arriving)) {
          this.arriving = without(this.arriving, [arriving]);
          this.saveQueue();
        }
      });

    this.admitting = admitted.catch(() => {});
    const steered = await admitted;
    this.restoredQueue = false;

    if (!steered) this.reviewTurns.wake();

    if (!steered && !(during && this.host.halted())) {
      // a hold that outlives the run that held this prompt replays it on release
      if (
        holdsForNativeRun(this.host.snapshot()) ||
        (held && this.deliveryHeld)
      )
        this.defer({ submission: halts });

      const since = held ? reports : this.reports;

      // an older drain stops at an error this idle submission came after, so it drains again once that one settles
      if (this.draining) {
        if (!during) {
          this.waiting = halts;
          this.host.publish({});

          void this.draining.promise
            .then(() => {
              this.waiting = undefined;

              // a later halt leaves it for the composer; otherwise the drain's own updates publish
              if (this.halts === halts) return this.drain(since);

              this.host.publish({});
            })
            .catch((error: unknown) => this.host.report(error));
        }
      } else await this.drain(since);
    }
  }

  holdPromptDelivery(compacting?: () => boolean): () => void {
    const hold = { compacting };
    this.deliveryHolds.add(hold);
    this.host.publish({});

    return () => {
      if (!this.deliveryHolds.delete(hold)) return;

      this.host.publish({});

      if (
        this.deferred &&
        !this.deliveryHeld &&
        !holdsForNativeRun(this.host.snapshot())
      )
        this.replayDeferred();
      else this.drainAfter(true);
    };
  }

  get deliveryHeld(): boolean {
    return this.holdsDelivery();
  }

  holdsDelivery(joiningCompaction = false): boolean {
    const joined = joiningCompaction && this.compaction.pending;

    return (
      (!joined && (this.deliveryHolds.size > 0 || this.compaction.pending)) ||
      this.runtimes.awaitingRecovery ||
      this.restoredQueue
    );
  }

  /** `direct` marks a prompt the user just sent, rather than one leaving the queue. */
  private async steer(entry: Pending, direct = false): Promise<boolean> {
    const { prompt } = entry;
    const move = this.host.record()?.handoff;

    if (
      this.runtimes.backgroundPending ||
      (move?.balanced &&
        (!move.activated || move.unsubmitted || move.submission))
    )
      return false;

    const session = this.link.session;
    const turn = this.turns.steerable;
    const command = shellCommand(prompt);
    const skill = skillCall(prompt, this.host.snapshot().skills);
    const ordinary = direct && command === undefined && !skill;

    if (!session || !this.steerable(ordinary)) return false;

    // the turn can settle meanwhile and let a Witch-started turn begin, which must not take a prompt sent before it
    const moved = () =>
      !this.steerable(ordinary) ||
      this.turns.steerable !== turn ||
      this.link.session !== session;

    // everything steered in, `!` commands too, follows the context resent after a compaction no hook restored
    if (this.turns.contextResent) {
      while (this.turns.contextResent) await this.turns.contextResent;

      if (moved()) return false;
    }

    if (
      command !== undefined &&
      (this.host.reviews.active || !this.host.replied())
    )
      return false;

    const ids = command === undefined ? this.attachments.resolve(prompt) : [];
    let images: string[] | undefined;

    if (ids.length) {
      // a failure leaves the prompt queued, and its own turn reports it
      images = await this.attachments
        .prepare(ids, this.host.files()!)
        .catch(() => undefined);

      if (!images || moved()) return false;
    }

    const steering = steerPrompt({
      files: this.host.files()!,
      entry,
      session,
      moved,
      images,
      skill,
      command,
      record: () => this.recordQueue(),
      show: (id) => this.host.userRow(prompt, images, id),
      report: (error) => this.host.report(error),
    });

    if (command === undefined || move?.balanced) this.turns.steered(steering);

    return steering;
  }

  private steerable(ordinary = false): boolean {
    const { phase, answering, queue, sourceReserved } = this.host.snapshot();

    return (
      phase === 'running' &&
      !sourceReserved &&
      !answering &&
      // a repair, review-feedback, merge-continuation or /review-continuation turn takes only an ordinary prompt the user sends with nothing queued, so queued input keeps its order
      (!this.turns.steerable || (ordinary && !queue.length)) &&
      !this.runtimes.continuing &&
      !this.runtimes.backgroundPending &&
      !this.host.cancelled() &&
      !this.deliveryHeld &&
      !this.host.halted() &&
      // nothing joins a turn answering a prompt during a /review
      !this.reviewTurns.prompting
    );
  }

  get pausedReport(): boolean {
    return this.automaticHeld && this.turns.reports.pending.length > 0;
  }

  familiarReport(
    record: ConversationRecord,
    name: string,
    report: string,
    signal: AbortSignal,
    source: 'Familiar report' | RetainedReview,
  ): Promise<void> {
    return deliverFamiliarReport(
      {
        host: this.host,
        turns: this.turns,
        link: this.link,
        runtimes: this.runtimes,
        prompting: () => this.reviewTurns.prompting,
        wake: () => this.drainAfter(),
      },
      record,
      name,
      report,
      signal,
      source,
    );
  }

  drainAfter(releasedHold = false): void {
    if (this.host.closed()) return;

    this.reviewTurns.wake();
    const record = this.host.record();

    if (record && !this.host.opening() && this.host.files()?.closed === false)
      this.turns.reports.showNotices(record.id);

    if (this.backgroundFirst) {
      if (!this.backgroundSwitchReady()) return;
    } else if (this.deliveryHeld || this.host.halted()) return;
    else if (holdsForNativeRun(this.host.snapshot())) {
      if (!this.deferred) this.defer({});

      return;
    }

    if (this.draining && !this.host.replied()) {
      if (releasedHold)
        void this.draining.promise.then(() => {
          if (!this.host.cancelled() && !this.link.session?.closed)
            this.drainAfter();
        });

      return;
    }

    if (
      !this.host.snapshot().queue.length &&
      !this.runtimes.backgroundPending &&
      !(
        this.automaticReady(!!this.continuing?.typed) &&
        (this.turns.reports.pending.length > 0 ||
          this.answerReady() ||
          this.reviewWaiting ||
          this.repair.ready() ||
          this.feedback.ready() ||
          this.merges.ready())
      )
    )
      return;

    const snapshot = this.host.snapshot();

    if (snapshot.waitingForUsage) {
      const session = this.link.session;

      if (
        this.draining ||
        snapshot.phase !== 'idle' ||
        snapshot.heldAnswer !== undefined ||
        !session
      )
        return;

      const { agent, model: id } = session.info;

      if (
        !record?.sessions[agent]?.nextTurnChoice &&
        !confirmed(snapshot, session, { agent, id }, Date.now())
      )
        return;

      this.host.publish({ waitingForUsage: undefined });
    }

    const draining = this.host.replied() ? this.steerQueued() : this.drain();
    draining.catch((error: unknown) => this.host.report(error));
  }

  /** an unread correction must attach its report to the same switch the background refusal queued. */
  private get backgroundFirst(): boolean {
    return !this.continuing?.refusal && this.runtimes.backgroundPending;
  }

  private backgroundSwitchReady(): boolean {
    return (
      !this.runtimes.backgroundBusy &&
      !this.runtimes.awaitingRecovery &&
      !this.pauses.held &&
      !this.host.snapshot().error &&
      this.idleForAutomaticWork(
        () => this.host.current().id,
        !!this.continuing?.typed,
      )
    );
  }

  /** delivers what waits; an error reported after `since` stops it, so a drain still unwinding never runs past it. */
  private async drain(since = this.reports): Promise<void> {
    if (this.draining) return;

    const draining = (this.draining = Promise.withResolvers<void>());
    this.runtimes.beginStep();
    // an admission that didn't run isn't retried in this drain until its candidate changes. repairs and merges need no
    // entry: one that doesn't run either recorded its key or found its candidate changed
    const tried = new Set<string>();
    let attemptedReport: FamiliarReport | undefined;

    try {
      while (this.host.snapshot().phase === 'idle') {
        if (this.backgroundFirst) {
          if (!this.backgroundSwitchReady()) return;

          if (
            !(await this.runAutomatic(() => this.runtimes.continueBackground()))
          ) {
            // a switch that cleared without publishing left the queue's ownership stale
            this.host.publish({});

            return;
          }

          if (this.host.halted()) return;

          continue;
        }

        if (this.deliveryHeld) return;

        if (holdsForNativeRun(this.host.snapshot())) {
          if (!this.deferred) this.defer({});

          return;
        }

        if (this.reports !== since) return;

        if (this.deferred) this.defer(undefined);

        const review = this.continuing;

        if (review?.refusal || this.runtimes.reviewSwitchWaiting) {
          await this.runAutomatic(() => {
            if (!review?.refusal) return this.runtimes.resumeReview();

            const { refusal } = review;
            delete review.refusal;

            return this.switchReview(review, refusal);
          });

          if (this.host.halted()) return;

          continue;
        }

        const queued = this.host.snapshot().queue.length > 0;
        const typed = !!this.continuing?.typed;

        if (!queued || (typed && this.relinquished)) {
          // the user's typed review continues through an earlier Escape's hold, and ahead of a queue Escape returned to the user
          if (!this.automaticReady(typed)) return;

          const answers = `answer ${this.answerable().join(' ')}`;
          let ran: boolean;
          const nextReport = this.turns.reports.pending[0];

          if (
            !queued &&
            !this.automaticHeld &&
            nextReport &&
            attemptedReport !== nextReport
          ) {
            attemptedReport = nextReport;

            await this.host.operate(async () => {
              await this.turns.run(
                'Present any completed file review findings to the user. Leave corrections and further file review to the user. Use completed workspace familiar reports to continue the current task.',
                'turn',
                { silent: 'reports' },
              );
            });

            ran = this.turns.reports.pending[0] !== nextReport;
          } else if (!queued && this.answerReady() && !tried.has(answers)) {
            tried.add(answers);
            ran = await this.runAutomatic(() => this.turns.answerPeers());
          } else if (!tried.has('review') && this.reviewWaiting) {
            tried.add('review');

            try {
              ran = await this.runAutomatic(() => this.runReviewRequest());
            } finally {
              this.reviewStep = undefined;
            }
          } else if (this.repair.ready())
            ran = await this.runAutomatic(() => this.repair.run());
          else if (!tried.has('feedback') && this.feedback.ready()) {
            tried.add('feedback');
            ran = await this.runAutomatic(() => this.feedback.run());
          } else if (this.merges.ready())
            ran = await this.runAutomatic(() => this.merges.run());
          else return;

          if (this.host.halted()) return;

          if (ran) tried.clear();

          continue;
        }

        const { heldAnswer, waitingForUsage } = this.host.snapshot();

        if (this.relinquished || heldAnswer !== undefined || waitingForUsage)
          return;

        const { delivered, result } = await this.runNext((turn) =>
          this.host.operate(turn),
        );

        if (result?.status === 'failed' && !result.exhausted)
          this.runtimes.stop();

        // a pre-turn compaction that ran out left the batch requeued above, for the destination to run
        if (
          result?.status === 'failed' &&
          result.exhausted &&
          // an Escape as the turn fails stops the switch too
          !this.host.cancelled() &&
          (await this.runtimes.continueAfterExhaustion(result)) &&
          !this.host.halted()
        )
          continue;

        // a prompt the agent never read runs next, as an interrupt's unread steers do
        if ((!delivered && !result?.inputUnread) || this.host.halted()) return;

        tried.clear();
      }
    } finally {
      this.draining = undefined;
      draining.resolve();

      // a repair or merge that became ready while this drain ran had its wake dropped
      if (
        this.host.snapshot().waitingForUsage ||
        (this.reviewWaiting && this.automaticTurnReady()) ||
        this.repair.ready() ||
        this.merges.ready() ||
        this.runtimes.backgroundPending
      )
        this.drainAfter();
    }
  }

  /** takes the queue's next turn and runs it; a batch the agent never took goes back to the queue's head. */
  private async runNext(
    operate: (turn: () => Promise<void>) => Promise<void>,
    reviewPrompt?: string,
  ): Promise<QueuedTurn> {
    const { queue, skills } = this.host.snapshot();
    const batch = nextTurn(queue, this.link.session ? skills : undefined);
    const taken = batch.map((prompt) => ({ prompt }));
    this.taken.push(...taken);
    this.host.publish({ queue: queue.slice(batch.length) });
    let delivered = false;
    let result = undefined as TurnResult | undefined;

    try {
      await operate(async () => {
        result = await this.turns.run(batch, 'turn', {
          reviewPrompt,
          delivered: () => (delivered = true),
          showing: (row) => {
            const move = this.host.record()?.handoff;

            if (move?.balanced) move.unsubmitted = { row, prompts: batch };

            this.taken = without(this.taken, taken);
            this.recordQueue();
          },
          unsent: () => this.taken.unshift(...taken),
        });
      });
    } finally {
      if (!delivered) {
        this.taken = without(this.taken, taken);

        this.host.publish({
          queue: [...batch, ...this.host.snapshot().queue],
        });
      }
    }

    return { delivered, result };
  }

  /** an automatic turn's admission and reconciliation and a usage switch's checkout checks run at idle, so the flag marks what the phase doesn't. */
  private runAutomatic(run: () => Promise<boolean>): Promise<boolean> {
    this.host.publish({ automatic: true });

    return run().finally(() => this.host.publish({ automatic: false }));
  }

  /** `typed` lets the user's typed review through an earlier Escape's hold. */
  automaticReady(typed = false): boolean {
    const record = this.host.record();

    return (
      !this.deliveryHeld &&
      !this.host.halted() &&
      !this.host.snapshot().requests.length &&
      !!record &&
      // an admission rechecks this before dispatch, so a native run that started meanwhile holds it too
      !holdsForNativeRun(this.host.snapshot()) &&
      this.idleForAutomaticWork(() => record.id, typed)
    );
  }

  private idleForAutomaticWork(
    conversation: () => string,
    typed = false,
  ): boolean {
    return (
      this.host.snapshot().phase === 'idle' &&
      !this.host.task() &&
      !this.admissions &&
      (typed || !this.automaticHeld) &&
      !this.host.opening() &&
      !this.host.closed() &&
      // a pause the first read missed would otherwise let automatic work through
      (!this.coordination ||
        this.coordination.events.pauses(conversation()) !== undefined)
    );
  }

  private answerable(): string[] {
    return this.coordination?.events.answerable(this.host.current().id) ?? [];
  }

  answerReady(): boolean {
    return this.automaticReady() && this.answerable().length > 0;
  }

  /** the prompts queued behind a queued turn's prompt join that turn; a `!` command and what follows it wait. */
  steerQueued(): Promise<void> {
    if (this.reviewTurns.prompting) return Promise.resolve();

    const steering = this.admitting.then(async () => {
      if (
        this.deliveryHeld ||
        this.host.halted() ||
        this.turns.answeringCommand
      )
        return;

      const followers = joining(this.host.snapshot().queue);
      const taken = followers.map((prompt) => ({ prompt }));
      this.taken.push(...taken);

      this.host.publish({
        queue: this.host.snapshot().queue.slice(followers.length),
      });

      let next = 0;

      await steerInOrder(
        followers,
        this.host.snapshot().skills,
        async () => {
          const follower = taken[next++]!;

          if (!(await this.steer(follower))) return false;

          this.taken = without(this.taken, [follower]);
          this.saveQueue();

          return true;
        },
        (back) => {
          this.taken = without(this.taken, taken);

          this.host.publish({
            queue: [...back, ...this.host.snapshot().queue],
          });
        },
      );
    });

    this.admitting = steering.catch(() => {});

    return steering.catch((error: unknown) => this.host.report(error));
  }

  private recordQueue(): boolean {
    return recordQueue(
      this.host.record(),
      this.taken,
      this.host.snapshot().queue,
      this.arriving,
    );
  }

  saveQueue(): void {
    if (this.recordQueue() && this.host.files()?.closed === false)
      this.host.persist(this.host.save());
  }
}
