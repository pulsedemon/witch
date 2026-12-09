import type { ReportDelivery, TurnResult } from '../agents/types.js';
import { errorMessage } from '../errors.js';
import type { ConversationStore } from '../persistence/store.js';
import type { Attachments } from './attachments.js';
import type { Compaction } from './compaction.js';
import type { SessionCoordination } from './coordination/coordination.js';
import type { ConversationPauses } from './coordination/conversation-pauses.js';
import type { FeedbackController } from './review/feedback-controller.js';
import type { FileReviews, RetainedReview } from './review/review-run.js';
import type { MergeContinuation } from './repository/merge-continuation.js';
import type { PullRequestRepair } from './repository/pr-repair.js';
import { shellCommand, skillCall, ranCommand } from './prompts.js';
import {
  joining,
  nextTurn,
  steerInOrder,
  waitsBehind,
  recordQueue,
  without,
  type Pending,
} from './queue.js';
import type { RuntimeSwitch } from './runtime-switch.js';
import type { SessionLink } from './session-link.js';
import type { Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';
import type { TurnRunner } from './turn-runner.js';

interface DeliveryHost {
  snapshot(): Snapshot;

  record(): ConversationRecord | undefined;

  current(): ConversationRecord;

  files(): ConversationStore | undefined;

  task(): Promise<unknown> | undefined;

  opening(): boolean;

  closed(): boolean;

  cancelled(): boolean;

  replied(): boolean;

  halted(): boolean;

  publish(update: Partial<Snapshot>): void;

  persist(operation: Promise<void>): void;

  save(): Promise<void>;

  userRow(text: string, images?: string[]): void;

  report(error: unknown): void;

  operate(operation: () => Promise<void>): Promise<void>;

  notice(text: string, options?: { save?: boolean }): void;

  reviews: Pick<FileReviews, 'request' | 'requested' | 'takeRequest'>;

  /** `/review` for the agent's request, whose outcome the agent hears even when it never ran. */
  review(argument: string): Promise<boolean>;
}

export class PromptDelivery {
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
  /** the files of a requested review that ran, whose follow-up turn waits for the drain. */
  private continuation?: string;
  /** a wake a native run outside a turn deferred. `submission` is the halt count when the user submitted into it: that submission runs past an earlier halt, as `send` would, and a later halt leaves it for the composer. */
  private deferred?: { submission?: number };
  private halts = 0;
  /** errors reported so far; a drain stops at one reported after it began, while the failures its own turns raise don't stop it. */
  private reports = 0;
  /** an interrupt took the queue from a deferred wake, so only the user's next send delivers it. */
  private relinquished = false;
  /** the halt count of an idle submission waiting for an older drain to settle before it drains again. */
  private waiting?: number;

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
    if (coordination)
      coordination.requestReview = (files) => this.requestReview(files);
  }

  get admitted(): Promise<unknown> {
    return this.admitting;
  }

  /** a stop holds automatic work and interrupts target checks until the next user prompt. a conversation switch restores the selected inbox’s hold. */
  get automaticHeld(): boolean {
    return this.turns.reportSignal.aborted;
  }

  set automaticHeld(held: boolean) {
    this.turns.holdReports(held);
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
  }

  /** whether delivery will send `snapshot`'s queue without the user acting, so the composer leaves it queued. */
  queueOwned(snapshot: Snapshot): boolean {
    if (
      !snapshot.queue.length ||
      snapshot.phase !== 'idle' ||
      this.restoredQueue ||
      this.relinquished ||
      this.deliveryHeld
    )
      return false;

    // a submission made after an error runs past it
    if (this.deferred?.submission === this.halts || this.waiting === this.halts)
      return true;

    if (snapshot.error) return false;

    if (this.runtimes.backgroundPending) return true;

    return (
      (!!snapshot.nativeRunning ||
        !!snapshot.sourceReserved ||
        !!this.deferred) &&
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

    // a reported error drops the request once its own publish has shown it
    if (reported) this.reports++;
    else this.dropReviewRequest('a turn failed');
  }

  /** a native run's reported end, or with no outcome `nativeRunning` going false. `start` counts native run starts, so a run outside a turn that ended unfinished, or never reported its end, drops the request as a failed turn does. */
  nativeRunEnded(start: number, outcome?: 'completed' | 'unfinished'): void {
    const unreported = !outcome && this.settledStart !== start;
    this.settledStart = start;

    if ((outcome === 'unfinished' || unreported) && !this.turns.turnOpen)
      this.dropReviewRequest('a native run did not finish');
  }

  /** records the session agent's `--review` request, from a turn or a native run outside one, which runs after that work and the queued prompts. */
  requestReview(argument: string): void {
    const { phase } = this.host.snapshot();

    if (this.host.opening() || (phase !== 'idle' && phase !== 'running'))
      throw new Error(
        `Witch can't take a /review request while ${this.host.opening() ? 'a conversation opens' : phase}.`,
      );

    // a source reservation alone holds delivery but runs no agent that could ask
    if (!this.turns.turnOpen && !this.host.snapshot().nativeRunning)
      throw new Error(
        'Request a /review during a turn or a native run. Witch drops requests that outlive one.',
      );

    if (this.pauses.held)
      throw new Error(
        "A peer paused this conversation, so Witch can't take a /review request until it resumes.",
      );

    // a request taken now would run only after the user's next, unrelated prompt
    if (this.automaticHeld || this.host.halted())
      throw new Error(
        "Witch holds automatic work until your user's next prompt, so it can't take a /review request now.",
      );

    this.host.reviews.request(argument);
    this.host.notice(`Pending: /review ${argument}`);
    this.drainAfter();
  }

  /** a request that hasn't started, or the follow-up of one that ran, doesn't outlive the work that asked for it, so it can't run after an unrelated prompt. */
  dropReviewRequest(
    why: string,
    argument = this.host.reviews.takeRequest(),
  ): void {
    this.continuation = undefined;
    const record = this.host.record();

    if (argument === undefined || !record || this.host.closed()) return;

    const text = `Witch did not run /review ${argument}: ${why}`;
    this.turns.retain(record.id, [text]);
    this.host.notice(text);
  }

  /** takes a waiting request before `clear` disconnects, which would drop it, and drops it once `clear` has forgotten conversation `id`'s old context, so its line reaches the fresh session; a clear that ends before forgetting gives its own reason. */
  async clearing(
    id: string,
    clear: (forget: () => void) => Promise<void>,
  ): Promise<void> {
    const argument = this.host.reviews.takeRequest();
    let why: string | undefined;

    try {
      await clear(() => {
        this.turns.forget(id);
        why = 'the context was cleared';
      });
    } catch (error) {
      why ??= errorMessage(error);

      throw error;
    } finally {
      this.dropReviewRequest(why ?? 'the work was stopped', argument);
    }
  }

  private async runReviewRequest(): Promise<boolean> {
    if (!this.automaticReady() || this.host.snapshot().queue.length)
      return false;

    const argument = this.host.reviews.takeRequest();

    if (argument === undefined) return false;

    await this.host.review(argument);

    if (!this.host.cancelled() && !this.host.halted())
      this.continuation = argument;

    return true;
  }

  /** the follow-up turn of a requested review, admitted as other automatic work is, after the prompts queued meanwhile. */
  private async continueReview(): Promise<boolean> {
    const argument = this.continuation;

    if (
      argument === undefined ||
      !this.automaticReady() ||
      this.host.snapshot().queue.length
    )
      return false;

    this.continuation = undefined;

    await this.host.operate(async () => {
      await this.turns.run(
        `Continue the task that requested /review ${argument}, using its outcome.`,
        'turn',
        { silent: 'correction' },
      );
    });

    return true;
  }

  /** Escape drops a waiting request, holds automatic work until the next prompt and gives a queue a native run held back to the composer. */
  interrupted(): void {
    this.dropReviewRequest('the work was stopped');
    this.automaticHeld = true;
    this.relinquish();
  }

  /** an interrupt leaves a queue a native run held to the composer, including a prompt still being admitted into it. */
  private relinquish(): void {
    if (!this.deferred && !(this.admissions && this.holdsForNativeRun()))
      return;

    this.relinquished = true;
    this.defer(undefined);
  }

  /** replays the wake a native run deferred, once the run has ended and no delivery hold remains. an operation that took the phase meanwhile, such as the run's own save, wakes delivery itself. */
  replayDeferred(): void {
    const deferred = this.deferred;

    if (!deferred) return;

    if (this.host.snapshot().phase !== 'idle') {
      this.defer(undefined);

      return;
    }

    // the hold's release replays it
    if (this.deliveryHeld) return;

    const replay = () => {
      // a hold taken while a drain unwound replays it on release, and a newer run at its own end
      if (
        this.deferred !== deferred ||
        this.deliveryHeld ||
        this.holdsForNativeRun()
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

  private holdsForNativeRun(): boolean {
    const { phase, nativeRunning, sourceReserved } = this.host.snapshot();

    return phase === 'idle' && (!!nativeRunning || !!sourceReserved);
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
    const held = this.holdsForNativeRun();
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
          (await this.steer(prompt, { direct: true }));

        this.arriving = without(this.arriving, [arriving]);

        if (steered) this.saveQueue();
        else
          this.host.publish({ queue: [...this.host.snapshot().queue, prompt] });

        return steered;
      })
      .finally(() => {
        this.admissions--;

        // a failed admission loses its prompt here as it does live
        if (this.arriving.includes(arriving)) {
          this.arriving = without(this.arriving, [arriving]);
          this.saveQueue();
        }
      });

    this.admitting = admitted.catch(() => {});
    const steered = await admitted;
    this.restoredQueue = false;

    if (!steered && !(during && this.host.halted())) {
      // a hold that outlives the run that held this prompt replays it on release
      if (this.holdsForNativeRun() || (held && this.deliveryHeld))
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

  /** the record conversation `id`'s composer may write: none for another conversation's composer, or once its files close. */
  private composing(id: string): ConversationRecord | undefined {
    const record = this.host.record();

    return record?.id === id && this.host.files()?.closed === false
      ? record
      : undefined;
  }

  /** hands the queue to conversation `id`'s composer, saving the composer's resulting text in the same save; refused as `composing` is. */
  unqueue(id: string, draft: string): string[] {
    const record = this.composing(id);
    const queue = [...this.host.snapshot().queue];

    if (!record || !queue.length) return [];

    if (draft) record.draft = draft;
    else delete record.draft;

    this.relinquished = false;
    this.host.publish({ queue: [] });

    if (this.restoredQueue) {
      this.restoredQueue = false;
      this.drainAfter(true);
    }

    return queue;
  }

  /** saves the composer's text with its conversation; a write for another conversation, or after it closed, is dropped. */
  draft(id: string, text: string): void {
    const record = this.composing(id);

    if (!record || (record.draft ?? '') === text) return;

    if (text) record.draft = text;
    else delete record.draft;

    this.host.persist(this.host.save());
  }

  /** keeps a prompt Claude took back unread for the composer, saved apart from the draft so typing can't overwrite it; once the conversation's files close it is kept only in memory. */
  takeBack(text: string): void {
    const record = this.host.current();
    record.takenBack = text;
    this.host.publish({ takenBack: text });

    if (this.host.files()?.closed === false)
      this.host.persist(this.host.save());
  }

  /** hands the taken-back prompt to conversation `id`'s composer, clearing the slot in the save of the composer's resulting text; refused as `composing` is, which leaves the slot unchanged. */
  giveBack(id: string, draft: string): boolean {
    const record = this.composing(id);

    if (record?.takenBack === undefined) return false;

    delete record.takenBack;

    if (draft) record.draft = draft;
    else delete record.draft;

    this.host.publish({ takenBack: undefined });
    this.host.persist(this.host.save());

    return true;
  }

  holdPromptDelivery(compacting?: () => boolean): () => void {
    const hold = { compacting };
    this.deliveryHolds.add(hold);
    this.host.publish({});

    return () => {
      if (!this.deliveryHolds.delete(hold)) return;

      this.host.publish({});

      if (this.deferred && !this.deliveryHeld && !this.holdsForNativeRun())
        this.replayDeferred();
      else this.drainAfter(true);
    };
  }

  get deliveryHeld(): boolean {
    return (
      this.deliveryHolds.size > 0 ||
      this.runtimes.awaitingRecovery ||
      this.compaction.pending ||
      this.restoredQueue
    );
  }

  /** `direct` marks a prompt the user just sent, rather than one leaving the queue. */
  private async steer(
    prompt: string,
    { direct = false }: { direct?: boolean } = {},
  ): Promise<boolean> {
    if (this.runtimes.backgroundPending) return false;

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

    if (command !== undefined) {
      if (!this.host.replied()) return false;

      // shown first, since a command's output streams as soon as it starts
      this.host.userRow(prompt);

      return session.steer(`${prompt}\n\n${ranCommand}`, { command });
    }

    const ids = this.attachments.resolve(prompt);
    let images: string[] | undefined;

    if (ids.length) {
      // a failure leaves the prompt queued, and its own turn reports it
      images = await this.attachments
        .prepare(ids, this.host.files()!)
        .catch(() => undefined);

      if (!images || moved()) return false;
    }

    const steering = skill
      ? session.steer(prompt.trimStart(), { skill, images, typed: true })
      : session.steer(prompt, { images, typed: true });

    this.turns.steered(steering);

    if (!(await steering)) return false;

    this.host.userRow(prompt, images);

    return true;
  }

  private steerable(ordinary = false): boolean {
    const { phase, answering, queue, sourceReserved } = this.host.snapshot();

    return (
      phase === 'running' &&
      !sourceReserved &&
      !answering &&
      // a repair, review-feedback or merge turn takes only an ordinary prompt the user sends with nothing queued, so queued input keeps its order
      (!this.turns.steerable || (ordinary && !queue.length)) &&
      !this.runtimes.continuing &&
      !this.runtimes.backgroundPending &&
      !this.host.cancelled() &&
      !this.deliveryHeld &&
      !this.host.halted()
    );
  }

  get pausedReport(): boolean {
    return this.automaticHeld && this.turns.pendingFamiliarReports.length > 0;
  }

  async familiarReport(
    record: ConversationRecord,
    name: string,
    report: string,
    signal: AbortSignal,
    source: 'Familiar report' | RetainedReview,
  ): Promise<void> {
    if (signal.aborted || this.host.closed() || this.host.record() !== record)
      return;

    const review = source === 'Familiar report' ? undefined : source;
    const label = review ? 'File review' : 'Familiar report';
    const text = `${label} from ${name}:\n${report}`;
    const entry = { text, name, review };
    const inbox = this.turns.beginReport(record.id);

    try {
      const session = this.link.session;
      const activity = record.activity;

      const eligible = () =>
        !this.host.closed() &&
        !this.host.opening() &&
        !signal.aborted &&
        this.host.record() === record &&
        this.link.session === session &&
        record.activity === activity &&
        !this.runtimes.reviewSwitchPending &&
        !this.automaticHeld &&
        !this.host.cancelled() &&
        this.turns.turnOpen &&
        this.host.snapshot().phase === 'running' &&
        (this.runtimes.continuing || !this.host.snapshot().pendingModel);

      let consumed = false;

      if (session?.steerReport && eligible()) {
        const checking = AbortSignal.any([signal, this.turns.reportSignal]);

        if (
          review &&
          !(await this.turns.freshReports(inbox, [entry], checking)).length
        )
          return;

        if (!checking.aborted && eligible()) {
          let outcome: ReportDelivery;

          try {
            outcome = await session.steerReport(text);
          } catch {
            outcome = 'unconfirmed';
          }

          if (outcome === 'unconfirmed') {
            this.turns.reportNotice(
              inbox,
              `Could not confirm delivery of the ${label.toLowerCase()} from ${name}.\n${report}`,
            );

            return;
          }

          consumed = outcome === 'consumed';
        }
      }

      if (!consumed) inbox.pending.push(entry);

      this.turns.reportNotice(inbox, `${label} received from ${name}`);

      if (!consumed && this.host.record()?.id === record.id) this.drainAfter();
    } finally {
      this.turns.endReport(inbox);
    }
  }

  drainAfter(releasedHold = false): void {
    if (this.host.closed()) return;

    const record = this.host.record();

    if (record && !this.host.opening() && this.host.files()?.closed === false)
      this.turns.showReportNotices(record.id);

    if (this.runtimes.backgroundPending) {
      if (!this.backgroundSwitchReady()) return;
    } else if (this.deliveryHeld || this.host.halted()) return;
    else if (this.holdsForNativeRun()) {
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
        this.automaticReady() &&
        (this.turns.pendingFamiliarReports.length > 0 ||
          this.answerReady() ||
          this.host.reviews.requested !== undefined ||
          this.continuation !== undefined ||
          this.repair.ready() ||
          this.feedback.ready() ||
          this.merges.ready())
      )
    )
      return;

    const draining = this.host.replied() ? this.steerQueued() : this.drain();
    draining.catch((error: unknown) => this.host.report(error));
  }

  private backgroundSwitchReady(): boolean {
    return (
      !this.runtimes.backgroundBusy &&
      !this.runtimes.awaitingRecovery &&
      !this.pauses.held &&
      !this.host.snapshot().error &&
      this.idleForAutomaticWork(() => this.host.current().id)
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

    let attemptedReport:
      TurnRunner['pendingFamiliarReports'][number] | undefined;

    try {
      while (this.host.snapshot().phase === 'idle') {
        if (this.runtimes.backgroundPending) {
          if (!this.backgroundSwitchReady()) return;

          if (!(await this.runtimes.continueBackground())) {
            // a switch that cleared without publishing left the queue's ownership stale
            this.host.publish({});

            return;
          }

          if (this.host.halted()) return;

          continue;
        }

        if (this.deliveryHeld) return;

        if (this.holdsForNativeRun()) {
          if (!this.deferred) this.defer({});

          return;
        }

        if (this.reports !== since) return;

        if (this.deferred) this.defer(undefined);

        if (!this.host.snapshot().queue.length) {
          if (!this.automaticReady()) return;

          const answers = `answer ${this.answerable().join(' ')}`;
          let ran: boolean;
          const nextReport = this.turns.pendingFamiliarReports[0];

          if (nextReport && attemptedReport !== nextReport) {
            attemptedReport = nextReport;

            await this.host.operate(async () => {
              await this.turns.run(
                'Present any completed file review findings to the user. Leave corrections and further file review to the user. Use completed workspace familiar reports to continue the current task.',
                'turn',
                { silent: 'reports' },
              );
            });

            ran = this.turns.pendingFamiliarReports[0] !== nextReport;
          } else if (this.answerReady() && !tried.has(answers)) {
            tried.add(answers);
            ran = await this.runAutomatic(() => this.turns.answerPeers());
          } else if (
            !tried.has('continue') &&
            this.continuation !== undefined
          ) {
            tried.add('continue');
            ran = await this.runAutomatic(() => this.continueReview());
          } else if (
            !tried.has('review') &&
            this.host.reviews.requested !== undefined
          ) {
            tried.add('review');
            ran = await this.runAutomatic(() => this.runReviewRequest());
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

        if (this.relinquished) return;

        const queue = this.host.snapshot().queue;

        const batch = nextTurn(
          queue,
          this.link.session ? this.host.snapshot().skills : undefined,
        );

        const taken = batch.map((prompt) => ({ prompt }));
        this.taken.push(...taken);
        this.host.publish({ queue: queue.slice(batch.length) });
        let delivered = false;
        let result = undefined as TurnResult | undefined;

        try {
          await this.host.operate(async () => {
            result = await this.turns.run(batch.join('\n'), 'turn', {
              delivered: () => (delivered = true),
              // the save after the row carries the queue without the batch
              showing: () => {
                this.taken = without(this.taken, taken);
                this.recordQueue();
              },
              unsent: () => this.taken.unshift(...taken),
              queued: true,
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

        if (result?.status === 'failed' && !result.exhausted)
          this.runtimes.stop();

        // a pre-turn compaction that ran out left the batch requeued above, for the destination to run
        if (
          result?.status === 'failed' &&
          result.exhausted &&
          // an Escape as the turn fails stops the switch too
          !this.host.cancelled() &&
          (await this.runtimes.continueAfterExhaustion(result.limit)) &&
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
        ((this.host.reviews.requested !== undefined ||
          this.continuation !== undefined) &&
          this.automaticReady() &&
          !this.host.snapshot().queue.length) ||
        this.repair.ready() ||
        this.merges.ready() ||
        this.runtimes.backgroundPending
      )
        this.drainAfter();
    }
  }

  /** an automatic turn's admission and reconciliation run at idle, so the flag marks what the phase doesn't. */
  private runAutomatic(run: () => Promise<boolean>): Promise<boolean> {
    this.host.publish({ automatic: true });

    return run().finally(() => this.host.publish({ automatic: false }));
  }

  automaticReady(): boolean {
    const record = this.host.record();

    return (
      !this.deliveryHeld &&
      !this.host.halted() &&
      !this.host.snapshot().requests.length &&
      !!record &&
      // an admission rechecks this before dispatch, so a native run that started meanwhile holds it too
      !this.holdsForNativeRun() &&
      this.idleForAutomaticWork(() => record.id)
    );
  }

  private idleForAutomaticWork(conversation: () => string): boolean {
    return (
      this.host.snapshot().phase === 'idle' &&
      !this.host.task() &&
      !this.admissions &&
      !this.automaticHeld &&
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
        async (prompt) => {
          const follower = taken[next++]!;

          if (!(await this.steer(prompt))) return false;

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
