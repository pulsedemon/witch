import { branchPrefix, type RequestBinding } from './request-binding.js';

/** consecutive blocker stops of one change before Witch ends the review loop with a push. */
export const stopLimit = 3;

/** a blocker stop that left no fewer blockers than the stop before it in the same count. */
export interface Stall {
  blockers: number;
  previous: number;
}

/** how a review's end left the count: at the limit, which starts it over, or stalled short of it. */
export interface StreakEnd {
  limit: boolean;
  stalled?: Stall;
}

/** consecutive blocker stops of the change `key` names; another key starts the count at one. */
class Stops<Key> {
  private key?: Key;
  private stops = 0;
  private blockers = 0;

  /** `blockers` is the stop's blocker count, or 0 for a settled review. */
  record(key: Key, blockers: number): StreakEnd {
    if (key !== this.key) this.reset();

    const previous = this.blockers;
    this.key = key;
    this.stops = blockers ? this.stops + 1 : 0;
    this.blockers = blockers;

    if (this.stops >= stopLimit) {
      this.reset();

      return { limit: true };
    }

    return blockers && previous && blockers >= previous
      ? { limit: false, stalled: { blockers, previous } }
      : { limit: false };
  }

  reset(): void {
    this.key = undefined;
    this.stops = 0;
    this.blockers = 0;
  }
}

/**
 * counts an agent's consecutive reviews that stopped on blockers: an ordinary review's for its checkout and branch,
 * and a repair's for that repair alone, so neither count moves the other and a replaced repair's stops end with it.
 */
export class ReviewStreak {
  private readonly ordinary = new Stops<string>();
  private readonly repairs = new Stops<object>();

  /** records a review's end, with `blockers` counted at a blocker stop; a settled review starts the count over whatever it counted. a review in a feedback batch or of a blocked-merge repair passes no `binding`, since a batch ends an unsettled review its own way and that repair pushes only its merges, and a stop for any other reason leaves the counts as they were. a repair never stalls, since its turns push only the repair and can neither redesign the change nor split it. */
  record(
    binding: RequestBinding | false | undefined,
    settled: boolean,
    blockers: number,
    repair?: object,
  ): StreakEnd {
    if (!binding || (!settled && !blockers)) return { limit: false };

    const stop = settled ? 0 : blockers;

    if (repair) return { limit: this.repairs.record(repair, stop).limit };

    const { cwd, head } = binding;

    // a detached HEAD's commit changes with every fix, so the directory alone identifies it
    return this.ordinary.record(
      `${cwd}\0${head?.startsWith(branchPrefix) ? head : ''}`,
      stop,
    );
  }

  reset(): void {
    this.ordinary.reset();
    this.repairs.reset();
  }
}
