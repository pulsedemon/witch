import { joinStops, NativeStop, stopDeadline } from '../../agents/shutdown.js';
import type { AgentStopOptions, ReviewHold } from '../../agents/types.js';
import { errorMessage } from '../../errors.js';
import type { ReviewCarried } from '../coordination/coordination-state.js';
import type { RequestedReview, ReviewHost } from './review-host.js';
import { ReviewLifetime } from './review-lifetime.js';
import { runReviewCommand } from './review-run.js';
import {
  carriedCount,
  describeCarried,
  describeDiscoveryBlockers,
  discoveryCarry,
  reviewNames,
} from './review.js';

export class FileReviews {
  private current?: ReviewLifetime;
  private retained = new Set<ReviewLifetime>();
  private pending?: RequestedReview & { argument: string };

  constructor(
    private readonly failed: (error: unknown) => void,
    private readonly retainReviewers: (deadline: number) => boolean,
  ) {}

  get active(): boolean {
    return !!this.current;
  }

  /** the files the running review reads. reviewers retained past a stop have no outcome left to protect. */
  get hold(): ReviewHold | undefined {
    return this.current?.retained ? undefined : this.current?.held;
  }

  /** closes reviewer admission before preserving the batch, under the caller's stop deadline. */
  prepareStop(options: AgentStopOptions, switching = false): AgentStopOptions {
    const stop = { ...options, deadline: stopDeadline(options.deadline) };
    const review = this.current;

    if (!review) return stop;

    review.stoppedBy(switching ? 'a runtime switch' : 'an interruption');

    if (!this.retainReviewers(stop.deadline) && !switching) return stop;

    const batch = review.preserve(new NativeStop(stop));

    if (!batch) return stop;

    this.retained.add(review);
    const forget = () => this.retained.delete(review);
    void batch.then(forget, forget);

    return stop;
  }

  get carrying(): boolean {
    return this.retained.size > 0;
  }

  get busy(): boolean {
    return this.active || this.carrying;
  }

  /** the agent's request that hasn't started. */
  get requested() {
    return this.pending;
  }

  request(
    argument: string,
    expanding: boolean,
    { declined, outgoingPatch, expandedBase }: ReviewCarried,
    agent: string,
  ): void {
    if (this.active)
      throw new Error(
        'A /review is already running. Request another once it ends.',
      );

    if (this.pending !== undefined)
      throw new Error(
        `A /review of ${this.pending.argument} is already waiting to run. That request stands.`,
      );

    if (expanding && !expandedBase)
      throw new Error(
        'Expanded verification requires --expanded-base with the screened base commit ID.',
      );

    if (!expanding && expandedBase !== undefined)
      throw new Error(
        'Only expanded feedback verification can supply --expanded-base.',
      );

    if (!(expanding && argument === '') && !reviewNames(argument).some(Boolean))
      throw new Error('Name the files to review.');

    this.pending = { argument, agent, declined, outgoingPatch, expandedBase };
  }

  takeRequest() {
    const request = this.pending;
    this.pending = undefined;

    return request;
  }

  stop(reason: Error): Promise<void> | undefined {
    if (!this.current?.retained) return this.current?.stop(reason);
  }

  async close(reason: Error): Promise<void> {
    await joinStops([...this.retained].map((review) => review.stop(reason)));
  }

  async run(
    argument: string,
    host: Omit<ReviewHost, 'lifetime' | 'failed' | 'summary' | 'deferred'>,
  ): Promise<boolean> {
    const lifetime = new ReviewLifetime();
    this.current ??= lifetime;
    const reasons: string[] = [];
    let summarized = false;
    let settled = false;

    const review: ReviewHost = {
      ...host,
      lifetime,
      failed: this.failed,
      notice: (text) => {
        reasons.push(text);
        host.notice(text);
      },
      summary: (text) => {
        summarized = true;
        host.retain(text);
      },
    };

    try {
      settled = await runReviewCommand(argument, review);

      return settled;
    } catch (error) {
      if (!host.requested) throw error;

      reasons.push(errorMessage(error));
      this.failed(error);

      return false;
    } finally {
      if (this.current === lifetime) this.current = undefined;

      const interrupted = lifetime.interruptedRound?.summary;

      // this can follow reviewers or a correction turn, so it doesn't say the review never ran
      if (!summarized && (host.requested || interrupted))
        host.retain(
          `Witch could not complete /review ${argument}: ${interrupted ?? (lifetime.signal.aborted ? 'it was stopped' : (reasons.at(-1) ?? 'it did not start'))}`,
        );

      if (!settled && review.deferred) {
        host.deferredStop?.();
        const { suggestions, discovery, verified } = review.deferred;
        const carry = verified ?? discoveryCarry(suggestions, discovery);

        if (!review.deferred.listed) {
          if (!review.deferred.reportedBlockers && discovery.declined.length)
            host.retain(describeDiscoveryBlockers(discovery));

          if (carriedCount(carry)) host.retain(describeCarried(carry));
        }
      }
    }
  }
}
