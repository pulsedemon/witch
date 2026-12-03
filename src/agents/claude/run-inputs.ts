import type { RunInputOutcome } from '../types.js';

/** input pushed into a run Claude Code started with no turn open, each resolved once. */
export class RunInputs {
  private readonly inputs = new Map<
    string,
    {
      acknowledged?: 'started' | 'completed' | 'cancelled';
      contextOnly?: true;
      resolve(outcome: RunInputOutcome): void;
    }
  >();

  /** `withdraw` removes the input from Witch's queue, false once Claude Code has taken it. */
  constructor(private readonly withdraw: (uuid: string) => boolean) {}

  add(uuid: string, contextOnly?: true): Promise<RunInputOutcome> {
    const { promise, resolve } = Promise.withResolvers<RunInputOutcome>();
    this.inputs.set(uuid, { contextOnly, resolve });

    return promise;
  }

  /** an input of the user's own, rather than Witch context, is unresolved. */
  get steered(): boolean {
    return [...this.inputs.values()].some(({ contextOnly }) => !contextOnly);
  }

  acknowledge(uuid: string, state: string): void {
    const input = this.inputs.get(uuid);

    if (!input || state === 'queued') return;

    // Claude Code cancels input a failing turn took in before the result that can still name it
    input.acknowledged =
      state === 'started' || state === 'completed' ? state : 'cancelled';
  }

  resulted(
    uuids: readonly (string | undefined)[],
    success: boolean,
    exhausted: boolean,
  ): void {
    for (const uuid of uuids)
      if (uuid !== undefined && this.inputs.has(uuid))
        this.resolve(uuid, {
          outcome: 'answered',
          status: success ? 'completed' : 'failed',
          ...(exhausted && { exhausted: true }),
        });

    // a turn's result follows its inputs' completion and can leave them off its capped uuid list
    for (const [uuid, { acknowledged }] of this.inputs)
      if (
        acknowledged === 'completed' ||
        (acknowledged === 'started' && !success)
      )
        this.resolve(
          uuid,
          success
            ? { outcome: 'answered', status: 'completed' }
            : { outcome: 'unconfirmed' },
        );

    if (exhausted) this.takeBack();
  }

  /** input Claude Code cancelled that no result named by its idle wasn't answered. */
  idle(): void {
    for (const [uuid, { acknowledged }] of this.inputs)
      if (acknowledged === 'cancelled')
        this.resolve(uuid, { outcome: 'taken-back' });
  }

  /** takes back input Claude Code hasn't taken from the queue; it may already act on the rest. */
  takeBack(): void {
    for (const uuid of this.inputs.keys())
      if (this.withdraw(uuid)) this.resolve(uuid, { outcome: 'taken-back' });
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
