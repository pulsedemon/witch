import { randomUUID } from 'node:crypto';
import { aborted, errorMessage, Refusal } from '../errors.js';
import { FamiliarCleanup } from '../agents/familiar-process.js';
import { OwnedFamiliars } from './owned-familiars.js';
import type { OwnedFamiliarEvent } from './owned-familiars.js';
import { NativeStopTimeout, stopDeadline } from '../agents/shutdown.js';
import type {
  AgentEvent,
  AgentSession,
  AgentStopOptions,
  AnswerTokens,
  BackgroundCommand,
  ExhaustedLimit,
  ReviewHold,
  UserResponse,
} from '../agents/types.js';
import type { MemoryScope } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import { nativeProcessKeys, processReports } from '../persistence/process.js';
import type { ConversationStore, StateStore } from '../persistence/store.js';
import type { Activity } from './activity.js';
import { SwitchWork } from './switch-work.js';
import { brews, stoppedActivity } from './background-activity.js';
import { addInterruptedContext } from './handoff.js';
import { StartupRequests } from './startup-requests.js';
import type { Coordinator } from './coordinator.js';
import type { SessionCoordination } from './coordination/coordination.js';
import type { JobWatch } from './jobs/jobs.js';
import {
  modelEffort,
  type ModelCatalog,
  type ModelSelection,
} from './runtime/models.js';
import { agentLabel, type Snapshot, waitWhile } from './snapshot.js';
import { castRow } from './spells.js';
import {
  agentDisplay,
  agentWorking,
  clearConversationContext,
  recordCompaction,
  recordSession,
  type ConversationRecord,
} from './state.js';
import type { ConversationOutput } from './conversation-output.js';
import type { AccountUsage } from './runtime/usage.js';
import { idleCompactionContext } from './compaction.js';
import {
  MemorySettlement,
  publishOnClose,
  recoveryKey,
  recoveryNotice,
} from './memory-settlement.js';
import { CheckoutUse } from './repository/checkout-git.js';
import type { WorkTreeChanges } from './repository/work-tree-changes.js';

export type LinkJobs = Pick<
  JobWatch,
  'track' | 'environment' | 'script' | 'setActive'
>;

type ToolEvent = Extract<AgentEvent, { type: 'tool' }>;

type ConnectionAdmission = 'opening' | (() => boolean);

interface LinkHost {
  conversation(): ConversationRecord;

  reviewHold(): ReviewHold | undefined;

  record(): ConversationRecord | undefined;

  files(): ConversationStore;

  workspace(): Workspace;

  snapshot(): Snapshot;

  cancelled(): boolean;

  closed(): boolean;

  holdDelivery(): () => void;

  exhausted(session: AgentSession, limit?: ExhaustedLimit): void;

  /** a run Claude Code started with no turn open ended, reported before `nativeRunning` goes false. */
  runEnded(run: 'completed' | 'unfinished'): void;

  /** whether any stop, the user's or Witch's own, was asked since the current or last native run started, whether or not it reached the run. read it before `runEnded`, whose save can ask one. */
  stopAsked(): boolean;

  /** a Witch turn other than a peer answer is admitted, including its setup before any activity opens. */
  turnOpen(): boolean;

  /** a session no longer live, such as one closing, started a native run that can still write `conversation`'s memory. */
  unlistedRunStarted(conversation: ConversationRecord): void;

  publish(update: Partial<Snapshot>): void;

  /** hands a familiar's report to the conversation it ran in, whatever runtime is live there now. */
  familiarReport(
    record: ConversationRecord,
    name: string,
    report: string,
    signal: AbortSignal,
  ): Promise<void>;

  subscribe(listener: () => void): () => void;

  output: Pick<ConversationOutput, 'display' | 'background' | 'launchEvent'>;

  notice: Coordinator['notice'];

  save(): Promise<void>;

  persist(operation: Promise<void>): void;

  /** keeps Witch context the closing session never read for the next turn. */
  retain(id: string, context?: readonly string[]): void;

  addAnswerUsage: StateStore['addAnswerUsage'];
  warningStateRoot: string;
}

/** the open conversation's native session: connecting it, closing it and taking in its events. */
export class SessionLink {
  private connected?: AgentSession;
  private switching?: SwitchWork;
  private unconfirmed?: Error;
  private connection?: object;
  private disconnecting = false;
  private stopWatchingBackground?: () => void;
  private stopRestoring?: () => void;
  private aborter?: AbortController;
  private compactions = 0;
  private independentWrites = 0;
  private pendingTurnOwnership?: () => boolean;
  /** a Witch turn's input started the active native run. */
  private turnOwnedRun = false;
  /** sessions that left the link whose process or shell may still write notes. */
  private readonly leaving = new Set<AgentSession>();
  /** a connect failed with a native process recorded, which nothing here can watch exit. */
  private unwatched = false;
  /** the workspace whose closing publication ran, which a close's second disconnect doesn't repeat. */
  private closedOut?: Workspace;

  get shutdownError(): Error | undefined {
    return this.unconfirmed;
  }

  /** `watched` when the failing session's own exit signal says whether its process has gone. */
  private shutdownFailed(error: unknown, watched = false): void {
    const record = this.host.record();

    const timedOut = (failure: unknown): boolean =>
      failure instanceof NativeStopTimeout ||
      (failure instanceof AggregateError && failure.errors.some(timedOut));

    if (!timedOut(error) && !nativeProcessKeys.some((key) => record?.[key]))
      return;

    this.unwatched ||= !watched;

    this.unconfirmed ??= new Error(`Restart Witch: ${errorMessage(error)}`, {
      cause: error,
    });

    this.host.publish({ phase: 'error', error: this.unconfirmed.message });
  }

