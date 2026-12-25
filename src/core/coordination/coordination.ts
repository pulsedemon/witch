import type { WorkPhase } from '../runtime/balancing.js';
import { isFamiliarAction } from '../../agents/familiar-report.js';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { AgentSession } from '../../agents/types.js';
import { errorMessage } from '../../errors.js';
import type { Memory } from '../../memory/memory.js';
import {
  CoordinationStore,
  beforeDeadline,
  checkDeadline,
  DeadlineExpired,
  probeFailure,
  remaining,
  serializedReadBudget,
  transactionBudget,
  type Verify,
} from '../../persistence/coordination.js';
import { ownEntries } from '../../persistence/claim-ledger.js';
import {
  ControlHost,
  type ControlBinding,
  type ControlOutcome,
  type ControlRequest,
} from '../../persistence/control.js';
import { identifyProcess, sameProcess } from '../../persistence/process.js';
import type { StateStore } from '../../persistence/store.js';
import {
  checkTaskRelease,
  checkTaskTake,
  emptySnapshot,
  isReviewAction,
  type FailureSource,
  type Failure,
  type ClaimOwner,
  type CoordinationAction,
  type CoordinationSnapshot,
  type RequestReview,
  type SelectionScope,
} from './coordination-state.js';
import { interruptibleRead } from '../review/review-files.js';
import type { Reviewers } from '../review/reviewers.js';
import {
  dispatchFamiliar,
  FamiliarAdmission,
  familiarConcurrency,
} from './familiar-dispatch.js';
import type { router } from '../runtime/router.js';
import type { Snapshot } from '../snapshot.js';
import {
  coordinationContext,
  coordinationInstructions,
} from './coordination-policy.js';
import {
  configStamp,
  conversationsIn,
  discover,
  projectDiscovery,
  type Discovery,
} from './discovery.js';
import { movedNotices, TransferResponder } from './task-transfer.js';
import { assignGitHubTask } from './github-assignment.js';
import { readGitHubOwnership } from './github-ownership.js';
import { ReviewOwnership } from '../repository/review-ownership.js';
import { pullRequestForStatus } from '../repository/repository.js';
import type { Repository } from '../repository/repository.js';
import { ConversationEvents } from './conversation-events.js';
import {
  activationOwner,
  answerUnserialized,
  controlConcurrency,
  dispatchControl,
  type DispatchHost,
} from './control-dispatch.js';
import { PresencePublisher } from './presence.js';
import { QueuedWrites } from './queued-writes.js';
import type { PeerRequest } from './peer-requests.js';
import { Preview } from '../preview.js';
import type { PeerAnswer } from './peer-answers.js';
import type { Conversation, ProcessIdentity } from '../state.js';
import { collectDemand, type Demand } from '../runtime/demand.js';
import { PullRequestWork } from './pull-request-work.js';
import { controlTimingLog } from './control-timing-log.js';
import type { Activation, LedgerView, RequestState } from './activation.js';

/** lock holders and process exits change no file, so the tick rereads them this often. */
const rereadInterval = 60_000;
/** how long activation waits for other sessions' ledger writes, since a failure here fails the conversation's opening. */
const activationBudget = 10_000;

