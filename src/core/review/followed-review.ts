/**
 * the `/review` an automatic turn requested before pushing, from admission through the continuation turn Witch starts
 * after it. a request belongs to the owner whose turn was running when it was admitted, or to the owner whose review's
 * continuation asked for another one. between the review and its continuation the owner is parked: unrelated work
 * may run then, so it neither inherits the owner's requests nor counts as the owner's turn.
 */
export class FollowedReview<T> {
  private owner?: T;
  private requested = false;
  private stage?: 'running' | 'parked';

  /** the owner whose request waits to run. */
  get pending(): T | undefined {
    return this.requested ? this.owner : undefined;
  }

  /** the owner whose review, or its continuation turn, is running. */
  get active(): T | undefined {
    return this.stage === 'running' ? this.owner : undefined;
  }

  /** the owner whose review has started and whose continuation hasn't ended, for revalidating its binding. */
  get followed(): T | undefined {
    return this.stage ? this.owner : undefined;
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
    this.stage = 'running';
  }

  /** the review ended and its continuation waits for delivery. */
  park(): void {
    if (this.stage === 'running') this.stage = 'parked';
  }

  /** the parked continuation dispatches. */
  resume(): void {
    if (this.stage === 'parked') this.stage = 'running';
  }

  /** the owner whose review just ended, continuation included. */
  end(): T | undefined {
    if (!this.stage) return;

    this.stage = undefined;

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
    this.stage = undefined;
  }
}