  /** keep the admitted input until its writer finishes, without starting it after a stop. */
  async beginActivity<T>(
    kind: Activity['kind'],
    setup: () => Promise<T>,
    stopped: () => boolean,
  ) {
    const work = async () => {
      const ownsWrites = this.memoryOwner();

      return { ...(await setup()), ownsWrites };
    };

    if (kind === 'memory-edit' || !this.host.snapshot().nativeRunning)
      return this.settlement.exclusive(work);

    const result = await this.settlement.run(async (beside) => {
      if (beside || stopped()) return;

      return work();
    });

    if (result === undefined) throw new Refusal('Memory setup canceled');

    return result;
  }

  /** tracks independent writes through staging; later worktree edits cannot change the captured tree. */
  private memoryOwner(): () => boolean {
    const starts = this.independentWrites;

    const noBackgroundWriter = () => {
      const { backgroundCommands, subagents } = this.host.snapshot();

      return (
        !backgroundCommands.length &&
        !subagents.some((agent) => agent.status === 'running') &&
        !this.connected?.backgroundActive &&
        !this.connected?.commandActive
      );
    };

    const { nativeRunning, sourceReserved } = this.host.snapshot();
    const exclusive = !nativeRunning && !sourceReserved && noBackgroundWriter();

    return () =>
      exclusive &&
      starts === this.independentWrites &&
      this.pendingTurnOwnership?.() !== false &&
      noBackgroundWriter();
  }

  private settleRunOwnership(): void {
    if (this.pendingTurnOwnership?.() === false) this.independentWrites++;

    this.pendingTurnOwnership = undefined;
  }

  private readonly answerUsage = new Set<Promise<void>>();
  private readonly compactedListeners = new Set<() => undefined>();
  /** the project whose memory directories the live session was granted at connect. */
  private sessionProject?: string;
  /** the failure to read file changes each conversation last posted, until a success, so a repeat in a row stays quiet. */
  private readonly changeFailures = new WeakMap<ConversationStore, string>();
  /** watches accepted Claude familiars' native children past each session's close. */
  readonly familiarCleanup = new FamiliarCleanup(() => this.postCleanups());
  readonly checkout = new CheckoutUse((text) => this.host.notice(text));
  readonly settlement = new MemorySettlement({
    running: () => !!this.host.snapshot().nativeRunning,
    independent: () =>
      !this.turnOwnedRun && this.pendingTurnOwnership?.() !== true,
    abandoned: () =>
      !!this.unconfirmed || this.host.snapshot().phase === 'closing',
    subscribe: (listener) => this.host.subscribe(listener),
  });

  /** Codex can finish its turn before it lists a background command. the adapter already knows it is running. */
  observeCheckout(state = this.host.snapshot()): void {
    if (this.disconnecting) return;

    const session = this.connected;

    const active =
      state.nativeRunning ||
      state.backgroundCommands.length ||
      (session &&
        !session.closed &&
        (session.commandActive || session.backgroundActive));

    this.checkout.observe(active ? state.conversation?.cwd : undefined);
  }

  releaseCheckout() {
    this.observeCheckout();

    return this.checkout.release();
  }

  trackWorker(
    group: number,
    stopped: (signal: NodeJS.Signals) => void,
    exit: Promise<unknown>,
  ) {
    this.checkout.retainUntil(exit);

    return this.jobs?.track(group, stopped);
  }

  constructor(
    private readonly host: LinkHost,
    private readonly catalog: ModelCatalog,
    private readonly usage: AccountUsage,
    private readonly ownsFamiliar: (id: string) => boolean,
    private readonly coordination?: SessionCoordination,
    private readonly jobs?: LinkJobs,
    private readonly changes?: WorkTreeChanges,
  ) {
    if (coordination) coordination.ownFamiliars.detached = this.ownedFamiliars;
  }

  /** the familiars that outlive the session that launched them, which every session this link connects registers with. */
  readonly ownedFamiliars = new OwnedFamiliars(
    () =>
      this.connected && !this.disconnecting ? this.host.record() : undefined,
    (event, record) =>
      this.host.record() === record && !this.host.files().closed
        ? this.ownedFamiliarEvent(event)
        : undefined,
    (row, run, tool, record) => {
      if (this.host.record() !== record || this.host.files().closed) return;

      // a handoff summary leaves a marked row's text out, and output the carrying command's row takes later stays marked
      for (const item of this.host.snapshot().items)
        if (
          item.reportRun === undefined &&
          (item.id === row ||
            (tool !== undefined &&
              item.kind === 'tool' &&
              item.id.endsWith(`/${tool}`)))
        )
          this.host.output.display({ ...item, replace: true, reportRun: run });
    },
    (...worker) => this.trackWorker(...worker),
    (...report) => this.host.familiarReport(...report),
    (error) => this.host.notice(errorMessage(error), { warning: true }),
  );

  /** whether a session's close leaves the familiar's row alone: Witch launched it, or took it for a runtime switch. */
  private readonly keepsFamiliar = (id: string) =>
    this.ownsFamiliar(id) || this.ownedFamiliars.released(id);

  /**
   * holds the familiars Witch owns for a runtime switch attempt, before its interrupt, so one that finishes while the
   * source settles is not lost with it. the returned function ends the attempt with `release`: a source that is still
   * connected gets back the familiars it still carries.
   */
  handingOff(release: () => void): () => void {
    this.ownedFamiliars.release();

    return () => {
      this.ownedFamiliars.reclaim();
      release();
    };
  }