/** one conversation owns mutations until quiesced; presence disappears only while its conversation lock is held. */
export class SessionCoordination {
  readonly preview = new Preview();
  snapshot: CoordinationSnapshot = emptySnapshot;
  private listeners = new Set<() => void>();
  private active?: Activation;
  private state?: Snapshot;
  private repository?: Repository;
  readonly events: ConversationEvents;
  private readonly control: DispatchHost;
  private readonly presence: PresencePublisher;
  private readonly writes: QueuedWrites;
  private readonly transfers: TransferResponder;
  private saveWork?: () => Promise<void>;
  readonly work = new PullRequestWork(
    () => this.saveWork && this.active?.conversation,
    async () => {
      await this.saveWork?.();

      for (const listener of this.listeners) listener();
    },
  );
  readonly reviews = new ReviewOwnership({
    observed: () => !!this.active?.accepting && !!this.ledger,
    context: (project) => this.context(project),
    claims: () => this.registry.claims(),
    scope: (cwd, signal, track) => this.memory.scopePaths(cwd, signal, track),
    released: (reference) => this.work.blocked(reference),
    current: () => {
      const active = this.admit();

      return {
        owner: activationOwner(active),
        cwd: active.conversation.cwd,
        repository: this.repository,
      };
    },
    claim: (owner, input, deadline, verify) =>
      this.serialize(() =>
        this.change(
          undefined,
          (check) =>
            this.registry.claim(owner, input, this.process, deadline, check),
          verify,
        ),
      ),
    assign: (...args) => this.assign(...args),
    record: (id, references, deadline) =>
      this.serialize(() =>
        this.change(undefined, (check) =>
          this.registry.recordAssignment(id, references, deadline, check),
        ),
      ),
  });
  private host!: ControlHost;
  private familiarHost!: ControlHost;
  private live?: () => AgentSession | undefined;
  requestPhase?: (
    phase: WorkPhase,
  ) => Extract<ControlOutcome, { kind: 'phase' }>;
  requestReview?: RequestReview;
  /** answers `--route` outside the serialized claim queue, so background claim work doesn't delay it. */
  router?: ReturnType<typeof router>;
  ownFamiliars?: Pick<Reviewers, 'report' | 'update'>;
  readonly familiarLaunch = new FamiliarAdmission(
    (request) => this.admit(request),
    () => this.live?.(),
    () => [this.store.root, this.directory],
  );
  private timer?: ReturnType<typeof setInterval>;
  private operations: Promise<void> = Promise.resolve();
  private refreshing?: {
    active: Activation;
    project: string;
    promise: Promise<void>;
  };
  /** project reads run one at a time, so their results land in start order. */
  private projecting?: { promise: Promise<void>; cancel(): void };
  private revision = 0;
  private mutationRevision = 0;
  private ledgerObservation = 0;
  private discoveryFailure = 0;
  private view?: {
    active: Activation;
    project: string;
    discovery: Discovery;
  };
  private ledger?: LedgerView;
  private failures = new Map<FailureSource, Failure>();
  private turn?: SelectionScope;
  /** the latest turn offered the phase command; a run the native agent starts on its own after it may still use it. */
  private phaseTurn?: string;
  private cancellations = new Map<string, SelectionScope>();
  private claimReleases = new Set<string>();
  /** suggestions left in an earlier project, by claim id; the rest of the conversation's claims stay. */
  private suggestionReleases = new Map<string, ClaimOwner>();
  private maintaining?: Promise<void>;
  private ending = false;
  private closed = false;

  private constructor(
    private readonly store: StateStore,
    private readonly memory: Memory,
    private readonly registry: CoordinationStore,
    private readonly directory: string,
    private readonly prefix: (
      binding: ControlBinding,
      arbitrated: boolean,
    ) => string,
    private readonly process: ProcessIdentity,
    private readonly assign: typeof assignGitHubTask,
    ownership: typeof readGitHubOwnership,
  ) {
    this.presence = new PresencePublisher({
      registry,
      process,
      state: () => this.state,
      branch: () => this.repository?.branch,
      active: () => this.active,
      closed: () => this.closed,
      ending: () => this.ending,
      failed: (error) => this.fail('presence', error),
      written: () => {
        this.failures.delete('presence');
        this.publish(this.snapshot);
      },
      failure: () => this.failures.has('presence'),
    });

    this.writes = new QueuedWrites({
      registry,
      serialize: (work) => this.serialize(work),
      failed: (error) => this.fail('queued-writes', error),
      flushed: () => this.recover('queued-writes'),
    });

    this.transfers = new TransferResponder({
      registry,
      work: this.work,
      serialize: (work) => this.serialize(work),
      change: (work, verify) => this.change(undefined, work, verify),
      admit: () => this.admit(),
      state: () => this.state,
      refresh: () => this.refresh(),
      admitted: (active) =>
        this.active === active &&
        active.accepting &&
        active.publishing &&
        !this.ending &&
        !this.closed,
      failed: (error) => this.fail('handover', error),
      recovered: () => this.recover('handover'),
    });

    this.control = {
      registry,
      store,
      process,
      assign,
      ownership,
      work: this.work,
      state: () => this.state,
      turn: () => this.turn,
      presenceFailure: () => this.failures.get('presence')?.message,
      failed: (error) => this.fail('selection', error),
      admit: (request) => this.admit(request),
      readLedger: (state) => this.readLedger(state),
      change: (state, work, verify) => this.change(state, work, verify),
      observe: (state) => this.observe(state),
      requestSnapshot: (active, state) => this.requestSnapshot(active, state),
      refreshProject: (active, deadline) =>
        this.refreshProject(active, deadline),
      retireProject: (active, state) => this.retireProject(active, state),
    };

    this.events = new ConversationEvents(
      registry,
      {
        scope: () => this.active && activationOwner(this.active),
        claims: () => this.ledger?.ledger.claims ?? [],
        fail: (source, error) => this.fail(source, error),
        read: (sources, notify) => {
          for (const source of sources) this.failures.delete(source);

          if (sources.includes('peer-requests'))
            this.failures.delete('peer-admission');

          this.publish(this.snapshot);

          if (notify) for (const listener of this.listeners) listener();
        },
      },
      {
        closed: () => this.closed,
        serialize: (work) => this.serialize(work),
        recipients: async (project, source, deadline) => {
          const active = this.active;

          if (active?.conversation.id === source)
            await this.refreshProject(active, deadline);

          const discovery = await this.discover(++this.revision, deadline);

          return conversationsIn(this.memory, discovery, project, deadline);
        },
        refresh: () => this.refreshEvents(),
      },
    );
  }

