import { EarlierRequests, type EarlierRequest } from './earlier-requests.js';
import { branchPrefix, type RequestBinding } from './request-binding.js';

/** consecutive blocker stops of one change before Witch ends the review loop with a push. outside a repair, a stop recorded as `verified` ends it at once. */
export const stopLimit = 3;

/** a blocker stop that left no fewer blockers than the stop before it in the same count. */
export interface Stall {
  blockers: number;
  previous: number;
}

/** how a review's end left the count: at the limit, which starts it over, and whether its stop stalled. */
export interface StreakEnd {
  limit: boolean;
  stalled?: Stall;
}

/** consecutive blocker stops of the change `key` names; another key starts the count at one. */
class Stops<Key> {
  private key?: Key;
  private stops = 0;
  private blockers = 0;

  /** `blockers` is the stop's blocker count, or 0 for a settled review. a `verified` stop reaches the limit whatever its count. */
  record(key: Key, blockers: number, verified: boolean): StreakEnd {
    if (key !== this.key) this.reset();

    const previous = this.blockers;
    this.key = key;
    this.stops = blockers ? this.stops + 1 : 0;
    this.blockers = blockers;
    const limit = this.stops >= (verified ? 1 : stopLimit);

    if (limit) this.reset();

    return blockers && previous && blockers >= previous
      ? { limit, stalled: { blockers, previous } }
      : { limit };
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
  private readonly earlierRequests = new EarlierRequests<string>();

  /** a request's view of its branch's earlier unsettled requests. a detached HEAD or a directory outside Git has none, since its key can't tell one change from an unrelated one. */
  earlier(binding: RequestBinding): EarlierRequest | undefined {
    return binding.head?.startsWith(branchPrefix)
      ? this.earlierRequests.begin(ordinaryKey(binding))
      : undefined;
  }

  /** records a review's end, with `blockers` counted at a blocker stop and 0 for a settled review, which starts the count over. a review in a feedback batch or of a blocked-merge repair passes no `binding`, since a batch ends an unsettled review its own way and that repair pushes only its merges, and a stop for any other reason leaves the counts as they were. a repair never stalls, since its turns push only the repair and can neither redesign the change nor split it. `verified` marks a blocker stop after verification outside a repair review, which reaches the limit at once: another request would review that stop's fixes as new text, and ending the loop at a later stop would leave that stop's fixes just as unreviewed. any other stop counts toward `stopLimit`, as every stop of a repair does. */
  record(
    binding: RequestBinding | false | undefined,
    settled: boolean,
    blockers: number,
    repair?: object,
    verified = false,
  ): StreakEnd {
    if (!binding || (!settled && !blockers)) return { limit: false };

    if (repair)
      return { limit: this.repairs.record(repair, blockers, false).limit };

    const key = ordinaryKey(binding);
    const end = this.ordinary.record(key, blockers, verified);

    if (blockers && !end.limit) this.earlierRequests.keep(key);
    else this.earlierRequests.clear();

    return end;
  }

  reset(): void {
    this.ordinary.reset();
    this.repairs.reset();
    this.earlierRequests.clear();
  }
}

/** a detached HEAD's commit changes with every fix, so the directory alone identifies it. */
const ordinaryKey = ({ cwd, head }: RequestBinding) =>
  `${cwd}\0${head?.startsWith(branchPrefix) ? head : ''}`;