  /** a familiar Witch owns takes the answer whatever session is live. */
  respond(id: string, response: UserResponse): void {
    // the answer lets a native turn no Witch turn owns write, which a memory change under way can't share
    if (this.settlement.active && StartupRequests.replayed(this.host, id))
      throw new Refusal('Wait for the memory change to finish first');

    if (!this.ownedFamiliars.respond(id, response))
      this.connected?.respond(id, response);
  }

  /** the transcript row of the familiar's end, which a later turn's pruning of the familiar no longer leads to. */
  private ownedFamiliarEvent(event: OwnedFamiliarEvent): string | undefined {
    if (event.type !== 'subagent') {
      this.host.output.launchEvent(event);

      return;
    }

    const { run, status } = event.subagent;

    if (status === 'running') {
      this.independentWrites++;
      this.host.output.background(event);

      return;
    }

    this.host.output.background(event);

    return this.host
      .snapshot()
      .subagents.find((subagent) => subagent.run === run)?.rows.end;
  }

  /** a familiar that outlives its stop can still write, so it counts as a native writer Witch could not confirm gone. */
  private async closeOwnedFamiliars(deadline: number): Promise<void> {
    try {
      await this.ownedFamiliars.close(deadline);
    } catch (error) {
      this.shutdownFailed(error);

      throw error;
    }
  }

  /** the stop shutdown started, which `leave` joins in place of its own. */
  private ownedStop?: Promise<void>;

  /**
   * starts shutdown's stop of the familiars Witch owns once admission is `quiesced`, beside its other stops, so a slow
   * interrupt spends none of their deadline. never rejects: `leave` joins the stop and reports what failed.
   */
  stopOwnedFamiliars(
    quiesced: Promise<unknown> | undefined,
    deadline: number,
  ): Promise<void> {
    this.ownedStop ??= Promise.resolve(quiesced)
      .catch(() => {})
      .then(() => this.closeOwnedFamiliars(deadline));

    return this.ownedStop.catch(() => {});
  }

  /**
   * closes the session and stops the familiars Witch owns, and returns what failed. no familiar registers once admission
   * is quiesced, so both stops start then and neither spends the other's share of the deadline.
   */
  private async leave(stop?: AgentStopOptions): Promise<unknown[]> {
    const failures: unknown[] = [];
    const failed = (error: unknown) => void failures.push(error);
    let quiesced = true;

    await this.coordination?.quiesce().catch((error: unknown) => {
      quiesced = false;
      failed(error);
    });

    const stopping =
      this.ownedStop ?? this.closeOwnedFamiliars(stopDeadline(stop?.deadline));

    this.ownedStop = undefined;

    await Promise.all([
      quiesced && this.disconnect({ stop, quiesced }).catch(failed),
      stopping.catch(failed),
    ]);

    return failures;
  }

  /** a store a conversation switch is closing can't take a notice, so it waits until the switch posts it. */
  postCleanups(): void {
    if (!this.host.record() || this.host.files().closed) return;

    for (const text of this.familiarCleanup.take()) this.host.notice(text);
  }

  async clear(scope: MemoryScope, forget: () => void): Promise<void> {
    const conversation = this.host.conversation();
    const info = this.live(conversation.agent)?.info;
    const failures = await this.leave();

    // a fresh activation keeps the conversation coordinated while it reconnects, without the closed session's authority
    if (this.host.snapshot().phase !== 'closing')
      await this.coordination
        ?.activate(conversation, scope.project)
        .catch((error: unknown) => failures.push(error));

    if (failures.length > 1)
      throw new Error(failures.map(errorMessage).join('\n\n'));

    if (failures.length) throw failures[0];

    if (this.host.cancelled()) return;

    clearConversationContext(conversation, info);
    forget();
    this.host.publish({ completedTurn: undefined, completedRun: undefined });
    await this.host.save();

    this.host.output.display({
      id: randomUUID(),
      kind: 'notice',
      text: 'Context cleared. The agent cannot see anything above this line.',
      cwd: conversation.cwd,
      contextCleared: true,
    });

    await this.host.files().flush();

    if (this.host.cancelled()) return;

    const stored = conversation.sessions[conversation.agent]!;
    const session = await this.open(scope);

    if (!session || this.host.cancelled() || session.closed) return;

    if (stored.model) {
      // restore the resolved model without changing the saved alias
      await session.selectModel(
        stored.model,
        stored.effort,
        stored.contextWindow,
      );

      recordSession(conversation, conversation.agent, session.info);
    }

    await this.host.save();
    this.host.publish({ conversation, native: session.info });
  }

  async refreshModels(refresh: { cancelled: boolean }) {
    const { cwd, agent } = this.host.conversation();

    try {
      const models = await this.catalog.read(cwd, this.live(agent), {
        refresh: true,
      });

      if (!refresh.cancelled)
        this.host.publish({ models, latest: this.catalog.latest });
    } catch (error) {
      if (!refresh.cancelled || this.host.closed() || !aborted(error))
        throw error;
    }
  }

  get switchWork(): boolean {
    const state = this.host.snapshot();

    return (
      !!brews(state).length ||
      state.subagents.some(
        (item) => item.planReview && item.status === 'running',
      )
    );
  }

