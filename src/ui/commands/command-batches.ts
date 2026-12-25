import type { Coordinator } from '../../core/coordinator.js';
import type { WitchCommand } from './commands.js';

export type CommandResult = boolean | 'parked';

type Execute = (
  command: WitchCommand,
  active: () => boolean,
) => Promise<CommandResult>;

/** a command as its user retries it: the name, then any argument. */
export const commandText = ({ name, argument }: WitchCommand): string =>
  `/${name}${argument ? ` ${argument}` : ''}`;

interface Batch {
  commands: readonly WitchCommand[];
  next: number;
  release(): void;
  execute: Execute;
}

/** command batches keep their prompt holds while waiting behind an earlier picker or native operation. */
export class CommandBatches {
  private batches: Batch[] = [];
  private running = false;
  private readonly navigation = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly coordinator: Pick<
      Coordinator,
      'holdPromptDelivery' | 'notice' | 'report'
    >,
  ) {}

  get pending(): boolean {
    return this.batches.length > 0 || this.navigation.size > 0;
  }

  submit(
    commands: readonly WitchCommand[],
    execute: Execute,
    canNavigate?: (command: WitchCommand) => boolean,
  ): void {
    if (this.closed) return;

    const only = commands.length === 1 ? commands[0] : undefined;

    if (this.pending && only && canNavigate?.(only)) {
      const release = this.coordinator.holdPromptDelivery();
      this.navigation.add(release);

      void execute(only, () => this.navigation.has(release))
        .catch((error: unknown) => this.coordinator.report(error))
        .finally(() => {
          if (this.navigation.delete(release)) release();
        });

      return;
    }

    const batch: Batch = {
      commands,
      next: 0,
      release: this.coordinator.holdPromptDelivery(() =>
        commands.slice(batch.next).every(({ name }) => name === 'compact'),
      ),
      execute,
    };

    this.batches.push(batch);

    if (!this.running) void this.drain();
  }

  /** ends every batch and returns the commands that never ran, the running one first. */
  cancel(notice = true): WitchCommand[] {
    for (const release of this.navigation) release();

    this.navigation.clear();
    const batches = this.batches;
    this.batches = [];

    const commands = batches.flatMap((batch) =>
      batch.commands.slice(batch.next),
    );

    if (notice && commands.length)
      this.coordinator.notice(
        `Commands canceled. Retry explicitly: ${commands.map(commandText).join('; ')}`,
        { save: false },
      );

    for (const batch of batches) batch.release();

    return commands;
  }

  close(): void {
    this.closed = true;
    this.cancel(false);
  }

  private async drain(): Promise<void> {
    this.running = true;

    try {
      while (this.batches.length) {
        const batch = this.batches[0]!;
        const active = () => this.batches[0] === batch;
        let result: CommandResult = false;

        try {
          result = await batch.execute(batch.commands[batch.next]!, active);
        } catch (error) {
          this.coordinator.report(error);
        }

        if (!active()) continue;

        if (result) batch.next++;

        // a parked review needs every batch's delivery hold released before switching.
        if (result !== true) this.cancel();
        else if (batch.next === batch.commands.length) {
          this.batches.shift();
          batch.release();
        }
      }
    } finally {
      this.running = false;
    }
  }
}
