import { errorMessage } from '../../errors.js';
import { replyMargin } from '../../persistence/control.js';
import {
  commitAt,
  gitIn,
  outsideRepository,
  unlessExit1,
} from '../repository/checkout-git.js';
import {
  captureRead,
  checkExpandedReviewBinding,
  checkReviewTip,
  reviewTip,
  type ReviewExpansion,
} from './expanded-review.js';
import type { ConflictReview } from '../repository/pr-repair.js';
import type { ReviewBatch } from './feedback-receipts.js';
import type { ReviewContinuation } from './review-continuation.js';

/** where an agent's `--review` request was made. queued prompts run before the review and before its continuation, and either may leave it. */
export interface RequestBinding {
  cwd: string;
  /** the branch ref, or the commit of a detached HEAD. absent outside a Git work tree, where the directory alone binds. */
  head?: string;
}

export const branchPrefix = 'refs/heads/';

async function headIdentity(cwd: string, signal: AbortSignal) {
  const git = gitIn(cwd, signal, 'C');

  try {
    // a branch with no commit yet still names its ref, and exit 1 means a detached HEAD
    return (
      (await unlessExit1(git('symbolic-ref', '--quiet', 'HEAD'), '')) ||
      (await commitAt(git, 'HEAD'))
    );
  } catch (error) {
    if (!outsideRepository(error)) throw error;
  }
}

export const readRequestBinding = async (
  cwd: string,
  signal: AbortSignal,
): Promise<RequestBinding> => ({ cwd, head: await headIdentity(cwd, signal) });

export interface BoundReview extends ReviewContinuation {
  /** the last publication verified for this chain of feedback reviews. */
  publishedHead?: string;
}

export interface ReviewOrigin {
  batch?: ReviewBatch;
  conflict?: ConflictReview;
  expansion?: ReviewExpansion;
  publishedHead?: string;
}

export function reviewOrigin(
  batch: ReviewBatch | undefined,
  { handoff, expansion, publishedHead }: BoundReview,
): ReviewOrigin {
  const checkout = handoff?.kind === 'retry' ? handoff.checkout : undefined;

  return {
    batch,
    expansion,
    publishedHead:
      checkout?.published && checkout.pendingCorrection
        ? checkout.tip
        : publishedHead,
  };
}

/** a review that stages repository context captures its tip before queued work resumes. */
export interface PendingCapture extends ReviewOrigin {
  read: Promise<{ binding?: RequestBinding; tip?: string } | undefined>;
  priorOutcome?: string;
  capture: AbortController;
}

/** only review checks follow a partial publication. receipt preparation and reconciliation keep the original batch. */
export function reviewAtPublishedHead(pending?: PendingCapture) {
  if (!pending?.batch || !pending.publishedHead) return pending;

  const { batch, publishedHead } = pending;
  const pullRequest = { ...batch.pullRequest, commit: publishedHead };

  return { ...pending, batch: { ...batch, pullRequest } };
}

/** reads the binding, and the checked-out commit for a `tipped` request, within the control request's `deadline`. */
export function captureRequest(
  { cwd, tipped, deadline }: { cwd: string; tipped: boolean; deadline: number },
  stop: AbortSignal,
) {
  const timeout = AbortSignal.timeout(
    Math.max(0, deadline - Date.now() - replyMargin),
  );

  const capture = captureRead(
    async (git) => ({
      // a failed read leaves no binding, and the review then reports that in place of running
      binding: await readRequestBinding(cwd, git).catch((error: unknown) => {
        if (git.aborted) throw error;

        return undefined;
      }),
      tip: tipped ? await reviewTip(cwd, git) : undefined,
    }),
    timeout,
    stop,
  );

  return { timeout, ...capture };
}

/** why a review can't run or continue where it was requested, or nothing while `cwd` is still that checkout on that branch. */
export async function requestBindingLost(
  bound: RequestBinding,
  cwd: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (cwd !== bound.cwd)
    return 'the conversation left the directory that requested the review';

  if (bound.head === undefined) return;

  try {
    if ((await headIdentity(cwd, signal)) === bound.head) return;
  } catch (error) {
    if (!signal.aborted)
      return `the requesting checkout's branch could not be read: ${errorMessage(error)}`;

    if (
      error !== signal.reason &&
      !(error instanceof Error && error.cause === signal.reason)
    )
      throw error;

    return 'the requesting branch check was stopped';
  }

  return bound.head.startsWith(branchPrefix)
    ? `the checkout left ${bound.head.slice(branchPrefix.length)}, the branch that requested the review`
    : `the checkout left ${bound.head}, the detached commit that requested the review`;
}

export function expandedReview({
  expansion,
  verification,
}: ReviewContinuation) {
  return expansion ?? (verification?.base ? verification : undefined);
}

/** check the requesting branch before reading the expanded review's targets or published refs. */
export async function reviewCheckoutLost(
  cwd: string,
  signal: AbortSignal,
  continuation: ReviewContinuation,
  control: () => string | undefined,
) {
  const { binding, handoff, verification } = continuation;
  const lost = binding && (await requestBindingLost(binding, cwd, signal));

  if (lost || !expandedReview(continuation)) return lost;

  // compaction can stop the source before it runs. queued work can publish the verified tip between attempts.
  if (handoff?.kind === 'retry' && verification?.base)
    handoff.checkout = handoff.checkout
      ? { ...handoff.checkout, published: undefined }
      : {
          tip: verification.tip,
          pendingCorrection: !!continuation.correctionDigests,
        };

  return checkExpandedReviewBinding(
    { ...continuation, cwd, control: control() },
    signal,
  );
}

/** an expansion can advance the branch before a refusal. subsequent changes still invalidate dispatch. */
export function dispatchCheck(
  continuation: ReviewContinuation,
  cwd: string,
  control?: string,
) {
  const { binding, handoff } = continuation;
  const expanded = expandedReview(continuation);

  const tip =
    (handoff?.kind === 'successor' ? handoff.tip : handoff?.checkout?.tip) ??
    expanded?.tip;

  if (!tip && !binding) return;

  return async (signal: AbortSignal) => {
    const lost =
      handoff && expanded
        ? await checkExpandedReviewBinding(
            { ...continuation, cwd, control },
            signal,
            continuation.correctionDigests,
          )
        : tip && (await checkReviewTip(cwd, tip, signal));

    return lost ?? (binding && requestBindingLost(binding, cwd, signal));
  };
}
