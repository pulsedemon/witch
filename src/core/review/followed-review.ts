/**
 * the `/review` an automatic turn requested before pushing, from admission through the continuation turn Witch starts
 * after it. a request belongs to the owner whose turn was running when it was admitted, or to the owner whose review's
 * continuation asked for another one.
 */
export class FollowedReview<T> {
  private owner?: T;
  private requested = false;
  private running = false;

  /** the owner whose request waits to run. */
  get pending(): T | undefined {
    return this.requested ? this.owner : undefined;
  }

  /** the owner whose review, or its continuation turn, is running. */
  get active(): T | undefined {
    return this.running ? this.owner : undefined;
  }

  /** records an admitted request for the owner whose turn is running, if any. */
  request(running: T | undefined): void {
    const owner = running ?? this.active;

    if (owner === undefined) return;

    this.owner = owner;
    this.requested = true;
  }

  /** delivery took the waiting request to run it. */
  take(): void {
    if (!this.requested) return;

    this.requested = false;
    this.running = true;
  }

  /** the owner whose review just ended, continuation included. */
  end(): T | undefined {
    if (!this.running) return;

    this.running = false;

    return this.owner;
  }

  /** the owner whose waiting request was dropped. */
  drop(): T | undefined {
    if (!this.requested) return;

    this.requested = false;

    return this.owner;
  }

  clear(): void {
    this.owner = undefined;
    this.requested = false;
    this.running = false;
  }
}
