import { pullRequestIdentity } from '../repository/pull-requests.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isFamiliarAction } from '../../agents/familiar-report.js';
import { errorMessage } from '../../errors.js';
import type { assignGitHubTask } from './github-assignment.js';
import type { ReadOwnership } from './github-ownership.js';
import { recordTaskAssignment } from './github-assignment.js';
import {
  beforeDeadline,
  checkDeadline,
  DeadlineExpired,
  LedgerWritten,
  transactionBudget,
  type CoordinationStore,
  type Ledger,
  type Verify,
} from '../../persistence/coordination.js';
import { ClaimConflict, ownEntries } from '../../persistence/claim-ledger.js';
import { NotHandled, replyMargin } from '../../persistence/control.js';
import type {
  ControlOutcome,
  ControlRequest,
} from '../../persistence/control.js';
import type { StateStore } from '../../persistence/store.js';
import {
  openedPullRequest,
  type PullRequestWork,
} from './pull-request-work.js';
import type { Activation, LedgerView, RequestState } from './activation.js';
import {
  checkTaskChoice,
  checkTaskRelease,
  checkTaskTake,
  conversationSummarySchema,
  isReviewAction,
  sessionList,
  taskReference,
  unregisteredList,
  type ClaimOwner,
  type ClaimInput,
  type CoordinationAction,
  type CoordinationSnapshot,
  type SelectionScope,
  type TaskClaim,
  type TransferTarget,
} from './coordination-state.js';
import { projectDiscovery, type Discovery } from './discovery.js';
import { isPeerAction, peerOutcome } from './peer-requests.js';
import {
  isPauseAction,
  pauseRecipients,
  pauseStatuses,
  type Pause,
  type PauseAction,
} from './pauses.js';
import type { Snapshot } from '../snapshot.js';
import type { ProcessIdentity } from '../state.js';
import {
  awaitTransfer,
  takeReference,
  TransferUnavailable,
} from './task-transfer.js';

export function controlConcurrency(request: ControlRequest): boolean | string {
  if (request.version !== 2) return false;

  if (request.action.kind === 'launch-familiar') return request.action.kind;

  return request.action.kind === 'peers' || request.action.kind === 'ownership';
}

export interface DispatchHost {
  readonly registry: CoordinationStore;
  readonly store: StateStore;
  readonly process: ProcessIdentity;
  readonly assign: typeof assignGitHubTask;
  readonly ownership: ReadOwnership;
  readonly work: PullRequestWork;
  state(): Snapshot | undefined;

  turn(): SelectionScope | undefined;

  presenceFailure(): string | undefined;

  /** records a failed cleanup after the action, as the selection failure. */
  failed(error: unknown): void;

  admit(request?: ControlRequest): Activation;

  readLedger(state?: RequestState): Promise<LedgerView>;

  change<T>(
    state: RequestState | undefined,
    work: (verify: Verify) => Promise<T>,
    verify?: Verify,
  ): Promise<T>;

  observe(state: RequestState): Promise<Discovery>;

  requestSnapshot(
    active: Activation,
    state: RequestState,
  ): Promise<CoordinationSnapshot>;

  refreshProject(active: Activation, deadline?: number): Promise<void>;

  retireProject(active: Activation, state?: RequestState): Promise<void>;
}

function selectionScope(
  host: DispatchHost,
  active: Activation,
  turn?: string,
): SelectionScope {
  const scope = host.turn();

  if (
    !scope ||
    scope.activation !== active.binding.activation ||
    scope.owner.project !== active.project ||
    (turn !== undefined && scope.turn !== turn)
  )
    throw new Error('This selection turn is no longer current.');

  return scope;
}

/** agent actions whose own ledger writes all go through `applying`, so an error before one resolves left nothing applied. */
const classified = new Set<string>([
  'claim',
  'release',
  'release-references',
  'recommend',
  'select-next',
]);

