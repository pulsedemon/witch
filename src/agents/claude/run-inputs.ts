import type { z } from 'zod';
import type { RunInputOutcome } from '../types.js';
import type { commandLifecycle } from './turn.js';

/** input pushed into a run Claude Code started with no turn open, each resolved once. */
export class RunInputs {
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
    for (const [uuid, { started, cancelled }] of this.inputs)
      if (started) this.resolve(uuid, { outcome: 'unconfirmed' });
      else if (cancelled) this.resolve(uuid, { outcome: 'taken-back' });
  }

  /** takes back input Claude Code hasn't taken from the queue; it may already act on the rest. */
  takeBack(): void {
    for (const uuid of this.withdraw(new Set(this.inputs.keys())))
      this.resolve(uuid, { outcome: 'taken-back' });
  }

  /** once the stream has ended no result can name what Claude Code already took. */
  ended(): void {
    for (const uuid of this.inputs.keys())
      this.resolve(uuid, { outcome: 'unconfirmed' });
  }

  private resolve(uuid: string, outcome: RunInputOutcome): void {
    this.inputs.get(uuid)?.resolve(outcome);
    this.inputs.delete(uuid);
  }
}
