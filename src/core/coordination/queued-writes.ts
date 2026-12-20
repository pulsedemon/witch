import { transactionBudget } from '../../persistence/coordination.js';
import type {
  CoordinationStore,
  QueuedWrite,
  SavedWrites,
} from '../../persistence/coordination.js';

interface WriteHost {
  readonly registry: Pick<
    CoordinationStore,
    | 'answerPeers'
    | 'resumeByUser'
    | 'confirmPause'
    | 'keepQueuedWrites'
    | 'removeQueuedWrites'
  >;
  serialize<T>(work: () => Promise<T>): Promise<T>;

  failed(error: unknown): void;

  flushed(): void;
}

/** writes that must outlast a busy ledger; ticks retry them, deactivation tries once more, and a close saves the rest for the next Witch to start. */
export class QueuedWrites {
  /** `file` marks a write a saved batch still holds on disk. */
  private queued: { write: QueuedWrite; file?: string }[] = [];
  /** saved batch files whose writes are all applied, until their removal succeeds. */
  private readonly applied = new Set<string>();
  private flushing?: Promise<void>;

  constructor(private readonly host: WriteHost) {}

  /** queues a saved batch's writes together, so applying the last one releases its file for removal. */
  restore({ file, writes }: SavedWrites): void {
    for (const write of writes) this.queued.push({ write, file });

    // an empty batch queues nothing whose completion would release its file
    if (!writes.length) this.applied.add(file);
  }

  /** queues without flushing, for a write that waits for the next tick. */
  push(write: QueuedWrite): void {
    this.queued.push({ write });
  }

  queue(write: QueuedWrite): void {
    this.push(write);
    void this.flush();
  }

  /** runs while closing too, without admission, so a resume or answer made just before /restart gets one last attempt. */
  flush(): Promise<void> {
    if (!this.queued.length && !this.applied.size) return Promise.resolve();

    this.flushing ??= this.host
      .serialize(async () => {
        try {
          await this.apply();
        } catch (error) {
          // the unrecorded write is the failure to report; a removal that fails too is retried and reported by a later flush
          await this.removeApplied().catch(() => {});

          throw error;
        }

        await this.removeApplied();
        this.host.flushed();
      })
      .catch((error: unknown) => this.host.failed(error))
      .finally(() => {
        this.flushing = undefined;
      });

    return this.flushing;
  }

  private async apply(): Promise<void> {
    while (this.queued.length) {
      const { write, file } = this.queued[0]!;
      const { conversation } = write;
      const deadline = Date.now() + transactionBudget;

      if (write.kind === 'answer')
        await this.host.registry.answerPeers(
          conversation,
          write.answers,
          deadline,
          true,
        );
      else if (write.kind === 'resume')
        await this.host.registry.resumeByUser(
          conversation,
          write.pauses,
          deadline,
        );
      else
        for (const pause of write.pauses)
          await this.host.registry.confirmPause(conversation, pause, deadline);

      this.queued.shift();

      if (file && this.queued[0]?.file !== file) this.applied.add(file);
    }
  }

  /** a failed removal is reported and retried on later flushes without holding back queued writes; until it succeeds the next start repeats the batch's idempotent writes. */
  private async removeApplied(): Promise<void> {
    const failures: unknown[] = [];

    for (const file of this.applied)
      try {
        await this.host.registry.removeQueuedWrites(file);
        this.applied.delete(file);
      } catch (error) {
        failures.push(error);
      }

    if (failures.length) throw failures[0];
  }

  /** the last flush ran when the conversation deactivated, so whatever a busy ledger still holds back goes to disk. */
  async keep(): Promise<void> {
    await this.flushing;

    const unsaved = this.queued
      .splice(0)
      .flatMap(({ write, file }) => (file ? [] : [write]));

    if (unsaved.length) await this.host.registry.keepQueuedWrites(unsaved);
  }
}