/** marks the request applied once its own registry call resolves or fails after writing, before `host.change` updates its views. */
function applying<T>(
  state: RequestState,
  work: (check: Verify) => Promise<T>,
): (check: Verify) => Promise<T> {
  return async (check) => {
    try {
      const result = await work(check);
      state.applied = true;

      return result;
    } catch (error) {
      if (error instanceof LedgerWritten) state.applied = true;

      throw error;
    }
  };
}

/** admits a request answered outside SessionCoordination.serialize. */
function admitUnserialized(host: DispatchHost, request: ControlRequest) {
  try {
    return host.admit(request);
  } catch (error) {
    // the request waited in the mailbox past its deadline, so nothing ran
    if (error instanceof DeadlineExpired && request.version === 2)
      throw new NotHandled();

    throw error;
  }
}

/**
 * answers a version 2 peers request outside SessionCoordination.serialize, so work stalled there can't hold it.
 * each read gives up at the request's deadline, and each ledger attempt holds the lock no longer than the tick's refresh does.
 */
async function answerPeers(
  host: DispatchHost,
  request: ControlRequest,
): Promise<ControlOutcome> {
  const active = admitUnserialized(host, request);
  const { deadline } = request;
  const state: RequestState = { deadline };

  const bounded = async <T>(read: Promise<T>, name: string): Promise<T> => {
    try {
      const value = await beforeDeadline(read, deadline);
      checkDeadline(deadline);

      return value;
    } catch (error) {
      if (!(error instanceof DeadlineExpired) && Date.now() < deadline)
        throw error;

      throw new Error(
        `Peers were not read before the deadline: ${name} did not finish.`,
        { cause: error },
      );
    }
  };

  const ledger = async () => {
    for (;;) {
      try {
        return await host.readLedger({
          deadline: Math.min(deadline, Date.now() + transactionBudget),
        });
      } catch (error) {
        if (!(error instanceof DeadlineExpired) || Date.now() >= deadline)
          throw error;
      }
    }
  };

  // started beside the ledger read; the snapshot reuses it and records its failure
  host.observe(state).catch(() => {});
  state.ledger = await bounded(ledger(), 'the ledger read');

  const snapshot = await bounded(
    host.requestSnapshot(active, state),
    'session discovery',
  );

  if (snapshot.error) throw new Error(snapshot.error);

  return { kind: 'peers', snapshot };
}

async function answerOwnership(
  host: DispatchHost,
  request: ControlRequest,
  repository: string,
): Promise<ControlOutcome> {
  const active = admitUnserialized(host, request);

  return {
    kind: 'ownership',
    repository,
    ...(await host.ownership(
      repository,
      active.conversation.cwd,
      request.deadline - replyMargin,
    )),
  };
}

/** answers the requests that skip SessionCoordination.serialize, or returns nothing for the others. */
export function answerUnserialized(
  host: DispatchHost,
  request: ControlRequest,
): Promise<ControlOutcome> | undefined {
  const { action } = request;

  if (action.kind === 'ownership')
    return answerOwnership(host, request, action.repository);

  if (action.kind === 'peers' && request.version === 2)
    return answerPeers(host, request);
}

