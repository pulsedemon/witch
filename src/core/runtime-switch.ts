import type { PhaseResume } from './turn-options.js';
import { applyModel, phaseChoice } from './runtime/selection.js';
import {
  candidates,
  destinationCapacity,
  qualifies,
} from './runtime/destination.js';
import type {
  AgentSession,
  ExhaustedLimit,
  TurnResult,
} from '../agents/types.js';
import { unreadAfterBackgroundExhaustion } from '../agents/types.js';
import { errorMessage, Refusal } from '../errors.js';
import { endActivity, type Activity } from './activity.js';
import {
  runningOnItsOwn,
  taskActivity,
} from './coordination/coordination-state.js';
import {
  handoff,
  HandoffReplies,
  TurnPlacement,
  unfinishedTurn,
  type WorkerContinuation,
  type PreparedSummary,
} from './handoff.js';
import { ChoiceRecord } from './runtime/choice-record.js';
import { lateReading, waited } from './late-reading.js';
import { alone } from './queue.js';
import {
  alternatives,
  otherRuntime,
  type WorkPhase,
  confirmed,
  otherWork,
  placement,
} from './runtime/balancing.js';
import { refreshWait } from './runtime/router.js';
import { modelName, type ModelSelection } from './runtime/models.js';
import {
  agentLabel,
  holdsForNativeRun,
  waitWhile,
  type Snapshot,
} from './snapshot.js';
import type { ConversationRecord } from './state.js';
import { describeExhaustion } from './runtime/usage.js';
import type { PendingSwitch } from './pending-switch.js';
import type { SwitchHost } from './switch-host.js';

const fallbackPrompt = 'Continue the task where it stopped.';

/** manual and capacity-driven moves share the transactional session switch. */
export class RuntimeSwitch {
  /** a model selection is in flight, so a stop closes the session it would leave half changed. */
  selecting = false;
  /** a second switch resumes the continuation in flight. user prompts wait behind it. */
  continuing?: 'review' | 'task';
  /** a switch activated in this drain step, so another exhaustion stops instead of switching back. */
  private hopped = false;
  private manualRecovery?: {
    conversation: ConversationRecord;
    selection: ModelSelection;
    prepared: PreparedSummary;
    record?: ChoiceRecord;
  };
  /** each manual choice in flight, by the selection its route passes along. */
  private readonly choices = new Map<ModelSelection, ChoiceRecord>();
  private readonly refusedMemory = new WeakSet<Activity>();
  private pending?: PendingSwitch;
  private continuation?: TurnResult;
  private stopping?: PromiseWithResolvers<void>;
  private activityRevision = 0;

  constructor(private readonly host: SwitchHost) {}

  /** a new drain step may switch again. */
  beginStep(): void {
    this.hopped = false;
  }

  /** saves a manual choice's acceptance and cancels it if `route` ends before `changeModel` or a handoff's activation saves it as applied; the retry after memory recovery continues the held choice. */
  async choose(
    selection: ModelSelection,
    route: () => Promise<void>,
  ): Promise<void> {
    const host = this.host;
    const conversation = host.conversation();
    const effort = selection.effort ? ` ${selection.effort}` : '';

    const record =
      (this.manualRecovery?.selection === selection &&
        this.manualRecovery.record) ||
      new ChoiceRecord(`${this.named(selection)}${effort}`, (text) => {
        if (host.closed() || host.conversation() !== conversation) return false;

        host.notice(text);

        return true;
      });

    this.choices.set(selection, record);

    try {
      await route();
    } catch (error) {
      if (!this.holds(record))
        record.canceled(
          host.cancelled() ? 'stopped before it applied' : errorMessage(error),
        );

      // a row the conversation change dropped leaves the transient notice to report it
      if (error instanceof Refusal && record.outcomeSaved)
        error.reported = true;

      throw error;
    } finally {
      this.choices.delete(selection);
    }

    if (!this.holds(record)) record.canceled('stopped before it applied');
  }

  /** a same-runtime choice's row says applied once the conversation keeps the session `change` applied, even if saving it or the operation carrying it fails afterwards. */
  async changeModel(
    selection: ModelSelection,
    change: (
      apply: (
        session: AgentSession,
      ) => Promise<ConversationRecord['sessions'][string]>,
    ) => Promise<void>,
    current?: () => boolean,
  ): Promise<void> {
    const live = this.host.session();
    let retained = false;

    try {
      await change(async (session) => {
        const selected = await this.applyModel(session, selection, current);

        if (this.host.cancelled() || session.closed)
          throw new Refusal('Model change canceled', true);

        // a live session keeps its applied preference even if the subsequent save fails.
        retained = session === live;

        return selected;
      });

      retained = true;
    } finally {
      if (retained) this.choices.get(selection)?.applied();
    }
  }

  private holds(record: ChoiceRecord): boolean {
    return this.manualRecovery?.record === record;
  }