  /**
   * whether a cross-runtime choice can leave the source now. `kept` names the familiars Witch takes past the switch: those
   * it owns at the interrupt, and only those a switch holds while a choice waits.
   */
  canInterrupt(
    kept = (id: string) =>
      this.ownsFamiliar(id) || this.ownedFamiliars.owns(id),
  ): boolean {
    const state = this.host.snapshot();
    const session = this.session;

    if (
      session &&
      !session.closed &&
      (session.switchBlocked ?? session.backgroundActive)
    )
      return false;

    // a reviewer is reroutable once Witch has the digests of the inputs it read
    const prepared = (item: Snapshot['subagents'][number]) =>
      !!item.planReview && !!item.reviewDigests;

    // a closed source owes no exit, so switch cleanup reports the brew unconfirmed
    const owed = (command: BackgroundCommand) =>
      !!command.awaitingExit &&
      !(
        (!session || session.closed) &&
        this.switching?.tracks(command.id, command.startedAt)
      );

    // a listed brew's historical familiars have ended, so only a running or exiting ordinary one keeps it on the source
    const carrying = (id: string) => {
      const item = state.subagents.find((familiar) => familiar.id === id);

      return item
        ? !prepared(item) &&
            (item.status === 'running' || !!state.exitingFamiliars?.has(id))
        : !!state.exitingFamiliars?.has(id);
    };

    const listed = new Set(brews(state));

    return (
      state.backgroundCommands.every(
        (command) =>
          listed.has(command) ||
          (command.carrier && command.familiars?.every(kept)) ||
          (!(command.familiars ?? []).some(carrying) && !owed(command)),
      ) &&
      state.subagents.every(
        (item) => item.status !== 'running' || prepared(item) || kept(item.id),
      )
    );
  }

  /** a brew can register a familiar or owe its exit until admission closes, even unlisted; a held carrier owes none, and the summary turn's familiars are the switch's to interrupt. */
  private drainPending(): boolean {
    const { backgroundCommands, subagents, exitingFamiliars } =
      this.host.snapshot();

    const owed = ({ awaitingExit, carrier, familiars }: BackgroundCommand) =>
      awaitingExit && !(carrier && familiars?.every(this.keepsFamiliar));

    const carried = new Set(
      backgroundCommands.flatMap((command) => command.familiars ?? []),
    );

    return (
      (!!this.connected &&
        !this.connected.closed &&
        (this.connected.switchBlocked || backgroundCommands.some(owed))) ||
      subagents.some(
        (item) =>
          (carried.has(item.id) || this.ownedFamiliars.owns(item.id)) &&
          (item.status === 'running' || !!exitingFamiliars?.has(item.id)) &&
          !(item.planReview && item.reviewDigests) &&
          !this.keepsFamiliar(item.id),
      )
    );
  }

  async switchRuntime(
    active: boolean,
    move: (active: boolean, stops?: () => boolean) => Promise<void>,
  ) {
    const session = this.connected;
    const record = this.host.record();

    if (!session) return move(active);

    // the next prompt waits until an interrupted round is saved with its conversation
    const release = this.switchWork ? this.host.holdDelivery() : () => {};

    const work = new SwitchWork(
      session,
      this.host.snapshot,
      this.host.output.background,
    );

    this.switching = work;

    try {
      // a brew that completes on its own no longer keeps the destination idle
      await move(active, () => !active && work.stops);
    } finally {
      if (this.switching === work) this.switching = undefined;

      // the source can close on its interrupt receipt and then fail before or during disconnect
      const closed = session.closed || this.connected !== session;
      work.finish(closed ? 'disconnected' : 'cancelled');

      try {
        if (closed && record && (await work.retain(record)))
          await this.host.files().save(record);
      } finally {
        release();
      }
    }
  }

  /** whether the running session takes the choice during its turn. */
  takesModel(selection: ModelSelection): boolean {
    const session = this.session;
    const state = this.host.snapshot();

    return (
      !!session &&
      selection.agent === state.conversation?.agent &&
      state.phase === 'running' &&
      session.takesModel &&
      session.canSelectModel(selection.id, selection.contextWindow)
    );
  }

  modelReady(selection: ModelSelection): boolean {
    const state = this.host.snapshot();
    const session = this.session;

    if (selection.agent !== state.conversation?.agent)
      return (
        this.canInterrupt(this.keepsFamiliar) &&
        !agentWorking(state.phase) &&
        !state.nativeRunning
      );

    return (
      !state.sourceReserved &&
      (!session ||
        session.closed ||
        session.canSelectModel(selection.id, selection.contextWindow))
    );
  }

  get session(): AgentSession | undefined {
    return this.connected;
  }

  /** set while a connect runs, so a stop can abort it. */
  get connecting(): AbortController | undefined {
    return this.aborter;
  }

  /** changes when the native session compacts, which invalidates delivered context. */
  get generation(): number {
    return this.compactions;
  }

  /** calls `listener` after each native compaction until the returned function removes it. */
  onCompacted(listener: () => undefined): () => void {
    this.compactedListeners.add(listener);

    return () => this.compactedListeners.delete(listener);
  }

  live(agent: string): AgentSession | undefined {
    return this.connected &&
      !this.connected.closed &&
      this.connected.info.agent === agent
      ? this.connected
      : undefined;
  }

  /** the conversation already published its activation. stopping startup must leave it live. */
  open(scope: MemoryScope): Promise<AgentSession | undefined> {
    return this.connect(undefined, scope, undefined, 'opening');
  }

