import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { z } from 'zod';
import type { ReportDelivery, RunInputOutcome } from '../types.js';
import type { commandLifecycle, Turn } from './turn.js';

/** input pushed into a run Claude Code started with no turn open, each resolved once. */
export class RunInputs {
  readonly reports = new ReportInputs();
  private readonly inputs = new Map<
    string,
    {
      started?: true;
      cancelled?: true;
      contextOnly?: true;
      resolve(outcome: RunInputOutcome): void;
    }
  >();

  /** `withdraw` removes inputs from Witch's queue and returns the uuids it removed; Claude Code may act on the rest. */
  constructor(
    private readonly withdraw: (uuids: ReadonlySet<string>) => string[],
  ) {}

  add(uuid: string, contextOnly?: true): Promise<RunInputOutcome> {
    const { promise, resolve } = Promise.withResolvers<RunInputOutcome>();
    this.inputs.set(uuid, { contextOnly, resolve });

    return promise;
  }

  /** an input of the user's own, rather than Witch context, is unresolved. */
  get steered(): boolean {
    return [...this.inputs.values()].some(({ contextOnly }) => !contextOnly);
  }

  /** `idle` says the cycle has already gone idle, so no result can still name an input cancelled now. */
  acknowledge(
    uuid: string,
    state: z.infer<typeof commandLifecycle>['state'],
    idle: boolean,
  ): void {
    this.reports.acknowledge(uuid, state, idle);
    const input = this.inputs.get(uuid);

    if (!input || state === 'queued') return;

    // Claude Code cancels input a failing turn took in before the result that can still name it
    if (state === 'started' || state === 'completed') input.started = true;
    else if (idle && !input.started)
      this.resolve(uuid, { outcome: 'taken-back' });
    else input.cancelled = true;
  }

  /** `exhausted` says a failed result confirmed a usage rejection. returns whether it named unresolved run input. */
  resulted(
    uuids: readonly (string | undefined)[],
    result: { success: true } | { success: false; exhausted?: boolean },
  ): boolean {
    this.reports.resulted(uuids);
    const exhausted = !result.success && result.exhausted;
    let named = false;

    for (const uuid of uuids)
      if (uuid !== undefined && this.inputs.has(uuid)) {
        named = true;

        this.resolve(
          uuid,
          result.success
            ? { outcome: 'answered', status: 'completed' }
            : {
                outcome: 'answered',
                status: 'failed',
                ...(exhausted && { exhausted: true }),
              },
        );
      }

    if (exhausted) this.takeBack();

    return named;
  }

  /**
   * settles input no result named by the cycle's idle: started input is unconfirmed, since a result's uuid list is
   * capped and a hook can drop a started prompt; input cancelled before it started was never read, short of a failed
   * result leaving off one a failing turn took in, which the same cap or hook allows; queued input waits.
   */
  idle(): void {
    this.reports.idle();

    for (const [uuid, { started, cancelled }] of this.inputs)
      if (started) this.resolve(uuid, { outcome: 'unconfirmed' });
      else if (cancelled) this.resolve(uuid, { outcome: 'taken-back' });
  }

  /** takes back input Claude Code hasn't taken from the queue; it may already act on the rest. */
  takeBack(): void {
    this.reports.withdraw(this.withdraw);

    for (const uuid of this.withdraw(new Set(this.inputs.keys())))
      this.resolve(uuid, { outcome: 'taken-back' });
  }

  /** once the stream has ended no result can name what Claude Code already took. */
  ended(): void {
    this.reports.ended();

    for (const uuid of this.inputs.keys())
      this.resolve(uuid, { outcome: 'unconfirmed' });
  }

  private resolve(uuid: string, outcome: RunInputOutcome): void {
    this.inputs.get(uuid)?.resolve(outcome);
    this.inputs.delete(uuid);
  }
}

/** a report is consumed at its first positive acknowledgement, even if the turn later fails. */
class ReportInputs {
  private readonly pending = new Map<
    string,
    {
      resolve: (outcome: ReportDelivery) => void;
      atIdle?: 'unread' | 'unconfirmed';
    }
  >();

  send(
    turn: Turn | undefined,
    available: boolean,
    push: () => string,
  ): Promise<ReportDelivery> {
    if (
      !available ||
      !turn?.initialInput ||
      turn.interrupted ||
      turn.held ||
      turn.compaction
    )
      return Promise.resolve('unread');

    const uuid = push();
    turn.inputs.set(uuid, { pending: true, contextOnly: true });
    const { promise, resolve } = Promise.withResolvers<ReportDelivery>();
    this.pending.set(uuid, { resolve });

    return promise;
  }

  acknowledge(
    uuid: string,
    state: z.infer<typeof commandLifecycle>['state'],
    idle: boolean,
  ): void {
    const receipt = this.pending.get(uuid);

    if (!receipt || state === 'queued') return;

    if (state === 'started' || state === 'completed') {
      this.resolve(uuid, 'consumed');

      return;
    }

    // Claude can cancel a report it consumed and omit its uuid from a failing result.
    const outcome = state === 'cancelled' ? 'unconfirmed' : 'unread';

    if (idle) this.resolve(uuid, outcome);
    else receipt.atIdle = outcome;
  }

  idle(): void {
    for (const [uuid, { atIdle }] of this.pending)
      if (atIdle) this.resolve(uuid, atIdle);
  }

  async interrupt(query: Query) {
    const receipt = await query.interrupt();

    for (const uuid of receipt?.still_queued ?? [])
      this.resolve(uuid, 'unread');

    return receipt;
  }

  resulted(uuids: readonly (string | undefined)[]): void {
    for (const uuid of uuids) if (uuid) this.resolve(uuid, 'consumed');
  }

  withdraw(remove: (uuids: ReadonlySet<string>) => string[]): void {
    if (this.pending.size)
      for (const uuid of remove(new Set(this.pending.keys())))
        this.resolve(uuid, 'unread');
  }

  ended(): void {
    for (const uuid of this.pending.keys()) this.resolve(uuid, 'unconfirmed');
  }

  private resolve(uuid: string, outcome: ReportDelivery): void {
    this.pending.get(uuid)?.resolve(outcome);
    this.pending.delete(uuid);
  }
}