  /** ends the forced usage refresh at once; the probe finishes under its own timeout. */
  stop(): void {
    const request = this.pending;
    this.manualRecovery?.record?.canceled('stopped before it applied');
    this.manualRecovery = undefined;
    this.stopping?.resolve();
    this.clearPending();

    if (request && request.conversation === this.host.conversation())
      this.host.failed(true);
  }

  backgroundExhausted(source: AgentSession, limit?: ExhaustedLimit): void {
    if (this.host.session() !== source || this.host.cancelled()) return;

    const { activity, agent, cwd } = this.host.conversation();

    if (activity?.agent === source.info.agent) this.refusedMemory.add(activity);

    const request = this.pending;

    if (
      request?.moving &&
      (request.sourceAgent !== source.info.agent || request.fellBack)
    )
      request.destinationRefusal = { limit };
    else if (!this.host.snapshot().error) this.request(true, limit);

    this.host.usage().exhausted(agent, cwd, limit);
  }

  /** a rejected memory decision leaves recovery open to another choice. */
  haltExhaustion(): void {
    if (!this.pending || this.pending.recovering) return;

    this.stopping?.resolve();
    this.clearPending();
  }

  get backgroundPending(): boolean {
    const request = this.pending;

    if (
      request &&
      !request.moving &&
      (request.conversation !== this.host.conversation() ||
        request.source !== this.host.session())
    )
      this.clearPending();

    return this.pending?.background === true;
  }

  /** Claude closes the source after confirming unread input. the switch takes the refusal from the parked review at preparation. */
  closingReviewSource(refusal?: TurnResult): boolean {
    const request = this.pending;

    return !!(
      request?.background &&
      request.source?.closed &&
      request.source === this.host.session() &&
      (refusal ? unreadAfterBackgroundExhaustion(refusal) : request.review)
    );
  }

  get backgroundSettled(): Promise<void> | undefined {
    return this.backgroundPending ? this.pending!.finished.promise : undefined;
  }

  get awaitingRecovery(): boolean {
    return (
      this.pending?.recovering === true ||
      (!!this.manualRecovery &&
        this.manualRecovery.conversation === this.host.conversation())
    );
  }

  get backgroundBusy(): boolean {
    const snapshot = this.host.snapshot();
    const session = this.host.session();

    return (
      snapshot.nativeRunning ||
      (!session?.closed && session?.backgroundActive === true) ||
      taskActivity(snapshot).running
    );
  }

  observe(update: Partial<Snapshot>): void {
    if (
      this.pending?.background &&
      (update.nativeRunning === true ||
        update.items ||
        update.subagents ||
        update.backgroundCommands)
    )
      this.activityRevision++;

    const request = this.pending;

    if (
      request?.background &&
      update.phase === 'recovery' &&
      request.conversation === this.host.conversation() &&
      request.conversation.agent === request.sourceAgent
    )
      request.recovering = true;
  }

  private backgroundDeferred(request: PendingSwitch): boolean {
    return (
      request.background &&
      (this.backgroundBusy || request.revision !== this.activityRevision)
    );
  }

  private deferBackground(request: PendingSwitch): boolean {
    if (!this.backgroundDeferred(request)) return false;

    request.waiting = true;

    return true;
  }

  acceptMemory(agent: string): boolean {
    const { activity } = this.host.conversation();

    return (
      !(activity?.agent === agent && this.refusedMemory.has(activity)) &&
      (!this.pending?.background ||
        this.pending.fellBack ||
        this.pending.source?.info.agent !== agent)
    );
  }

  async continueBackground(): Promise<boolean> {
    if (!this.backgroundPending) return false;

    const request = this.pending!;
    request.waiting = false;
    request.revision = this.activityRevision;

    try {
      await this.host.prepareBackground();
    } catch (error) {
      if (this.pending === request) this.clearPending();

      throw error;
    }

    if (this.pending !== request || this.host.cancelled()) {
      if (!this.pending || this.host.cancelled()) this.holdSourceQueue(request);

      return false;
    }

    if (this.host.snapshot().phase === 'idle' && this.deferBackground(request))
      return false;

    return this.run(request, request.review?.recheck);
  }

  private request(background: boolean, limit?: ExhaustedLimit): PendingSwitch {
    let request = this.backgroundPending ? this.pending : undefined;

    if (!request) {
      this.clearPending();
      const conversation = this.host.conversation();

      request = {
        conversation,
        sourceAgent: conversation.agent,
        source: this.host.session(),
        background,
        recovering: false,
        moving: false,
        waiting: false,
        revision: this.activityRevision,
        finished: Promise.withResolvers<void>(),
        ...(limit && { limit }),
      };

      this.pending = request;

      if (background)
        request.stopWatchingBackground = request.source?.onBackgroundSettled?.(
          () => {
            if (this.pending === request) this.host.changed();
          },
        );
    } else if (request.limit?.model || (limit && !limit.model)) {
      request.limit = limit;
    }

    return request;
  }

