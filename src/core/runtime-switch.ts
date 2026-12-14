import type {
  AgentSession,
  ExhaustedLimit,
  TurnResult,
} from '../agents/types.js';
import { errorMessage, Refusal } from '../errors.js';
import type { Memory } from '../memory/memory.js';
import type { SessionCoordination } from './coordination/coordination.js';
import { taskActivity } from './coordination/coordination-state.js';
import {
  handoff,
  type WorkerContinuation,
  type PreparedSummary,
} from './handoff.js';
import { ChoiceRecord } from './runtime/choice-record.js';
import {
  modelEffort,
  modelName,
  type ModelSelection,
} from './runtime/models.js';
import { comparable, resolve } from './runtime/routing.js';
import { evidenceAt } from './runtime/shared-usage.js';
import { agentLabel, waitWhile, type Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';
import {
  activeRefusals,
  creditCapacity,
  current,
  currentLimits,
  describeExhaustion,
  describeReading,
  headroom,
  limitsFor,
  type AccountUsage,
} from './runtime/usage.js';

export interface SwitchHost {
  conversation(): ConversationRecord;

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

  retainReviewers(): void;

  send(
    prompt: string,
    kind: 'turn' | 'handoff',
    images?: readonly string[],
  ): Promise<TurnResult>;

  connect(
    selection: ModelSelection,
    ready?: () => boolean,
    pendingMemory?: () => void,
  ): Promise<AgentSession | undefined>;

  disconnect(): Promise<void>;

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
  conversation: ConversationRecord;
  prepared?: PreparedSummary;
  source: AgentSession | undefined;
  background: boolean;
  recovering: boolean;
  moving: boolean;
  waiting: boolean;
  revision: number;
  finished: PromiseWithResolvers<void>;
  /** the limit the source ran into, when its adapter named one. */
  limit?: ExhaustedLimit;
}

type Destination =
  { selection: ModelSelection; notice: string } | { reason: string };

/** moves the conversation between runtimes: a `/model` handoff, or a continuation after the runtime runs out of usage. */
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
  ): Promise<void> {
    const live = this.host.session();
    let retained = false;

    try {
      await change(async (session) => {
        const selected = await this.applyModel(session, selection);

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
    this.manualRecovery?.record?.canceled('stopped before it applied');
    this.manualRecovery = undefined;
    this.stopping?.resolve();
    this.clearPending();
  }

  backgroundExhausted(source: AgentSession, limit?: ExhaustedLimit): void {
    if (this.host.session() !== source || this.host.cancelled()) return;

    if (!this.backgroundPending) this.request(true, limit);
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

    return snapshot.nativeRunning || taskActivity(snapshot).running;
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
    return (
      !this.pending?.background || this.pending.source?.info.agent !== agent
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

    if (this.pending !== request || this.host.cancelled()) return false;

    if (this.host.snapshot().phase === 'idle' && this.deferBackground(request))
      return false;

    return this.run(request);
  }

  private request(background: boolean, limit?: ExhaustedLimit): PendingSwitch {
    this.clearPending();

    const request = {
      conversation: this.host.conversation(),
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

    this.host
      .usage()
      .exhausted(request.conversation.agent, request.conversation.cwd, limit);

    return request;
  }

  private clearPending(): void {
    const request = this.pending;
    this.pending = undefined;
    request?.finished.resolve();
  }

  private async run(request: PendingSwitch): Promise<boolean> {
    try {
      return await this.attempt(request);
    } finally {
      if (request.waiting && this.host.snapshot().phase === 'recovery')
        request.recovering = true;

      if (this.pending === request && !request.recovering && !request.waiting) {
        if (this.host.conversation().agent === request.source?.info.agent)
          this.host.failed(true);

        this.clearPending();
      }
    }
  }

  private async applyModel(session: AgentSession, selection: ModelSelection) {
    const { agent, id } = selection;
    this.selecting = true;

    try {
      await session.checkModel?.(id);

      await session.selectModel(
        id,
        modelEffort(selection, this.host.snapshot().models),
        selection.contextWindow,
      );
    } finally {
      this.selecting = false;
    }

    return {
      ...this.host.conversation().sessions[agent]!,
      model: session.info.model,
      requestedModel: id,
      effort: session.info.effort,
      ...(session.info.contextWindow && {
        contextWindow: session.info.contextWindow,
      }),
    };
  }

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
          this.handoff(selection, undefined, undefined, continuation),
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

  /** an automatic switch passes the notice it posts once activated, and never asks the exhausted source to summarize. */
  handoff(
    selection: ModelSelection,
    notice?: string,
    continueTask?: true,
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

    if (notice === undefined) {
      this.clearPending();
      this.host.retainReviewers();
    }

    const host = this.host;
    this.continuation = undefined;
    const request = this.pending;

    return handoff(
      {
        ...host,
        connect: (choice, ready, captureSummary) =>
          host.connect(choice, ready, () => {
            const prepared = captureSummary();

            if (request) {
              request.prepared = prepared;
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
        send: async (prompt, kind, images) => {
          const continuing = kind === 'turn';

          if (continuing && host.snapshot().sourceReserved) {
            await waitWhile(
              host.subscribe,
              () =>
                !!host.snapshot().sourceReserved &&
                !host.closed() &&
                !host.cancelled(),
            );

            if (host.closed() || host.cancelled())
              return { status: 'interrupted', text: '' };
          }

          // the switch ends once the destination resumes the task; a cancelled one may already be closing
          if (continuing && !host.cancelled()) {
            this.continuing =
              workers?.continuation === 'review' ? 'review' : 'task';

            host.publish({ phase: 'running' });
          }

          const result = await host
            .send(prompt, kind, images)
            .finally(() => (this.continuing = undefined));

          // a `/model` summary can exhaust its source too, and returning there needs later evidence
          if (result.status === 'failed' && result.exhausted) {
            const { agent, cwd } = host.conversation();
            host.usage().exhausted(agent, cwd, result.limit);
          }

          if (continuing) this.continuation = result;

          return result;
        },
        select: (session, choice) => this.applyModel(session, choice),
        // a failed summary must not hold prompts sent during the handoff from the destination
        activated: () => {
          if (workers) this.selectedReviewChoice(selection);

          record?.applied();
          host.failed(host.cancelled());

          // the destination never asked the source's questions; a failed switch keeps them
          host.publish({
            requests: host
              .snapshot()
              .requests.filter((request) => !request.replyAsPrompt),
          });

          if (notice === undefined) return;

          this.hopped = true;
          host.notice(notice);
        },
      },
      selection,
      {
        summarize:
          !workers && notice === undefined && !host.snapshot().sourceReserved,
        workers,
        prepared: prepared ?? request?.prepared,
        continueTask,
        ready: continueTask
          ? () => !!this.pending && !this.deferBackground(this.pending)
          : undefined,
      },
    );
  }

  /** after an ordinary turn, or the compaction before it, fails exhausted; true when the conversation continues on another runtime. */
  continueAfterExhaustion(limit?: ExhaustedLimit): Promise<boolean> {
    return this.run(
      this.backgroundPending ? this.pending! : this.request(false, limit),
    );
  }

  /** runs a switch the memory decision held once `recovering` succeeds and leaves the conversation idle. */
  async recovered(recovering: Promise<void>): Promise<void> {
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

    if (request.background) this.host.changed();
    else await this.run(request);
  }

  private async attempt(request: PendingSwitch): Promise<boolean> {
    const host = this.host;
    const { phase, error, commandsPending } = host.snapshot();
    const { agent } = host.conversation();
    const from = agentLabel(this.host.snapshot().agents, agent);

    if (host.closed() || error) return false;

    if (this.hopped) {
      this.alsoExhausted(from);

      return false;
    }

    if (phase === 'recovery') request.recovering = true;

    if (phase !== 'idle') return false;

    if (commandsPending && !(request.background && host.compactionOnly())) {
      host.notice(
        `${describeExhaustion(from, request.limit, Date.now())}. Witch won't switch while commands are pending.`,
      );

      return false;
    }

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

          if (!request.waiting && host.conversation().agent === agent)
            host.failed(true);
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
      this.pending !== request ||
      host.session() !== request.source
    )
      return;

    if (this.deferBackground(request)) return;

    const destinations = others.map((id) =>
      this.destination(agent, id, request.limit),
    );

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
      chosen.selection,
      chosen.notice,
      request.background ? true : undefined,
    );

    if (this.continuation?.status === 'failed' && this.continuation.exhausted) {
      this.alsoExhausted(
        agentLabel(this.host.snapshot().agents, chosen.selection.agent),
      );
    }
  }

  private alsoExhausted(label: string): void {
    this.host.notice(
      `${label} is also out of usage. The conversation stays on ${label}.`,
    );
  }

  /** `to` qualifies on room, which a current denial of included usage removes, or on usable credits, unless a refusal still blocks it, with a model comparable to the one `from` ran. */
  private destination(
    from: string,
    to: string,
    limit: ExhaustedLimit | undefined,
  ): Destination {
    const { accounts, models, latest } = this.host.snapshot();
    const now = Date.now();
    const name = agentLabel(this.host.snapshot().agents, to);
    const account = accounts[to];
    const model = this.host.conversation().sessions[from]?.model;
    const family = model && comparable(from, model, to);

    const resolved = family
      ? resolve(to, family, { models, latest })
      : undefined;

    const target = resolved && 'model' in resolved ? resolved.model : undefined;
    const limits = limitsFor(account, target);
    const refusal = activeRefusals(account, target, now)[0];
    const out = refusal !== undefined;
    const permission = account?.ordinaryUsage;
    // a current denial of included usage outweighs windows a sparse reading left in place
    const denied = permission?.allowed === false && current(permission, now);
    const room = !out && !denied && headroom(limits, 100, now);
    const credits = creditCapacity(account, now);

    if (!room && (out || credits !== 'available')) {
      if (!limits.length && account?.funding?.kind === 'unavailable')
        return { reason: `${name} reports no usage limits` };

      const unseen =
        refusal && limits.some((limit) => evidenceAt(limit) <= refusal.at);

      if (!currentLimits(limits, now) || unseen)
        return {
          reason: out
            ? `${name} has no reading since it ran out`
            : `${name} has no current reading`,
        };

      if (account?.funding && credits === 'unknown')
        return { reason: `${name}'s credits can't be verified` };

      return {
        reason: `${describeReading(name, account, now, limits)} has no room${out ? ' since it ran out' : ''}`,
      };
    }

    if (!models.some(({ agent }) => agent === to))
      return { reason: `${name} lists no models` };

    if (!resolved)
      return {
        reason: `${name} has no model comparable to ${model ? modelName({ models }, from, model) : 'the current one'}`,
      };

    if ('refused' in resolved) return { reason: resolved.refused };

    return {
      selection: { agent: to, id: resolved.model },
      notice: `${describeExhaustion(agentLabel(this.host.snapshot().agents, from), limit, now)}. Continuing on ${name} · ${modelName({ models }, to, resolved.model)}: ${describeReading(name, account, now, limits)} has ${room ? 'room' : 'usable credits'}`,
    };
  }
}
