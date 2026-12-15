import {
  verificationInstruction,
  type ReviewExpansion,
  type ReviewVerification,
} from './expanded-review.js';
import type { RequestBinding } from './request-binding.js';
import type { ReviewCorrectionDigests } from './review-run.js';
import { stopLimit } from './review-streak.js';

/** a finished review whose continuation waits for delivery to reopen. it holds the outcome, which goes with that turn. */
export interface ReviewContinuation {
  argument: string;
  outcome: string[];
  binding?: RequestBinding;
  correctionDigests?: ReviewCorrectionDigests;
  expansion?: ReviewExpansion;
  verification?: ReviewVerification;
  /** this review's blocker stop reached the limit, so its turn ends the review loop with a push. */
  limit?: true;
}

/** the outcome quotes reviewer output, so it reaches the agent only as an untrusted report. */
export const reviewReport = ({ argument, outcome }: ReviewContinuation) =>
  [`Outcome of /review ${argument}:`, ...outcome].join('\n');

const limitInstruction = `${stopLimit} /review requests in a row have stopped on blockers for this branch, so Witch ends the review loop here. Fix each blocker from this review, as listed in the attached report or the reports directory it names, or decline it with a reason. Commit, then push without another review. This push needs no settled outcome and no match between the outgoing commits and what the last round read, and the edits from this stop need no further review. The push review rule's secret checks, its check of the destination branch and its spell review of Git file mode changes still apply. Name each finding you leave unresolved or decline in the pull request description, so the follow-up audit fixes or files it.`;

/** Witch's own instruction for a review's continuation turn. `expanding` is true when a feedback batch takes the review's expansion. */
export function continuationInstruction(
  { correctionDigests, expansion, verification, limit }: ReviewContinuation,
  expanding: boolean,
): string {
  let instruction =
    'Continue the task that requested /review, using its outcome in the attached report.';

  if (expansion && expanding)
    instruction += `\n\nWitch requires expanded verification for this batch. This outcome does not authorize a push. Recheck the numbered blockers and the authority for each fix. Finish the authorized fixes, verify them, and commit only this batch's changes on ${expansion.tip}. Request /review from the checkout root. Cover the union of paths changed by outgoing commits outside the published base's history and paths changed from each merge base of the published base and prepared tip to that tip. Include paths in the published pull request's diff whose entries changed between its published head and the prepared tip. Outgoing merge commits contribute paths that differ from all parents. Name every path in that union still present at the tip, including paths changed on the published pull request before this batch. Use --review '' only when the union contains deletions and no paths still present at the tip. Pass no --outgoing, which this review ignores. End this turn after admission without pushing, posting fix replies, or writing the receipt. If you cannot make the required fix or the request is refused, record the affected findings as blocked and give the reason.`;
  else if (verification)
    instruction += `\n\n${verificationInstruction(verification)}`;

  if (limit) instruction += `\n\n${limitInstruction}`;

  return correctionDigests
    ? `${instruction}\n\nWitch mechanically checked the final target snapshot. Before pushing without another review, verify that each edit since the reviewers read the targets fixes a non-blocking finding from that round. Checked target SHA-256 digests by checkout-relative path: ${JSON.stringify(correctionDigests)}`
    : instruction;
}