  private clearPending(): void {
    const request = this.pending;
    this.pending = undefined;
    request?.stopWatchingBackground?.();
    request?.finished.resolve();
  }

  private holdSourceQueue(request: PendingSwitch): void {
    if (request.fellBack) return;

    const conversation = this.host.conversation();

    if (
      conversation === request.conversation &&
      conversation.agent === request.sourceAgent
    )
      this.host.failed(true);
  }

  get reviewSwitchWaiting(): boolean {
    return (
      !!this.pending?.review && this.pending.waiting && !this.pending.background
    );
  }

  async resumeReview(): Promise<boolean> {
    const request = this.pending;

    if (!request?.review || !request.waiting) return false;

    request.waiting = false;

    return this.run(request, request.review.recheck);
  }

  private async run(
    request: PendingSwitch,
    prepare?: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      // failed review checks must hold the source queue just like a failed switch.
      if (
        prepare &&
        (!(await prepare()) ||
          this.pending !== request ||
          this.host.cancelled())
      )
        return false;

      // a native run can take the source during the checkout read. retry that read on delivery's next wake.
      if (request.review?.recheck && holdsForNativeRun(this.host.snapshot())) {
        request.waiting = true;

        return false;
      }

      return await this.attempt(request);
    } finally {
      if (request.waiting && this.host.snapshot().phase === 'recovery')
        request.recovering = true;

      if (this.pending === request && !request.recovering && !request.waiting) {
        this.holdSourceQueue(request);
        this.clearPending();
      }
    }
  }

  private async applyModel(
    session: AgentSession,
    selection: ModelSelection,
    current?: () => boolean,
  ) {
    this.selecting = true;

    try {
      return await applyModel(
        this.host,
        session,
        selection,
        this.choices.has(selection),
        current,
      );
    } finally {
      this.selecting = false;
    }
  }

  phaseChoice(phase: WorkPhase) {
    if (!this.holdPlacement(this.host.conversation().activity, true))
      return phaseChoice(this.host, phase);
  }

  private async bounded<T>(read: Promise<T>): Promise<T | undefined> {
    const stopped = (this.stopping = Promise.withResolvers<void>());
    const timer = setTimeout(stopped.resolve, refreshWait).unref();

    try {
      return await Promise.race([read, stopped.promise.then(() => undefined)]);
    } finally {
      clearTimeout(timer);
      this.stopping = undefined;
    }
  }

  private holdPlacement(own?: Activity, phase = false): string | undefined {
    const host = this.host;
    const conversation = host.conversation();
    const snapshot = host.snapshot();

    if (conversation.sessions[conversation.agent]?.nextTurnChoice)
      return 'Your model choice applies to this turn.';

    if (host.reviewPending())
      return 'A pending review needs its original producer.';

    if (conversation.queue?.some((prompt) => alone(prompt)))
      return 'A queued command or slash-prefixed prompt needs this runtime.';

    if (
      (this.pending &&
        !(phase && this.continuing && this.pending.phaseResume)) ||
      (!phase && this.hopped) ||
      this.awaitingRecovery ||
      (conversation.activity && conversation.activity !== own) ||
      snapshot.pendingModel ||
      snapshot.pendingMemory ||
      snapshot.commandsPending ||
      snapshot.pendingCompaction ||
      snapshot.sourceReserved ||
      snapshot.requests.length ||
      (phase &&
      ((own && snapshot.phase === 'running') || runningOnItsOwn(snapshot))
        ? taskActivity(snapshot).running ||
          (conversation.agent !== 'codex' && host.session()?.backgroundActive)
        : this.backgroundBusy)
    )
      return 'The current runtime still owns pending work.';
  }

  /** only a placement veto before the first native write can repeat setup. */
  readonly balance = async (
    prompts: readonly string[],
    run: (placement?: TurnPlacement) => Promise<TurnResult | undefined>,
    phase?: WorkPhase,
    currentPhase?: () => boolean,
    origin?: string,
  ): Promise<TurnResult | undefined> => {
    const host = this.host;
    const conversation = host.conversation();
    const { agent, cwd } = conversation;
    const source = host.session();
    const pending = conversation.handoff;

    if (pending?.balanced && !pending.activated) return;

    const id = source?.info.model ?? conversation.sessions[agent]?.model;

    if (!id || (agent !== 'claude' && agent !== 'codex')) return run();

    const from = { agent, id };
    const replies = new HandoffReplies(prompts, conversation);

    if (pending?.activated && pending.awaitingInput)
      return run(
        new TurnPlacement(pending, replies, host.notice, () => {
          if (conversation.sessions[agent]?.nextTurnChoice) return true;

          const live = host.session();

          return !!live && confirmed(host.snapshot(), live, from, Date.now());
        }),
      );

    const hold = (own?: Activity) =>
      pending
        ? 'A handoff already chose this runtime.'
        : this.holdPlacement(own);

    const interrupted = () =>
      host.closed() ||
      host.cancelled() ||
      host.conversation() !== conversation ||
      host.snapshot().phase === 'error' ||
      !!host.snapshot().recovery;

    const stopped = () =>
      interrupted() || host.halted() || currentPhase?.() === false;

    const ordinary = phase ? undefined : alternatives(host.snapshot(), from);

    const other = ordinary
      ? ordinary[0]?.agent
      : otherRuntime(host.snapshot(), from);

    const reads =
      other && !hold() && !stopped()
        ? await this.bounded(
            Promise.all([
              host
                .coordination()
                ?.routingDemand(Date.now() + refreshWait)
                .catch(() => undefined),
              host.usage().refresh(agent, cwd),
              host.usage().refresh(other, cwd),
            ]),
          )
        : undefined;

    if (stopped()) return;

    const demand = reads?.[0] && otherWork(reads[0], agent);
    const candidates = ordinary ?? alternatives(host.snapshot(), from, phase);
    const attempted = new Set<string>();

    while (true) {
      if (replies.refused) {
        host.notice('The question this reply answers cannot travel with it.');

        return run();
      }

      const remaining = candidates.filter(
        (choice) => !attempted.has(choice.id),
      );

      const decision = placement(
        host.snapshot(),
        from,
        remaining,
        demand,
        Date.now(),
        hold(),
      );

      const target = decision?.target;

      if (!target) {
        if (decision) host.notice(decision.reason);

        return run();
      }

      attempted.add(target.id);
      const identity = host.snapshot().accounts[target.agent]?.identity;

      const reason = (own?: Activity) => {
        const snapshot = host.snapshot();

        if (
          stopped() ||
          hold(own) ||
          snapshot.accounts[target.agent]?.identity !== identity
        )
          return;

        const latest = placement(snapshot, from, [target], demand, Date.now());

        if (latest?.target) return latest.reason;
      };

      const ready = () =>
        !!reason() &&
        (!host.session() ||
          (host.session() === source && source?.info.model === id));

      let dirty = false;
      let destinationSession: AgentSession | undefined;

      const eligible = () =>
        !!destinationSession &&
        host.session() === destinationSession &&
        host.snapshot().accounts[target.agent]?.identity === identity &&
        confirmed(host.snapshot(), destinationSession, target, Date.now());

      const verified = (own?: Activity) =>
        eligible() ? reason(own) : undefined;

      const move = await handoff(
        {
          ...host,
          connect: (choice, check) =>
            host.connect(choice, check, () => {
              dirty = true;
            }),
          select: async (session, choice) => {
            const selected = await this.applyModel(
              session,
              phase ? { ...choice, automatic: true } : choice,
            );

            const { initialUsage } = session;

            if (
              initialUsage &&
              !(await this.bounded(initialUsage.then(() => true)))
            )
              throw new Refusal('The destination usage read timed out.');

            destinationSession = session;

            if (!verified())
              throw new Refusal(
                'The destination could not confirm included usage.',
              );

            return selected;
          },
        },
        target,
        {
          balancing: replies,
          phase,
          origin,
          ready,
          stillRequested: () => !!(destinationSession ? verified() : reason()),
        },
      );

      if (!move) {
        if (stopped() || dirty || conversation.activity || this.pending) return;

        if (host.session() && host.session() !== source) return;

        continue;
      }

      const gate = new TurnPlacement(
        move.state,
        replies,
        host.notice,
        eligible,
        (own) => (replies.check() ? verified(own) : undefined),
      );

      let result: TurnResult | undefined;

      const current = () =>
        !host.closed() &&
        host.conversation() === conversation &&
        conversation.handoff === move.state &&
        !this.pending &&
        host.session() === destinationSession;

      const subscribe = (notify: () => void) => {
        const unsubscribe = host.subscribe(notify);

        const unwatch = destinationSession?.onBackgroundSettled?.(() => {
          notify();
        });

        return () => {
          unsubscribe();
          unwatch?.();
        };
      };

      const restore = async (retry: boolean) => {
        if (!gate.unwritten(result)) return false;

        // a resumed session can start work during the activation save or while an idle notification settles.
        const busy = () => current() && this.backgroundBusy;

        for (;;) {
          while (busy()) await waitWhile(subscribe, busy);

          if (!current()) return false;

          if (await move.rollback(() => current() && !this.backgroundBusy))
            break;
        }

        const { activity } = conversation;

        if (activity) {
          await endActivity(host.workspace(), conversation, activity, false);

          if (conversation.activity) return false;
        } else if (await host.workspace().isDirty()) return false;

        if (retry && !stopped()) return true;

        // a failed turn holds its queue, but still needs a live source and spell catalog.
        const resume = () => !interrupted() && !this.pending;

        if (resume() && (await host.connect(undefined, resume)))
          host.notice(`No input was sent to ${target.id}. Restored ${id}.`);

        return false;
      };

      try {
        if (gate.canStart()) result = await run(gate);
      } catch (error) {
        await restore(false).catch((failure: unknown) =>
          host.notice(
            `${errorMessage(error)}. Could not restore ${id}: ${errorMessage(failure)}`,
          ),
        );

        throw error;
      }

      if (!(await restore(gate.vetoed))) return result;

      if (!replies.refused)
        host.notice(
          `The placement on ${target.id} no longer qualifies. No prompt was sent.`,
        );

      if (stopped()) return;
    }
  };

  /** a later stop cancels a waiting choice; one made after a stop waits for its settlement. */
  async released(
    pending: ModelSelection | undefined,
    task: Promise<unknown> | undefined,
    stops: ReadonlySet<Promise<void>>,
    draining: Promise<void> | undefined,
    ready: () => boolean,
    unchanged: () => boolean,
  ): Promise<boolean> {
    const host = this.host;
    const record = pending && this.choices.get(pending);

    if (!task && !stops.size && (host.snapshot().phase !== 'idle' || ready())) {
      record?.accept();

      return true;
    }

    const settling = [task, draining, ...stops];
    const current = () => unchanged() && !host.closed();
    record?.accept('waits');

    if (pending) host.publish({ pendingModel: pending });

    try {
      const settled = await Promise.allSettled(settling);

      if (settled.some(({ status }) => status === 'rejected')) {
        record?.canceled('the work it waited for failed');

        return false;
      }

      if (current() && !ready())
        await waitWhile(host.subscribe, () => current() && !ready());

      if (!current() && !host.closed())
        record?.canceled(
          host.halted()
            ? 'the work it waited for failed'
            : 'the work it waited for stopped',
        );

      return current();
    } finally {
      if (pending) host.publish({ pendingModel: undefined });
    }
  }

  private reviewChoice?: ModelSelection;
  /** the source is still stopping for the review choice, which then stays committed. */
  private reviewSettling = false;

  get reviewSwitchPending(): boolean {
    return !!this.reviewChoice;
  }

  /** false while the source settles for a committed review choice, which a stop then leaves running. */
  cancelReviewChoice(): boolean {
    if (this.reviewSettling) return false;

    if (this.reviewChoice) this.selectedReviewChoice(this.reviewChoice);

    return true;
  }

  private selectedReviewChoice(selection: ModelSelection): void {
    if (this.reviewChoice !== selection) return;

    this.reviewChoice = undefined;
    this.host.publish({ pendingModel: undefined });
  }

  async reviewHandoff(
    selection: ModelSelection,
    hold: {
      stop(): Promise<void>;

      settling?: Promise<unknown>;
      release(): void;

      ready(): Promise<boolean>;

      resume(): boolean;
      reviewing: boolean;
    },
  ): Promise<void> {
    const host = this.host;
    this.choices.get(selection)?.accept('interrupts');

    const continuation: WorkerContinuation = {
      resume: hold.resume,
      continuation: hold.reviewing
        ? 'review'
        : (this.continuing ??
          (host.snapshot().phase === 'running' ? 'task' : 'idle')),
    };

    this.reviewChoice = selection;
    host.publish({ pendingModel: selection });

    try {
      this.reviewSettling = true;

      try {
        await Promise.all([hold.stop(), hold.settling]);
      } finally {
        this.reviewSettling = false;
      }

      let retrying = false;

      do {
        await waitWhile(
          host.subscribe,
          () =>
            !host.closed() &&
            this.reviewChoice === selection &&
            (!retrying || this.manualRecovery?.selection === selection) &&
            (host.snapshot().phase === 'recovery' ||
              host.snapshot().phase === 'editing'),
        );

        if (
          host.closed() ||
          (retrying && this.manualRecovery?.selection !== selection) ||
          this.reviewChoice !== selection ||
          !(await hold.ready()) ||
          this.reviewChoice !== selection
        )
          return;

        await host.operate(() =>
          this.handoff(selection, undefined, continuation),
        );

        retrying = true;
      } while (
        this.manualRecovery?.selection === selection &&
        !host.cancelled()
      );
    } finally {
      this.selectedReviewChoice(selection);
      hold.release();
    }
  }

  /** an automatic switch rechecks capacity and skips summarizing on the exhausted source. */
  async handoff(
    selection: ModelSelection,
    request?: PendingSwitch,
    workers?: WorkerContinuation,
  ): Promise<void> {
    const manual = this.manualRecovery;
    const record = this.choices.get(selection);

    const prepared =
      manual?.conversation === this.host.conversation() &&
      manual.selection === selection
        ? manual.prepared
        : undefined;

    if (manual?.selection !== selection)
      manual?.record?.canceled('replaced by another switch');

    this.manualRecovery = undefined;

    if (!request) {
      this.clearPending();
      this.host.retainReviewers();
    }

    const host = this.host;
    this.continuation = undefined;
    const gate = request && this.gate(request, selection);
    const stillRequested = gate?.current;

    await handoff(
      {
        ...host,
        connect: (choice, ready, captureSummary) =>
          host.connect(choice, ready, () => {
            const prepared = captureSummary();

            if (request) {
              request.prepared = prepared;
              request.stopWatchingBackground?.();
              delete request.stopWatchingBackground;
              request.source = undefined;
              request.recovering = true;
            } else
              this.manualRecovery = {
                conversation: host.conversation(),
                selection: choice,
                prepared,
                record,
              };
          }),
        send: (prompt, kind, options) =>
          this.continueOn(
            request,
            stillRequested,
            prompt,
            kind,
            options,
            workers,
          ),
        select: (session, choice) => this.applyModel(session, choice),
        // a failed summary must not hold prompts sent during the handoff from the destination
        activated: (readyToContinue) => {
          if (workers) this.selectedReviewChoice(selection);

          record?.applied();

          if (host.cancelled()) host.failed(true);
          else if (readyToContinue && (!request || this.pending === request))
            host.failed(false);

          // the destination never asked the source's questions; a failed switch keeps them
          host.publish({
            requests: host
              .snapshot()
              .requests.filter((request) => !request.replyAsPrompt),
          });

          if (!request) return;

          const { agents } = host.snapshot();
          const destinationLabel = agentLabel(agents, selection.agent);
          this.hopped = true;

          if (!readyToContinue) {
            if (!gate?.unavailable)
              host.notice(
                `The conversation is active on ${destinationLabel}. Continuation stopped.`,
              );

            return;
          }

          this.announce(request, selection, gate?.capacity);
        },
      },
      selection,
      {
        summarize: !workers && !request && !host.snapshot().sourceReserved,
        workers,
        prepared: prepared ?? request?.prepared,
        phase: request?.phaseResume?.phase,
        origin: request?.phaseResume?.origin,
        continueTask: request && this.resumes(request),
        ready: request
          ? () => stillRequested?.() === true && !this.deferBackground(request)
          : undefined,
        stillRequested,
        reviewCurrent: request?.review?.current,
      },
    ).finally(() => {
      const unavailable = gate?.unavailable;

      if (!unavailable) return;

      const current = agentLabel(
        host.snapshot().agents,
        host.conversation().agent,
      );

      host.failed(true);

      host.notice(
        `Witch could not continue the handoff because ${unavailable}. The conversation stays on ${current}.`,
      );
    });
  }

  /** whether the switch to `selection` still stands, recording why it doesn't and the capacity it found. */
  private gate(request: PendingSwitch, selection: ModelSelection) {
    const host = this.host;
    let commandBlocked = false;

    const state = {
      unavailable: undefined as string | undefined,
      capacity: undefined as string | undefined,
      current: (): boolean => {
        if (
          this.pending !== request ||
          request.phaseResume?.current() === false ||
          request.review?.current() === false ||
          host.snapshot().error ||
          state.unavailable ||
          commandBlocked
        )
          return false;

        if (this.commandsBlock(request)) {
          commandBlocked = true;
          host.failed(true);

          return false;
        }

        const current = destinationCapacity(
          host.snapshot(),
          selection.agent,
          selection.id,
        );

        if ('reason' in current) {
          state.unavailable = current.reason;

          return false;
        }

        state.capacity = current.capacity;

        return true;
      },
    };

    return state;
  }

  /** sends the resumed task on the destination, which ends the switch once it runs. */
  private async continueOn(
    request: PendingSwitch | undefined,
    current: (() => boolean) | undefined,
    prompt: string,
    kind: 'turn' | 'handoff',
    options?: Parameters<SwitchHost['send']>[2],
    workers?: WorkerContinuation,
  ): Promise<TurnResult> {
    const host = this.host;
    const continuing = kind === 'turn';

    if (continuing && host.snapshot().sourceReserved) {
      await waitWhile(
        host.subscribe,
        () =>
          !!host.snapshot().sourceReserved &&
          !host.closed() &&
          !host.cancelled() &&
          current?.() !== false,
      );

      if (host.closed() || host.cancelled())
        return { status: 'interrupted', text: '' };
    }

    // the switch ends once the destination resumes the task; a cancelled one may already be closing
    if (continuing && !host.cancelled() && current?.() !== false) {
      this.continuing = workers?.continuation === 'review' ? 'review' : 'task';
      host.publish({ phase: 'running' });
    }

    try {
      if (continuing && current?.() === false)
        return { status: 'interrupted', text: '' };

      const resume = continuing && request?.phaseResume;

      const result = resume
        ? await host.send(resume.prompt, kind, {
            ...options,
            workPhase: resume.phase,
            silent: 'phase',
            images: resume.images,
          })
        : await host.send(prompt, kind, options);

      if (continuing) this.continuation = result;

      if (resume) resume.result = result;

      return result;
    } finally {
      this.continuing = undefined;
    }
  }

  /**
   * moves the live session to another model of its runtime and resumes the work there. the session
   * already holds its context and images, so only the continuation prompt is sent.
   */
  private async fallBack(
    request: PendingSwitch,
    selection: ModelSelection,
  ): Promise<void> {
    const host = this.host;
    this.continuation = undefined;
    const gate = this.gate(request, selection);

    if (!gate.current()) return;

    await this.changeModel(selection, (apply) =>
      host.changeModel(selection, apply),
    );

    this.hopped = true;

    // a switch that ended meanwhile resumes nothing, and its queue stays held
    if (host.cancelled() || !gate.current()) {
      host.notice(
        `The conversation is active on ${this.named(selection)}. Continuation stopped${gate.unavailable ? ` because ${gate.unavailable}` : ''}.`,
      );

      return;
    }

    request.fellBack = true;
    host.failed(false);
    this.announce(request, selection, gate.capacity);

    if (this.resumes(request) ?? unfinishedTurn(host.conversation()))
      await this.continueOn(request, gate.current, fallbackPrompt, 'turn', {
        canDispatch: gate.current,
      });
  }

  /** a phase move and background work resume the task, a review never does, and otherwise the source's last turn decides. */
  private resumes(request: PendingSwitch): boolean | undefined {
    if (request.phaseResume) return true;

    if (request.review) return false;

    return request.background || undefined;
  }

  /** the runtime and model a switch lands on, as its notices name them. */
  private named({ agent, id }: ModelSelection): string {
    const snapshot = this.host.snapshot();

    return `${agentLabel(snapshot.agents, agent)} · ${modelName(snapshot, agent, id)}`;
  }

  /** names the limit that ran out and where the conversation continues. */
  private announce(
    request: PendingSwitch,
    selection: ModelSelection,
    capacity: string | undefined,
  ): void {
    const from = agentLabel(this.host.snapshot().agents, request.sourceAgent);

    this.host.notice(
      `${describeExhaustion(from, request.limit, Date.now())}. Continuing on ${this.named(selection)}: ${capacity}`,
    );
  }

  /** a review resumes through prompt delivery after activation, with its own instruction and report. */
  continueAfterExhaustion(
    result: TurnResult,
    review?: PendingSwitch['review'] & { prepare(): Promise<boolean> },
    phaseResume?: PhaseResume,
  ): Promise<boolean> {
    const request = unreadAfterBackgroundExhaustion(result)
      ? this.backgroundPending
        ? this.pending
        : undefined
      : this.request(false, result.limit);

    if (!request) {
      if (review) this.host.failed(true);

      return Promise.resolve(false);
    }

    request.review = review;
    request.phaseResume = phaseResume;

    return this.run(request, review?.prepare);
  }

  /** runs a switch the memory decision held once `recovering` succeeds and leaves the conversation idle. */
  async recovered(recovering: Promise<void>): Promise<TurnResult | undefined> {
    const manual = this.manualRecovery;
    const request = this.pending;

    try {
      await recovering;
    } catch (error) {
      if (this.host.snapshot().phase === 'idle') {
        if (request?.recovering && this.pending === request)
          this.clearPending();

        if (manual && this.manualRecovery === manual) {
          manual.record?.canceled(
            `memory recovery failed: ${errorMessage(error)}`,
          );

          this.manualRecovery = undefined;
        }

        this.host.changed();
      }

      throw error;
    }

    if (
      this.host.snapshot().phase !== 'idle' ||
      this.host.cancelled() ||
      this.host.closed()
    )
      return;

    // reviewHandoff retains its original continuation and prompt hold while memory settles
    if (manual && this.reviewChoice === manual.selection) return;

    if (
      manual?.conversation === this.host.conversation() &&
      this.manualRecovery === manual
    ) {
      try {
        await this.host.resumeSelection(manual.selection);
      } finally {
        if (this.manualRecovery === manual) {
          manual.record?.canceled(
            'the retry after memory recovery did not run',
          );

          this.manualRecovery = undefined;
        }

        this.host.changed();
      }

      return;
    }

    if (!request?.recovering || this.pending !== request) return;

    this.hopped = false;
    request.recovering = false;

    // delivery owns the queue while the recovery retry rechecks the checkout.
    if (request.review?.recheck) request.waiting = true;

    if (request.background || request.waiting) this.host.changed();
    else if (await this.run(request)) return request.phaseResume?.result;
  }

  private commandsHeld(): boolean {
    return this.host.snapshot().commandsPending && !this.host.compactionOnly();
  }

  private commandsBlock(request: PendingSwitch): boolean {
    const host = this.host;

    if (!this.commandsHeld()) return false;

    const from = agentLabel(host.snapshot().agents, request.sourceAgent);

    host.notice(
      `${describeExhaustion(from, request.limit, Date.now())}. Witch won't switch while commands are pending.`,
    );

    return true;
  }

  private async attempt(request: PendingSwitch): Promise<boolean> {
    const host = this.host;
    const { phase, error } = host.snapshot();
    const { agent } = host.conversation();
    const from = agentLabel(this.host.snapshot().agents, agent);

    if (host.closed() || error || request.review?.current() === false)
      return false;

    if (this.hopped || request.review?.phase === 'resumed') {
      this.alsoExhausted(from, request.limit);

      return false;
    }

    if (phase === 'recovery') request.recovering = true;

    if (phase !== 'idle' || this.commandsBlock(request)) return false;

    // entered before any await, so the queue is never shown idle and handed back to the composer
    request.moving = true;

    await host
      .operate(async () => {
        const stopping = (this.stopping = Promise.withResolvers<void>());

        try {
          await this.move(stopping.promise, request);
        } finally {
          this.stopping = undefined;
          request.moving = false;

          // recovery holds delivery itself. failing a parked review here would discard its outcome before the retry.
          if (!request.waiting && !(request.review && request.recovering))
            this.holdSourceQueue(request);
        }
      })
      .catch(() => {});

    return (
      !host.cancelled() &&
      (request.fellBack || host.conversation().agent !== agent)
    );
  }

  /** refreshes the other runtimes' usage, and for a model limit the refused runtime's, then hands off to the best qualifying one, falls back to another model of the refused runtime, or posts why none can continue. */
  private async move(
    stopped: Promise<void>,
    request: PendingSwitch,
  ): Promise<void> {
    const host = this.host;
    const { agent, cwd } = host.conversation();

    const others = host
      .snapshot()
      .agents.filter(({ id, installed }) => installed && id !== agent)
      .map(({ id }) => id);

    await Promise.race([
      Promise.all([
        ...others.map((id) =>
          host.usage().refresh(id, cwd, {
            force: true,
            after: host.snapshot().accounts[id]?.exhausted?.[0]?.at,
          }),
        ),
        // waits for the reread the refusal started, or reads again when that one ended and left the reading missing or stale
        request.limit?.model &&
          !(waited(request) && host.usage().pending(agent)) &&
          host.usage().refresh(agent, cwd, { force: true }),
      ]),
      stopped,
    ]);

    const current = (): boolean =>
      !(
        host.cancelled() ||
        host.snapshot().error ||
        this.pending !== request ||
        request.review?.current() === false ||
        request.phaseResume?.current() === false ||
        host.session() !== request.source
      );

    if (!current() || this.deferBackground(request)) return;

    const phase = request.phaseResume?.phase;
    const refused = () => (request.limit?.model ? request.source : undefined);

    const choose = () =>
      candidates(
        host.snapshot(),
        host.conversation(),
        agent,
        others,
        phase,
        refused(),
      );

    let destinations = choose();

    // the refresh above gives up on a slow read, which can still land with room for another model. a review's switch stops here.
    if (refused() && !request.review && !qualifies(destinations)) {
      // the wait goes on only while nothing the guard below stops on holds and no destination qualifies
      const waiting = () =>
        current() &&
        !!refused() &&
        !request.source?.closed &&
        !host.snapshot().pendingModel &&
        !this.backgroundDeferred(request) &&
        !this.commandsHeld() &&
        !qualifies(choose());

      await lateReading(host.usage().pending(agent), request, stopped, waiting);

      // a model the user chose meanwhile ends the switch, whose blocker cancels the choice
      if (
        host.snapshot().pendingModel ||
        !current() ||
        this.deferBackground(request) ||
        this.commandsBlock(request)
      )
        return;

      destinations = choose();
    }

    const chosen = destinations.find((choice) => 'selection' in choice);
    const from = agentLabel(this.host.snapshot().agents, agent);

    if (!chosen || !('selection' in chosen)) {
      const reasons = destinations.flatMap((choice) =>
        'reason' in choice ? [choice.reason] : [],
      );

      host.notice(
        `${describeExhaustion(from, request.limit, Date.now())} and no other ${request.limit?.model ? 'model' : 'runtime'} can continue: ${reasons.join(', ') || 'no other runtime is installed'}. The conversation stays on ${from}.`,
      );

      return;
    }

    if (chosen.selection.agent === agent)
      await this.fallBack(request, chosen.selection);
    else
      await this.handoff(
        phase ? { ...chosen.selection, automatic: true } : chosen.selection,
        request,
      );

    if (request.destinationRefusal) {
      this.stop();
      host.failed(true);
    }

    if (
      request.destinationRefusal ||
      (this.continuation?.status === 'failed' && this.continuation.exhausted)
    )
      this.alsoExhausted(
        agentLabel(host.snapshot().agents, chosen.selection.agent),
        this.continuation?.limit ?? request.destinationRefusal?.limit,
      );
  }

  private alsoExhausted(label: string, limit?: ExhaustedLimit): void {
    this.host.notice(
      `${describeExhaustion(label, limit, Date.now(), true)}. The conversation stays on ${label}.`,
    );
  }
}
