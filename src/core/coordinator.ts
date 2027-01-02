import { tmpdir } from 'node:os';
import {
  memoryArchiveNotices,
  MemoryPublicationError,
  settleMemory,
} from './memory-settlement.js';
import { RuntimeSwitch } from './runtime-switch.js';
import { recoverHandoff } from './handoff.js';
import { SessionLink, type LinkJobs } from './session-link.js';
import { TurnRunner } from './turn-runner.js';
import { PromptDelivery, type TypedReviewResult } from './prompt-delivery.js';
import { FeedbackController } from './review/feedback-controller.js';
import { PullRequestRepair } from './repository/pr-repair.js';
import { Compaction } from './compaction.js';
import { Attachments, unnumbered } from './attachments.js';
import {
  holdsForNativeRun,
  initialSnapshot,
  updatedSnapshot,
  type Snapshot,
} from './snapshot.js';
import type { AgentRegistration } from '../agents/registry.js';
import { errorMessage, Refusal } from '../errors.js';
import { joinStops, NativeStop, stopDeadline } from '../agents/shutdown.js';
import type { AgentStopOptions, UserResponse } from '../agents/types.js';
import { noticeText, type Memory, type MemoryScope } from '../memory/memory.js';
import { indexNote } from '../memory/names.js';
import type { Workspace } from '../memory/workspace.js';
import type { ConversationStore, StateStore } from '../persistence/store.js';
import { ConversationOutput } from './conversation-output.js';
import {
  launchConversation,
  recoverClosed,
  type Launch,
} from './startup-recovery.js';
import { editInVSCode } from './editor.js';
import { editNote, memoryView } from './memory-actions.js';
import { NoTurnRuns } from './no-turn-runs.js';
import { listFiles } from './files.js';
import { questionReply } from './prompts.js';
import type { WorkTreeChanges } from './repository/work-tree-changes.js';
import type { SessionCoordination } from './coordination/coordination.js';
import {
  sessionWorking,
  liveBackground,
  witchWorking,
} from './coordination/coordination-state.js';
import { MergeContinuation } from './repository/merge-continuation.js';
import { installNotices } from './repository/install-refresh.js';
import { runMergeCleanup, type MergeCleanup } from './repository/merged.js';
import { PentacleActivity } from './pentacle-activity.js';
import { CleanupStops, type CleanupWork } from './cleanup-stops.js';
import { startActivity, type Activity } from './activity.js';
import type { ReviewDirectories, ReviewRequest } from './review/review-host.js';
import type { TypedOptions } from './review/review-admission.js';
import { FileReviews } from './review/file-reviews.js';
import { Reviewers } from './review/reviewers.js';
import { FamiliarLaunches } from './familiar-launches.js';
import { routeChoice, type RouteWake } from './runtime/choice-record.js';
import { ModelCatalog, type ModelSelection } from './runtime/models.js';
import { AccountUsage } from './runtime/usage.js';
import type { Conflict } from './repository/repository.js';
import type { PullRequest } from './repository/pull-requests.js';
import { watchEventNotices } from './coordination/conversation-events.js';
import { ConversationPauses } from './coordination/conversation-pauses.js';
import {
  createConversation,
  type Conversation,
  type ConversationRecord,
  type Phase,
} from './state.js';

const localActivity = Symbol('local activity');

