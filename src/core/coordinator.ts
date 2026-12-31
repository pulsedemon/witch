import { tmpdir } from 'node:os';
import { settleMemory } from './memory-settlement.js';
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
  agentLabel,
  holdsForNativeRun,
  initialSnapshot,
  updatedSnapshot,
  type Snapshot,
} from './snapshot.js';
import { randomUUID } from 'node:crypto';
import type { AgentRegistration } from '../agents/registry.js';
import { errorMessage, failureOf, Refusal } from '../errors.js';
import { joinStops, NativeStop, stopDeadline } from '../agents/shutdown.js';
import type { AgentStopOptions, UserResponse } from '../agents/types.js';
import { noticeText, type Memory, type MemoryScope } from '../memory/memory.js';
import { indexNote } from '../memory/names.js';
import type { Workspace } from '../memory/workspace.js';
import type { ConversationStore, StateStore } from '../persistence/store.js';
import { ConversationOutput } from './conversation-output.js';
import { prepareLaunch, type Launch } from './startup-recovery.js';
import { editInVSCode } from './editor.js';
import { editNote, memoryView, recoverMemory } from './memory-actions.js';
import { NoTurnRuns, saveHold } from './no-turn-runs.js';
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
import {
  adoptMoved,
  commitNotes,
  startActivity,
  type Activity,
} from './activity.js';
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
  /** memory recovery must keep a failed turn's queue held for the composer. */
  private turnFailed = false;
  private readonly halted = () => !!this.snapshot.error || this.turnFailed;
  /** counts admitted operations, so a waiting choice can tell another one ran. */
  private operations = 0;
  private stops = 0;
  private readonly pendingStops = new Set<Promise<void>>();
  /** counts native run starts, so a run's save can tell another one began. */
  private nativeStarts = 0;
  private readonly runs = new NoTurnRuns({
    record: () => this.record,
    workspace: () => this.workspace,
    idle: () =>
      this.snapshot.phase === 'idle' &&
      !this.task &&
      !this.snapshot.sourceReserved,
    busy: () => !!this.task || !!this.snapshot.sourceReserved,
    save: () => {
      if (!this.files?.closed) this.persist(this.save());
    },
    warn: (text, workspace, save) => {
      if (this.workspace === workspace && !this.closed)
        this.notice(text, { warning: true, save });
    },
    label: (agent) => agentLabel(this.snapshot.agents, agent),
  });
  private stoppedStart?: number;
  /** a no-turn run's save, set before it takes the phase and cleared once it settles, so a waiting memory request can tell its admission from other work. */
  private runSave?: { operation: number; halts: number };
  /** the native start count when a no-turn run's save last began, so a waiting memory request can tell the latest run ended without reaching its save. */
  private savedStart = 0;
  private reservationStart: number | false = false;
  private closed = false;
  /** a model change accepted during a turn can outlive it. */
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
    },
  });
  readonly notice = this.output.notice;
  private readonly noticeWhileOpen = (text: string) => {
    if (!this.closed && this.record) this.notice(text);
  };
  readonly reviewers = new Reviewers(this.output.launchEvent, (group) =>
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
    canRelease: () => !liveBackground(this.snapshot),
    run: (merge) => this.turns.continueAfterMerge(merge),
  });
  private readonly sessionHost = {
    conversation: () => this.current(),
    workspace: () => this.workspace!,
    snapshot: () => this.snapshot,
    cancelled: this.stopped,
    closed: () => this.closed,
    save: () => this.save(),
    publish: (update: Partial<Snapshot>) => this.publish(update),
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
    connect: (choice, ready = () => true, pendingMemory) =>
      this.link.connect(choice?.agent, undefined, choice, ready, pendingMemory),
    disconnect: (quiesced) =>
      this.link.disconnect({ keepQuestions: true, quiesced }),
    operate: (operation) => this.operate('switching', operation),
    failed: (failed) => this.fail(failed),
    halted: this.halted,
    resumeSelection: (selection) => this.selectModel(selection),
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
    idle: async () => {
      let success = false;

      await this.operate('compacting', async () => {
        success = (await this.turns.compact()).status === 'completed';
      });

      return success;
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
  private opening = false;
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
          if (this.files?.closed === false) this.output.launchEvent(event);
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
        unlistedRunStarted: (conversation) => this.runs.forget(conversation),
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
        opening: () => this.opening,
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
    this.task = this.load(directory, options);

    try {
      await this.task;
    } catch (error) {
      throw this.link.shutdownError ?? this.enterError(error);
    } finally {
      this.task = undefined;
      this.delivery.drainAfter();
    }
  }
  private async load(directory: string, options: Launch): Promise<void> {
    const { moved, target, report } = await prepareLaunch(
      this.store,
      this.memory,
      this.agents,
      directory,
      options,
    );

    let scope: MemoryScope;

    try {
      scope = await this.openConversation(target);
    } catch (error) {
      if (report === undefined) throw error;

      throw new Error(`${errorMessage(error)}\n\n${report}`, { cause: error });
    }

    if (options.timing) {
      options.timing.mark('open');

      await this.store
        .addStartupTiming(this.current().id, options.timing.steps)
        .catch((error: unknown) =>
          this.notice(`Could not save startup timing: ${errorMessage(error)}`, {
            save: false,
          }),
        );
    }

    // a failed connect leaves the conversation open, as a failed send does
    const failure = await failureOf(this.link.open(scope));

    if (this.link.shutdownError) throw this.link.shutdownError;

    if (moved) this.notice(moved, { save: false });

    const adoption = await failureOf(
      adoptMoved(
        this.workspace!,
        scope,
        this.current().cwd,
        this.store.root,
      ).then((notice) => notice && this.notice(notice, { save: false })),
    );

    // a scope directory that can't be created can fail both, so its message shows once
    await this.settle(
      [...new Set([report, failure, adoption].filter(Boolean))].join('\n\n') ||
        undefined,
    );
  }

  /** claims the target first, so a failed claim leaves the current conversation untouched. a created target's id is new, so it has no memory branch to repair. */
  private async openConversation(
    target: { id: string } | { create: Conversation },
  ): Promise<MemoryScope> {
    if (this.fileReviews.carrying)
      throw new Refusal(
        'Wait for the file reviewers before changing conversations',
      );

    this.opening = true;

    try {
      await this.refuseQueued();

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

        if ('id' in target) await workspace.repairWorktree();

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

      if (failure !== undefined) this.report(failure);

      const scope = await this.memory.scopePaths(this.record.cwd);
      await this.coordination?.activate(this.record, scope.project);

      return scope;
    } finally {
      this.opening = false;
      this.link.postCleanups();
    }
  }

  send = (prompt: string, options: { composer?: boolean } = {}) => {
    const { phase, queue } = this.snapshot;

    if (phase === 'cleaning' && !queue.length && prompt.trim())
      this.turnFailed = false;

    return this.delivery.send(prompt, options);
  };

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

  /** pending admissions still belong to this conversation and can block a switch or clear. */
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

  /** an omitted effort keeps the one in force, except on a model that lists none. */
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

  /** only a choice made during a stop or without a task can wake to interrupt at native idle. */
  private released(pending?: ModelSelection, work?: RouteWake) {
    const { operations: ops, stops, pendingStops } = this;
    const idleWait = pendingStops.size > 0 || !this.task;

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

  /** a switch memory recovery holds without publishing `pendingModel`, which Escape still cancels. */
  get switchAwaitingRecovery(): boolean {
    return this.runtimes.awaitingRecovery || this.runtimes.reviewSwitchPending;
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

  async recoverMemory(decision: 'accept' | 'discard' | 'keep'): Promise<void> {
    const { recovery } = this.snapshot;

    const apply = async () => {
      await recoverMemory(this.workspace!, this.current(), recovery!, decision);
      await this.save();
    };

    const run = () => this.link.settlement.exclusive(apply);

    const resumed = await this.runtimes.recovered(
      this.operate('editing', run, 'recovery'),
    );

    if (resumed) await this.delivery.foreground.runPhases(resumed);
    else await this.delivery.foreground.resumeParked();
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

      await this.beginActivity('memory-edit', scope);
      const { signal } = this.operationStop;
      const { workspace, editFile } = this;
      const saved = await editNote(workspace!, note, editFile, signal);

      if (!saved) return;

      delete this.current().activity;
      await this.save();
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

      await this.beginActivity('memory-edit');

      // a stop can reach a restore admitted after its pending row last rendered
      if (this.stopped()) return;

      await this.workspace!.restore(path, revision);
      delete this.current().activity;
      await this.save();
    });
  }

  /** a refusal posts a transient notice, so queued prompts stay runnable. */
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
    // interrupt() reads the phase before `closing` replaces it
    const interrupting = this.interrupt(stop);
    this.publish({ phase: 'closing' });
    let failure: unknown;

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
        failure = error;
      }

      await this.task?.catch(() => {});
      await this.delivery.drained;
      await this.link.disconnectAndPublish(stop);
    } catch (error) {
      failure ??= error;
    } finally {
      try {
        await this.accountUsage.close(stop);
        await this.link.disconnectAndPublish(stop);
      } finally {
        try {
          await this.coordination?.close(options);
        } finally {
          await this.link.familiarCleanup.join();
          await this.files?.close();
        }
      }
    }

    if (failure !== undefined) throw failure;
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
      () => startActivity(this.workspace!, record, kind, this.store.root, read),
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

  private async settle(report?: string, run?: number, editing = false) {
    if (this.closed || this.link.shutdownError) return;

    if (this.snapshot.sourceReserved) return this.publish({ phase: 'idle' });

    const conversation = this.current();
    const { notesRun } = conversation;
    await this.files!.flush();

    await this.link.settlement.run(async (beside, overlapped) => {
      const result = await settleMemory(this.workspace!, beside, editing);
      const { recovery, failure } = result;
      conversation.pendingNotes = recovery?.kind === 'pending' || undefined;

      if (recovery?.kind !== 'pending' || overlapped) {
        delete conversation.activity;

        // a run that ended during this settlement keeps its record for the next one
        if (conversation.notesRun === notesRun) delete conversation.notesRun;
      }

      await this.save();
      const error = [report, failure].filter(Boolean).join('\n\n');

      this.publish({
        phase: this.closed ? 'closing' : recovery ? 'recovery' : 'idle',
        recovery,
        // the run settlement ran beside can still be waiting on its requests
        ...(run === undefined &&
          !beside && {
            requests: this.snapshot.requests.filter(
              (request) => request.replyAsPrompt || request.survivesTurn,
            ),
          }),
        ...(error ? { error } : {}),
      });
    });
  }

  /** admits a memory edit or restore after a native run the agent started on its own and its notes' save, so those notes commit as the agent's; a stop, close, halt, model choice, compaction, other operation, a save that fails or ends in recovery, or a run that ends without reaching its save, even one that wrote nothing, cancel it instead. */
  private async afterOwnRun(
    pending: NonNullable<Snapshot['pendingMemory']>,
    operation: () => Promise<void>,
  ): Promise<void> {
    const running = () => holdsForNativeRun(this.snapshot);

    if (this.snapshot.pendingMemory)
      throw new Refusal('Another memory edit or restore is already waiting');

    // a save still owns its settlement's idle publish; closing, recovery or a restart-required error takes the phase, so none waits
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
    expected: 'idle' | 'recovery' = 'idle',
    run?: number,
  ): Promise<void> {
    const { phase, cleaningTitle } =
      typeof activity === 'string' ? { phase: activity } : activity;

    if (phase !== 'switching') this.requireFreeSource();

    if (this.snapshot.phase !== expected) {
      if (this.snapshot.phase === 'recovery')
        throw new Error('Resolve pending memory before running another task');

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

    if (expected === 'idle' && phase !== 'cleaning') this.turnFailed = false;

    this.publish({ phase, cleaningTitle, error: undefined });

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
      this.delivery.drainAfter();
    }
  }

  /** commits a no-turn run's notes as a completed turn's when it succeeded with nothing else holding the conversation; otherwise recovery keeps them. an unfinished one drops a waiting /review request, as a failed turn does. */
  private runEnded(outcome: 'completed' | 'unfinished'): void {
    this.delivery.nativeRunEnded(this.nativeStarts, outcome);
    const run = this.runs.ended();

    if (!run || this.closed) return;

    const held = saveHold({
      outcome,
      stopped:
        this.stoppedStart === this.nativeStarts || !!this.pendingStops.size,
      halted: this.halted(),
      paused: this.pauses.held,
      compacting: this.compaction.pending,
      switching: this.runtimes.backgroundPending,
      snapshot: this.snapshot,
    });

    if (held) return this.runs.held(run, held);

    const agent = this.current().agent;
    const id = this.current().notesRun?.id ?? randomUUID();
    const starts = this.nativeStarts;

    const save = {
      operation: this.operations + 1,
      halts: this.delivery.haltCount,
    };

    this.runSave = save;
    this.savedStart = starts;

    // operate reports a failure itself, or enters the restart-required error
    void this.operate(
      'running',
      async () => {
        // a dirty start leaves the notes to this operation's settlement, which enters recovery
        if (!(await run.clean)) return this.runs.dirtyStart(run);

        await this.files!.flush();
        let refused: string | undefined;

        await commitNotes(this.workspace!, this.current(), agent, id, () => {
          refused ??= this.stopped()
            ? 'a stop was asked as they saved'
            : !this.runtimes.acceptMemory(agent)
              ? 'a usage-limit switch is pending'
              : this.nativeStarts !== starts
                ? 'another run started as they saved'
                : undefined;

          return !refused;
        });

        if (refused) await this.runs.refused(run, refused);
      },
      'idle',
      starts,
    )
      .catch(() => {})
      .finally(() => {
        if (this.runSave !== save) return;

        this.runSave = undefined;
        // wakes a memory request waiting for this save
        this.publish({});
      });
  }

  private publish(update: Partial<Snapshot>): void {
    const started =
      update.nativeRunning === true && !this.snapshot.nativeRunning;

    this.runtimes.observe(update);
    const next = updatedSnapshot(this.snapshot, update);

    // a report halts like a failed turn, so a prompt held before it waits for the user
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
      this.runs.started();
    }

    if ('nativeRunning' in update && !update.nativeRunning) {
      // takes a run that ended without reporting, such as on process exit, so the next one starts fresh; it didn't finish
      this.runs.ended();
      this.delivery.nativeRunEnded(this.nativeStarts);
      this.pauses.confirm();

      if (this.runtimes.backgroundPending) this.delivery.drainAfter();
      else this.delivery.replayDeferred();
    }

    if ((update.usage || update.accounts) && this.snapshot.waitingForUsage)
      this.delivery.drainAfter();

    for (const listener of this.listeners) listener();
  }
}
