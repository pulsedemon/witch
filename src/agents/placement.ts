import type { SendOptions } from './types.js';

/** a stop releases the native turn even when the placement save never settles. */
export class Placement {
  private readonly cancelled = Promise.withResolvers<false>();
  private pending = false;
  private ended = false;

  get stopped() {
    return this.ended;
  }

  async wait(check: NonNullable<SendOptions['canStart']>): Promise<boolean> {
    if (this.ended) return false;

    this.pending = true;

    try {
      return await Promise.race([this.cancelled.promise, check()]);
    } finally {
      this.pending = false;
    }
  }

  /** keep ordinary sends synchronous until their first write. only a deferred review check needs to wait for placement first. */
  reports(
    { familiarReports, canStart, reportsAfterPlacement }: SendOptions,
    placed = false,
  ): Pick<SendOptions, 'familiarReports' | 'canStart'> {
    if (placed) return { familiarReports };

    if (
      !reportsAfterPlacement ||
      !canStart ||
      typeof familiarReports !== 'function'
    )
      return { familiarReports, canStart };

    return {
      familiarReports: async () =>
        (await this.wait(canStart)) ? familiarReports() : false,
    };
  }

  /** a pending check precedes native input, so there is nothing to interrupt on the wire. */
  stop(): boolean {
    this.ended = true;
    this.cancelled.resolve(false);

    return this.pending;
  }
}
