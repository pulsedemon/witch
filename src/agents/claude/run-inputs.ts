import type { RunInputOutcome } from '../types.js';

/** input pushed into a run Claude Code started with no turn open, each resolved once. */
export class RunInputs {
  private readonly inputs = new Map<
    string,
    {
      acknowledged?: 'started' | 'completed';
      contextOnly?: true;
      resolve(outcome: RunInputOutcome): void;
    }
  >();

  /** whether the native cycle's last result failed, undefined before it has one. */
  private cycleFailed?: boolean;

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

    if (state === 'started' || state === 'completed')
      input.acknowledged = state;
    else this.resolve(uuid, { outcome: 'taken-back' });
  }

  started(): void {
    this.cycleFailed = undefined;
  }

  resulted(
    uuids: readonly (string | undefined)[],
    success: boolean,
    exhausted: boolean,
  ): void {
    this.cycleFailed = !success;

    for (const uuid of uuids)
      if (uuid !== undefined && this.inputs.has(uuid))
        this.resolve(uuid, {
          outcome: 'answered',
          status: success ? 'completed' : 'failed',
          ...(exhausted && { exhausted: true }),
        });

    if (exhausted) this.takeBack();
  }

  /** resolves started input the cycle's result didn't name; a result's uuid list is capped, and only queued input runs later. */
  idle(): void {
    const failed = this.cycleFailed;

    if (failed === undefined) return;

    for (const [uuid, { acknowledged }] of this.inputs)
      if (failed && acknowledged)
        this.resolve(uuid, { outcome: 'unconfirmed' });
      else if (acknowledged === 'completed')
        this.resolve(uuid, { outcome: 'answered', status: 'completed' });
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
