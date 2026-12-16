import { branchPrefix, type RequestBinding } from './request-binding.js';

/** consecutive blocker stops of one change before Witch ends the review loop with a push. */
export const stopLimit = 3;

/** consecutive blocker stops of the change `key` names; another key starts the count at one. */
class Stops<Key> {
  private key?: Key;
  private stops = 0;

  /** answers whether this stop reached the limit, which starts the count over as a settled review does. */
  record(key: Key, settled: boolean): boolean {
    if (key !== this.key) this.reset();

    this.key = key;
    this.stops = settled ? 0 : this.stops + 1;

    if (this.stops < stopLimit) return false;

    this.reset();

    return true;
  }

  reset(): void {
    this.key = undefined;
    this.stops = 0;
  }
}

/**
 * counts an agent's consecutive reviews that stopped on blockers: an ordinary review's for its checkout and branch,
 * and a repair's for that repair alone, so neither count moves the other and a replaced repair's stops end with it.
 */
export class ReviewStreak {
  private readonly ordinary = new Stops<string>();
  private readonly repairs = new Stops<object>();

  /** records a review's end and answers whether its blocker stop reached the limit. a review in a feedback batch or of a blocked-merge repair passes no `binding`, since a batch ends an unsettled review its own way and that repair pushes only its merges, and a stop for any other reason leaves the counts as they were. */
  record(
    binding: RequestBinding | false | undefined,
    settled: boolean,
    blocked: boolean,
    repair?: object,
  ): boolean {
    if (!binding || (!settled && !blocked)) return false;

    if (repair) return this.repairs.record(repair, settled);

    const { cwd, head } = binding;

    // a detached HEAD's commit changes with every fix, so the directory alone identifies it
    return this.ordinary.record(
      `${cwd}\0${head?.startsWith(branchPrefix) ? head : ''}`,
      settled,
    );
  }

  reset(): void {
    this.ordinary.reset();
    this.repairs.reset();
  }
}