  static async open(
    store: StateStore,
    memory: Memory,
    directory: string,
    prefix: (binding: ControlBinding, arbitrated: boolean) => string,
    assign: typeof assignGitHubTask = assignGitHubTask,
    ownership: typeof readGitHubOwnership = readGitHubOwnership,
  ): Promise<SessionCoordination> {
    const identity = await identifyProcess(process.pid);

    if (!identity) throw new Error('Witch process identity is unavailable.');

    const registry = await CoordinationStore.open(store);

    const coordination = new SessionCoordination(
      store,
      memory,
      registry,
      directory,
      prefix,
      identity,
      assign,
      ownership,
    );

    const slow = controlTimingLog(
      store,
      (error) => coordination.fail('control-timing', error),
      () => coordination.recover('control-timing'),
    );

    coordination.host = await ControlHost.open(
      directory,
      (request) => coordination.handle(request),
      (error) => coordination.fail('control', error),
      () => coordination.recover('control'),
      { arbitrated: true, concurrent: controlConcurrency, slow: slow('task') },
    );

    try {
      coordination.familiarHost = await ControlHost.open(
        join(directory, 'familiars'),
        (request) =>
          dispatchFamiliar(
            request,
            coordination.ending || coordination.closed
              ? undefined
              : coordination.state?.conversation?.id,
            coordination.ownFamiliars,
            () => coordination.admit(request),
            () => coordination.live?.(),
            dirname(coordination.host.directory),
          ),
        (error) => coordination.fail('familiar-control', error),
        () => coordination.recover('familiar-control'),
        { concurrent: familiarConcurrency, slow: slow('familiar') },
      );

      const saved = await registry.savedQueuedWrites();
      saved.forEach((batch) => coordination.writes.restore(batch));
    } catch (error) {
      const { host, familiarHost } = coordination;
      await Promise.allSettled([host.close(), familiarHost?.close()]);

      throw error;
    }

    void coordination.writes.flush();
    coordination.timer = setInterval(() => coordination.tick(), 2000);
    coordination.timer.unref();

    return coordination;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };

  /** the conversation's live session, which receives its familiars' reports; `undefined` once it closes. */
  attach(
    live: (() => AgentSession | undefined) | undefined,
    saveWork?: () => Promise<void>,
  ): void {
    this.live = live;

    if (saveWork) this.saveWork = saveWork;
  }

  familiarBinding(): ControlBinding {
    return { ...this.admit().binding, directory: this.familiarHost.directory };
  }

  commandPrefixes() {
    return {
      control: this.prefix(this.admit().binding, true),
      familiar: this.prefix(this.familiarBinding(), false),
    };
  }

  familiarLaunchCommand(turn: string): string | undefined {
    if (this.turn?.turn === turn && this.familiarLaunch.accepting)
      return `${this.commandPrefixes().control} --launch-familiar ${turn} --message`;
  }

  async activate(
    conversation: Conversation,
    project: string,
  ): Promise<ControlBinding> {
    if (this.ending || this.closed) throw new Error('Coordination is closing.');

    if (
      this.active?.accepting &&
      this.active.conversation.id === conversation.id &&
      this.active.project === project
    )
      return this.active.binding;

    if (this.active) await this.deactivate();

    const config = await this.memory
      .configPath(conversation.cwd)
      .catch(() => undefined);

    const activation = randomUUID();
    const release = await this.registry.holdActivation(activation);

    const active: Activation = {
      conversation,
      project,
      binding: {
        directory: this.directory,
        conversation: conversation.id,
        activation,
      },
      openedAt: this.state?.openedAt ?? Date.now(),
      accepting: false,
      publishing: true,
      release,
      config,
    };

    this.active = active;
    this.view = undefined;
    this.ledger = undefined;
    this.publish(emptySnapshot);

    try {
      const deadline = Date.now() + activationBudget;
      const state: RequestState = { deadline };

      for (const claim of await this.registry.claims(deadline)) {
        if (claim.owner.conversation === conversation.id && !claim.process)
          await this.registry.adoptClaim(
            claim.owner,
            this.process,
            deadline,
            async () => {
              if (this.ending || this.closed || this.active !== active)
                throw new Error('Coordination is closing.');
            },
          );

        // restart must recover releases for conversations this process has already left.
        if (
          claim.owner.conversation !== conversation.id &&
          sameProcess(claim.process, this.process) &&
          !(await this.registry.conversationOpen(claim.owner, deadline))
        )
          this.claimReleases.add(claim.owner.conversation);
      }

      await this.retireProject(active, state);
      await this.presence.publish(active);

      if (this.ending || this.closed)
        throw new Error('Coordination is closing.');

      active.accepting = true;
      this.failures.delete('project');
      this.updateRepository(this.repository);
      await this.inspect();

      return active.binding;
    } catch (error) {
      await this.deactivate().catch(() => {});

      throw error;
    }
  }

