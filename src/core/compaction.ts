import type { SessionLink } from './session-link.js';
import type { CoordinationSnapshot } from './coordination/coordination-state.js';
import { waitWhile } from './snapshot.js';
import { errorMessage } from '../errors.js';
import type { AgentSession, SendOptions, TurnResult } from '../agents/types.js';
import type { Phase } from './state.js';
import type { MemoryScope } from '../memory/memory.js';
import type { SessionCoordination } from './coordination/coordination.js';
import { coordinationInstructions } from './coordination/coordination-policy.js';
import { familiarCommand, witchInstructions } from './prompts.js';

interface Request {
  conversation?: string;
  finished: PromiseWithResolvers<boolean>;
  cancelled: boolean;
}

interface Owner {
  state(): {
    conversation?: string;
    phase: Phase;
    closed: boolean;
    halted: boolean;
    replied: boolean;
    awaitingInput?: boolean;
    reserved?: boolean;
    agent?: string;
    parent?: Promise<unknown>;
    draining?: Promise<void>;
    session?: AgentSession;
  };

  subscribe(listener: () => void): () => void;

  idle(canDispatch: () => boolean): Promise<boolean>;

  changed(): void;

  failed(): void;

  notice(text: string): void;

  report(error: unknown): void;

  exhaustion(): Promise<void> | undefined;
}

/** compacts the session's history, interrupted when cancelled meanwhile; a session with none completes without compacting. */
export async function compactSession(
  connect: () => Promise<AgentSession | undefined>,
  cancelled: () => boolean,
  notice: (text: string) => void,
  admitted: () => boolean,
  prepare: (session: AgentSession) => Pick<SendOptions, 'canStart' | 'onWrite'>,
): Promise<TurnResult> {
  const interrupted: TurnResult = { status: 'interrupted', text: '' };
  const unsent: TurnResult = { ...interrupted, inputUnsent: true };

  if (!admitted()) return unsent;

  let result: TurnResult;
  let session: AgentSession | undefined;

  try {
    session = await connect();

    if (!admitted()) return unsent;

    if (!session || cancelled() || session.closed) return interrupted;

    if (session.info.hasHistory) {
      const { canStart, onWrite } = prepare(session);
      result = await session.compact(canStart, onWrite);
    } else {
      notice('No conversation history to compact');
      result = { status: 'completed', text: '' };
    }
  } catch (error) {
    if (!session && !admitted()) return unsent;

    result = { status: 'failed', text: '', error: errorMessage(error) };
  }

  // a snapshot listener can cancel from inside the notice
  return cancelled() ? interrupted : result;
}

/** what a compaction no Witch turn covers restores, from the connect's scope and the published claim state; memory stays with the next turn. */
export function idleCompactionContext(
  session: AgentSession,
  root: string,
  scope: MemoryScope,
  coordination?: SessionCoordination,
): string | undefined {
  try {
    return witchInstructions({
      root,
      scope,
      controlInstructions:
        coordination &&
        coordinationInstructions(
          coordination.snapshot,
          coordination.commandPrefixes().control,
        ),
      familiarCommand: familiarCommand(session, coordination),
    }).text;
  } catch {
    // a stale activation refuses the prefix; the native hook can't show a notice, so the compaction goes on unrestored
    return undefined;
  }
}

/** Codex rebuilds stale context before its first write because a steer must wait for the turn to start.
 * otherwise a context-only steer restores context when no native hook did.
 */
export function resendAfterCompaction(
  session: AgentSession,
  {
    link,
    compaction,
    host,
    resends,
  }: {
    link: SessionLink;
    compaction: Compaction;
    host: {
      cancelled(): boolean;

      notice(text: string): void;
    };
    resends: Set<Promise<void>>;
  },
  context: () => Promise<{ text?: string; policy?: CoordinationSnapshot }>,
  delivered: (policy: CoordinationSnapshot) => void,
  current: () => boolean,
  rebuild: () => Promise<string | false>,
) {
  // only Codex calls refreshContext before its first write.
  let beforeWrite = session.info.agent === 'codex';
  let stopped = false;
  let restored: { policy?: CoordinationSnapshot } | undefined;
  let ended = Promise.withResolvers<void>();
  const live = () => !stopped && !host.cancelled() && link.session === session;

  const stopHook = session.restoreCompactionContext?.(async () => {
    const { text, policy } = await context();

    if (!live()) return;

    restored = text === undefined ? undefined : { policy };

    return text;
  });

  const resend = async () => {
    const origin = ended;
    const currentTurn = () => origin === ended && live();
    const { text, policy } = await context();

    if (!text || !currentTurn()) return;

    const steer = () =>
      session.steer(
        `Witch context, sent again after the conversation compacted:\n\n${text}`,
        { contextOnly: true },
      );

    // Claude takes no steer until a manual compaction completes
    let accepted = await steer();

    if (!accepted) {
      await compaction.busy;
      accepted = currentTurn() && (await steer());
    }

    if (accepted && policy && origin === ended) delivered(policy);
  };

  const unsubscribe = link.onCompacted(() => {
    // a steer here would duplicate the context the pending send will inject.
    if (beforeWrite) return;

    if (restored) {
      const { policy } = restored;
      restored = undefined;

      // the hook's context is in place by now, and Claude takes no correction until a manual compaction completes
      if (policy)
        void Promise.resolve(compaction.busy).then(() => {
          if (live()) delivered(policy);
        });

      return;
    }

    const resending: Promise<void> = Promise.race([
      resend().catch((error: unknown) => host.notice(errorMessage(error))),
      ended.promise,
    ]).finally(() => resends.delete(resending));

    resends.add(resending);
  });

  return {
    replaceTurn() {
      ended.resolve();
      ended = Promise.withResolvers<void>();
      beforeWrite = true;

      return async () => {
        const { text, policy } = await context();

        if (!text || !live()) return;

        return {
          text,
          written() {
            beforeWrite = false;

            if (policy) delivered(policy);
          },
        };
      };
    },
    refreshContext() {
      if (!current()) return rebuild();

      beforeWrite = false;

      return undefined;
    },
    finish() {
      stopped = true;
      ended.resolve();
      stopHook?.();
      unsubscribe();
    },
  };
}

