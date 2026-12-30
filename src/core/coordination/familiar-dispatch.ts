import {
  isFamiliarAction,
  type FamiliarOutcome,
  type ReviewScope,
} from '../../agents/familiar-report.js';
import type { AgentSession } from '../../agents/types.js';
import type {
  ControlOutcome,
  ControlRequest,
  OnReply,
} from '../../persistence/control.js';
import { controlWindow } from '../../persistence/control-window.js';
import { stdoutRedirected } from '../../persistence/process.js';
import {
  beforeDeadline,
  checkDeadline,
} from '../../persistence/coordination.js';
import { interruptibleRead, reviewDirectory } from '../review/review-files.js';
import type { Reviewers } from '../review/reviewers.js';
import type { Memory } from '../../memory/memory.js';
import { isAbsolute, join, relative } from 'node:path';
import type { LaunchAuthority } from '../familiar-launches.js';
import type { OwnedFamiliars } from '../owned-familiars.js';
import type { router } from '../runtime/router.js';
import type { Snapshot } from '../snapshot.js';
import type { Conversation } from '../state.js';
import type { Activation } from './activation.js';
import type { CoordinationAction } from './coordination-state.js';

/** the familiars Witch owns, which answer ahead of the live session. */
export interface OwnFamiliars {
  reviewers?: Pick<Reviewers, 'report' | 'update'>;
  /** the wrappers that left their commands' process trees. */
  detached?: Pick<OwnedFamiliars, 'report' | 'registration'>;
}

export class FamiliarAdmission {
  launch?: (
    conversation: Conversation,
    message: string,
    authority: LaunchAuthority,
  ) => Promise<string>;

  private authority?: AbortController;
  private source?: Activation;

  constructor(
    private readonly admit: (request: ControlRequest) => Activation,
    private readonly live: () => AgentSession | undefined,
    private readonly privateDirectories: () => string[],
  ) {}

  get accepting(): boolean {
    return this.authority !== undefined;
  }

  begin(allowed: boolean): void {
    this.revoke();

    if (allowed && this.launch) this.authority = new AbortController();
  }

  revoke(): void {
    const authority = this.authority;
    this.authority = undefined;

    authority?.abort(
      new Error('This familiar launch no longer belongs to the current turn.'),
    );
  }

  draining(active: Activation): boolean {
    return active === this.source && this.live()?.closed === false;
  }

  quiesce(active: Activation | undefined, switching: boolean) {
    const accepting = !!active?.accepting;
    this.source = switching && accepting ? active : undefined;

    if (active) active.accepting = false;

    this.revoke();

    return (restore: boolean) => {
      if (this.source === active) this.source = undefined;

      if (restore && active) active.accepting = accepting;
    };
  }

  observe(snapshot: Snapshot): void {
    if (
      snapshot.phase !== 'running' ||
      snapshot.pendingModel ||
      snapshot.sourceReserved ||
      snapshot.error ||
      snapshot.answering ||
      this.live()?.closed
    )
      this.revoke();
  }

  async request(
    request: ControlRequest,
    action: Extract<CoordinationAction, { kind: 'launch-familiar' }>,
    turn: string | undefined,
    route: ReturnType<typeof router> | undefined,
  ): Promise<ControlOutcome> {
    const { conversation } = this.admit(request);
    const launch = this.launch;

    if (request.version !== 2 || !launch)
      throw new Error('Conversation-owned familiar launches are unavailable.');

    const authority = this.authority;
    const session = this.live();
    const deadline = Math.min(request.deadline, Date.now() + controlWindow);

    if (!authority || !session || action.turn !== turn)
      throw new Error('A familiar launch requires the current user turn.');

    const signal = AbortSignal.any([
      authority.signal,
      AbortSignal.timeout(checkDeadline(deadline)),
    ]);

    const verify = () => {
      this.admit(request);
      checkDeadline(deadline);
      signal.throwIfAborted();

      if (this.live() !== session || session.closed)
        throw new Error('A familiar launch requires the current user turn.');
    };

    verify();

    if (!route) throw new Error('This Witch cannot route work.');

    const decision = await interruptibleRead(
      () =>
        route(
          {
            kind: 'route',
            work: 'implementation',
            named: { runtime: 'claude', model: 'sonnet' },
          },
          signal,
        ),
      signal,
    );

    if (decision.kind === 'error') return decision;

    if (
      decision.kind !== 'route' ||
      decision.routes.length !== 1 ||
      decision.routes[0]?.runtime !== 'claude'
    )
      throw new Error(
        'The routed worker has no conversation-owned workspace preset.',
      );

    verify();

    return {
      kind: 'familiar-launched',
      run: await launch(conversation, action.message, {
        deadline,
        signal,
        verify,
        route: decision.routes[0],
        privateDirectories: this.privateDirectories(),
      }),
    };
  }
}

