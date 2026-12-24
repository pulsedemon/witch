import type { PhaseResume } from './turn-options.js';
import { applyModel, phaseChoice } from './runtime/selection.js';
import type {
  AgentSession,
  ExhaustedLimit,
  TurnResult,
} from '../agents/types.js';
import { unreadAfterBackgroundExhaustion } from '../agents/types.js';
import { errorMessage, Refusal } from '../errors.js';
import type { Memory } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import { endActivity, type Activity } from './activity.js';
import type { SessionCoordination } from './coordination/coordination.js';
import { taskActivity } from './coordination/coordination-state.js';
import {
  handoff,
  HandoffReplies,
  TurnPlacement,
  type WorkerContinuation,
  type PreparedSummary,
} from './handoff.js';
import { ChoiceRecord } from './runtime/choice-record.js';
import { alone } from './queue.js';
import {
  alternatives,
  otherRuntime,
  phaseModels,
  phaseSelection,
  type WorkPhase,
  confirmed,
  otherWork,
  placement,
} from './runtime/balancing.js';
import { refreshWait } from './runtime/router.js';
import { modelName, type ModelSelection } from './runtime/models.js';
import { comparable, resolve } from './runtime/routing.js';
import { evidenceAt } from './runtime/shared-usage.js';
import {
  agentLabel,
  holdsForNativeRun,
  waitWhile,
  type Snapshot,
} from './snapshot.js';
import type { ConversationRecord } from './state.js';
import {
  activeRefusals,
  creditCapacity,
  currentLimits,
  describeExhaustion,
  describeReading,
  headroom,
  includedPermission,
  limitsFor,
  type AccountUsage,
} from './runtime/usage.js';

export interface SwitchHost {
  conversation(): ConversationRecord;

  workspace(): Workspace;

  snapshot(): Snapshot;

  subscribe(listener: () => void): () => void;

  memory(): Memory;

  coordination(): SessionCoordination | undefined;

  usage(): AccountUsage;

  cancelled(): boolean;

  closed(): boolean;

  /** the conversation is in error or its last turn failed. */
  halted(): boolean;

  session(): AgentSession | undefined;

  reviewPending(): boolean;

  retainReviewers(): void;

  send(
    prompt: string,
    kind: 'turn' | 'handoff',
    options?: {
      images?: readonly string[];
      canDispatch?: () => boolean;
      workPhase?: WorkPhase;
      silent?: 'phase';
    },
  ): Promise<TurnResult>;

  connect(
    selection: ModelSelection | undefined,
    ready?: () => boolean,
    pendingMemory?: () => void,
  ): Promise<AgentSession | undefined>;

  disconnect(quiesced?: boolean): Promise<void>;

  save(): Promise<void>;

  publish(update: Partial<Snapshot>): void;

  notice(text: string): void;

  /** runs the operation in the `switching` phase, reporting what it throws. */
  operate(operation: () => Promise<void>): Promise<void>;

  /** sets whether a failed turn holds the queue for the composer. */
  failed(failed: boolean): void;

  resumeSelection(selection: ModelSelection): Promise<void>;

  prepareBackground(): Promise<void>;

  changed(): void;

  compactionOnly(): boolean;
}

interface PendingSwitch {
  phaseResume?: PhaseResume;
  conversation: ConversationRecord;
  sourceAgent: string;
  prepared?: PreparedSummary;
  source: AgentSession | undefined;
  stopWatchingBackground?: () => void;
  background: boolean;
  review?: {
    phase: 'initial' | 'resumed';
    current(): boolean;

    /** runs again before a switch retried after memory recovery, during which the checkout can change. */
    recheck?(): Promise<boolean>;
  };
  recovering: boolean;
  moving: boolean;
  destinationRefusal?: { limit?: ExhaustedLimit };
  waiting: boolean;
  revision: number;
  finished: PromiseWithResolvers<void>;
  /** the limit the source ran into, when its adapter named one. */
  limit?: ExhaustedLimit;
}