/** a manual request blocks delivery until native completion and the next command's admission window. */
export class Compaction {
  private request?: Request;
  private running?: Promise<TurnResult>;
  busy?: Promise<TurnResult>;
  failure?: TurnResult;

  constructor(private readonly owner: Owner) {}

  get pending(): boolean {
    return !!this.request;
  }

  beginActivity(): void {
    this.busy = undefined;
    this.failure = undefined;
  }

  cancel(): void {
    if (!this.request) return;

    this.request.cancelled = true;
    this.owner.failed();

    if (this.busy) this.failure = { status: 'interrupted', text: '' };
  }

  start(): Promise<boolean> {
    if (this.request) return this.request.finished.promise;

    const state = this.owner.state();

    if (state.closed) return Promise.resolve(false);

    if (state.phase === 'error') return Promise.resolve(false);

    const request: Request = {
      conversation: state.conversation,
      finished: Promise.withResolvers<boolean>(),
      cancelled: false,
    };

    this.request = request;
    this.owner.changed();

    void this.run(request, state.parent, state.draining).then(
      (success) => this.finish(request, success),
      (error: unknown) => {
        this.owner.report(error);
        this.finish(request, false);
      },
    );

    return request.finished.promise;
  }

  /** a joining request needs the exhaustion result to retry on the destination after a handoff. */
  automatic(operation: () => Promise<TurnResult>): Promise<TurnResult> {
    const result = operation();
    this.running = result;

    return result.finally(() => {
      if (this.running === result) this.running = undefined;
    });
  }

  private async run(
    request: Request,
    parent?: Promise<unknown>,
    draining?: Promise<void>,
  ): Promise<boolean> {
    // a synchronous snapshot listener can request compact before the pre-turn check installs its operation
    await Promise.resolve();
    const exhaustion = this.owner.exhaustion();
    await exhaustion;
    let success: boolean | undefined;
    const state = this.owner.state();
    const model = state.session?.info.model;
    let joinedExhaustion = false;

    if (this.running) {
      const result = await this.running.catch(() => undefined);

      success = result?.inputUnsent
        ? undefined
        : result?.status === 'completed';

      joinedExhaustion =
        result?.exhausted === true ||
        (result?.status === 'interrupted' &&
          result.inputUnsent === true &&
          !!this.owner.exhaustion());
    } else if (
      !request.cancelled &&
      !state.reserved &&
      !state.awaitingInput &&
      state.phase === 'running'
    ) {
      const native = state.session?.compactDuringTurn?.();

      if (native) {
        this.busy = native
          .catch((error: unknown): TurnResult => ({
            status: 'failed',
            text: '',
            error: errorMessage(error),
          }))
          .then((result) => {
            if (result.status !== 'completed') {
              this.failure = result;
              this.owner.failed();
              this.owner.notice(result.error ?? 'Compaction interrupted');
            }

            return result;
          });

        success = (await this.busy).status === 'completed';
        const next = this.owner.state();

        if (!success || (next.replied && !request.cancelled && !next.halted))
          return success && !request.cancelled;
      }
    }

    await parent?.catch(() => {});
    await draining;
    let pendingExhaustion = this.owner.exhaustion();

    for (;;) {
      await pendingExhaustion;

      if (this.owner.state().reserved)
        await waitWhile(
          this.owner.subscribe,
          () =>
            !request.cancelled &&
            !this.owner.state().closed &&
            !!this.owner.state().reserved,
        );

      const next = this.owner.state();

      if (
        request.cancelled ||
        next.closed ||
        next.conversation !== request.conversation ||
        next.phase !== 'idle' ||
        ((parent || exhaustion || pendingExhaustion) && next.halted)
      )
        return false;

      if (
        success !== undefined &&
        (!joinedExhaustion ||
          (state.agent === next.agent &&
            state.session === next.session &&
            model === next.session?.info.model))
      )
        break;

      // a writer can exhaust the source during memory setup. release the phase before waiting for its switch.
      let deferred: Promise<void> | undefined;

      success = await this.owner.idle(
        () => !(deferred ??= this.owner.exhaustion()),
      );

      if (!deferred) break;

      pendingExhaustion = deferred;
      success = undefined;
    }

    const settled = this.owner.state();

    return (
      success &&
      !request.cancelled &&
      !settled.closed &&
      settled.phase === 'idle' &&
      !settled.halted
    );
  }

  private finish(request: Request, success: boolean): void {
    if (this.request !== request) return;

    this.request = undefined;

    if (!success) this.owner.failed();

    request.finished.resolve(success);
    this.owner.changed();
  }
}