export function dispatchUser(
  host: DispatchHost,
  active: Activation,
  action: CoordinationAction,
  timeout: number,
  state?: RequestState,
): Promise<ControlOutcome> {
  return dispatchControl(
    host,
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

export async function releaseUserTask(host: DispatchHost, active: Activation) {
  const state: RequestState = {};

  // the active claim goes first, so its refusal leaves the suggestion too
  const owned = ownEntries(
    (await host.readLedger(state)).ledger.claims,
    active.conversation.id,
  );

  for (const claim of [owned.active, owned.suggestion])
    if (claim)
      await dispatchUser(
        host,
        active,
        { kind: 'release', claim: claim.id },
        10_000,
        state,
      );

  if (!owned.active && host.admit() === active) {
    checkTaskRelease(host.state(), true);
    await host.work.releaseExpired();
  }
}

/** preserves the saved opener if admission abandons its new reservation. */
export async function restoreOpened(
  host: DispatchHost,
  active: Activation,
  input: ClaimInput,
  verify: NonNullable<RequestState['restoreOpened']>['verify'],
  abandon: (claim: TaskClaim, admissionFailed: boolean) => Promise<void>,
) {
  const restoreOpened: NonNullable<RequestState['restoreOpened']> = { verify };

  try {
    const outcome = await dispatchUser(
      host,
      active,
      { kind: 'claim', openedPr: true, input },
      transactionBudget,
      { restoreOpened },
    );

    if (outcome.kind !== 'claimed') return { outcome };

    const claim = structuredClone(outcome.claim);

    return { outcome, rollback: () => abandon(claim, false) };
  } catch (error) {
    if (restoreOpened.claim) await abandon(restoreOpened.claim, true);

    throw error;
  }
}

async function releaseRestored(
  host: DispatchHost,
  claim: TaskClaim,
  deadline: number,
): Promise<void> {
  const obsolete = new Error('The restored claim changed.');

  try {
    await host.change(
      undefined,
      (verify) =>
        host.registry.release(claim.owner, claim.id, deadline, verify),
      async (ledger) => {
        const current = ledger.claims.find((item) => item.id === claim.id);

        if (
          current &&
          !isDeepStrictEqual(
            { ...current, transfer: undefined, automaticTransfer: undefined },
            { ...claim, transfer: undefined, automaticTransfer: undefined },
          )
        )
          throw obsolete;
      },
    );
  } catch (error) {
    if (error !== obsolete) throw error;
  }
}

export async function releaseRestoredClaims(
  host: DispatchHost,
  pending: Map<string, TaskClaim>,
  deadline?: number,
): Promise<void> {
  for (const [id, claim] of pending) {
    await releaseRestored(
      host,
      claim,
      deadline ?? Date.now() + transactionBudget,
    );

    pending.delete(id);
  }
}

/** runs inside SessionCoordination.serialize; every ledger write goes through host.change. */
export async function dispatchControl(
  host: DispatchHost,
  request: ControlRequest,
  human: boolean,
  state: RequestState = {},
): Promise<ControlOutcome> {
  const unapplied = (error: unknown) => {
    if (human || !classified.has(request.action.kind) || state.applied)
      return error;

    const message = errorMessage(error).replace(/(?<![.!?])$/, '.');

    return new Error(
      `${message} Nothing was applied, so the command can be run again once its cause is fixed.`,
      { cause: error },
    );
  };

  let active;

  try {
    active = host.admit(request);
  } catch (error) {
    // the request waited in the serialization queue past its deadline, so nothing ran
    if (error instanceof DeadlineExpired && request.version === 2)
      throw new NotHandled();

    throw unapplied(error);
  }

  state.deadline = request.deadline;
  let outcome: ControlOutcome | undefined;

  try {
    const action = request.action;

    if (
      isFamiliarAction(action) ||
      action.kind === 'launch-familiar' ||
      action.kind === 'phase' ||
      action.kind === 'route' ||
      action.kind === 'ownership' ||
      action.kind === 'preview' ||
      action.kind === 'preview-status' ||
      action.kind === 'preview-close' ||
      isReviewAction(action)
    )
      throw new Error('This action is answered before dispatch.');

    if (action.kind === 'peers') {
      const snapshot = await host.requestSnapshot(active, state);

      if (snapshot.error) throw new Error(snapshot.error);

      return (outcome = { kind: 'peers', snapshot });
    }

    if (action.kind === 'take' && !human)
      throw new Error(
        'Only the user can request an unconditional transfer. Use --claim to request a transfer when the owner is out of usage.',
      );

    if (action.kind === 'release' || action.kind === 'release-references')
      return (outcome = await releaseOutcome(
        host,
        request,
        active,
        state,
        action,
        human,
      ));

    await host.refreshProject(active, request.deadline);
    await host.retireProject(active, state);
    const owner = activationOwner(active);

    if (isPeerAction(action))
      return await peerOutcome(action, {
        registry: host.registry,
        owner,
        deadline: request.deadline,
        change: (work, verify) => host.change(state, work, verify),
        peers: async (ledger) => {
          host.admit(request);

          return projectDiscovery(
            active.conversation.id,
            active.project,
            await host.observe(state),
            ledger,
          ).peers;
        },
        claims: async () => (await host.readLedger(state)).ledger.claims,
      });

    if (isPauseAction(action))
      return await pauseOutcome(host, request, active, owner, state, action);

    const scope =
      action.kind === 'claim' || action.kind === 'take'
        ? undefined
        : selectionScope(
            host,
            active,
            action.kind === 'select-next' ? action.turn : undefined,
          );

    const verify = admissionCheck(host, request, active, owner, state, scope);

    if (action.kind === 'claim' || action.kind === 'take')
      return (outcome = await claimOutcome(
        host,
        request,
        active,
        owner,
        state,
        action,
        verify,
      ));

    return (outcome = await selectionOutcome(
      host,
      request,
      active,
      state,
      action,
      scope!,
      verify,
    ));
  } catch (error) {
    const conflict =
      request.action.kind === 'claim' &&
      error instanceof TransferUnavailable &&
      error.claim
        ? new ClaimConflict(error.claim)
        : error;

    if (!(conflict instanceof ClaimConflict)) throw unapplied(error);

    const owner = await record(host, conflict.claim.owner.conversation);

    return {
      kind: 'conflict',
      claim: conflict.claim,
      message:
        request.action.kind === 'claim'
          ? `${conflict.message} The user can move it here with /task take ${takeReference(request.action.input, conflict.claim, active.project)} once its owner is idle.`
          : conflict.message,
      ...(owner ? { owner: conversationSummarySchema.parse(owner) } : {}),
    };
  } finally {
    await host
      .retireProject(active, state)
      .catch((error: unknown) => host.failed(error));

    await host.requestSnapshot(active, state).then(
      (snapshot) => {
        if (outcome?.kind === 'peers' || outcome?.kind === 'selection')
          outcome.snapshot = snapshot;
      },
      () => {},
    );
  }
}

async function releaseOutcome(
  host: DispatchHost,
  request: ControlRequest,
  active: Activation,
  state: RequestState,
  action: Extract<
    CoordinationAction,
    { kind: 'release' | 'release-references' }
  >,
  human: boolean,
): Promise<ControlOutcome> {
  const claim = (await host.readLedger(state)).ledger.claims.find(
    (entry) => entry.id === action.claim,
  );

  const owner = {
    conversation: active.conversation.id,
    project: claim?.owner.project ?? active.project,
  };

  // the live marker changes before its save, so a failed save has still applied it
  const preventRebinding = async (
    current: TaskClaim,
    references: readonly string[],
  ) => {
    try {
      if (await host.work.preventRebinding(current, references))
        state.applied = true;
    } catch (error) {
      state.applied = true;

      throw error;
    }
  };

  const outcome = await host.change(
    state,
    applying(state, async (verify): Promise<ControlOutcome> => {
      if (action.kind === 'release-references')
        return {
          kind: 'references-released',
          ...(await host.registry.releaseReferences(
            owner,
            action.claim,
            action.references,
            request.deadline,
            verify,
            claim && ((references) => preventRebinding(claim, references)),
          )),
        };

      await host.registry.release(
        owner,
        action.claim,
        request.deadline,
        verify,
        (current) => preventRebinding(current, current.references),
      );

      return { kind: 'released' };
    }),
    async (ledger) => {
      host.admit(request);

      // running familiars and brews belong to the active claim, not to a suggestion beside it
      if (
        ledger.claims.find((entry) => entry.id === action.claim)?.suggestion &&
        ownEntries(ledger.claims, owner.conversation).active
      )
        return;

      // running familiars and brews keep an owner while the claim keeps a reference
      if (action.kind === 'release-references') {
        const released = action.references.map((value) =>
          taskReference(value, owner.project),
        );

        if (
          ledger.claims
            .find((entry) => entry.id === action.claim)
            ?.references.some((value) => !released.includes(value))
        )
          return;
      }

      checkTaskRelease(host.state(), human);
    },
  );

  if (claim)
    await host.work.released(
      claim,
      outcome.kind === 'references-released'
        ? outcome.references
        : claim.references,
    );

  return outcome;
}

function admissionCheck(
  host: DispatchHost,
  request: ControlRequest,
  active: Activation,
  owner: ClaimOwner,
  state: RequestState,
  scope: SelectionScope | undefined,
): Verify {
  const { action } = request;

  return async (ledger: Ledger) => {
    // a closing session refuses before its project read and discovery spend the request's deadline
    host.admit(request);
    await host.refreshProject(active, request.deadline);

    const snapshot = projectDiscovery(
      active.conversation.id,
      active.project,
      await host.observe(state),
      ledger,
    );

    host.admit(request);

    if (owner.project !== active.project)
      throw new Error(
        'The project changed. Query peers before claiming again.',
      );

    if (action.kind === 'take') checkTaskTake(host.state());

    if (scope && selectionScope(host, active) !== scope)
      throw new Error('This selection turn is no longer current.');

    if (host.presenceFailure()) throw new Error(host.presenceFailure());

    if (snapshot.unregistered.length)
      throw new Error(
        `Restart or close these unregistered Witch sessions before claiming: ${unregisteredList(snapshot.unregistered)}`,
      );

    if (snapshot.ownClaim && snapshot.ownClaim.owner.project !== active.project)
      throw new Error(
        'Release the existing task in its original project before claiming in this project.',
      );

    if (state.restoreOpened) {
      const abort = new AbortController();

      const ineligible = () =>
        new Error('The saved pull request is no longer eligible for recovery.');

      if (snapshot.ownClaim || snapshot.ownSelection) throw ineligible();

      checkDeadline(request.deadline);

      try {
        if (
          !(await beforeDeadline(
            state.restoreOpened.verify(request.deadline, abort.signal),
            request.deadline,
          ))
        )
          throw ineligible();
      } finally {
        // read-only cleanup must not hold the ledger open after the deadline.
        abort.abort();
      }
    }

    const holdsActive = !!snapshot.ownClaim && !snapshot.ownClaim.suggestion;

    if (action.kind === 'select-next') {
      const older = snapshot.peers.filter(
        (peer) =>
          !peer.presence.selectionQueue ||
          (holdsActive && !peer.presence.claimSelection),
      );

      if (older.length)
        throw new Error(
          `Restart or close these Witch sessions before selecting: ${sessionList(older.map(({ presence }) => presence))}`,
        );
    }

    // running work belongs to the active claim, which these actions leave alone
    if (
      !holdsActive &&
      (action.kind === 'select-next' ||
        action.kind === 'recommend' ||
        (action.kind === 'claim' && snapshot.ownSelection))
    )
      checkTaskChoice(host.state());
  };
}

async function claimOutcome(
  host: DispatchHost,
  request: ControlRequest,
  active: Activation,
  owner: ClaimOwner,
  state: RequestState,
  action: Extract<CoordinationAction, { kind: 'claim' | 'take' }>,
  verify: Verify,
): Promise<ControlOutcome> {
  const transfer = async (target: TransferTarget) => {
    const { activation } = active.binding;

    const { claim, view } = await awaitTransfer({
      conversation: owner.conversation,
      activation,
      reference: action.input.reference,
      field: target.field,
      deadline: request.deadline,
      request: (expires) =>
        host.change(
          state,
          applying(state, (check) =>
            host.registry.requestTransfer(
              owner,
              target,
              { activation, process: host.process, expires },
              request.deadline,
              check,
            ),
          ),
          verify,
        ),
      title: async (id) => (await record(host, id))?.title,
      admit: () => host.admit(),
      read: (deadline) => host.readLedger({ deadline }),
      withdraw: async (id) => {
        state.ledger = undefined;

        const left = await host.change(state, (check) =>
          host.registry.withdrawTransfer(
            activation,
            id,
            Date.now() + transactionBudget,
            check,
            target.field,
          ),
        );

        // the withdrawn request leaves the ledger as it was
        state.applied = false;

        return left;
      },
    });

    state.ledger = view;

    if (action.kind === 'take')
      await host.work.claimed(claim, {
        ...action.input,
        summary: claim.summary,
      });

    return { kind: 'claimed' as const, claim };
  };

  if (action.kind === 'take')
    return await transfer({ field: 'transfer', ...action.input });

  const opened = action.openedPr
    ? openedPullRequest(action.input.reference)
    : undefined;

  if (action.prWork !== undefined && !opened)
    throw new Error('--pr-work requires --opened-pr.');

  const input = {
    ...action.input,
    aliases: [
      ...(action.input.aliases ?? []),
      ...[action.prWork, action.withClaim].filter(
        (reference) => reference !== undefined,
      ),
    ],
  };

  // the read cannot spend the claim transaction's remaining budget.
  const at = Date.now();
  const budget = Math.min(2000, request.deadline - at - 5000);
  const readOpened = host.work.readOpenedPullRequest;

  const openedRequest =
    opened &&
    readOpened &&
    budget > 0 &&
    !state.restoreOpened &&
    host.work.fresh(owner.project, action.input.reference)
      ? await beforeDeadline(
          readOpened(opened, AbortSignal.timeout(budget)),
          at + budget,
        ).catch(() => undefined)
      : undefined;

  const identity = openedRequest && pullRequestIdentity(openedRequest);
  let claim;
  let previous: TaskClaim | undefined;

  try {
    claim = await host.change(
      state,
      applying(state, (check) =>
        host.registry.claim(
          owner,
          input,
          host.process,
          request.deadline,
          check,
          async (current) => {
            if (state.restoreOpened) {
              state.restoreOpened.claim = structuredClone(current);

              return;
            }

            const fresh =
              identity !== undefined &&
              host.work.fresh(current.owner.project, action.input.reference);

            // the live bookkeeping changes before its save, so a failed save has still applied it
            try {
              await host.work.claimed(
                current,
                action.input,
                opened,
                action.prWork,
                action.withClaim !== undefined,
                previous,
              );

              if (fresh && identity)
                host.work.witness(current.owner.conversation, identity, at);
            } finally {
              state.applied = true;
            }
          },
          action.withClaim !== undefined,
        ),
      ),
      async (ledger) => {
        await verify(ledger);

        const { active, suggestion } = ownEntries(
          ledger.claims,
          owner.conversation,
        );

        const holder = (reference: string) =>
          [active, suggestion].find((entry) =>
            entry?.references.includes(taskReference(reference, owner.project)),
          );

        const before = [input.reference, ...input.aliases].some(
          (value) => suggestion && holder(value) === suggestion,
        )
          ? suggestion
          : active;

        // reserve mutates this ledger entry before claimed() reads it
        previous = before && structuredClone(before);

        if (action.withClaim !== undefined && !holder(action.withClaim))
          throw new Error(
            '--with-claim must name a reference you already hold.',
          );

        if (action.prWork !== undefined)
          host.work.prior(
            holder(action.prWork) ?? active,
            action.prWork,
            owner.project,
          );
      },
    );
  } catch (error) {
    if (
      !(error instanceof ClaimConflict) ||
      error.claim.suggestion ||
      opened ||
      action.withClaim !== undefined
    )
      throw error;

    return await transfer({
      field: 'automaticTransfer',
      claim: error.claim,
      input: action.input,
    });
  }

  if (state.restoreOpened) {
    if (host.admit() !== active)
      throw new Error('The repair conversation is no longer current.');

    await host.work.claimed(claim, action.input, opened);

    return { kind: 'claimed', claim };
  }

  return {
    kind: 'claimed',
    ...(await recordTaskAssignment(
      claim,
      active.conversation.cwd,
      request.deadline,
      host.assign,
      (id, references, deadline) =>
        host.change(state, (check) =>
          host.registry.recordAssignment(id, references, deadline, check),
        ),
    )),
  };
}

async function selectionOutcome(
  host: DispatchHost,
  request: ControlRequest,
  active: Activation,
  state: RequestState,
  action: Extract<
    CoordinationAction,
    {
      kind:
        'recommend' | 'cancel-selection' | 'select-next' | 'selection-status';
    }
  >,
  scope: SelectionScope,
  verify: Verify,
): Promise<ControlOutcome> {
  if (action.kind === 'recommend')
    return {
      kind: 'claimed',
      claim: await host.change(
        state,
        applying(state, (check) =>
          host.registry.recommend(
            scope,
            action.selection,
            action.input,
            host.process,
            request.deadline,
            check,
            action.runnersUp,
          ),
        ),
        verify,
      ),
    };

  if (action.kind === 'cancel-selection') {
    await host.change(
      state,
      (check) =>
        host.registry.cancelSelection(
          scope,
          action.selection,
          request.deadline,
          check,
        ),
      verify,
    );

    return { kind: 'selection-cancelled', selection: action.selection };
  }

  const { ranking, ...selection } = await host.change(
    state,
    applying(state, (check) =>
      action.kind === 'select-next'
        ? host.registry.beginSelection(scope, request.deadline, check)
        : host.registry.selection(
            scope,
            action.selection,
            request.deadline,
            check,
          ),
    ),
    verify,
  );

  return {
    kind: 'selection',
    selection,
    snapshot: await host.requestSnapshot(active, state),
    ...(ranking && { ranking }),
  };
}

async function pauseOutcome(
  host: DispatchHost,
  request: ControlRequest,
  active: Activation,
  owner: ClaimOwner,
  state: RequestState,
  action: PauseAction,
): Promise<ControlOutcome> {
  const { registry } = host;

  const result = (pause: Pause): ControlOutcome => ({
    kind: 'pause',
    pause,
    statuses: pauseStatuses(pause),
  });

  if (action.kind === 'pause-status')
    return result(await registry.pause(owner.conversation, action.pause));

  if (action.kind === 'resume')
    return result(
      await registry.resumePause(
        owner.conversation,
        action.pause,
        request.deadline,
      ),
    );

  const scope = host.turn();

  const turn =
    scope?.activation === active.binding.activation ? scope.turn : undefined;

  const existing = await registry.existingPause(
    owner.conversation,
    turn,
    action.to,
  );

  if (existing) return result(existing);

  // refuses early, before the lock; the recipients recorded are chosen again under it
  const admitted = pauseRecipients(action.to, owner, await host.observe(state));

  return result(
    await registry.issuePause(
      owner,
      turn,
      action.to,
      request.deadline,
      async () => {
        host.admit(request);
        state.discovery = undefined;
        const discovery = await host.observe(state);

        const closed = admitted.filter(
          ({ id }) => !discovery.live.get(id)?.pauses,
        );

        if (closed.length)
          throw new Error(
            `These sessions closed before the pause was recorded: ${closed.map(({ id }) => id).join(', ')}`,
          );

        return pauseRecipients(action.to, owner, discovery).map(
          ({ id, project }) => ({ conversation: id, project }),
        );
      },
    ),
  );
}

async function record(host: DispatchHost, conversation: string) {
  return (await host.store.records([conversation])).records.find(
    (entry) => entry.id === conversation,
  );
}

export function activationOwner(active: Activation): ClaimOwner {
  return { conversation: active.conversation.id, project: active.project };
}