  /** returns a way to restore this activation's prior admission if the transition defers after draining. */
  async quiesce(): Promise<() => void> {
    const active = this.active;
    const accepting = active?.accepting ?? false;

    if (active) active.accepting = false;

    this.familiarLaunch.revoke();
    await this.operations;
    await this.host.drain();
    await this.familiarHost.drain();

    return () => {
      if (active && this.active === active && !this.ending && !this.closed)
        active.accepting = accepting;
    };
  }

  async deactivate(): Promise<void> {
    const active = this.active;

    if (!active) return;

    const quiescing = Promise.all([this.endTurn(), this.quiesce()]);
    this.preview.clear();
    active.publishing = false;
    this.presence.cancel();
    let failure: unknown;

    try {
      await quiescing;

      const queued = await (this.ending
        ? this.writes.last()
        : this.writes.flush());

      await this.presence.idle();
      const presence = this.failures.get('presence');

      if (presence) failure = new Error(presence.message);
      else if (this.ending) failure = queued;
    } catch (error) {
      failure = error;
    }

    try {
      await this.registry.removePresence(
        active.conversation.id,
        active.binding.activation,
      );
    } catch (error) {
      failure ??= error;
    } finally {
      await active.release().catch((error: unknown) => {
        failure ??= error;
      });

      if (this.active === active) this.active = undefined;

      this.events.forgetPauses();
      this.presence.reset();
    }

    if (failure !== undefined) throw failure;
  }

  update(snapshot: Snapshot): void {
    this.state = snapshot;
    this.familiarLaunch.observe(snapshot);

    if (snapshot.phase === 'closing') {
      this.ending = true;

      if (this.active) this.active.accepting = false;
    }

    this.presence.schedule();
  }

  observedPullRequest(project: string, bound = false) {
    return pullRequestForStatus(this.repository, project, bound);
  }

  updateRepository(repository: Repository | undefined): void {
    this.repository = repository;

    if (this.state) this.update(this.state);

    const active = this.active;

    if (!active?.accepting || !repository) return;

    if (this.work.opened(this.snapshot.ownClaim).length)
      for (const listener of this.listeners) listener();

    this.events.observeRepository(active.conversation.id, repository);
  }

  /** a committed attempt can't be retried, so report a lock close error and keep the batch if admission still holds. */
  async beginAnswer(): Promise<PeerRequest[]> {
    try {
      return await this.serialize(async () => {
        const active = this.admit();
        const scope = activationOwner(active);
        const current = () => this.current(active, scope.project);
        const deadline = Date.now() + transactionBudget;

        const { attempted, requests } = await this.change(
          undefined,
          (verify) =>
            this.registry.attemptPeerRequests(
              scope.project,
              scope.conversation,
              deadline,
              verify,
              (error) => this.fail('peer-lock', error),
            ),
          async () => {
            this.admit();
            const read = this.refreshProject(active, deadline);
            await beforeDeadline(read, deadline);
            this.admit();

            if (!current())
              throw new Error(
                'The conversation changed before its peer requests were admitted.',
              );
          },
        );

        if (!active.accepting || !current()) return [];

        this.events.recordRequests(scope, requests);

        return attempted;
      });
    } catch (error) {
      this.fail('peer-admission', error);

      return [];
    }
  }

  answerPeers(answers: readonly PeerAnswer[]): Promise<void> {
    return this.serialize(async () => {
      const { id } = this.admit().conversation;
      const deadline = Date.now() + transactionBudget;
      const warn = (error: unknown) => this.fail('peer-lock', error);

      try {
        await this.registry.answerPeers(id, answers, deadline, true, warn);
      } catch (error) {
        if (!(error instanceof DeadlineExpired)) throw error;

        // the turn spent the request's one attempt, so its answers wait for the next tick instead of being dropped
        return this.writes.push({ conversation: id, kind: 'answer', answers });
      }

      await this.refreshEvents();
    });
  }

  /** takes the conversation from the caller, since `/clear` and runtime switches leave coordination briefly inactive. */
  confirmPause(conversation: string, pause: string): void {
    this.writes.queue({ conversation, kind: 'confirm', pauses: [pause] });
  }

  resumePauses(conversation: string, pauses: string[]): void {
    this.writes.queue({ conversation, kind: 'resume', pauses });
  }

  beginTurn(turn: string, familiarLaunch = false, phaseAllowed = false): void {
    this.phaseTurn = phaseAllowed ? turn : undefined;
    const active = this.admit();
    this.familiarLaunch.begin(familiarLaunch);

    this.turn = {
      owner: activationOwner(active),
      activation: active.binding.activation,
      turn,
    };
  }

  endTurn(turn?: string): Promise<void> {
    this.revokeTurn(turn);

    return this.serialize(() => this.finishCleanup()).catch(
      (error: unknown) => {
        // the cancellation stays queued for the next tick
        if (!(error instanceof DeadlineExpired)) throw error;
      },
    );
  }

