import {
  DeadlineExpired,
  transactionBudget,
} from '../../persistence/coordination.js';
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
  private removing?: Promise<void>;
  private failure?: unknown;
  private closing?: Promise<unknown>;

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

      this.failure = undefined;
      this.host.flushed();
    } catch (error) {
      this.failure = error;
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

  /** a file that can't be removed is retried on the next flush and never reported as coordination failing, since the next start would only repeat its idempotent writes. */
  private async removeApplied(): Promise<void> {
    for (const file of this.applied)
      try {
        await this.host.registry.removeQueuedWrites(file);
        this.applied.delete(file);
      } catch {
        // retried by the next flush
      }
  }

  /** a close's last flush, run once even when deactivation and the close both ask: no tick follows to retry it, so its failure is returned unless it ran out of time, which keep() saves for the next start. */
  last(): Promise<unknown> {
    this.closing ??= this.flush().then(() =>
      this.failure instanceof DeadlineExpired ? undefined : this.failure,
    );

    return this.closing;
  }

  /** the last flush ran when the conversation deactivated, so whatever a busy ledger still holds back goes to disk. a removal still running holds the close, which a second interrupt can quit, rather than the exit after it. */
  async keep(): Promise<void> {
    await this.flushing;

    const unsaved = this.queued
      .splice(0)
      .flatMap(({ write, file }) => (file ? [] : [write]));

    if (unsaved.length) await this.host.registry.keepQueuedWrites(unsaved);

    await this.removing;
  }
}
