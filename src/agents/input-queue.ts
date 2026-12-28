export class InputQueue<T> implements AsyncIterable<T> {
  private items: {
    value: T;
    consumed: () => void;
    beforeTake?: () => Promise<boolean> | undefined;
  }[] = [];
  private waiting = Promise.withResolvers<void>();
  private ended = false;
  private flushed = Promise.resolve();

  push(item: T, beforeTake?: () => Promise<boolean> | undefined): void {
    if (this.ended) throw new Error('Agent input is closed');

    const consumed = Promise.withResolvers<void>();
    // chained, so withdrawing this input can't release a flush before earlier input is processed
    this.flushed = Promise.all([this.flushed, consumed.promise]).then(() => {});
    this.items.push({ value: item, consumed: consumed.resolve, beforeTake });
    this.waiting.resolve();
  }

  /**
   * removes and returns the inputs matching `match` that the consumer hasn't taken; `match` must not call into the
   * queue.
   */
  withdraw(match: (item: T) => boolean): T[] {
    const kept: typeof this.items = [];
    const withdrawn: typeof this.items = [];

    // `match` runs over every input before any is removed, so a throw leaves the queue and its flush untouched
    for (const item of this.items)
      (match(item.value) ? withdrawn : kept).push(item);

    this.items = kept;

    return withdrawn.map(({ value, consumed }) => {
      consumed();

      return value;
    });
  }

  /** waits until each input queued before this call has been processed by the consumer or withdrawn. */
  flush(): Promise<void> {
    return this.flushed;
  }

  close(): void {
    this.ended = true;
    this.waiting.resolve();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (!this.ended || this.items.length > 0) {
      if (this.items.length === 0) {
        await this.waiting.promise;
        this.waiting = Promise.withResolvers<void>();
      }

      while (this.items.length > 0) {
        const item = this.items.shift()!;
        const gate = item.beforeTake?.();

        if (!gate || (await gate)) yield item.value;

        item.consumed();
      }
    }
  }
}