type Destination = { selection: ModelSelection } | { reason: string };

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
      new ChoiceRecord(
        `${agentLabel(host.snapshot().agents, selection.agent)} · ${modelName(host.snapshot(), selection.agent, selection.id)}${effort}`,
        (text) => {
          if (host.closed() || host.conversation() !== conversation)
            return false;

          host.notice(text);

          return true;
        },
      );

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

    if (request?.moving && request.sourceAgent !== source.info.agent)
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

  private deferBackground(request: PendingSwitch): boolean {
    if (
      !request.background ||
      (!this.backgroundBusy && request.revision === this.activityRevision)
    )
      return false;

    request.waiting = true;

    return true;
  }

  acceptMemory(agent: string): boolean {
    const { activity } = this.host.conversation();

    return (
      !(activity?.agent === agent && this.refusedMemory.has(activity)) &&
      (!this.pending?.background || this.pending.source?.info.agent !== agent)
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
      (phase && own && snapshot.phase === 'running'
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
      let destination: AgentSession | undefined;

      const eligible = () =>
        !!destination &&
        host.session() === destination &&
        host.snapshot().accounts[target.agent]?.identity === identity &&
        confirmed(host.snapshot(), destination, target, Date.now());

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

            destination = session;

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
          ready,
          stillRequested: () => !!(destination ? verified() : reason()),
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
        host.session() === destination;

      const subscribe = (notify: () => void) => {
        const unsubscribe = host.subscribe(notify);

        const unwatch = destination?.onBackgroundSettled?.(() => {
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
    let unavailable: string | undefined;
    let capacity: string | undefined;
    let commandBlocked = false;

    const stillRequested = request
      ? () => {
          if (
            this.pending !== request ||
            request.phaseResume?.current() === false ||
            request.review?.current() === false ||
            host.snapshot().error ||
            unavailable ||
            commandBlocked
          )
            return false;

          if (this.commandsBlock(request)) {
            commandBlocked = true;
            host.failed(true);

            return false;
          }

          const current = this.destinationCapacity(
            selection.agent,
            selection.id,
          );

          if ('reason' in current) {
            unavailable = current.reason;

            return false;
          }

          capacity = current.capacity;

          return true;
        }
      : undefined;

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
        send: async (prompt, kind, options) => {
          const continuing = kind === 'turn';

          if (continuing && host.snapshot().sourceReserved) {
            await waitWhile(
              host.subscribe,
              () =>
                !!host.snapshot().sourceReserved &&
                !host.closed() &&
                !host.cancelled() &&
                stillRequested?.() !== false,
            );

            if (host.closed() || host.cancelled())
              return { status: 'interrupted', text: '' };
          }

          // the switch ends once the destination resumes the task; a cancelled one may already be closing
          if (continuing && !host.cancelled() && stillRequested?.() !== false) {
            this.continuing =
              workers?.continuation === 'review' ? 'review' : 'task';

            host.publish({ phase: 'running' });
          }

          try {
            if (continuing && stillRequested?.() === false)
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
        },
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

          const { agents, models } = host.snapshot();
          const from = agentLabel(agents, request.sourceAgent);
          const destination = agentLabel(agents, selection.agent);
          this.hopped = true;

          if (!readyToContinue) {
            if (!unavailable)
              host.notice(
                `The conversation is active on ${destination}. Continuation stopped.`,
              );

            return;
          }

          host.notice(
            `${describeExhaustion(from, request.limit, Date.now())}. Continuing on ${destination} · ${modelName({ models }, selection.agent, selection.id)}: ${capacity}`,
          );
        },
      },
      selection,
      {
        summarize: !workers && !request && !host.snapshot().sourceReserved,
        workers,
        prepared: prepared ?? request?.prepared,
        phase: request?.phaseResume?.phase,
        continueTask: request?.phaseResume
          ? true
          : request?.review
            ? false
            : request?.background || undefined,
        ready: request
          ? () => stillRequested?.() === true && !this.deferBackground(request)
          : undefined,
        stillRequested,
        reviewCurrent: request?.review?.current,
      },
    ).finally(() => {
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

  private commandsBlock(request: PendingSwitch): boolean {
    const host = this.host;
    const { agents, commandsPending } = host.snapshot();

    if (!commandsPending || host.compactionOnly()) return false;

    const from = agentLabel(agents, request.sourceAgent);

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

    return !host.cancelled() && host.conversation().agent !== agent;
  }

  /** refreshes the other runtimes' usage, then hands off to the best qualifying one or posts why none can continue. */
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
      Promise.all(
        others.map((id) =>
          host.usage().refresh(id, cwd, {
            force: true,
            after: host.snapshot().accounts[id]?.exhausted?.[0]?.at,
          }),
        ),
      ),
      stopped,
    ]);

    if (
      host.cancelled() ||
      host.snapshot().error ||
      this.pending !== request ||
      request.review?.current() === false ||
      host.session() !== request.source
    )
      return;

    if (this.deferBackground(request)) return;

    const phase = request.phaseResume?.phase;
    const destinations = others.map((id) => this.destination(agent, id, phase));
    const chosen = destinations.find((choice) => 'selection' in choice);
    const from = agentLabel(this.host.snapshot().agents, agent);

    if (!chosen || !('selection' in chosen)) {
      const reasons = destinations.flatMap((choice) =>
        'reason' in choice ? [choice.reason] : [],
      );

      host.notice(
        `${describeExhaustion(from, request.limit, Date.now())} and no other runtime can continue: ${reasons.join(', ') || 'no other runtime is installed'}. The conversation stays on ${from}.`,
      );

      return;
    }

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

  /** the selected model must have included usage or credit capacity each time it could take over. */
  private destinationCapacity(
    to: string,
    target: string | undefined,
  ): { capacity: string } | { reason: string } {
    const { accounts, agents } = this.host.snapshot();
    const now = Date.now();
    const name = agentLabel(agents, to);
    const account = accounts[to];
    const limits = limitsFor(account, target);
    const mark = activeRefusals(account, target, now)[0];
    const allowed = includedPermission(account, now);
    const room = !mark && (allowed ?? headroom(limits, 100, now));
    const credits = creditCapacity(account, now);

    if (!room && (mark || credits !== 'available')) {
      if (allowed === false && !mark)
        return {
          reason: `${name} allows no included usage and has no verified usable credits`,
        };

      if (!limits.length && account?.funding?.kind === 'unavailable')
        return { reason: `${name} reports no usage limits` };

      const unseen =
        mark && limits.some((limit) => evidenceAt(limit) <= mark.at);

      if (!currentLimits(limits, now) || unseen)
        return {
          reason: mark
            ? `${name} has no reading since it ran out`
            : `${name} has no current reading`,
        };

      if (account?.funding && credits === 'unknown')
        return { reason: `${name}'s credits can't be verified` };

      return {
        reason: `${describeReading(name, account, now, limits)} has no room${mark ? ' since it ran out' : ''}`,
      };
    }

    return {
      capacity:
        allowed === true
          ? `${name} allows included usage`
          : `${describeReading(name, account, now, limits)} has ${room ? 'room' : 'usable credits'}`,
    };
  }

  /** a phase move tries its tier's models first, then the source model's match at the phase effort, after checking the destination account, credits included. */
  private destination(
    from: string,
    to: string,
    phase?: WorkPhase,
  ): Destination {
    const snapshot = this.host.snapshot();
    const { agents, models, latest } = snapshot;
    const name = agentLabel(agents, to);

    const preferred = phaseModels(snapshot, to, phase).find(
      (id) => 'capacity' in this.destinationCapacity(to, id),
    );

    if (preferred)
      return { selection: phaseSelection(snapshot, to, preferred, phase) };

    const model = this.host.conversation().sessions[from]?.model;
    const family = model && comparable(from, model, to);

    const resolved = family
      ? resolve(to, family, { models, latest })
      : undefined;

    const target = resolved && 'model' in resolved ? resolved.model : undefined;
    const capacity = this.destinationCapacity(to, target);

    if ('reason' in capacity) return capacity;

    if (!models.some(({ agent }) => agent === to))
      return { reason: `${name} lists no models` };

    if (!resolved)
      return {
        reason: `${name} has no model comparable to ${model ? modelName({ models }, from, model) : 'the current one'}`,
      };

    if ('refused' in resolved) return { reason: resolved.refused };

    return { selection: phaseSelection(snapshot, to, resolved.model, phase) };
  }
}
