import { errorMessage } from '../../errors.js';
import type { ControlOutcome } from '../../persistence/control.js';
import { briefReviewers } from './brief-parts.js';
import type { ReviewRetry, Routed } from '../runtime/routing.js';
import type { RetainedReview } from './retained-review.js';
import type { ReviewHost } from './review-host.js';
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
  const finished = new Map<(typeof reviewers)[number], ReviewerResult>();
  const reporting: Promise<void>[] = [];

  const deliverFinished = () => {
    if (!lifetime.retained || workerSignal.aborted) return;

    for (const [reviewer, result] of finished) {
      // a retry replaces the reviewer in the same slot, superseding its credit refusal.
      if (!reviewers.includes(reviewer)) continue;

      reporting.push(
        deliverRetainedReview(
          host,
          reviewer,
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
    finished.set(reviewers[index]!, result);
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

/** reuse the same staged files and briefs. only the parts refused for credits need another reviewer. */
export async function runReviewers(
  host: Pick<ReviewHost, 'reviewers' | 'lifetime' | 'notice'>,
  reviewers: (Reviewer & { route: Routed })[],
  parts: number,
  options: Parameters<typeof briefReviewers>[2] & {
    label(route: Routed): string;

    /** adds a line to the review's record summary. */
    logged(line: string): void;
  },
  routeReview: (retry: ReviewRetry) => Promise<ControlOutcome>,
  verifyDirectories: () => Promise<void>,
  settled: (index: number, result: ReviewerResult) => void,
  input: Omit<
    Parameters<ReviewHost['reviewers']['run']>[0],
    'reviewers' | 'settled' | 'signal'
  >,
) {
  const { lifetime } = host;

  const run = (batch: Reviewer[], report: typeof settled) => {
    const signal = lifetime.beginReviewerLaunch(
      options.round,
      reviewers.map(({ name }) => name),
      options.directory,
    );

    return host.reviewers.run({
      ...input,
      reviewers: batch,
      signal,
      settled(index, result) {
        if (signal.aborted && !lifetime.workerSignal.aborted)
          result.diagnostics = [errorMessage(signal.reason), result.diagnostics]
            .filter(Boolean)
            .join(' · ');

        report(index, result);
      },
    });
  };

  await verifyDirectories();
  lifetime.signal.throwIfAborted();
  const results = await run(reviewers, settled);

  if (lifetime.signal.aborted) return results;

  const refused = results.flatMap((result, index) => {
    const { route } = reviewers[index]!;

    return result.code === 1 &&
      result.exhausted &&
      route.runtime === 'opencode' &&
      route.from
      ? [index]
      : [];
  });

  if (!refused.length) return results;

  const seat = reviewers[refused[0]!]!.route.from!;

  for (const [index, result] of results.entries()) {
    const { route } = reviewers[index]!;

    if (refused.includes(index)) {
      if (route.from !== seat) return results;

      continue;
    }

    const review = reviewerFindings(
      result,
      route,
      input.citationDirectory ?? input.cwd,
      input.targets ?? [],
      { verificationBlockers: input.verificationBlockers },
    );

    if ('failure' in review) return results;
  }

  const used = reviewers.map(({ route }) => route.runtime);
  const reply = await routeReview({ seat, used });

  if (reply.kind !== 'route') return results;

  const replacement = reply.routes.find(
    ({ runtime, from }) =>
      (runtime === seat || from === seat) && !used.includes(runtime),
  );

  if (!replacement) return results;

  const launches = briefReviewers(parts, [replacement], options);
  const width = reviewers.length / parts;

  const retry = refused.map(
    (index) => launches[Math.floor(index / width)]!.reviewers[0]!,
  );

  await verifyDirectories();
  lifetime.signal.throwIfAborted();

  host.notice(
    `Review round ${options.round} · ${options.label(replacement)} replaces opencode after a credit refusal`,
  );

  options.logged(
    `Review round ${options.round} · ${`${replacement.runtime}:${replacement.model} ${replacement.effort ?? ''}`.trim()} replaces opencode after a credit refusal for brief ${[...new Set(refused.map((index) => Math.floor(index / width) + 1))].join(', ')}`,
  );

  lifetime.signal.throwIfAborted();

  for (const [index, original] of refused.entries())
    reviewers[original] = retry[index]!;

  const retried = await run(retry, (index, result) =>
    settled(refused[index]!, result),
  );

  for (const [index, result] of retried.entries()) {
    const original = refused[index]!;
    results[original] = result;
  }

  return results;
}