/** a process poll answers from memory; other requests wait only behind their own familiar's, since under load a shared queue cost them their window. */
export function familiarConcurrency({
  action,
}: ControlRequest): boolean | string {
  return (
    action.kind === 'familiar-process' ||
    (isFamiliarAction(action) && action.run)
  );
}

/** a registered wrapper watches this pid, so it can end its native child once the Witch hosting its mailbox exits. */
function hosted(outcome: FamiliarOutcome): FamiliarOutcome {
  return outcome.kind === 'familiar-registered'
    ? { ...outcome, host: process.pid }
    : outcome;
}

/** each pending registration's stdout check by run, so its repeated polls start only one. */
const redirects = new Map<string, { redirected?: boolean }>();

export async function dispatchFamiliar(
  request: ControlRequest,
  conversation: string | undefined,
  { reviewers: ownedReviewers, detached }: OwnFamiliars,
  admit: () => Activation,
  live: () => AgentSession | undefined,
  scratch: string,
  projectLocation?: Memory['projectLocation'],
  onReply?: OnReply,
) {
  const { action } = request;

  // an owned run outlives the activation it registered under, so it answers ahead of admission
  if (isFamiliarAction(action) && action.kind !== 'familiar-register') {
    const reply = detached?.report(action, request, request.deadline);

    if (reply) return reply;
  }

  if (
    action.kind === 'familiar-update' &&
    conversation === request.conversation
  ) {
    checkDeadline(request.deadline);
    const update = ownedReviewers?.update(action, request);

    if (update) return update;
  }

  const active = admit();

  if (!isFamiliarAction(action))
    throw new Error('Use the task control mailbox for this action.');

  const owned = ownedReviewers?.report(action, request);

  if (owned) return hosted(owned);

  const familiar = live()?.familiar;

  if (!familiar)
    throw new Error('This runtime cannot report delegated familiars.');

  if (action.kind === 'familiar-register' && action.detached && detached)
    onReply?.(detached.registration(action.run, request.deadline));

  let scope: ReviewScope | undefined;

  if (action.kind === 'familiar-register' && action.planReview) {
    // the mailbox answers every request but process polls one at a time, so a stalled lookup would hold the rest
    const { path, identity } = await beforeDeadline(
      reviewDirectory(active.conversation.cwd),
      request.deadline,
    );

    admit();
    scope = { cwd: path, identity, scratch };
  }

  let outcome = await familiar.report(action, request.deadline, scope);

  if (action.kind !== 'familiar-register') return outcome;

  if (outcome.kind !== 'familiar-pending') {
    redirects.delete(action.run);

    if (
      outcome.kind === 'familiar-registered' &&
      action.warningScope &&
      !action.planReview &&
      !outcome.readOnlyReview &&
      (action.runtime === 'claude' || action.runtime === 'codex')
    ) {
      const owner = admit();
      const warnings = familiar.warningScope?.();

      if (warnings?.warningStateRoot && warnings.memoryDirectories.length) {
        const directory = action.warningCwd;
        const base = owner.conversation.cwd;
        // time left for the optional lookup, keeping room to publish the reply
        const budget = Math.min(500, request.deadline - Date.now() - 1_000);
        let cwd = base;

        if (
          projectLocation &&
          directory &&
          isAbsolute(directory) &&
          budget > 0 &&
          relative(base, directory).startsWith('..')
        ) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), budget);

          const locate = (path: string) =>
            Promise.race([
              projectLocation(path, controller.signal).catch(() => undefined),
              new Promise<undefined>((done) =>
                controller.signal.addEventListener('abort', () =>
                  done(undefined),
                ),
              ),
            ]);

          const [nearby, own] = await Promise.all([
            locate(directory),
            locate(base),
          ]).finally(() => clearTimeout(timer));

          // the owner's directory below its checkout top, carried into the familiar's checkout
          if (nearby && own && nearby.project === owner.project)
            cwd =
              nearby.cwd === own.cwd
                ? base
                : join(nearby.cwd, relative(own.cwd, base));
        }

        admit();

        outcome = {
          ...outcome,
          warnings: {
            stateRoot: warnings.warningStateRoot,
            directories: [...warnings.memoryDirectories],
            cwd,
          },
        };
      }
    }

    return hosted(outcome);
  }

  const native = active.conversation.process?.pid;

  if (action.pid === undefined || native === undefined) return outcome;

  const check = redirects.get(action.run);

  if (!check) {
    const started: { redirected?: boolean } = {};
    redirects.set(action.run, started);

    // a detached wrapper's own parent is launchd, so the walk to the native process starts at the command it left
    void stdoutRedirected(action.carrier ?? action.pid, native, {
      timeout: controlWindow,
    }).then((redirected) => {
      started.redirected = redirected;
    });
  } else if (check.redirected) {
    redirects.delete(action.run);

    throw new Error(
      "Witch registers a familiar from the marker it writes to stdout, but this familiar's stdout goes to a file the background command doesn't read. Keep its stdout connected to the background command's output.",
    );
  }

  return outcome;
}