  private revokeTurn(turn?: string): void {
    // an id-less revoke (a stop, deactivation, or a project change during a turn) ends phase access too
    if (turn === undefined) this.phaseTurn = undefined;

    if (this.turn && (turn === undefined || this.turn.turn === turn)) {
      this.familiarLaunch.revoke();
      this.cancellations.set(this.turn.turn, this.turn);
      this.turn = undefined;
    }
  }

  /** drain releases before reactivation so a retry cannot remove a newer claim. */
  private async finishCleanup(state?: RequestState): Promise<void> {
    try {
      for (const [id, scope] of this.cancellations) {
        await this.change(state, (verify) =>
          this.registry.cancelSelection(
            scope,
            undefined,
            state?.deadline ?? Date.now() + transactionBudget,
            verify,
          ),
        );

        this.cancellations.delete(id);
      }

      for (const conversation of this.claimReleases) {
        const claim = (await this.readLedger(state)).ledger.claims.find(
          (claim) => claim.owner.conversation === conversation,
        );

        if (claim)
          await this.change(state, (verify) =>
            this.registry.releaseConversation(
              claim.owner,
              this.process,
              state?.deadline ?? Date.now() + transactionBudget,
              verify,
            ),
          );

        this.claimReleases.delete(conversation);
      }

      for (const [id, owner] of this.suggestionReleases) {
        await this.change(state, (verify) =>
          this.registry.releaseSuggestion(
            owner,
            id,
            state?.deadline ?? Date.now() + transactionBudget,
            verify,
          ),
        );

        this.suggestionReleases.delete(id);
      }

      this.failures.delete('selection');
    } catch (error) {
      this.fail('selection', error);

      throw error;
    }
  }

  private maintain(): Promise<void> {
    if (
      this.closed ||
      (!this.cancellations.size &&
        !this.claimReleases.size &&
        !this.suggestionReleases.size)
    )
      return Promise.resolve();

    this.maintaining ??= this.serialize(() => this.finishCleanup())
      .catch(() => {})
      .finally(() => {
        this.maintaining = undefined;
      });

    return this.maintaining;
  }

  releaseConversation(conversation: string): Promise<void> {
    this.claimReleases.add(conversation);

    return this.serialize(() => this.finishCleanup()).catch(
      (error: unknown) => {
        // the release stays queued for the next activation or tick; closing has neither
        if (this.closed || !(error instanceof DeadlineExpired)) throw error;
      },
    );
  }

  private async retireProject(
    active: Activation,
    state?: RequestState,
  ): Promise<void> {
    if (this.turn && this.turn.owner.project !== active.project)
      this.revokeTurn();

    await this.finishCleanup(state);

    const { suggestion } = ownEntries(
      (await this.readLedger(state)).ledger.claims,
      active.conversation.id,
    );

    if (suggestion && suggestion.owner.project !== active.project) {
      this.suggestionReleases.set(suggestion.id, suggestion.owner);
      await this.finishCleanup(state);
    }
  }

  async context(project?: string): Promise<{
    instructions: string;
    context: string;
    snapshot: CoordinationSnapshot;
  }> {
    const active = this.admit();
    let moved: string[] = [];

    try {
      await this.serialize(async () => {
        // a turn's own read stands in for another while it matches and no read failed
        if (project !== active.project || this.failures.has('project'))
          await this.refreshProject(active, Date.now() + serializedReadBudget);

        const state: RequestState = {};
        await this.retireProject(active, state);

        moved = movedNotices(
          (await this.readLedger(state)).ledger,
          active.conversation.id,
        );
      });
    } catch {
      // the recorded error withholds new work while the agent can still explain or finish its existing task
    }

    const snapshot = await this.inspect();
    this.admit();

    return {
      instructions: coordinationInstructions(
        snapshot,
        this.commandPrefixes().control,
      ),
      context: coordinationContext(
        snapshot,
        moved,
        this.turn?.turn,
        this.work.opened(snapshot.ownClaim),
      ),
      snapshot,
    };
  }

  async releaseTask(): Promise<void> {
    const active = this.admit();
    checkTaskRelease(this.state, true);

    await this.serialize(async () => {
      const state: RequestState = {};

      // the active claim goes first, so its refusal leaves the suggestion too
      const owned = ownEntries(
        (await this.readLedger(state)).ledger.claims,
        active.conversation.id,
      );

      for (const claim of [owned.active, owned.suggestion])
        if (claim)
          await this.dispatchUser(
            active,
            { kind: 'release', claim: claim.id },
            10_000,
            state,
          );
    });
  }

  async takeTask(reference: string, timeout = 10_000): Promise<void> {
    const active = this.admit();
    checkTaskTake(this.state);

    await this.serialize(() =>
      this.dispatchUser(
        active,
        { kind: 'take', input: { reference } },
        timeout,
      ),
    );
  }

