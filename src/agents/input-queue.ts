export class InputQueue<T> implements AsyncIterable<T> {
  private items: { value: T; consumed: () => void }[] = [];
  private waiting = Promise.withResolvers<void>();
  private ended = false;
  private flushed = Promise.resolve();

  push(item: T): void {
    if (this.ended) throw new Error('Agent input is closed');

    const consumed = Promise.withResolvers<void>();
    // chained, so withdrawing this input can't release a flush before earlier input is processed
    this.flushed = Promise.all([this.flushed, consumed.promise]).then(() => {});
    this.items.push({ value: item, consumed: consumed.resolve });
    this.waiting.resolve();
  }

  /** removes the first input matching `match` that the consumer hasn't taken; false when there is none. */
  withdraw(match: (item: T) => boolean): boolean {
    const index = this.items.findIndex(({ value }) => match(value));

    if (index < 0) return false;

    this.items.splice(index, 1)[0]!.consumed();

    return true;
  }

  /** waits for consumer processing of all inputs queued before this call. */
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
        yield item.value;
        item.consumed();
      }
    }
  }
}
