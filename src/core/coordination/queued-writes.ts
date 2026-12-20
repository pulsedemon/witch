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

  /** a recorded batch's file stays on disk; the next start only repeats its idempotent writes, so this never fails a close. */
  removalFailed(error: unknown): void;

  removed(): void;
}

/** writes that must outlast a busy ledger; ticks retry them, deactivation tries once more, and a close saves the rest for the next Witch to start. */
export class QueuedWrites {
  /** `file` marks a write a saved batch still holds on disk. */
  private queued: { write: QueuedWrite; file?: string }[] = [];
  /** saved batch files whose writes are all applied, until their removal succeeds. */
  private readonly applied = new Set<string>();
  private flushing?: Promise<void>;
  private removing?: Promise<void>;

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

  /** close waits for ledger writes. a stalled removal can safely finish after close or leave the batch for replay. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;

    if (!this.queued.length) {
      this.cleanup();

      return Promise.resolve();
    }

    this.flushing = this.host
      .serialize(() => this.apply())
      .then(() => this.cleanup());

    return this.flushing;
  }

  private async apply(): Promise<void> {
    try {
      while (this.queued.length) {
        const { write, file } = this.queued[0]!;
        await this.record(write);
        this.queued.shift();

        if (file && this.queued[0]?.file !== file) this.applied.add(file);
      }

      this.host.flushed();
    } catch (error) {
      this.host.failed(error);
    } finally {
      this.flushing = undefined;
    }
  }

  private async record(write: QueuedWrite): Promise<void> {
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
  }

  private cleanup(): void {
    if (!this.applied.size || this.removing) return;

    this.removing = this.removeApplied().finally(() => {
      this.removing = undefined;
    });
  }

  private async removeApplied(): Promise<void> {
    let failure: { error: unknown } | undefined;

    for (const file of this.applied)
      try {
        await this.host.registry.removeQueuedWrites(file);
        this.applied.delete(file);
      } catch (error) {
        failure ??= { error };
      }

    if (failure) this.host.removalFailed(failure.error);
    else this.host.removed();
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