  /** reuses the live session unless `scope` names project memory it was never granted. */
  async connect(
    agent = this.host.conversation().agent,
    scope: MemoryScope | undefined,
    selection: ModelSelection | undefined,
    admission: ConnectionAdmission,
    pendingMemory?: () => void,
  ): Promise<AgentSession | undefined> {
    if (this.unconfirmed) throw this.unconfirmed;

    const live = this.live(agent);

    if (live && (!scope || scope.project === this.sessionProject)) return live;

    const conversation = this.host.conversation();
    const files = this.host.files();
    const tools = new Map<string, string>();
    const commands = new Set<string>();
    const { adapter, executable } = this.catalog.installed(agent);
    const workspace = this.host.workspace();
    // prepared before the old session closes, so a failure here leaves the activation in place
    await workspace.ensureWorktree();

    if (scope) await workspace.prepare(scope);
    else scope = await workspace.scope(conversation.cwd);

    let restoreAdmission;

    if (admission === 'opening') {
      if (this.host.cancelled()) return;
    } else {
      if (!admission()) return;

      for (;;) {
        this.switching?.closeAdmission();
        restoreAdmission = await this.coordination?.quiesce();

        if (!admission()) {
          restoreAdmission?.();

          return;
        }

        if (!this.switching || !this.drainPending()) break;

        restoreAdmission?.();
        this.switching.openAdmission();
        const stopped = () => this.host.closed() || this.host.cancelled();

        await waitWhile(
          this.host.subscribe,
          () => !stopped() && this.drainPending(),
        );

        if (stopped() || !admission()) return;
      }
    }

    // an initial connect keeps the activation published when its conversation opened; a runtime switch drops questions once it activates
    await this.disconnect({
      keepActivation: !this.connected,
      keepQuestions: true,
      quiesced: !!restoreAdmission,
      handoff: !!selection && agent !== conversation.agent,
    });

    await this.coordination?.activate(conversation, scope.project);

    // after disconnect the source can no longer race the last check before the destination gets its memory grant
    if (
      selection &&
      agent !== conversation.agent &&
      (await workspace.isDirty())
    ) {
      if (!this.host.cancelled()) pendingMemory?.();

      return;
    }

    if (
      conversation.notesRun?.refusalTree !== undefined &&
      (await workspace.refusalBase())
    ) {
      delete conversation.notesRun;
      await files.save(conversation);
    }

    if (await workspace.alignSettledRefusal()) await workspace.prepare(scope);

    if (this.host.cancelled()) return;

    const connection = (this.connection = {});
    this.aborter = new AbortController();

    try {
      const { signal } = this.aborter;

      // settled before the session exists, so a command's edit can't land in the baseline; an abort ends the wait
      if (this.changes)
        await Promise.race([
          this.watched(files, this.changes.watch(conversation.cwd)),
          new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          ),
        ]);

      if (signal.aborted)
        throw new DOMException('Connection was interrupted', 'AbortError');

      const stored = conversation.sessions[agent];

      const startup = new StartupRequests((event) => {
        if (!files.closed)
          this.receive(
            conversation,
            agent,
            event,
            tools,
            commands,
            files,
            this.connection === connection,
          );
      });

      const session = await adapter.connect({
        cwd: conversation.cwd,
        executable: executable!,
        resume: stored?.hasHistory ? stored.id : undefined,
        grownFor:
          stored?.hasHistory && !selection?.contextWindow
            ? stored.grownFor
            : undefined,
        resumedModel:
          stored?.hasHistory && stored.modelBeforeFallback && !selection
            ? stored
            : undefined,
        model:
          selection?.id ??
          (stored?.automatic
            ? (stored.automatic.model ?? stored.model)
            : stored?.requestedModel),
        contextWindow: selection?.contextWindow ?? stored?.contextWindow,
        effort: selection
          ? (modelEffort(
              selection,
              this.host.snapshot().models,
              stored?.effort,
            ) ?? undefined)
          : stored?.automatic
            ? stored.automatic.effort
            : stored?.effort,
        memoryDirectories: workspace.directories(scope),
        warningStateRoot: this.host.warningStateRoot,
        reviewHold: () => this.host.reviewHold(),
        checkoutReady: () =>
          this.connection === connection && this.checkout.ready(),
        memorySettling: () => this.settlement.active,
        memoryRecovery: () => {
          const { phase, recovery } = this.host.snapshot();

          return this.connection === connection &&
            phase === 'recovery' &&
            recovery
            ? { key: recoveryKey(recovery), notice: recoveryNotice(recovery) }
            : undefined;
        },
        automaticCompaction: true,
        autoReview: true,
        requiredHumanApproval: true,
        signal: this.aborter.signal,
        onEvent: (event) => {
          if (event.type === 'exhausted') {
            if (
              this.connection === connection &&
              this.connected &&
              !files.closed &&
              this.host.record() === conversation &&
              !this.host.cancelled()
            )
              this.host.exhausted(this.connected, event.limit);

            return;
          }

          if (
            event.type === 'running' &&
            event.run &&
            this.connection === connection &&
            this.connected &&
            !files.closed &&
            this.host.record() === conversation
          ) {
            // a Witch turn this run raced owns the next completion; a peer answer or memory edit doesn't
            const eligible =
              event.run === 'completed' &&
              !event.background &&
              !this.host.turnOpen();

            // the save runEnded starts publishes, and a stop asked there comes after this run
            const stopped = this.host.stopAsked();
            this.host.runEnded(event.run);

            if (eligible && !stopped)
              this.host.publish({ completedRun: randomUUID() });
          }

          if (
            (event.type === 'subagent' ||
              event.type === 'command' ||
              event.type === 'closed') &&
            this.connection !== connection
          )
            return;

          startup.receive(event);
        },
        ...processReports(conversation, files, (pid) => this.jobs?.track(pid)),
        onAnswerUsage: (tokens) =>
          this.recordAnswerUsage(conversation.id, agent, tokens),
        mark: this.jobs,
        familiarBinding: this.coordination?.familiarBinding(),
        familiarCleanup: this.familiarCleanup,
        familiarOwner: this.ownedFamiliars,
        commandPrefixes: this.coordination?.commandPrefixes(),
      });

      this.connected = session;
      startup.release();

      this.stopWatchingBackground = session.onBackgroundSettled?.(() => {
        this.observeCheckout();

        if (this.switching || this.host.snapshot().pendingModel)
          this.host.publish({});
      });

      const granted = scope;

      this.stopRestoring = session.restoreCompactionContext?.(async () =>
        this.connected === session
          ? idleCompactionContext(
              session,
              workspace.root,
              granted,
              this.coordination,
            )
          : undefined,
      );

      this.sessionProject = scope.project;
      recordSession(conversation, agent, session.info);
      await this.host.save();
      const { permissions } = session.info;

      // once per connect; the page follows later changes
      if (permissions && !permissions.inForce)
        this.host.notice(
          `${agentLabel(this.host.snapshot().agents, agent)} does not run with the settings Witch asks for automatic review. ${[...(permissions.reviewer ? [permissions.reviewer] : []), ...permissions.restrictions].join(' ')} /permissions shows what is in force.`,
          { warning: true, save: false },
        );

      if (this.aborter.signal.aborted)
        throw new DOMException('Connection was interrupted', 'AbortError');

      const models = await this.catalog.read(conversation.cwd, session);

      // read after models(), so a skills or usage event sent meanwhile is not replaced by an older value
      const skills = await session.skills().catch((error: unknown) => {
        this.host.notice(errorMessage(error), { save: false });

        return [];
      });

      const live = this.live(agent);

      this.host.publish({
        native: live?.info,
        usage: live?.usage ?? {},
        models,
        latest: this.catalog.latest,
        skills,
      });

      this.usage.connected(session, conversation.cwd);

      return session;
    } catch (error) {
      if (!this.connected) this.shutdownFailed(error);

      throw error;
    } finally {
      this.aborter = undefined;
    }
  }

  /** a session started here starts on the choice, so a stored model that fails to connect can be replaced; if it fails to connect or refuses the choice, it closes and the stored model stays. */
  async changeModel(
    selection: ModelSelection,
    apply: (
      session: AgentSession,
    ) => Promise<ConversationRecord['sessions'][string]>,
  ): Promise<void> {
    const conversation = this.host.conversation();
    const kept = conversation.sessions[selection.agent];
    const starting = !this.live(selection.agent);

    try {
      const session = await this.connect(
        selection.agent,
        undefined,
        selection,
        'opening',
      );

      if (!session) throw new Refusal('Model change canceled', true);

      conversation.sessions[selection.agent] = await apply(session);

      try {
        await this.host.save();
      } catch (error) {
        // a live session already runs the new model, so the conversation shows it even when saving it fails
        if (!starting)
          this.host.publish({ conversation, native: session.info });

        throw error;
      }

      this.host.publish({ conversation, native: session.info });
    } catch (error) {
      if (!starting) throw error;

      if (kept) conversation.sessions[selection.agent] = kept;
      else delete conversation.sessions[selection.agent];

      await this.disconnect({
        keepActivation: true,
        keepQuestions: true,
      }).catch((closing: unknown) => this.host.notice(errorMessage(closing)));

      await this.host.save();

      throw error;
    }
  }

  async disconnect({
    keepActivation,
    keepQuestions,
    stop,
    quiesced,
    handoff,
  }: {
    keepActivation?: boolean;
    keepQuestions?: boolean;
    stop?: AgentStopOptions;
    quiesced?: boolean;
    /** a runtime switch is leaving the session, so Witch takes the familiars held for it. */
    handoff?: boolean;
  } = {}): Promise<void> {
    if (!keepActivation && !quiesced && this.coordination) {
      this.switching?.closeAdmission();
      await this.coordination.quiesce();
    }

    if (handoff) this.ownedFamiliars.take();

    const source = this.host.record();
    const conversationId = source?.id;
    const session = this.connected;
    const work = this.switching;
    work?.capture();

    // plan reviews stay while the old connection closes, since its native exit can still fail one
    const reviews = new Set(
      this.host
        .snapshot()
        .subagents.filter(({ planReview }) => planReview)
        .map(({ id }) => id),
    );

    const exited = () => session && this.leaving.delete(session);

    // close can reject before the process exits. the UI stops listing its tools even earlier.
    if (session) {
      this.checkout.retainUntil(session.checkoutStopped);
      this.leaving.add(session);
      void session.checkoutStopped.then(exited, () => {});
    }

    this.disconnecting = true;
    this.stopWatchingBackground?.();
    this.stopWatchingBackground = undefined;
    this.stopRestoring?.();
    this.stopRestoring = undefined;
    this.connected = undefined;
    const keep = (id: string) => this.keepsFamiliar(id) || reviews.has(id);
    const ended = this.ended(keep);
    const snapshot = this.host.snapshot();

    try {
      try {
        this.host.publish({
          ...ended,
          skills: [],
          subagents: snapshot.subagents.filter(({ id }) => keep(id)),
          requests: snapshot.requests.filter(
            (request) =>
              (keepQuestions && request.replyAsPrompt) ||
              this.ownedFamiliars.requested(request.id),
          ),
        });
      } finally {
        // a subscriber that throws must not leave the native process running
        await session?.close(stop).then(exited, (error: unknown) => {
          this.shutdownFailed(error, true);

          throw error;
        });
      }

      const record = this.host.record();

      if (work) {
        work.finish('disconnected');
        this.switching = undefined;

        if (source && (await work.retain(source)) && source !== record)
          await this.host.files().save(source);
      }

      if (!session || !record) return;

      delete record.process;
      await this.host.save();
    } catch (error) {
      // a failed close still stopped the reviewers, so their round goes with the source conversation
      if (work && this.switching === work) {
        this.switching = undefined;
        work.finish('disconnected');

        if (source && (await work.retain(source)))
          await this.host.files().save(source);
      }

      throw error;
    } finally {
      this.disconnecting = false;
      this.checkout.observe(undefined);
      this.connection = undefined;
      await Promise.all(this.answerUsage);

      if (reviews.size) this.ended(this.keepsFamiliar, work);

      this.host.publish({
        subagents: this.host
          .snapshot()
          .subagents.filter(({ id }) => this.keepsFamiliar(id)),
        ...(!keepQuestions && {
          requests: this.host
            .snapshot()
            .requests.filter(({ id }) => this.ownedFamiliars.requested(id)),
        }),
      });

      if (conversationId)
        this.host.retain(conversationId, session?.takeUnreadContext?.());

      if (!keepActivation) await this.coordination?.deactivate();
    }
  }

  /**
   * closing a conversation publishes its accepted memory once every native writer it had has exited, whatever cleanup
   * failed around that exit, since nothing settles its workspace afterwards.
   */
  async disconnectAndPublish(stop?: AgentStopOptions): Promise<void> {
    const failures = await this.leave(stop);
    const failed = (error: unknown) => failures.push(error);
    const workspace = this.host.workspace();
    // a disconnect that failed before it reached the session leaves it connected
    const exited = !this.connected && !this.leaving.size && !this.unwatched;

    if (exited && workspace !== this.closedOut) {
      this.closedOut = workspace;

      await publishOnClose(workspace).then((conflict) => {
        // the next start settles a closing Witch's conflict, but nothing reopens a conversation the user only left
        if (conflict && this.host.snapshot().phase !== 'closing')
          failed(
            new Error(
              `The conversation you left has memory that conflicts with accepted memory in ${conflict.paths.join(', ')}. Reopen it to keep or discard those changes.`,
            ),
          );
      }, failed);
    }

    if (failures.length > 1)
      throw new Error(failures.map(errorMessage).join('\n\n'));

    if (failures.length) throw failures[0];
  }

  /** disconnect waits for the append; a failure only shows a notice, so the answer and its delivery never depend on it. */
  private recordAnswerUsage(
    conversation: string,
    runtime: string,
    tokens: AnswerTokens[],
  ): Promise<void> {
    const at = new Date().toISOString();

    const append = this.host
      .addAnswerUsage({ at, conversation, runtime }, tokens)
      .catch((error: unknown) => {
        if (this.host.record() && !this.host.files().closed)
          this.host.notice(
            `Witch could not record a peer answer's token use: ${errorMessage(error)}`,
          );
      })
      .finally(() => this.answerUsage.delete(append));

    this.answerUsage.add(append);

    return append;
  }

  private ended(
    keep = this.keepsFamiliar,
    work = this.switching,
  ): Pick<
    Snapshot,
    | 'native'
    | 'nativeRunning'
    | 'nativeCompacting'
    | 'usage'
    | 'exitingFamiliars'
  > {
    this.settleRunOwnership();
    this.turnOwnedRun = false;

    const events = stoppedActivity(this.host.snapshot(), keep).filter(
      (event) =>
        event.type !== 'command' ||
        !work?.tracks(event.command.id, event.command.startedAt),
    );

    addInterruptedContext(this.host.record(), events, !!work);

    for (const event of events) this.host.output.background(event);

    return {
      native: undefined,
      nativeRunning: false,
      nativeCompacting: false,
      usage: {},
      exitingFamiliars: undefined,
    };
  }

  private receive(
    conversation: ConversationRecord,
    agent: string,
    event: Exclude<AgentEvent, { type: 'exhausted' }>,
    tools: Map<string, string>,
    commands: Set<string>,
    files: ConversationStore,
    currentConnection: boolean,
  ): void {
    const host = this.host;

    if (event.type === 'info') {
      recordSession(conversation, agent, event.info);
      host.persist(host.save());

      if (conversation.agent === agent)
        host.publish({ native: event.info, conversation });
    } else if (event.type === 'compacted') {
      this.compactions++;
      recordCompaction(conversation, agent);
      host.persist(host.save());
      host.notice('Conversation compacted');

      for (const listener of this.compactedListeners) listener();
    } else if (event.type === 'request') {
      if (host.cancelled() && event.request.replyAsPrompt) return;

      host.publish({ requests: [...host.snapshot().requests, event.request] });
    } else if (event.type === 'closed') {
      if (this.connected)
        this.checkout.retainUntil(this.connected.checkoutStopped);

      this.switching?.capture();
      const ended = this.ended();

      host.publish({
        ...ended,
        requests: host
          .snapshot()
          .requests.filter(
            (request) =>
              request.replyAsPrompt ||
              this.ownedFamiliars.requested(request.id),
          ),
      });
    } else if (event.type === 'request-resolved') {
      host.publish({
        requests: host.snapshot().requests.filter(({ id }) => id !== event.id),
      });
    } else if (event.type === 'requests-changed') {
      host.publish({
        requests: StartupRequests.change(host.snapshot().requests, event),
      });
    } else if (event.type === 'notice') {
      host.notice(event.text, { save: !event.transient });
    } else if (event.type === 'skills') {
      if (this.live(agent)) host.publish({ skills: event.skills });
    } else if (event.type === 'usage') {
      this.usage.report(agent, event.usage.account);

      if (this.live(agent)) host.publish({ usage: event.usage });
    } else if (event.type === 'subagent') {
      this.switching?.observe(event.subagent);

      if (event.subagent.status === 'running') this.independentWrites++;

      // a closing session can still end its listed rows, and fail a plan review whose start arrived while it wasn't live
      const finishing =
        event.subagent.status !== 'running' &&
        ((event.subagent.planReview && event.subagent.status === 'failed') ||
          host
            .snapshot()
            .subagents.some(
              ({ id, status, planReview }) =>
                id === event.subagent.id &&
                (status === 'running' || planReview),
            ));

      if (this.live(agent) || finishing)
        host.output.background(event, conversation.cwd);
    } else if (event.type === 'command') {
      if (event.command.status === 'running') this.independentWrites++;

      if (!this.switching?.receive(event.command) && this.live(agent))
        host.output.background(event, conversation.cwd);
    } else if (event.type === 'running') {
      const live = this.live(agent);

      if (
        event.running &&
        !event.turnOwned &&
        (!live || !host.snapshot().nativeRunning)
      ) {
        if (live && currentConnection && event.pendingTurnOwnership) {
          this.settleRunOwnership();
          this.pendingTurnOwnership = event.pendingTurnOwnership;
        } else this.independentWrites++;
      }

      if (!event.running && currentConnection) this.settleRunOwnership();

      if (live) {
        this.turnOwnedRun =
          event.running &&
          ((this.turnOwnedRun && !!host.snapshot().nativeRunning) ||
            !!event.turnOwned);

        host.publish({
          nativeRunning: event.running,
          // a later run owns the next completion
          ...(event.running && { completedRun: undefined }),
        });
      } else if (event.running) host.unlistedRunStarted(conversation);
    } else if (event.type === 'compacting') {
      if (this.live(agent))
        host.publish({ nativeCompacting: event.compacting });
    } else if (event.type === 'reasoned') {
      if (this.live(agent)) host.publish({ reasonedAt: Date.now() });
    } else if (event.type === 'spell') {
      host.output.display(castRow(event.cast, conversation.cwd));
    } else if (event.type === 'retracted') {
      for (const id of event.ids) {
        // found by suffix: a row can belong to an earlier activity, and a message streamed across a turn's start has one in each.
        // a withdrawn Skill call takes its cast row along
        const rows = host
          .snapshot()
          .items.filter(
            (item) =>
              item.id.endsWith(`/${agent}/${id}`) || item.id === `spell/${id}`,
          );

        for (const row of rows)
          host.output.display({
            id: row.id,
            kind: row.kind,
            text: '',
            cwd: row.cwd,
            retracted: true,
          });

        tools.delete(id);
      }
    } else {
      let id = `${conversation.activity?.id ?? 'session'}/${agent}/${event.id}`;

      if (event.type === 'tool') {
        id = tools.get(event.id) ?? id;

        if (event.done) tools.delete(event.id);
        else tools.set(event.id, id);
      }

      host.output.display(agentDisplay(event, id, agent, conversation.cwd));

      if (event.type === 'tool')
        this.observe(event, id, conversation.cwd, commands, files);
    }
  }

  /** shows what a finished shell command changed in the checkout; a tool's own report moves the baseline past it. */
  private observe(
    event: ToolEvent,
    id: string,
    cwd: string,
    commands: Set<string>,
    files: ConversationStore,
  ): void {
    const changes = this.changes;

    if (!changes) return;

    if (!event.done) {
      if (event.command) commands.add(event.id);

      return;
    }

    // Claude marks only the start; Codex marks the finish too, which covers a command whose start never arrived
    const command = commands.delete(event.id) || !!event.command;

    if (event.diff) {
      // Codex keeps a diff on a patch that failed or was declined
      if (!event.failed)
        void this.watched(
          files,
          changes.absorb(
            cwd,
            event.diff.flatMap(({ path, movePath }) =>
              movePath ? [path, movePath] : [path],
            ),
          ),
        );
    } else if (command)
      void this.watched(
        files,
        changes.read(cwd).then(({ files: diff, withHead, more }) => {
          const plural = (count: number) => (count === 1 ? 'file' : 'files');

          const text =
            (withHead
              ? `\n… ${withHead} ${plural(withHead)} from other commits`
              : '') + (more ? `\n… ${more} more ${plural(more)} changed` : '');

          // a row retracted while the read ran stays gone
          const shown = () =>
            this.host.snapshot().items.some((item) => item.id === id);

          if ((diff.length || text) && !files.closed && shown())
            this.host.output.display({
              id,
              kind: 'tool',
              title: '',
              text,
              cwd,
              ...(diff.length ? { diff } : {}),
            });
        }),
      );
  }

  /** settles once `operation` has, with its failure posted as a notice. */
  private watched(
    files: ConversationStore,
    operation: Promise<void>,
  ): Promise<void> {
    return operation.then(
      () => {
        this.changeFailures.delete(files);
      },
      (error: unknown) => {
        const text = errorMessage(error);

        if (files.closed || this.changeFailures.get(files) === text) return;

        this.changeFailures.set(files, text);
        this.host.notice(text, { save: false });
      },
    );
  }
}