  private dispatchUser(
    active: Activation,
    action: CoordinationAction,
    timeout: number,
    state?: RequestState,
  ): Promise<ControlOutcome> {
    return dispatchControl(
      this.control,
      {
        id: randomUUID(),
        version: 1,
        conversation: active.conversation.id,
        activation: active.binding.activation,
        deadline: Date.now() + timeout,
        action,
      },
      true,
      state,
    );
  }

  async close(options: { restart?: boolean } = {}): Promise<void> {
    this.ending = true;
    this.closed = true;
    clearInterval(this.timer);

    try {
      try {
        await this.deactivate();
        const queued = await this.writes.last();

        if (queued) throw queued;
      } finally {
        try {
          await this.writes.keep();
        } finally {
          if (!options.restart && this.state?.conversation)
            await this.releaseConversation(this.state.conversation.id);
        }
      }
    } finally {
      await Promise.all([this.host.close(), this.familiarHost.close()]);

      await Promise.all([
        this.refreshing?.promise,
        this.events.pending,
        this.projecting?.promise,
      ]);
    }
  }

  private admit(request?: ControlRequest): Activation {
    const active = this.active;

    if (
      !active?.accepting ||
      this.ending ||
      this.closed ||
      (request &&
        (request.conversation !== active.conversation.id ||
          request.activation !== active.binding.activation))
    )
      throw new Error(
        'This control activation is no longer current. Use the prefix from the current Witch context.',
      );

    if (request) checkDeadline(request.deadline);

    return active;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.operations.then(work);

    this.operations = operation.then(
      () => {},
      () => {},
    );

    return operation;
  }

  private async readLedger(state?: RequestState): Promise<LedgerView> {
    if (state?.ledger) return state.ledger;

    const active = this.active;
    const project = active?.project;
    const priorLockError = this.failures.get('peer-lock');
    let revision = 0;

    const accept = () => {
      if (!this.current(active, project)) return false;

      // lock acquisition failures have no locked observation.
      const observed = revision || ++this.revision;

      if (observed <= this.ledgerObservation) return false;

      this.ledgerObservation = observed;

      return true;
    };

    try {
      const ledger = await this.registry.state(
        state?.deadline ?? Date.now() + transactionBudget,
        () => {
          revision = ++this.revision;
        },
      );

      if (accept()) {
        this.failures.delete('ledger');

        // a read already in flight when the lock failed cannot confirm recovery.
        if (priorLockError && priorLockError === this.failures.get('peer-lock'))
          this.failures.delete('peer-lock');

        if (active) this.transfers.answer(active, ledger);
      }

      const value = { revision, ledger };

      if (state) state.ledger = value;

      return value;
    } catch (error) {
      if (accept()) this.fail('ledger', error);

      throw error;
    }
  }

  private async change<T>(
    state: RequestState | undefined,
    work: (verify: Verify) => Promise<T>,
    verify: Verify = async () => {},
  ): Promise<T> {
    let committed: LedgerView | undefined;

    try {
      const result = await work(async (value) => {
        // ledger reads after this revision wait for the transaction to release its lock.
        this.mutationRevision = this.ledgerObservation = ++this.revision;
        this.failures.delete('ledger');
        committed = { revision: this.mutationRevision, ledger: value };
        await verify(value);
      });

      if (committed) {
        if (!this.ledger || committed.revision > this.ledger.revision)
          this.ledger = committed;

        const view = this.view;

        // a read that runs out of time after this would otherwise leave a claim handed over here showing as owned
        if (view && this.current(view.active, view.project))
          this.updateView(view.active, view.project, view.discovery, committed);

        if (state) state.ledger = this.ledger;
      }

      return result;
    } catch (error) {
      if (state) state.ledger = undefined;

      throw error;
    }
  }

  private observe(state: RequestState): Promise<Discovery> {
    if (!state.discovery) {
      const revision = ++this.revision;

      state.discovery = {
        revision,
        promise: this.discover(revision, state.deadline),
      };
    }

    return state.discovery.promise;
  }

  private async requestSnapshot(
    active: Activation,
    state: RequestState,
  ): Promise<CoordinationSnapshot> {
    const discovery = this.observe(state).catch((error: unknown) => {
      this.failDiscovery(error, state.discovery!.revision);

      throw error;
    });

    const [ledger, observed] = await Promise.all([
      this.readLedger(state),
      discovery,
    ]);

    const snapshot = this.updateView(active, active.project, observed, ledger);

    return { ...snapshot, error: this.error };
  }

