import { beforeDeadline, joinStops } from '../../agents/shutdown.js';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { errorMessage } from '../../errors.js';
import { ReviewInputError } from './review-files.js';
import type { ReviewContinuation } from './review-continuation.js';
import type { ReviewHold } from '../../agents/types.js';

/** the reason a conversation switch gives for dropping a review. */
export const conversationChanged = 'the conversation changed';

export class ReviewPreflights extends Map<
  string | undefined,
  { stop: AbortController; checked: Promise<string | undefined> }
> {
  private readonly left = new WeakSet<AbortController>();

  constructor(
    /** keeps a line for a conversation's next turn. */
    private readonly late: (owner: string, text: string) => void,
  ) {
    super();
  }

  /** a switch stops the check before its conversation finishes closing, so its drop marks the check as that conversation's from then on. */
  stop(owner: string | undefined, reason: Error, why: string): void {
    const preflight = this.get(owner);

    if (preflight && why === conversationChanged) this.left.add(preflight.stop);

    preflight?.stop.abort(reason);
  }

  /** given `open`, the open conversation, a check that fails once a switch left its conversation, or after that conversation closed, tells that conversation and resolves. */
  run(
    owner: string | undefined,
    check: (signal: AbortSignal) => Promise<string | undefined>,
    open?: () => string | undefined,
  ) {
    const stop = new AbortController();

    const checked = check(stop.signal)
      .catch((error: unknown) => {
        if (!open || (open() === owner && !this.left.has(stop))) throw error;

        const { reason } = stop.signal as { reason: unknown };

        const stopped =
          error === reason ||
          (error instanceof Error && error.cause === reason);

        if (owner && !stopped)
          this.late(
            owner,
            `Witch could not finish a /review check: ${errorMessage(error)}`,
          );

        return undefined;
      })
      .finally(() => {
        if (this.get(owner)?.stop === stop) this.delete(owner);
      });

    // a stop joins this promise, so it gets the same handling as the caller
    this.set(owner, { stop, checked });

    return checked;
  }
}

export const reviewDescription = ({ typed }: ReviewContinuation) =>
  typed ? 'the /review the user typed' : 'the requested /review';

/** the lines for a request that never ran and a continuation that never started. the agent's argument shows only in the transcript; the agent hears which request through its own context. */
export const droppedLines = (
  why: string,
  argument: string | undefined,
  continuing: ReviewContinuation | undefined,
) => [
  ...(continuing === undefined
    ? []
    : [
        {
          shown: `Witch did not continue after /review ${continuing.argument}: ${why}`,
          retained: `Witch did not continue after ${reviewDescription(continuing)}: ${why}`,
        },
      ]),
  ...(argument === undefined
    ? []
    : [
        {
          shown: `Witch did not run /review ${argument}: ${why}`,
          retained: `Witch did not run the requested /review: ${why}`,
        },
      ]),
];

export class ReviewCaptures {
  private readonly owners = new Map<Promise<void>, string>();
  private readonly joined = new WeakSet<Promise<void>>();

  /** `unheard` gets a cleanup failure no stop joined to hear, and `settled` runs once the cleanup ends. */
  track(
    id: string,
    cleanup: Promise<void>,
    unheard: (error: unknown) => void,
    settled: () => void,
  ): void {
    this.owners.set(cleanup, id);

    void cleanup
      .catch((error: unknown) => {
        if (!this.joined.has(cleanup)) unheard(error);
      })
      .finally(() => {
        this.owners.delete(cleanup);
        settled();
      });
  }

  stopping(id: string | undefined, deadline: number) {
    return this.join(
      [...this.owners].flatMap(([cleanup, owner]) =>
        owner === id ? [cleanup] : [],
      ),
      deadline,
    );
  }

  /** shutdown joins the cleanup of every conversation, including one left while its cleanup ran. */
  closing(deadline: number) {
    return this.join([...this.owners.keys()], deadline);
  }