export class Coordinator {
  readonly pentacle = new PentacleActivity();
  snapshot: Snapshot;
  conflict?: Conflict;
  private record?: ConversationRecord;
  private files?: ConversationStore;
  private workspace?: Workspace;
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };
  private task?: Promise<unknown>;
  private operationStop = new AbortController();
  private readonly stopped = () => this.operationStop.signal.aborted;
  private turnFailed = false;
  private readonly halted = () => !!this.snapshot.error || this.turnFailed;
  private operations = 0;
  private stops = 0;
  private readonly pendingStops = new Set<Promise<void>>();
  private nativeStarts = 0;
  private readonly runs = new NoTurnRuns((workspace, error) => {
    if (!this.closed && this.workspace === workspace)
      this.notice(errorMessage(error), { save: false, warning: true });
  });
  private independentSettlementDue = false;
  private stoppedStart?: number;
  /** a no-turn run's save, set before it takes the phase and cleared once it settles, so a waiting memory request can tell its admission from other work. */
  private runSave?: { operation: number; halts: number };
  /** the native run whose notes reached accepted memory, which can release an editor wait. */
  private savedStart = 0;
  private reservationStart: number | false = false;
  private closed = false;
  private changingModel?: Promise<void>;
  private modelRefresh?: { cancelled: boolean };
  private readonly catalog: ModelCatalog;
  private readonly link: SessionLink;
  private readonly turns: TurnRunner;
  private readonly delivery: PromptDelivery;
  private readonly attachments: Attachments;
  readonly accountUsage: AccountUsage;
  private readonly output = new ConversationOutput({
    snapshot: () => this.snapshot,
    record: () => this.record,
    publish: (update) => this.publish(update),
    persist: (update) => this.persist(this.files!.append(update)),
    exhausted: (...args) => this.accountUsage.exhausted(...args),
    backgroundChanged: () => {
      if (this.runtimes.backgroundPending) this.delivery.drainAfter();

      this.merges.observe();
    },
  });
  readonly notice = this.output.notice;
  private readonly noticeWhileOpen = (text: string) => {
    if (!this.closed && this.record) this.notice(text);
  };
  readonly reviewers = new Reviewers(this.output.sessionEvent, (group) =>
    this.jobs?.track(group),
  );
  private readonly familiarLaunches?: FamiliarLaunches;
  private readonly pauses = new ConversationPauses({
    conversation: () => this.record?.id,
    coordination: () => this.coordination,
    closed: () => this.closed,
    sourceBusy: () =>
      this.snapshot.nativeRunning || this.snapshot.sourceReserved,
    task: () => this.task,
    draining: () => this.delivery.drained,
    holdDelivery: () => this.holdPromptDelivery(),
    stop: () => this.delivery.pauseStop((options) => this.stopCurrent(options)),
    changed: () => this.delivery.drainAfter(),
    notice: (text) => this.notice(text, { save: false }),
  });
  private readonly pullRequestHost = {
    record: () => this.record,
    save: () => this.save(),
    coordination: () => this.coordination,
    ready: () => this.delivery.automaticTurnReady(),
    queued: () => !!this.snapshot.queue.length,
    notice: this.noticeWhileOpen,
    changed: () => this.delivery.drainAfter(),
    retain: (id: string, context: readonly string[]) =>
      this.turns.retain(id, context),
    interrupt: () => this.stopCurrent(),
    dropReview: (why: string) => this.delivery.dropReviewRequest(why),
  };
  readonly feedback = new FeedbackController({
    ...this.pullRequestHost,
    ready: () =>
      this.pullRequestHost.ready() &&
      !this.delivery.answerReady() &&
      !this.repair.turnReady(),
    run: (batch) => this.turns.handleFeedback(batch),
  });
  readonly repair = new PullRequestRepair({
    ...this.pullRequestHost,
    run: (...args) => this.turns.repairPullRequest(...args),
  });
  readonly merges = new MergeContinuation({
    ...this.pullRequestHost,
    canRelease: () =>
      !liveBackground(this.snapshot) && !this.snapshot.unlistedCommands.length,
    run: (merge) => this.turns.continueAfterMerge(merge),
  });
  private readonly sessionHost = {
    conversation: () => this.current(),
    workspace: () => this.workspace!,
    snapshot: () => this.snapshot,
    cancelled: this.stopped,
    closed: () => this.closed,
    save: () => this.save(),
    publish: (update: Partial<Snapshot>, independentEnd?: boolean) =>
      this.publish(update, independentEnd),
    notice: this.notice,
    persist: (operation: Promise<void>) => this.persist(operation),
  };
  private readonly runtimes: RuntimeSwitch = new RuntimeSwitch({
    ...this.sessionHost,
    memory: () => this.memory,
    coordination: () => this.coordination,
    usage: () => this.accountUsage,
    session: () => this.link.session,
    reviewPending: () => !!this.fileReviews.requested,
    retainReviewers: () => this.reviewers.retain(this.current().id),
    subscribe: this.subscribe,
    send: (prompt, kind, options) =>
      this.turns.perform(prompt, kind, {
        ...options,
        continuation: this.runtimes.continuing,
      }),
    connect: (choice, ready = () => true, afterDisconnect) =>
      this.link.connect(
        choice?.agent,
        undefined,
        choice,
        ready,
        afterDisconnect,
      ),
    disconnect: (quiesced) =>
      this.link.disconnect({ keepQuestions: true, quiesced }),
    settleMemory: () =>
      this.link.settlement.exclusive(() => this.settleNotes(false)),
    operate: (operation) => this.operate('switching', operation),
    failed: (failed) => this.fail(failed),
    halted: this.halted,
    changeModel: (selection, apply) => this.link.changeModel(selection, apply),
    prepareBackground: () => this.operate('switching', async () => {}),
    changed: () => this.delivery.drainAfter(),
    compactionOnly: (): boolean =>
      this.compaction.pending && this.delivery.compactionOnly,
  });
  private readonly compaction = new Compaction({
    state: () => ({
      agent: this.record?.agent,
      conversation: this.record?.id,
      phase: this.snapshot.phase,
      closed: this.closed,
      halted: this.halted(),
      replied: this.replied,
      awaitingInput: this.record?.handoff?.awaitingInput,
      parent: this.task,
      reserved: this.snapshot.sourceReserved,
      draining: this.delivery.drained,
      session: this.link.session,
    }),
    idle: async (canDispatch) => {
      let result: Awaited<ReturnType<TurnRunner['compact']>> | undefined;

      await this.operate('compacting', async () => {
        result = await this.turns.compact(undefined, { canDispatch });
      });

      return result?.status === 'completed';
    },
    changed: () => {
      this.publish({});
      this.delivery.drainAfter();
    },
    failed: () => this.fail(true),
    notice: this.notice,
    report: (error) => this.report(error),
    subscribe: this.subscribe,
    exhaustion: () => this.runtimes.backgroundSettled,
  });
  private opening?: PromiseWithResolvers<void>;
  private recovery?: ReturnType<typeof recoverClosed>;
  private readonly cleanupStops = new CleanupStops();
  readonly installNotice = installNotices(this.notice);
  private readonly fileReviews = new FileReviews(
    (error) => this.report(error),
    (deadline) => this.reviewers.retain(this.current().id, deadline),
  );
  constructor(
    private readonly store: StateStore,
    readonly memory: Memory,
    private readonly agents: readonly AgentRegistration[],
    private readonly jobs?: LinkJobs,
    private readonly editFile = editInVSCode,
    readonly coordination?: SessionCoordination,
    changes?: WorkTreeChanges,
    /** where `/review` and image conversion stage files, and where `/review` keeps records; startup places both outside agent scratch. */
    private readonly directories: ReviewDirectories = { staging: tmpdir() },
    workspaceFamiliarExecutable?: string,
  ) {
    this.attachments = new Attachments(directories.staging);
    const snapshot = () => this.snapshot;

    if (coordination && workspaceFamiliarExecutable) {
      const launches = new FamiliarLaunches(
        workspaceFamiliarExecutable,
        (event) => {
          if (this.files?.closed === false) this.output.sessionEvent(event);
        },
        (...args) => this.link.trackWorker(...args),
        (error) => this.notice(errorMessage(error), { warning: true }),
      );

      this.familiarLaunches = launches;

      coordination.familiarLaunch.launch = (
        conversation,
        message,
        authority,
      ) => {
        const record = this.current();

        if (record !== conversation || this.closed)
          throw new Error(
            'The familiar launch conversation is no longer open.',
          );

        return launches.request(record.cwd, message, authority, (...report) =>
          this.delivery.familiarReport(record, ...report),
        );
      };
    }

    this.catalog = new ModelCatalog(agents, (error) =>
      this.notice(errorMessage(error), { save: false }),
    );

    this.accountUsage = new AccountUsage(agents, (accounts) =>
      this.publish({ accounts }),
    );

    this.link = new SessionLink(
      {
        ...this.sessionHost,
        reviewHold: () => this.delivery.reviewTurns.hold(),
        record: () => this.record,
        files: () => this.files!,
        exhausted: (session, limit) => {
          if (this.delivery.exhaustionHeld || this.pauses.held || this.closed)
            return;

          this.runtimes.backgroundExhausted(session, limit);
          this.delivery.drainAfter();
        },
        runEnded: (run) => this.runEnded(run),
        stopAsked: () => this.stoppedStart === this.nativeStarts,
        turnOpen: () => this.turns.turnOpen,
        unlistedRunStarted: () => this.runs.clear(),
        settleNotes: (beside, deterministic) =>
          this.settleNotes(beside, deterministic),
        subscribe: this.subscribe,
        output: this.output,
        retain: (id, context) => this.turns.retain(id, context),
        holdDelivery: () => this.holdPromptDelivery(),
        addAnswerUsage: (...usage) => this.store.addAnswerUsage(...usage),
        warningStateRoot: directories.staging,
        familiarReport: (...report) => this.delivery.familiarReport(...report),
      },
      this.catalog,
      this.accountUsage,
      (id) => this.reviewers.owns(id) || !!this.familiarLaunches?.owns(id),
      coordination,
      jobs,
      changes,
    );

    const turnHost = {
      ...this.sessionHost,
      halted: this.halted,
      report: (error: unknown) => this.report(error),
      operate: (operation: () => Promise<void>) =>
        this.operate('running', operation),
      failed: (failed: boolean) => this.fail(failed),
    };

    this.turns = new TurnRunner(
      {
        ...turnHost,
        files: () => this.files!,
        balance: this.runtimes.balance,
        conflict: () => this.conflict,
        phasePending: () => this.delivery.foreground.phasePending,
        deliveryHeld: (joiningCompaction) =>
          this.delivery.holdsDelivery(joiningCompaction) ||
          this.runtimes.backgroundPending,
        display: this.output.display,
        beginActivity: (kind, scope) => this.beginActivity(kind, scope),
        steerQueued: () => this.delivery.steerQueued(),
        prepareImages: (prompt) =>
          this.attachments.prepare(
            this.attachments.resolve(prompt),
            this.files!,
          ),
        acceptMemory: (agent) =>
          !this.stopped() && this.runtimes.acceptMemory(agent),
      },
      memory,
      this.link,
      this.compaction,
      this.accountUsage,
      this.feedback,
      coordination,
    );

    this.delivery = new PromptDelivery(
      {
        ...turnHost,
        record: () => this.record,
        current: () => this.current(),
        files: () => this.files,
        task: () => this.task,
        opening: () => !!this.opening,
        stopAsked: () => this.stoppedStart === this.nativeStarts,
        replied: () => this.replied,
        userRow: this.output.userRow,
        reviews: this.fileReviews,
        review: (argument, request) => this.review(argument, request),
      },
      this.attachments,
      this.link,
      this.turns,
      this.runtimes,
      this.compaction,
      this.pauses,
      this.feedback,
      this.repair,
      this.merges,
      coordination,
    );

    this.snapshot = initialSnapshot(this.catalog.availability);
    this.coordination?.attach(() => this.link.session, this.save);
    this.publish({});

    watchEventNotices(coordination, snapshot, (notice) => {
      if (!this.closed) this.output.display(notice);
    });

    coordination?.subscribe(() => {
      this.pauses.apply();
      this.feedback.checkBinding();
      this.repair.checkBinding();
      this.merges.observe();

      if (!this.snapshot.queue.length) this.delivery.drainAfter();
    });
  }

  async initialize(directory: string, options: Launch = {}): Promise<void> {
    const recovery = {
      store: this.store,
      memory: this.memory,
      remaining: [],
      showArchives: this.showMemoryArchives,
      notice: this.notice,
    };

    this.task = launchConversation(recovery, this.agents, directory, options, {
      open: async (target) => {
        const scope = await this.openConversation(target);

        return { scope, workspace: this.workspace!, record: this.current() };
      },
      link: this.link,
      settle: (report) => this.settle(report),
    });

    try {
      await this.task;
    } catch (error) {
      throw this.link.shutdownError ?? this.enterError(error);
    } finally {
      this.task = undefined;

      this.recovery = recoverClosed(recovery, {
        closed: () => this.closed,
        opened: () => !!this.record,
        opening: () => this.opening?.promise,
      });

      this.delivery.drainAfter();
    }
  }

  /** claims the target first, so a failed claim leaves the current conversation untouched. a created target's id is new, so it has no memory branch to repair. */
  private async openConversation(
    target: { id: string } | { create: Conversation },
  ): Promise<MemoryScope> {
    if (this.fileReviews.carrying)
      throw new Refusal(
        'Wait for the file reviewers before changing conversations',
      );

    this.opening = Promise.withResolvers<void>();

    try {
      await this.refuseQueued();

      // recovery starts no claim while `opening` is set, so the claim below can only meet another instance's
      if ('id' in target) await this.recovery?.released(target.id);

      const files =
        'id' in target
          ? await this.store.claim(target.id)
          : await this.store.create(target.create);

      const workspace = this.memory.workspace(files.directory, files.record.id);
      let items;
      let failure: unknown;

      try {
        await recoverHandoff(files);
        await this.repair.captureOpening(files.record);
        items = await files.items();

        if ('id' in target)
          await workspace.repairWorktree({
            activity: files.record.activity?.id,
            notesRun: files.record.notesRun?.id,
          });

        await this.familiarLaunches?.close(stopDeadline());
        this.delivery.dropReviewRequest('the conversation changed');

        await this.link.disconnectAndPublish().catch((error: unknown) => {
          if (this.link.shutdownError) throw error;

          failure = error;
        });
      } catch (error) {
        await files.close().catch(() => {});

        throw error;
      }

      const source = this.workspace;
      this.independentSettlementDue = false;

      if (this.record)
        await this.coordination
          ?.releaseConversation(this.record.id)
          .catch((error: unknown) => (failure ??= error));

      await this.files?.close().catch((error: unknown) => (failure ??= error));

      if (!this.record) items.push(...this.snapshot.items);

      this.turns.reports.select(this.record?.id, files.record.id);
      this.files = files;
      this.record = files.record;
      this.feedback.activate();
      this.repair.resume();
      this.merges.resume();
      workspace.operation = this.operationStop.signal;
      this.workspace = workspace;
      const queue = (this.record.queue ?? []).map(unnumbered);
      this.delivery.restore(queue);

      this.publish({
        conversation: this.record,
        waitingForUsage: undefined,
        queue,
        draft: this.record.draft && unnumbered(this.record.draft),
        takenBack: this.record.takenBack && unnumbered(this.record.takenBack),
        items,
        models: [],
        native: undefined,
        usage: {},
        openedAt: Date.now(),
        completedTurn: undefined,
        completedRun: undefined,
      });

      if (source) await this.showMemoryArchives(source, this.store);

      if (failure !== undefined) this.report(failure);

      const scope = await this.memory.scopePaths(this.record.cwd);
      await this.coordination?.activate(this.record, scope.project);

      return scope;
    } finally {
      this.opening.resolve();
      this.opening = undefined;
      this.link.postCleanups();
    }
  }

  send = (prompt: string, options?: { composer?: boolean }) =>
    this.delivery.send(prompt, options);

  get composer() {
    return this.delivery.composer;
  }

  unqueue = (id: string, draft: string): string[] =>
    this.composer.unqueue(id, draft);

  draft = (id: string, text: string): void => this.composer.draft(id, text);

  reserveSource(): () => void {
    const { sourceReserved, phase, nativeRunning } = this.snapshot;

    if (sourceReserved || this.task || this.closed || phase !== 'idle')
      throw new Refusal('The source is busy');

    this.reservationStart = !nativeRunning && this.nativeStarts;
    this.publish({ sourceReserved: true });
    let released = false;

    return () => {
      if (released) return;

      released = true;
      this.publish({ sourceReserved: undefined });
      this.pauses.confirm();
      this.delivery.replayDeferred();
      this.delivery.drainAfter();
    };
  }

  takeBack = (text: string): void => this.composer.takeBack(text);

  giveBack = (id: string, draft: string): boolean =>
    this.composer.giveBack(id, draft);

  holdPromptDelivery = (compacting?: () => boolean): (() => void) =>
    this.delivery.holdPromptDelivery(compacting);

  paste = (text: string, before: string): string | undefined =>
    this.attachments.paste(text, before);

  private get replied(): boolean {
    return this.snapshot.phase === 'running' && !!this.link.session?.replied;
  }

  private fail(failed: boolean): void {
    this.turnFailed = failed;

    if (failed) this.delivery.haltRaised();
  }

  get reviewFollowUpActive(): boolean {
    return this.delivery.reviewFollowUpActive;
  }

  /** without an agent, continues on this conversation's agent and its saved model and effort from before any automatic phase change. */
  async newConversation(agent?: string): Promise<void> {
    await this.operate('starting', async () => {
      const source = this.current();
      const chosen = agent ?? source.agent;
      this.catalog.installed(chosen);

      const scope = await this.openConversation({
        create: createConversation(source.cwd, chosen, source),
      });

      await this.link.open(scope);
    });
  }

  async clear(): Promise<void> {
    await this.operate('starting', async () => {
      await this.refuseQueued();
      const conversation = this.current();
      await this.fileReviews.close(new NativeStop({}));
      await this.familiarLaunches?.close(stopDeadline());
      const scope = await this.memory.scopePaths(conversation.cwd);
      this.reviewers.forget();

      await this.delivery.clearing(conversation.id, (forget) =>
        this.link.clear(scope, forget),
      );
    });
  }

  private async refuseQueued(): Promise<void> {
    await this.delivery.admitted;

    if (this.snapshot.queue.length)
      throw new Error('Prompts are still queued for this conversation');
  }

  async selectConversation(id: string): Promise<void> {
    if (id === this.record?.id) return;

    await this.operate('starting', async () => {
      await this.link.open(await this.openConversation({ id }));
    });
  }

  projectFiles = async () => listFiles(this.current().cwd);

  conversations = async () => this.store.conversations(this.current().cwd);

  /** returns false when canceled; a running operation keeps its catalog because reinitialization needs idle. */
  async refreshModels(): Promise<boolean> {
    if (
      (this.task || this.snapshot.sourceReserved) &&
      this.snapshot.models.length
    )
      return true;

    if (!(await this.released())) return false;

    const refresh = { cancelled: false };

    try {
      await this.operate('starting', async () => {
        this.modelRefresh = refresh;
        await this.link.refreshModels(refresh);
      });

      return !refresh.cancelled;
    } finally {
      if (this.modelRefresh === refresh) this.modelRefresh = undefined;
    }
  }

  async selectModel(selection: ModelSelection): Promise<void> {
    if (
      this.changingModel ||
      this.snapshot.pendingModel ||
      this.runtimes.reviewSwitchPending
    )
      throw new Refusal('Stop the current operation first');

    if (selection.agent !== this.current().agent)
      this.catalog.installed(selection.agent);

    this.delivery.foreground.cancelPhase();

    return this.runtimes.choose(selection, () => this.route(selection));
  }

  private async route(model: ModelSelection): Promise<void> {
    const { link, runtimes, fileReviews: reviews, delivery } = this;
    const owned = link.ownedFamiliars;
    const busy = this.snapshot.sourceReserved || this.pendingStops.size;
    const cross = model.agent !== this.current().agent;

    const change = () =>
      runtimes.changeModel(model, (apply) => link.changeModel(model, apply));

    const interrupt = () =>
      !this.pendingStops.size &&
      !owned.switchWaiting &&
      link.canInterrupt() &&
      (reviews.busy ||
        delivery.pausedReport ||
        !!this.familiarLaunches?.running ||
        (this.snapshot.phase === 'idle'
          ? !this.task && !this.snapshot.nativeRunning && owned.running
          : this.snapshot.phase === 'running' && this.turns.turnOpen));

    if (cross || !link.takesModel(model) || busy) {
      return routeChoice(
        cross ? interrupt : undefined,
        (work) => this.released(model, work),
        () =>
          !!this.task ||
          (this.snapshot.phase === 'idle' && !link.modelReady(model)),
        (active) => {
          if (model.agent === this.current().agent)
            return this.operate('starting', change);

          return link.switchRuntime(active, (active, stops) =>
            active
              ? runtimes.reviewHandoff(model, {
                  stop: () => this.stopCurrent(reviews.prepareStop({}, true)),
                  reviewing: reviews.active,
                  settling: link.settlement.reached(this.task),
                  release: link.handingOff(this.holdPromptDelivery()),
                  ready: () => this.released(model),
                  resume: () =>
                    !delivery.automaticHeld && !this.snapshot.queue.length,
                })
              : this.operate('switching', () =>
                  runtimes.handoff(model, undefined, undefined, stops),
                ),
          );
        },
        { link, subscribe: this.subscribe, hasTask: () => !!this.task },
      );
    }

    this.changingModel = change();

    try {
      await this.changingModel;
    } catch (error) {
      this.report(error);

      throw error;
    } finally {
      this.changingModel = undefined;
    }
  }

  /** a native save can hold the phase until an idle choice can interrupt a familiar. */
  private released(pending?: ModelSelection, work?: RouteWake) {
    const { operations: ops, stops, pendingStops } = this;
    const idleWait = pendingStops.size > 0 || !this.task || !!this.runSave;

    const idle = () =>
      idleWait && this.snapshot.phase === 'idle' && !!work?.wake();

    return this.runtimes.released(
      pending,
      this.task,
      pendingStops,
      this.delivery.drained,
      () => !pending || this.link.modelReady(pending) || idle(),
      () => this.operations === ops && this.stops === stops && !this.halted(),
      work,
    );
  }

  interrupt(options: AgentStopOptions = {}): Promise<void> {
    const stop = { ...options, deadline: stopDeadline(options.deadline) };
    const pending = [this.delivery.interrupted(stop)];

    if (this.closed || this.runtimes.cancelReviewChoice()) {
      // an operation's settlement stops waiting for a run no stop ends, and what was queued waits for the user's next prompt
      if (this.link.settlement.release() && this.task) this.fail(true);

      const review = this.closed ? stop : this.fileReviews.prepareStop(stop);
      pending.push(this.stopCurrent(review));
    }

    return joinStops(pending);
  }

  /** register the wait before stopping publishes state, so a new choice waits for the native reply too. */
  private stopCurrent(options: AgentStopOptions = {}): Promise<void> {
    this.stops++;
    this.stoppedStart = this.nativeStarts;
    const stopped = Promise.withResolvers<void>();
    this.pendingStops.add(stopped.promise);
    void this.stop(options).then(stopped.resolve, stopped.reject);

    return stopped.promise.finally(() =>
      this.pendingStops.delete(stopped.promise),
    );
  }

  private async stop(options: AgentStopOptions): Promise<void> {
    const stop = { ...options, deadline: stopDeadline(options.deadline) };

    const refresh =
      this.snapshot.phase === 'starting' ? this.modelRefresh : undefined;

    if (refresh) refresh.cancelled = true;

    this.operationStop.abort();
    this.compaction.cancel();
    this.attachments.cancel();
    this.runtimes.stop();

    this.publish({
      requests: this.snapshot.requests.filter(
        (request) => !request.replyAsPrompt,
      ),
    });

    this.link.connecting?.abort(new NativeStop(stop));
    this.catalog.cancel(new NativeStop(stop));
    this.cleanupStops.stop();
    this.link.checkout.cancel();
    const reason = new NativeStop(stop);
    this.delivery.stopTyped(reason);

    const results = await Promise.allSettled([
      this.fileReviews.stop(reason),
      (this.cleanupStops.active || this.fileReviews.active) &&
        this.link.settlement.reached(this.task),
      this.coordination?.endTurn(),
      (async () => {
        if (refresh && !this.closed) return;

        // a session that is still starting has no turn to interrupt, so stopping it closes it
        if (this.snapshot.phase === 'starting' || this.link.connecting)
          await this.link.session?.close(stop);
        else {
          const session = this.link.session;
          await session?.interrupt(stop);

          if (this.changingModel || this.runtimes.selecting)
            await session?.close(stop);
        }
      })(),
    ]);

    for (const result of results)
      if (result.status === 'rejected') throw result.reason;
  }

  async respond(id: string, response: UserResponse): Promise<void> {
    const request = this.snapshot.requests.find((request) => request.id === id);

    if (!request || request.decisions?.includes(response.decision) === false)
      return;

    if (this.familiarLaunches?.respond(id, response.decision))
      return response.decision === 'cancel' ? this.interrupt() : undefined;

    const { kind, questions, replyAsPrompt, replayed } = request;

    if (replyAsPrompt)
      this.publish({
        requests: this.snapshot.requests.filter((request) => request.id !== id),
      });
    else this.link.respond(id, response);

    // forwarded approvals can include questions the user was never shown.
    if (kind !== 'approval' && questions && response.decision === 'accept') {
      const text = questionReply(questions, response);

      if (replyAsPrompt) await this.send(text);
      else this.output.userRow(text);
    }

    if (response.decision === 'cancel' && !replayed) await this.interrupt();
  }

  async memoryView() {
    return memoryView(this.memory, this.workspace!, this.current().cwd);
  }

  async memoryDirectories(): Promise<string[]> {
    const scope = await this.memory.scopePaths(this.current().cwd);

    return this.workspace!.directories(scope);
  }

  async editMemory(path?: string): Promise<void> {
    await this.afterOwnRun({ action: 'edit', note: path }, async () => {
      const scope = await this.memory.scopePaths(this.current().cwd);
      const note = path ?? `${scope.project}/${indexNote}`;

      this.notice(`Memory edit: ${noticeText(note)}`, {
        cwd: this.workspace!.root,
      });

      const { ownsWrites } = await this.beginActivity('memory-edit', scope);
      const { signal } = this.operationStop;
      const { workspace, editFile } = this;

      if (await editNote(workspace!, note, editFile, signal, ownsWrites)) {
        delete this.current().activity;
        await this.save();
      }
    });
  }

  get peerPaused(): boolean {
    return this.pauses.held;
  }

  cleaning<T>(work: CleanupWork<T>, cleaningTitle?: Snapshot['cleaningTitle']) {
    let result: T;

    return this.operate({ phase: 'cleaning', cleaningTitle }, async () => {
      result = await this.cleanupStops.run(this.stopped(), (signal, closing) =>
        work(signal, this.store, closing),
      );
    }).then(() => result);
  }

  cleanUpMerge(pr: PullRequest, install?: string, progress?: MergeCleanup) {
    return this.cleaning((signal, store, closing) =>
      runMergeCleanup(pr, progress ?? {}, {
        store,
        memory: this.memory,
        conversation: this.current(),
        install,
        signal,
        closing,
        notice: this.notice,
        rebuilding: () => this.publish({ cleaningTitle: 'rebuilding' }),
        installNotice: this.installNotice,
      }),
    );
  }

  review(argument: string): Promise<TypedReviewResult>;
  review(argument: string, request: ReviewRequest): Promise<boolean>;
  async review(argument: string, request?: ReviewRequest) {
    const record = this.current();

    const run = (options: Partial<ReviewRequest> & TypedOptions) =>
      this.fileReviews.run(argument, {
        conversation: record,
        requested: request !== undefined,
        coordination: this.coordination,
        reviewers: this.delivery.reviewTurns.reviewers(this.reviewers),
        ...this.directories,
        agents: this.snapshot.agents,
        models: () => this.snapshot.models,
        notice: this.notice,
        display: this.output.display,
        contextCleanup: () => this.turns.reports.contextCleanup(record.id),
        retainedReport: (...report) =>
          this.delivery.familiarReport(record, ...report),
        turn: (...turn) => this.delivery.reviewTurns.correction(...turn),
        operate: (rounds) => this.delivery.reviewTurns.operation(rounds),
        retain: (text) => this.turns.retain(record.id, [text]),
        ...options,
        idle: () => !this.snapshot.error && this.snapshot.phase === 'idle',
      });

    return request ? run(request) : this.delivery.typedReview(argument, run);
  }

  async restoreMemory(path: string, revision: string): Promise<void> {
    await this.afterOwnRun({ action: 'restore', note: path }, async () => {
      this.notice(
        `Memory restore: ${noticeText(path)} at ${revision.slice(0, 8)}`,
        { cwd: this.workspace!.root },
      );

      const { ownsWrites } = await this.beginActivity('memory-edit');
      const { signal } = this.operationStop;
      const accept = () => !signal.aborted && ownsWrites();

      if (await this.workspace!.restore(path, revision, accept)) {
        delete this.current().activity;
        await this.save();
      }
    });
  }

  report(error: unknown): void {
    if (this.snapshot.phase === 'error') return;

    if (error instanceof Refusal && this.record) {
      if (error.reported) return;

      error.reported = true;

      return this.notice(error.message, { save: false });
    }

    this.publish({ error: errorMessage(error) });
  }

  async close(options: { restart?: boolean } = {}): Promise<void> {
    if (this.closed) return;

    const reserved = this.snapshot.sourceReserved;
    this.closed = true;
    this.workspace?.closing.abort();
    this.pauses.close();
    this.feedback.close();
    this.merges.close();
    this.repair.close();
    const stop = { ...options, deadline: stopDeadline() };
    this.cleanupStops.close(stop);
    this.coordination?.attach(undefined);
    const quiescing = this.coordination?.quiesce();
    const interrupting = this.interrupt(stop);
    this.publish({ phase: 'closing' });
    const failures: unknown[] = [];
    const failed = (error: unknown) => void failures.push(error);

    try {
      try {
        const stops = [
          interrupting,
          quiescing,
          this.fileReviews.close(new NativeStop(stop)),
          this.familiarLaunches?.close(stop.deadline),
          this.link.stopOwnedFamiliars(quiescing, stop.deadline),
        ];

        // a failed interrupt can leave the source turn waiting for its session to close.
        const disconnectOnFailure = Promise.all(stops).catch(async () => {
          if (!reserved) await this.link.disconnect({ stop }).catch(() => {});
        });

        await joinStops([...stops, disconnectOnFailure]);
      } catch (error) {
        failed(error);
      }

      await this.task?.catch(() => {});
      await this.delivery.drained;
      await this.link.disconnectAndPublish(stop);
    } catch (error) {
      failed(error);
    }

    await this.accountUsage
      .close(stop)
      .then(() => this.link.disconnectAndPublish(stop))
      .catch(failed);

    await this.coordination?.close(options).catch(failed);
    const unrecovered = await this.recovery?.finished;

    if (unrecovered !== undefined) failed(new Error(unrecovered));

    await this.link.familiarCleanup.join().catch(failed);
    await this.files?.close().catch(failed);

    if (failures.length > 1) {
      // one cause can fail several steps, and a step joins its own failures the same way
      const messages = failures.flatMap((error) =>
        errorMessage(error).split('\n\n'),
      );

      throw new Error([...new Set(messages)].join('\n\n'));
    }

    if (failures.length) throw failures[0];
  }

  async releaseTask(): Promise<void> {
    if (!this.coordination)
      throw new Error('Session coordination is unavailable.');

    await this.coordination.releaseTask();
  }

  async takeTask(reference: string): Promise<void> {
    if (!this.coordination)
      throw new Error('Session coordination is unavailable.');

    await this.coordination.takeTask(reference);
  }

  compact = (): Promise<boolean> => this.compaction.start();

  private requireFreeSource(): void {
    if (this.snapshot.sourceReserved)
      throw new Refusal('Wait for the reserved source to finish');
  }

  private async beginActivity(kind: Activity['kind'], read?: MemoryScope) {
    this.requireFreeSource();
    const record = this.current();

    if (kind !== 'memory-edit' && !this.stopped())
      await this.link.checkout.enter(record.cwd);

    const run = await this.link.beginActivity(
      kind,
      async () => {
        const settle = () => this.settleNotes(false, kind === 'memory-edit');
        await settle();

        return startActivity(
          this.workspace!,
          record,
          kind,
          this.store.root,
          read,
          settle,
        );
      },
      () => this.stopped() || this.halted(),
    );

    if (run.notice) this.notice(run.notice, { save: false });

    await this.save();

    return run;
  }

  private save = (retry?: boolean) => this.files!.save(this.current(), retry);

  private persist = (operation: Promise<void>): void =>
    void operation.catch((error: unknown) => this.enterError(error));

  private enterError(error: unknown): Error {
    const text = `Restart Witch: ${errorMessage(error)}`;
    this.publish({ phase: this.closed ? 'closing' : 'error', error: text });

    return new Error(text, { cause: error });
  }

  private current(): ConversationRecord {
    if (!this.record) throw new Error('No active conversation');

    return this.record;
  }

  private readonly showMemoryArchives = memoryArchiveNotices(
    (text) => this.notice(text, { save: false }),
    () => this.closed,
  );

  private async settleNotes(beside: boolean, deterministic = false) {
    const workspace = this.workspace!;
    const record = this.current();
    await this.files!.flush();

    if (!beside) this.independentSettlementDue = false;

    const saved =
      !beside &&
      (await this.runs.save(record, workspace, (error) => this.report(error)));

    const archived = await settleMemory(
      workspace,
      beside,
      deterministic,
      record,
      this.link.sessionScope,
    );

    await this.save();

    if (typeof saved === 'number' && !archived) this.savedStart = saved;

    if (!this.opening && !beside) await this.showMemoryArchives(workspace);
  }

  private async settle(report?: string, run?: number, editing = false) {
    if (this.closed || this.link.shutdownError) return;

    if (this.snapshot.sourceReserved) return this.publish({ phase: 'idle' });

    await this.link.settlement.run(async (beside) => {
      await this.settleNotes(beside, editing).catch((error: unknown) => {
        if (!(error instanceof MemoryPublicationError)) throw error;

        this.report(error);
      });

      this.publish({
        phase: this.closed ? 'closing' : 'idle',
        ...(run === undefined &&
          !beside && {
            requests: this.snapshot.requests.filter(
              (request) => request.replyAsPrompt || request.survivesTurn,
            ),
          }),
        ...(report ? { error: report } : {}),
      });
    });
  }

  /** waits for the independent run's successful save before admitting the edit as a new writer. */
  private async afterOwnRun(
    pending: NonNullable<Snapshot['pendingMemory']>,
    operation: () => Promise<void>,
  ): Promise<void> {
    const running = () => holdsForNativeRun(this.snapshot);

    if (this.snapshot.pendingMemory)
      throw new Refusal('Another memory edit or restore is already waiting');

    const saving =
      !!this.runSave &&
      (this.snapshot.phase === 'running' || this.snapshot.phase === 'idle');

    if (!saving && !running()) return this.operate('editing', operation);

    const quietStart = this.snapshot.sourceReserved && this.reservationStart;
    const { stops } = this;
    let halts = this.delivery.haltCount;
    let { operations } = this;
    let admitted: Promise<void>;
    this.publish({ pendingMemory: pending });
    const release = this.holdPromptDelivery();

    try {
      for (;;) {
        const save = this.runSave;

        // the run's save is the one admission the wait expects, and a halt it raises counts even from before the request
        if (save && save.operation <= operations + 1) {
          operations = Math.max(operations, save.operation);
          halts = Math.min(halts, save.halts);
        }

        if (
          this.stops !== stops ||
          this.closed ||
          this.operations !== operations ||
          this.delivery.haltCount !== halts ||
          this.snapshot.pendingModel ||
          this.compaction.pending
        )
          throw new Refusal(`Memory ${pending.action} canceled`);

        if (!save && !running()) {
          if (
            this.savedStart !== this.nativeStarts &&
            quietStart !== this.nativeStarts
          )
            throw new Refusal(
              `Memory ${pending.action} canceled: the agent's run ended without saving its notes`,
            );

          if (this.snapshot.phase !== 'idle')
            throw new Refusal(`Memory ${pending.action} canceled`);

          break;
        }

        await new Promise<void>((resolve) => {
          const unsubscribe = this.subscribe(() => {
            unsubscribe();
            resolve();
          });
        });
      }

      // no await since the last check, so a run starting now can't slip under the admission
      admitted = this.operate('editing', operation);
    } finally {
      this.publish({ pendingMemory: undefined });
      release();
    }

    await admitted;
  }

  private async operate(
    activity: Phase | Pick<Snapshot, 'phase' | 'cleaningTitle'>,
    operation: () => Promise<unknown>,
    run?: number,
  ): Promise<void> {
    const { phase, cleaningTitle } =
      typeof activity === 'string' ? { phase: activity } : activity;

    if (phase !== 'switching') this.requireFreeSource();

    if (this.snapshot.phase !== 'idle') {
      if (this.snapshot.phase === 'error' && this.snapshot.error)
        throw new Error(this.snapshot.error);

      throw new Refusal(
        this.replied
          ? 'Wait for the running familiars or workflows to report, or press Escape to stop them'
          : 'Stop the current operation first',
      );
    }

    this.operationStop = new AbortController();

    if (this.workspace) this.workspace.operation = this.operationStop.signal;

    this.operations++;
    this.compaction.beginActivity();

    if (phase === 'compacting' && this.halted())
      this.delivery.preserveFailedQueue();

    if (phase !== 'cleaning' && run === undefined) this.turnFailed = false;

    this.publish({
      phase,
      cleaningTitle,
      ...(run === undefined && { error: undefined }),
    });

    this.task = (async () => {
      let failure: unknown;

      try {
        await operation().finally(() => this.link.releaseCheckout());
      } catch (error) {
        failure = error;
        this.report(error);
      }

      await this.changingModel?.catch(() => {});

      await this.settle(undefined, run, phase === 'editing').catch((e) => {
        const restart = this.enterError(e);

        throw phase === 'switching' ? (failure ?? restart) : restart;
      });

      if (failure !== undefined) throw failure;
    })();

    try {
      await this.task;
    } finally {
      this.task = undefined;
      this.settleIndependentRun();

      if (run !== undefined) this.delivery.replayDeferred(!!this.runSave);

      this.delivery.drainAfter();
    }
  }

  private runEnded(outcome: 'completed' | 'unfinished'): void {
    const maySave =
      !this.stopped() &&
      this.stoppedStart !== this.nativeStarts &&
      !this.pendingStops.size &&
      !this.pauses.held &&
      this.runtimes.acceptMemory(this.current().agent);

    this.runs.ended(maySave ? outcome : 'unfinished', this.delivery.haltCount);
    this.delivery.nativeRunEnded(this.nativeStarts, outcome);
  }

  private settleIndependentRun(): void {
    if (
      !this.independentSettlementDue ||
      this.closed ||
      this.task ||
      this.snapshot.phase !== 'idle' ||
      this.snapshot.nativeRunning ||
      this.snapshot.sourceReserved ||
      this.snapshot.pendingModel ||
      this.compaction.pending ||
      !this.workspace ||
      !this.record
    )
      return;

    const save = {
      operation: this.operations + 1,
      halts: this.delivery.haltCount,
    };

    this.runSave = save;

    void this.operate('running', async () => {}, this.nativeStarts)
      .catch(() => {})
      .finally(() => {
        if (this.runSave !== save) return;

        this.runSave = undefined;
        this.publish({});
      });
  }

  private publish(update: Partial<Snapshot>, independentEnd = false): void {
    const started =
      update.nativeRunning === true && !this.snapshot.nativeRunning;

    this.runtimes.observe(update);
    const next = updatedSnapshot(this.snapshot, update);

    if (update.error) this.delivery.haltRaised(true);

    this.snapshot = this.delivery.queueSnapshot(next);

    if (update.error) this.delivery.dropReviewRequest('an error was reported');

    if ('queue' in update) this.delivery.saveQueue();

    this.pentacle.set(localActivity, witchWorking(this.snapshot));
    this.link.observeCheckout(next);
    this.jobs?.setActive(sessionWorking(this.snapshot));
    this.coordination?.update(this.snapshot);

    if (started) {
      this.nativeStarts++;
      this.runs.clear();

      if (
        this.record &&
        this.workspace &&
        (!this.task || (next.answering && !this.link.settlement.active)) &&
        this.link.independentNativeRun &&
        !this.turns.turnOpen &&
        !this.halted() &&
        !this.pauses.held
      ) {
        const agent = this.record.agent;
        const owns = this.link.memoryOwner(true);

        this.runs.started(
          this.record,
          this.workspace,
          this.delivery.haltCount,
          () =>
            owns() &&
            this.stoppedStart !== this.nativeStarts &&
            !this.pauses.held &&
            this.runtimes.acceptMemory(agent),
          this.nativeStarts,
        );
      }
    }

    if (independentEnd) this.independentSettlementDue = true;

    this.settleIndependentRun();

    if ('nativeRunning' in update && !update.nativeRunning) {
      this.runs.ended('unfinished', this.delivery.haltCount);
      this.delivery.nativeRunEnded(this.nativeStarts);
      this.pauses.confirm();

      if (this.runtimes.backgroundPending) this.delivery.drainAfter();
      else this.delivery.replayDeferred(!!this.runSave);
    }

    if ((update.usage || update.accounts) && this.snapshot.waitingForUsage)
      this.delivery.drainAfter();

    for (const listener of this.listeners) listener();
  }
}