  private updateView(
    active: Activation,
    project: string,
    discovery: Discovery,
    ledger?: LedgerView,
  ): CoordinationSnapshot {
    if (!this.current(active, project)) return this.snapshot;

    const previous =
      this.view?.active === active && this.view.project === project
        ? this.view
        : undefined;

    this.view = {
      active,
      project,
      discovery:
        previous && previous.discovery.revision > discovery.revision
          ? previous.discovery
          : discovery,
    };

    // an invalidated ledger could erase a committed claim.
    if (!ledger) return this.snapshot;

    if (!this.ledger || ledger.revision > this.ledger.revision)
      this.ledger = ledger;

    if (this.view.discovery.revision > this.discoveryFailure)
      this.failures.delete('discovery');

    this.publish(
      projectDiscovery(
        active.conversation.id,
        project,
        this.view.discovery,
        this.ledger.ledger,
      ),
    );

    return this.snapshot;
  }

  private handle(request: ControlRequest): Promise<ControlOutcome> {
    if (isFamiliarAction(request.action))
      return Promise.resolve({
        kind: 'error',
        message: 'Use the familiar reporting mailbox for this action.',
      });

    const action = request.action;

    if (action.kind === 'phase') {
      this.admit(request);

      if (
        request.version !== 2 ||
        !this.requestPhase ||
        action.turn !== this.phaseTurn
      )
        throw new Error('A phase change requires the current user turn.');

      return Promise.resolve(this.requestPhase(action.phase));
    }

    if (action.kind === 'launch-familiar')
      return this.familiarLaunch.request(
        request,
        action,
        this.turn?.turn,
        this.router,
      );

    if (
      action.kind === 'preview' ||
      action.kind === 'preview-status' ||
      action.kind === 'preview-close'
    ) {
      this.admit(request);

      return Promise.resolve(this.preview.answer(action));
    }

    if (isReviewAction(action)) {
      this.admit(request);

      if (!this.requestReview)
        throw new Error('This Witch cannot run reviews.');

      return Promise.resolve(
        this.requestReview(action.files, request.deadline, action),
      ).then(() => ({ kind: 'review', admitted: true }));
    }

    if (request.action.kind === 'route') {
      this.admit(request);

      if (!this.router) throw new Error('This Witch cannot route work.');

      return this.router(request.action);
    }

    return (
      answerUnserialized(this.control, request) ??
      this.serialize(() => dispatchControl(this.control, request, false))
    );
  }

  /** don't await the refreshes this starts. verification can hold the ledger lock they need. */
  private async refreshProject(active: Activation, deadline?: number) {
    const previous = this.projecting;
    const controller = new AbortController();
    const { signal } = controller;
    const delay = remaining(deadline);

    const cancel = () => {
      previous?.cancel();
      controller.abort(new DeadlineExpired());
    };

    const timer = delay === undefined ? undefined : setTimeout(cancel, delay);
    const finished = Promise.withResolvers<void>();
    const pending = { promise: finished.promise, cancel };
    let git: Promise<unknown> | undefined;
    const track = (read: Promise<unknown>) => (git = read);
    this.projecting = pending;

    try {
      await previous?.promise;
      const { cwd } = active.conversation;

      const { project } = await interruptibleRead(
        () => this.memory.scopePaths(cwd, signal, track),
        signal,
      );

      signal.throwIfAborted();
      remaining(deadline);

      if (this.active !== active || !active.publishing || this.closed) return;

      const changed = active.project !== project;
      active.project = project;

      if (this.turn && this.turn.owner.project !== project) this.revokeTurn();

      this.failures.delete('project');

      if (this.state) this.update(this.state);

      if (changed) {
        void this.refresh();
        void this.refreshEvents();
      }
    } catch (error) {
      // only the Git child needs to finish before another read starts.
      if (signal.aborted) await git?.catch(() => {});

      if (this.active === active && active.publishing && !this.closed)
        this.fail('project', error);

      throw error;
    } finally {
      clearTimeout(timer);
      finished.resolve();

      if (this.projecting === pending) this.projecting = undefined;
    }
  }

  /** starts its refreshes synchronously, so a caller can read `refreshing` as soon as it returns. */
  private tick(): void {
    this.host.sample();
    this.familiarHost.sample();
    void this.maintain();
    void this.writes.flush();
    void this.presence.retry();
    void this.events.publishMerges();
    const active = this.active;

    if (!active?.publishing || this.closed) return;

    this.rescope(active);
    this.reread(active);
  }

  private rescope(active: Activation): void {
    // a hung Git would otherwise queue a read for every tick while a project failure stands
    if (active.rescoping) return;

    const stamp = configStamp(active.config);

    if (stamp === active.configured && !this.failures.has('project')) return;

    active.configured = stamp;
    active.rescoping = true;

    void this.refreshProject(active)
      .catch(() => {})
      .finally(() => {
        active.rescoping = false;
      });
  }

