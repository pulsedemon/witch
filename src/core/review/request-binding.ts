import { errorMessage } from '../../errors.js';
import { replyMargin } from '../../persistence/control.js';
import {
  commitAt,
  gitIn,
  isAncestor,
  outsideRepository,
  unlessExit1,
} from '../repository/checkout-git.js';
import {
  captureExpandedCheckout,
  captureRead,
  checkExpandedReviewBinding,
  checkReviewTip,
  reviewGitEnv,
  reviewTip,
  type ReviewExpansion,
} from './expanded-review.js';
import { captureScreen } from './review-context.js';
import type { ConflictReview } from '../repository/pr-repair.js';
import type { ReviewBatch } from './feedback-receipts.js';
import {
  publishedRecovery,
  type ReviewRecovery,
  type ReviewContinuation,
} from './review-continuation.js';

/** where an agent's `--review` request was made. queued prompts run before the review and before its continuation, and either may leave it. */
export interface RequestBinding {
  cwd: string;
  /** the branch ref, or the commit of a detached HEAD, which also holds for its descendants. absent outside a Git work tree, where the directory alone binds. */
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

/** admission holds queued work until it has captured the review inputs. */
export interface PendingCapture extends ReviewOrigin {
  read: Promise<
    | {
        binding?: RequestBinding;
        tip?: string;
        screen?: Awaited<ReturnType<typeof captureScreen>>;
      }
    | undefined
  >;
  priorOutcome?: string;
  capture: AbortController;
}

/** only review checks follow a partial publication. receipt preparation and reconciliation keep the original batch. */
export function reviewAtPublishedHead(pending?: PendingCapture) {
  if (!pending?.batch || !pending.publishedHead) return pending;

  return {
    ...pending,
    batch: batchAtHead(pending.batch, pending.publishedHead),
  };
}

function batchAtHead(batch: ReviewBatch, commit: string) {
  return { ...batch, pullRequest: { ...batch.pullRequest, commit } };
}

/** reads the binding, and the checked-out commit for a `tipped` request, within the control request's `deadline`. */
export function captureRequest(
  { cwd, tipped, deadline }: { cwd: string; tipped: boolean; deadline: number },
  stop: AbortSignal,
  ordinary?: { argument: string; control: string },
) {
  const timeout = AbortSignal.timeout(
    Math.max(0, deadline - Date.now() - replyMargin),
  );

  let screeningTimeout: Awaited<PendingCapture['read']>;

  const capture = captureRead(
    async (git) => {
      const binding = await readRequestBinding(cwd, git).catch(
        (error: unknown) => {
          if (git.aborted) throw error;

          return undefined;
        },
      );

      const tip = tipped ? await reviewTip(cwd, git) : undefined;

      if (!ordinary || !binding) return { binding, tip };

      // admission can reach its deadline before the pending read rejects.
      screeningTimeout = {
        binding,
        tip,
        screen: {
          refused:
            'Screening the review inputs timed out. Screen the inputs again and request a fresh review.',
        },
      };

      const screen = await captureScreen(
        cwd,
        ordinary.argument,
        tipped,
        ordinary.control,
        git,
      ).catch((error: unknown) => {
        if (git.aborted) throw error;

        return {
          refused:
            'Could not capture the screened review inputs: ' +
            errorMessage(error),
        };
      });

      return { binding, tip, screen };
    },
    timeout,
    stop,
  );

  return { timeout, ...capture, timedOut: () => screeningTimeout };
}

/** why a review can't run or continue where it was requested, or nothing while `cwd` is still that checkout on that branch, or detached at that commit or a descendant of it. */
export async function requestBindingLost(
  bound: RequestBinding,
  cwd: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (cwd !== bound.cwd)
    return 'the conversation left the directory that requested the review';

  if (bound.head === undefined) return;

  try {
    const head = await headIdentity(cwd, signal);

    if (head === bound.head) return;

    if (
      head !== undefined &&
      !head.startsWith(branchPrefix) &&
      !bound.head.startsWith(branchPrefix) &&
      (await isAncestor(gitIn(cwd, signal, 'C'), bound.head, head))
    )
      return;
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

/** queued work must leave the prepared tip intact. a submitted turn can commit expansion fixes or a checked correction. */
export function dispatchCheck(
  continuation: ReviewContinuation,
  cwd: string,
  control?: string,
) {
  const { binding, handoff } = continuation;
  const expanded = expandedReview(continuation);

  const tip =
    (handoff?.kind === 'successor'
      ? handoff.tip
      : handoff?.kind === 'retry'
        ? handoff.checkout?.tip
        : undefined) ?? expanded?.tip;

  if (!tip && !binding) return;

  return async (signal: AbortSignal, recovery?: ReviewRecovery) => {
    if (recovery && expanded && tip) {
      const head = await reviewTip(cwd, signal);
      const git = gitIn(cwd, signal, 'C', reviewGitEnv());

      if (
        head !== tip &&
        !(await isAncestor(
          (...args) => git('--no-replace-objects', ...args),
          tip,
          head,
        ))
      )
        return 'the prepared review commit changed';

      const { verification, correctionDigests } = continuation;
      let instruction: string | undefined;

      if (verification?.base) {
        // capture writes a retry handoff. leave the submitted turn's evidence intact.
        const progress = { ...continuation };

        const why = await captureExpandedCheckout(
          progress,
          cwd,
          control,
          signal,
        );

        if (why) return why;

        const checkout =
          progress.handoff?.kind === 'retry' && progress.handoff.checkout;

        if (!checkout || checkout.tip !== head)
          return 'the prepared review commit changed';

        const previous =
          handoff?.kind === 'retry' ? handoff.checkout : undefined;

        const pinned = previous?.published ? previous : undefined;

        if (pinned && head !== pinned.tip) {
          // a published partial correction stays pinned while the remaining local fixes advance.
          progress.verification = {
            ...verification,
            batch: batchAtHead(verification.batch, pinned.tip),
          };

          checkout.published = false;
        } else if (pinned) checkout.published = true;
        else if (checkout.pendingCorrection) checkout.published = false;

        const lost = await checkExpandedReviewBinding(
          { ...progress, cwd, control },
          signal,
          correctionDigests,
        );

        if (lost) return lost;

        const published = pinned ?? (checkout.published && checkout);

        if (published)
          instruction = publishedRecovery(
            verification,
            published,
            correctionDigests,
          );
      }

      const lost =
        (binding && (await requestBindingLost(binding, cwd, signal))) ??
        (await checkReviewTip(cwd, head, signal));

      if (!lost && instruction) recovery.instruction = instruction;

      return lost;
    }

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
