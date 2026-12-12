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
