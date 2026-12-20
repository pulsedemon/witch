import { errorMessage } from '../../errors.js';
import type { Routed } from '../runtime/routing.js';
import type { RetainedReview } from './retained-review.js';
import type { ReviewHost } from './review-run.js';
import { interruptibleRead } from './review-files.js';
import {
  describeDiscoveryBlockers,
  reviewerFindings,
  reviewerProblem,
  type DiscoveryBlockers,
} from './review.js';
import type { Reviewer, ReviewerResult } from './reviewers.js';

type BatchHost = Pick<
  ReviewHost,
  'lifetime' | 'notice' | 'failed' | 'retainedReport'
>;

export function isReviewAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (error === signal.reason ||
      (error instanceof Error && error.cause === signal.reason))
  );
}

async function deliverRetainedReview(
  host: BatchHost,
  reviewer: Reviewer & { route: Routed },
  result: ReviewerResult,
  cwd: string,
  files: readonly string[],
  targets: () => Promise<RetainedReview['checkTargets']>,
  discovery: DiscoveryBlockers | undefined,
): Promise<void> {
  const signal = host.lifetime.workerSignal;

  if (signal.aborted) return;

  try {
    const review = reviewerFindings(result, reviewer.route, cwd, files, {
      verificationBlockers: discovery?.blockers.length || undefined,
    });

    if ('failure' in review) {
      host.notice(
        `Review stopped: ${reviewerProblem(reviewer, review.failure)}`,
      );

      return;
    }

    const retained = {
      reportFile: reviewer.reportFile,
      checkTargets: await targets(),
    };

    const report = discovery
      ? `${describeDiscoveryBlockers(discovery)}\n\nVerification report:\n${result.report}`
      : result.report;

    await interruptibleRead(
      () => host.retainedReport(reviewer.name, report, signal, retained),
      signal,
    );
  } catch (error) {
    if (!signal.aborted) host.notice(errorMessage(error));
  }
}

/** launches a pass's reviewers. a report that finishes after Escape or a runtime switch is delivered as a retained review. */
export async function collectReviewerBatch(
  host: BatchHost,
  cwd: string,
  files: readonly string[],
  reviewers: readonly (Reviewer & { route: Routed })[],
  targets: () => Promise<RetainedReview['checkTargets']>,
  discovery: DiscoveryBlockers | undefined,
  launch: (
    settled: (index: number, result: ReviewerResult) => void,
  ) => Promise<ReviewerResult[]>,
) {
  const { lifetime } = host;
  const { signal, workerSignal } = lifetime;
  const finished = new Map<number, ReviewerResult>();
  const reporting: Promise<void>[] = [];

  const deliverFinished = () => {
    if (!lifetime.retained || workerSignal.aborted) return;

    for (const [index, result] of finished) {
      reporting.push(
        deliverRetainedReview(
          host,
          reviewers[index]!,
          result,
          cwd,
          files,
          targets,
          discovery,
        ),
      );
    }

    finished.clear();
  };

  signal.addEventListener('abort', deliverFinished, { once: true });

  const batch = launch((index, result) => {
    finished.set(index, result);
    deliverFinished();
  });

  const delivered = lifetime.track(
    batch
      .catch((error: unknown) => {
        if (lifetime.retained) {
          if (isReviewAbort(error, signal)) return [];

          host.failed(error);
        }

        throw error;
      })
      .finally(async () => {
        signal.removeEventListener('abort', deliverFinished);
        deliverFinished();
        await Promise.all(reporting);
      }),
  );

  return interruptibleRead(() => delivered, signal).catch(
    async (error: unknown) => {
      if (!isReviewAbort(error, signal)) throw error;

      if (!lifetime.retained)
        await delivered.catch((failure: unknown) => {
          if (!isReviewAbort(failure, workerSignal)) throw failure;
        });

      return undefined;
    },
  );
}