  private join(captures: Promise<void>[], deadline: number) {
    for (const cleanup of captures) this.joined.add(cleanup);

    if (captures.length) return beforeDeadline(joinStops(captures), deadline);
  }
}

/** preservation stops the review loop and gives admitted reviewers up to five minutes to finish. */
export class ReviewLifetime {
  private readonly workers = new AbortController();
  private readonly loop = new AbortController();
  private batch?: Promise<unknown>;
  private reviewerExpiry?: AbortController;
  private isRetained = false;
  private cause?: string;
  private unsettled?: {
    round: number;
    reviewers: readonly string[];
    directory: string;
  };

  /** the targets being read; a review with no live target holds none. */
  held?: ReviewHold;

  /** holds the files the names resolve to before `read` opens them, and fails a read that opened any other file, as when a link was redirected in between. */
  async reading<T extends { canonical: Readonly<Record<string, string>> }>(
    cwd: string,
    files: readonly string[],
    read: () => Promise<T>,
  ): Promise<T> {
    const paths = new Set(
      await Promise.all(files.map((file) => realpath(resolve(cwd, file)))),
    );

    this.held = files.length ? { names: files, paths: [...paths] } : undefined;
    const snapshot = await read();
    const opened = Object.keys(snapshot.canonical);

    if (
      opened.length !== paths.size ||
      !opened.every((path) => paths.has(path))
    )
      throw new ReviewInputError('A review target moved while it was read');

    return snapshot;
  }

  get retained(): boolean {
    return this.isRetained;
  }

  get signal(): AbortSignal {
    return this.loop.signal;
  }

  get workerSignal(): AbortSignal {
    return this.workers.signal;
  }

  /** expiry stops the processes while completed reports can still reach the conversation. */
  beginReviewerLaunch(
    round: number,
    reviewers: readonly string[],
    directory: string,
  ): AbortSignal {
    this.reviewerExpiry = new AbortController();
    this.unsettled = { round, reviewers, directory };

    return AbortSignal.any([this.workerSignal, this.reviewerExpiry.signal]);
  }

  acceptReports(): void {
    this.unsettled = undefined;
  }

  /** the first cause wins, since later stops only join it. */
  stoppedBy(cause: string): void {
    this.cause ??= cause;
  }

  /** what a stop interrupted, for a round whose reviewers launched and whose reports Witch hadn't accepted. */
  get interruptedRound(): { reason: string; summary: string } | undefined {
    if (!this.signal.aborted || !this.unsettled || !this.cause) return;

    const { round, reviewers, directory } = this.unsettled;
    const reason = `round ${round} was stopped by ${this.cause} before it settled the reports of ${reviewers.join(', ')}`;

    return { reason, summary: `${reason} · reports in ${directory}` };
  }

  track<T>(batch: Promise<T>): Promise<T> {
    this.batch = batch;

    return batch.finally(() => {
      if (this.batch === batch) {
        this.batch = undefined;
        this.reviewerExpiry = undefined;
      }
    });
  }

  preserve(reason: Error): Promise<unknown> | undefined {
    const expiry = this.reviewerExpiry;

    if (!this.batch || !expiry || this.signal.aborted) return;

    this.isRetained = true;
    this.loop.abort(reason);
    const minutes = 5;

    const timer = setTimeout(
      () =>
        expiry.abort(
          new Error(`Witch's ${minutes}-minute review retention limit expired`),
        ),
      minutes * 60_000,
    );

    return this.batch.finally(() => clearTimeout(timer));
  }

  async stop(reason: Error): Promise<void> {
    this.stoppedBy('an interruption');
    this.workers.abort(reason);
    this.loop.abort(reason);

    await this.batch?.catch((error: unknown) => {
      if (
        error !== reason &&
        !(error instanceof Error && error.cause === reason)
      )
        throw error;
    });
  }
}
