import { branchPrefix, type RequestBinding } from './request-binding.js';

/** consecutive blocker stops on one branch before Witch ends the review loop with a push. */
export const stopLimit = 3;

/** counts an agent's consecutive reviews that stopped on blockers for one checkout and branch. */
export class ReviewStreak {
  private change?: string;
  private stops = 0;

  /** records a review's end and answers whether its blocker stop reached the limit, which starts the count over. a review in a feedback batch or a repair passes no `binding`, since those end an unsettled review their own way, and a stop for any other reason leaves the count as it was. */
  record(
    binding: RequestBinding | false | undefined,
    settled: boolean,
    blocked: boolean,
  ): boolean {
    if (!binding || (!settled && !blocked)) return false;

    const { cwd, head } = binding;
    // a detached HEAD's commit changes with every fix, so the directory alone identifies it
    const change = `${cwd}\0${head?.startsWith(branchPrefix) ? head : ''}`;

    if (change !== this.change) this.reset();

    this.change = change;
    this.stops = settled ? 0 : this.stops + 1;

    if (this.stops < stopLimit) return false;

    this.reset();

    return true;
  }

  reset(): void {
    this.change = undefined;
    this.stops = 0;
  }
}