  /** a refresh started while another runs would join it and miss what changed since it read, so the next tick decides. */
  private reread(active: Activation): void {
    if (this.refreshing || this.events.pending) return;

    const signature = this.registry.signature();
    const now = performance.now();

    const minute =
      active.rereadAt === undefined || now - active.rereadAt >= rereadInterval;

    if (
      signature !== undefined &&
      signature === active.observed &&
      !minute &&
      !(
        [
          'discovery',
          'ledger',
          'peer-lock',
          'merge-events',
          'peer-requests',
          'pauses',
          'queued-writes',
        ] as const satisfies readonly FailureSource[]
      ).some((key) => this.failures.has(key))
    )
      return;

    active.observed = signature;
    active.rereadAt = now;
    const ledger = this.ledger;

    void this.refresh().then(() => {
      // a refresh that accepted no newer ledger leaves the ledger unread, so the next tick tries again
      if (this.ledger === ledger && active.observed === signature)
        active.observed = undefined;
    });

    void this.refreshEvents();

    // a repository created or moved after activation has no config to stamp yet
    if (
      minute &&
      (active.configured === 'none' || active.configured === 'missing')
    )
      void this.memory.configPath(active.conversation.cwd).then(
        (config) => {
          if (this.active === active) active.config = config;
        },
        () => {},
      );
  }

  private async inspect(): Promise<CoordinationSnapshot> {
    await Promise.all([this.refreshing?.promise, this.events.pending]);
    await Promise.all([this.refresh(), this.refreshEvents()]);

    return this.snapshot;
  }

  private refresh(): Promise<void> {
    const active = this.active;

    if (!active?.publishing || this.closed) return Promise.resolve();

    const project = active.project;

    if (this.refreshing)
      return this.refreshing.active === active &&
        this.refreshing.project === project
        ? this.refreshing.promise
        : this.refreshing.promise.then(() => this.refresh());

    const revision = ++this.revision;
    const current = () => this.current(active, project);

    const discovery = this.discover(revision).catch((error: unknown) => {
      if (current()) this.failDiscovery(error, revision);
    });

    const promise = Promise.all([
      this.readLedger().catch(() => undefined),
      discovery,
    ])
      .then(([read, discovery]) => {
        if (!current() || !discovery) return;

        // a failed read leaves the last accepted ledger standing, so the peers found still show
        const ledger = read ?? this.ledger;

        const consistent =
          ledger !== undefined &&
          (ledger === this.ledger ||
            ledger.revision > this.mutationRevision ||
            (this.ledger !== undefined &&
              this.ledger.revision > ledger.revision));

        this.updateView(
          active,
          project,
          discovery,
          consistent ? ledger : undefined,
        );
      })
      .finally(() => {
        this.refreshing = undefined;
      });

    this.refreshing = { active, project, promise };

    return promise;
  }

  private refreshEvents(): Promise<void> {
    const active = this.active;

    if (!active?.publishing || this.closed) return Promise.resolve();

    const scope = activationOwner(active);

    return this.events.refresh(active, scope, () =>
      this.current(active, scope.project),
    );
  }

  /** whether `active` is still the publishing activation, on the project the caller captured. */
  private current(
    active: Activation | undefined,
    project: string | undefined,
  ): boolean {
    return (
      !!active &&
      this.active === active &&
      active.project === project &&
      active.publishing &&
      !this.closed
    );
  }

  async routingDemand(deadline: number): Promise<Demand> {
    const active = this.admit();
    const discovery = await this.discover(++this.revision, deadline);

    if (this.admit() !== active)
      throw new Error(
        'The conversation changed while reading routing workload.',
      );

    return collectDemand(discovery, this.presence.record(active));
  }

  private discover(revision: number, deadline?: number): Promise<Discovery> {
    // this process holds its publishing activation's lock, so only the others need the lock query
    const held = this.active?.publishing
      ? this.active.binding.activation
      : undefined;

    return discover(
      { registry: this.registry, store: this.store, memory: this.memory },
      revision,
      held,
      deadline,
    ).catch((error: unknown) => {
      throw probeFailure(error, deadline);
    });
  }

  private recover(source: FailureSource): void {
    if (this.failures.delete(source)) this.publish(this.snapshot);
  }

  private fail(source: FailureSource, error: unknown): void {
    this.failures.set(source, {
      message: errorMessage(error),
      expired: error instanceof DeadlineExpired,
    });

    this.publish(this.snapshot);
  }

  private get error(): string | undefined {
    const shown = [...this.failures.values()]
      .filter(({ expired }) => !expired)
      .map(({ message }) => message);

    return shown.join('\n') || undefined;
  }

  private failDiscovery(error: unknown, revision: number): void {
    if (
      revision < this.discoveryFailure ||
      (this.view && this.view.discovery.revision > revision)
    )
      return;

    this.discoveryFailure = revision;
    this.fail('discovery', error);
  }

  private publish(snapshot: CoordinationSnapshot): void {
    if (this.closed) return;

    const next = { ...snapshot, error: this.error };

    if (JSON.stringify(next) === JSON.stringify(this.snapshot)) return;

    this.snapshot = next;

    for (const listener of this.listeners) listener();
  }
}
