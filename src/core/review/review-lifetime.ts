import { beforeDeadline, joinStops } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';

export class ReviewPreflights extends Map<
  string | undefined,
  { stop: AbortController; checked: Promise<string | undefined> }
> {
  constructor(
    /** keeps a line for a conversation's next turn. */
    private readonly late: (owner: string, text: string) => void,
  ) {
    super();
  }

  /** given `open`, the open conversation or none during a switch, a stopped check that fails once its own conversation is leaving tells that conversation and resolves. */
  run(
    owner: string | undefined,
    check: (signal: AbortSignal) => Promise<string | undefined>,
    open?: () => string | undefined,
  ) {
    const stop = new AbortController();

    const checked = check(stop.signal)
      .catch((error: unknown) => {
        if (!open || !stop.signal.aborted || open() === owner) throw error;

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

export class ReviewCaptures {
  private readonly owners = new Map<Promise<void>, string>();

  track(id: string, cleanup: Promise<void>): void {
    this.owners.set(cleanup, id);
    const forget = () => this.owners.delete(cleanup);
    void cleanup.then(forget, forget);
  }

  stopping(id: string | undefined, deadline: number) {
    const captures = [...this.owners].filter(([, owner]) => owner === id);

    if (captures.length)
      return beforeDeadline(
        joinStops(captures.map(([cleanup]) => cleanup)),
        deadline,
      );
  }
}

/** preservation stops the review loop and lets already launched reviewers finish with their staged inputs. */
export class ReviewLifetime {
  private readonly workers = new AbortController();
  private readonly loop = new AbortController();
  private batch?: Promise<unknown>;
  private reviewersStarted = false;
  private isRetained = false;

  get retained(): boolean {
    return this.isRetained;
  }

  get signal(): AbortSignal {
    return this.loop.signal;
  }

  get workerSignal(): AbortSignal {
    return this.workers.signal;
  }

  beginReviewerLaunch(): void {
    this.reviewersStarted = true;
  }

  track<T>(batch: Promise<T>): Promise<T> {
    this.batch = batch;

    return batch.finally(() => {
      if (this.batch === batch) {
        this.batch = undefined;
        this.reviewersStarted = false;
      }
    });
  }

  preserve(reason: Error): Promise<unknown> | undefined {
    if (!this.batch || !this.reviewersStarted || this.signal.aborted) return;

    this.isRetained = true;
    this.loop.abort(reason);

    return this.batch;
  }

  async stop(reason: Error): Promise<void> {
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
