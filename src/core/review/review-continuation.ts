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

const limitInstruction = (repair: boolean) =>
  `${stopLimit} /review requests for this ${repair ? 'repair' : 'branch'} have stopped on blockers with no settled review between them, so Witch ends the review loop here. Fix each blocker from this review, as listed in the attached report or the reports directory it names, or decline it with a reason. The reviewer reports in that directory carry each finding's blocking flag and, when verification ran, its verdicts. Together with the declines the review's correction turns recorded in their replies, they tell this review's outstanding blockers from its other findings. ${repair ? "Commit. This loop end covers only the repair as this review read it, the fixes to its outstanding blockers and merges of the base without conflict edits. When the outgoing change holds nothing else, push without another review: that push needs no settled outcome, and those fixes need no further review. When it holds anything else within the repair, such as conflict resolutions from a later merge, or you can't establish that it doesn't, as when you can't tell which blockers remain outstanding, this instruction ends no review loop for that push and grants it no exception: take it through the push review rule's ordinary review before pushing, of every file those edits change as well as the files whose conflicts the repair resolved. An outgoing commit outside the repair, such as one a queued prompt added, still stops this turn with the branch unpushed, as the repair's instruction below says." : 'Commit, then push without another review. This push needs no settled outcome and no match between the outgoing commits and what the last round read, and the edits from this stop need no further review.'} The push review rule's secret checks, its check of the destination branch and its spell review of Git file mode changes still apply. ${repair ? "List each finding you leave unresolved or decline in your reply with its reason, since a repair doesn't edit the pull request. Track one that verifies against current code only as your bug and follow-up rules direct, their destinations and filing authority included: where they have you file, match an existing open or closed issue or file one, and link it in the reply." : 'Name each finding you leave unresolved or decline in the pull request description, so the follow-up audit fixes or files it.'}`;

/** Witch's own instruction for a review's continuation turn. `expanding` is true when a feedback batch takes the review's expansion, and `repair` when a repair requested the review. */
export function continuationInstruction(
  { correctionDigests, expansion, verification, limit }: ReviewContinuation,
  expanding: boolean,
  repair = false,
): string {
  let instruction =
    'Continue the task that requested /review, using its outcome in the attached report.';

  if (expansion && expanding)
    instruction += `\n\nWitch requires expanded verification for this batch. This outcome does not authorize a push. Recheck the numbered blockers and the authority for each fix. Finish the authorized fixes, verify them, and commit only this batch's changes on ${expansion.tip}. Request /review from the checkout root. Cover the union of paths changed by outgoing commits outside the published base's history and paths changed from each merge base of the published base and prepared tip to that tip. Include paths in the published pull request's diff whose entries changed between its published head and the prepared tip. Outgoing merge commits contribute paths that differ from all parents. Name every path in that union still present at the tip, including paths changed on the published pull request before this batch. Use --review '' only when the union contains deletions and no paths still present at the tip. Pass no --outgoing, which this review ignores. End this turn after admission without pushing, posting fix replies, or writing the receipt. If you cannot make the required fix or the request is refused, record the affected findings as blocked and give the reason.`;
  else if (verification)
    instruction += `\n\n${verificationInstruction(verification)}`;

  if (limit) instruction += `\n\n${limitInstruction(repair)}`;

  return correctionDigests
    ? `${instruction}\n\nWitch mechanically checked the final target snapshot. Before pushing without another review, verify that each edit since the reviewers read the targets fixes a non-blocking finding from that round. Checked target SHA-256 digests by checkout-relative path: ${JSON.stringify(correctionDigests)}`
    : instruction;
}
