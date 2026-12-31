import {
  verificationInstruction,
  type ExpandedCheckout,
  type ReviewExpansion,
  type ReviewVerification,
} from './expanded-review.js';
import type { SendOptions, TurnResult } from '../../agents/types.js';
import { repairContinuation, type Repair } from '../repository/pr-repair.js';
import { reviewInstruction, type ReviewBatch } from './feedback-receipts.js';
import type { PendingCapture, RequestBinding } from './request-binding.js';
import type { ReviewedTargets, TargetDigests } from './review-files.js';
import type { StagingKind } from './review-staging.js';
import type { RequestedReview, ReviewRequest } from './review-host.js';
import { branchStop } from './review.js';
import { stopLimit, type Stall } from './review-streak.js';

/** a finished review whose continuation waits for delivery to reopen. it holds the outcome, which goes with that turn. */
export interface ReviewContinuation {
  argument: string;
  outcome: string[];
  typed?: true;
  /** the command batch must release delivery before the switch can start. */
  refusal?: TurnResult;
  binding?: RequestBinding;
  reviewed?: ReviewedTargets;
  correctionDigests?: TargetDigests;
  expansion?: ReviewExpansion;
  verification?: ReviewVerification;
  handoff?:
    | { kind: 'retry'; checkout?: ExpandedCheckout }
    | { kind: 'successor'; tip?: string }
    | { kind: 'correction'; instruction: string };
  /** this review's blocker stop reached the limit. */
  limit?: true;
  /** a stop after verification on a request without `--repair-head`. */
  verifiedStop?: boolean;
  /** this review's blocker stop left no fewer blockers than the stop before it in its count. */
  stalled?: Stall;
  /** the targets as the last round of this review's blocker stop read them. */
  stopReviewed?: ReviewedTargets;
  /** discovery sent only blockers for correction and the review did not settle. */
  deferred?: true;
  planReviewRefused?: true;
  stagingFailed?: StagingKind;
  oversizedRepairBrief?: true;
  mergeReview?: { published: string; head: string };
}

export interface ReviewReport extends Pick<SendOptions, 'requireFinalAnswer'> {
  /** untrusted review text sent through the familiar-report channel. */
  text: string;
  check?: () => Promise<boolean>;
  /** recheck the checkout at dispatch before sending the report of a retry, a successor, a refused correction or a refused plan review. */
  handoff?: boolean;
  /** the native result once a bound turn sends the report. */
  receipt?: TurnResult;
  deferred?: true;
}

export function reviewInput(
  { text, handoff, check, requireFinalAnswer }: ReviewReport,
  checked: () => Promise<boolean>,
): Pick<
  SendOptions,
  | 'familiarReports'
  | 'reportsAfterPlacement'
  | 'canInjectContext'
  | 'requireFinalAnswer'
> {
  const ready = handoff ? checked : check;

  return {
    ...(requireFinalAnswer && { requireFinalAnswer }),
    ...(ready && { canInjectContext: ready }),
    ...(check && { reportsAfterPlacement: true }),
    familiarReports: ready
      ? async () => ((await ready()) ? [text] : false)
      : [text],
  };
}

/** keep the trusted instruction separate from the reviewer text even when the report is retried. */
export const reviewReport = ({
  argument,
  outcome,
  deferred,
  handoff,
  planReviewRefused,
}: ReviewContinuation): ReviewReport => ({
  text: [`Outcome of /review ${argument}:`, ...outcome].join('\n'),
  deferred,
  handoff: !!handoff || !!planReviewRefused,
});

/** keep the evidence with the continuation even when a review stops partway through. `switching` runs when a correction outside expanded verification is refused for usage, which leaves that refusal in `exhausted`. */
export async function runRequestedReview(
  continuation: ReviewContinuation,
  { declined, outgoingPatch, expandedBase, agent }: RequestedReview,
  pending: PendingCapture | undefined,
  captured: Awaited<PendingCapture['read']>,
  run: (options: ReviewRequest) => Promise<boolean>,
  switching?: () => void,
): Promise<{ settled: boolean; blockers: number; exhausted?: TurnResult }> {
  const tip = captured?.tip;
  const batch = pending?.batch;
  const conflict = pending?.conflict;
  const tipped = !!batch || !!conflict || outgoingPatch !== undefined;
  const { outcome } = continuation;

  if (conflict)
    continuation.mergeReview = {
      published: conflict.published,
      head: conflict.head,
    };

  if (pending?.priorOutcome) {
    continuation.handoff = { kind: 'successor', tip };
    outcome.push(pending.priorOutcome, 'Current review:');
  }

  if (!continuation.binding || (tipped && !tip)) {
    outcome.push(
      tipped && !tip
        ? `Witch could not capture the ${batch ? 'prepared commit for the feedback review' : conflict ? 'screened --repair-head commit' : 'checked-out commit for the patch review'}.`
        : !captured
          ? 'Witch could not capture the screened working tree. Screen the inputs again and request a fresh review.'
          : "Witch could not read the requesting checkout's branch.",
    );

    if (batch) continuation.verification = { batch, tip: '' };

    return { settled: false, blockers: 0 };
  }

  const screen = captured?.screen;

  if (screen && 'refused' in screen) {
    if ('stagingFailed' in screen)
      continuation.stagingFailed = screen.stagingFailed;

    outcome.push(
      `Witch could not complete /review ${continuation.argument}: ${screen.refused}`,
    );

    return { settled: false, blockers: 0 };
  }

  if (conflict && tip !== conflict.head) {
    outcome.push(
      'The captured HEAD differs from the screened --repair-head commit. Request a fresh review.',
    );

    return { settled: false, blockers: 0 };
  }

  // the pull request was chosen from Witch's last read, which can trail a branch switch
  if (conflict?.push && continuation.binding.head !== conflict.push.ref) {
    outcome.push(
      "The request's checkout was not on the pull request's branch. Request a fresh review.",
    );

    return { settled: false, blockers: 0 };
  }

  let blockers = 0;
  let exhausted: TurnResult | undefined;

  const settled = await run({
    requester: agent,
    declined,
    outgoingPatch,
    conflict,
    retain: (text) => outcome.push(text),
    reviewed: (targets) => (continuation.reviewed = targets),
    finalCorrection: (digests) => (continuation.correctionDigests = digests),
    blockerStop: conflict
      ? undefined
      : (count, reviewed, afterVerification) => {
          blockers = count;
          continuation.stopReviewed = reviewed;
          continuation.verifiedStop = afterVerification;
        },
    deferredStop: () => (continuation.deferred = true),
    planReviewRefused: () => (continuation.planReviewRefused = true),
    // only the continuation holding the expansion can request expanded verification again
    ...(switching &&
      !pending?.expansion && {
        correctionExhausted: (result, { instruction }) => {
          exhausted = result;
          continuation.handoff = { kind: 'correction', instruction };
          switching();
        },
      }),
    screen,
    oversizedRepairBrief: () => (continuation.oversizedRepairBrief = true),
    stagingFailed: (kind = 'committed review context') =>
      (continuation.stagingFailed = kind),
    ...(tipped && !batch && { admittedHead: tip }),
    ...(batch &&
      tip && {
        feedback: {
          batch,
          tip,
          expansion: pending.expansion && {
            ...pending.expansion,
            base: expandedBase!,
          },
          handOff: (value) => (continuation.expansion = value),
        },
      }),
  });

  if (conflict && !settled) {
    delete continuation.reviewed;
    delete continuation.correctionDigests;
  }

  if (batch && pending.expansion && tip)
    continuation.verification = {
      batch,
      tip,
      base: settled ? expandedBase : undefined,
    };

  return { settled, blockers, exhausted };
}

/** fixing them before the next review gives its reviewers new text to block on. */
export const deferredInstruction =
  "Leave non-blocking findings unedited unless a final correction receives them or an outstanding blocker needs the edit. This includes findings under the report's deferred heading, those flagged non-blocking in the reviewer reports and blockers declined because the outgoing change did not cause them, while those reasons hold. A new request rechecks its own targets and may settle without reporting these findings again. If verification ran, check its findings and verdicts against the numbered discovery blockers and declines in round-2-brief.md in the reports directory. Leave deferred findings out of cleanup and in-place audit fixes. At the loop limit, identify them separately for reporting and authorized issue tracking only.";

const loopEnd = (repair: boolean, verifiedStop = false) =>
  verifiedStop && !repair
    ? 'This /review stopped on blockers, so Witch ends the review loop here.'
    : `${stopLimit} /review requests${repair ? ' for this repair' : ''} have stopped on blockers with no settled review between them, so Witch ends the review loop here.`;

const outstandingBlockers =
  "The reviewer reports in that directory carry each finding's blocking flag and, when verification ran, its verdicts. Together with the declines the review's correction turns recorded in their replies, they tell this review's outstanding blockers from its other findings.";

const checkBeforeFixes =
  "Before editing, verify and preserve the last round's target bytes against the digests below. For checkout digests use the raw checkout bytes, including uncommitted corrections, and apply the push review rule's CRLF comparison when comparing them with Git blobs. For commit digests use the reviewed Git blobs.";

const outsideGitEnd =
  'This review was requested outside a Git work tree, so make no commit or push for it.';

/** a task authorizes a commit and a push separately, and a directory outside Git has neither. */
const ordinaryPublication = (outsideGit: boolean) =>
  outsideGit
    ? `${outsideGitEnd} Leave a target untouched when its bytes do not match the digests below, and report the blockers it carries as unresolved.`
    : 'Commit only where the original task authorizes a commit. Push only where it authorizes a push, and then only the changes the last round reviewed and fixes made at this stop to its outstanding blockers qualify for a push without another review. That push needs no settled outcome. Before that push, verify coverage of the preserved version under the push review rule as for a settled review and confirm the final outgoing change differs from it only by those fixes. Repository context does not count as target coverage. If any other edit lacks coverage, including an earlier correction outside the targets, or you cannot establish coverage, request a fresh review of the whole outgoing change in the mode the push review rule selects before pushing.';

const ordinaryReport = (outsideGit: boolean) =>
  outsideGit
    ? 'Report each finding you leave unresolved or decline in your reply with its reason.'
    : 'Report each finding you leave unresolved or decline in your reply with its reason, and name it in the pull request description for the follow-up audit only where the task authorizes updating that description.';

const limitInstruction = (repair: boolean, outsideGit: boolean) =>
  `${repair ? '' : `${checkBeforeFixes} `}Fix each blocker from this review, as listed in the attached report or the reports directory it names, or decline it with a reason. ${outstandingBlockers} ${repair ? `Commit. This loop end covers only the repair as this review read it, the fixes to its outstanding blockers and later merges that bring in only changes inherited from the base. When the outgoing change holds nothing else, push without another review: that push needs no settled outcome, and those fixes need no further review. Commit blocker fixes separately from later base merges. Any conflict resolution or other edit during such a merge requires fresh review of the whole repair, even if it fixes an outstanding blocker. When it holds anything else within the repair, including any edit made during a later merge, even in a file that merged cleanly, or you can't establish that it doesn't, as when you can't tell which blockers remain outstanding, this instruction ends no review loop for that push and grants it no exception: request a fresh review of the whole repair in the mode the push review rule selects before pushing, covering every file it edits, including all blocker fixes and conflict resolutions. An outgoing commit outside the repair, such as one a queued prompt added, still stops this turn with the branch unpushed, as the repair's instruction below says.` : ordinaryPublication(outsideGit)}${outsideGit ? '' : " The push review rule's secret checks, its check of the destination branch and its spell review of Git file mode changes still apply to any push."} ${repair ? 'List each finding you leave unresolved or decline in your reply with its reason. Track one that verifies against current code only as your bug and follow-up rules direct, their destinations and filing authority included: where they have you file, match an existing open or closed issue or file one, and link it in the reply.' : ordinaryReport(outsideGit)}`;

const stallCounts = ({ blockers, previous }: Stall) =>
  `This review stopped on ${blockers} blocker${blockers === 1 ? '' : 's'}, no fewer than the ${previous} Witch counted at the previous blocker stop of this review loop.`;

/** fixes made at a stop whose count did not shrink would go out unreviewed, so the push holds only what the review read. */
const stalledLimitInstruction = (stall: Stall, outsideGit: boolean) =>
  `${stallCounts(stall)} Under the push review rule's exception for a loop Witch ends, decline each outstanding blocker from this review instead of fixing it, as listed in the attached report or the reports directory it names. ${outstandingBlockers} Make no edit. ${outsideGit ? outsideGitEnd : "Where the task authorizes a commit, commit any target edits this review left uncommitted, or keep the existing commit when it already holds the targets as this review read them. Where it authorizes a push, push without another review: that push needs no settled outcome, but the push review rule applies to it as if this review's last round had settled the review, with the reviewed target digests below and the staged commit below when one is named, its exact-change spell requirements included. Any change that round did not read, such as one a queued prompt made or the removal of a target it read, needs a fresh review in the mode that rule selects before pushing."} Report each blocker you decline in your reply${outsideGit ? '' : ', and name it in the pull request description where the task authorizes updating that description'}. Keep those blockers out of this task's work, exempt from in-place fixes under the cleanup, audit and bug rules and from a refactor under your rule on repeated review findings even when they share a design cause, and track each one that verifies against current code only as your follow-up rules direct, their destinations and filing authority included: where they have you file, match an existing open or closed issue or file one, and link it where you report that blocker.`;

/** another round of per-blocker fixes tends to trade each blocker for new ones that cite the fix. */
const stallInstruction = (stall: Stall) =>
  `${stallCounts(stall)} Those counts alone do not show whether fixing each blocker in turn is converging: a defect two reviewers each report as a new finding counts as two blockers, while a numbered discovery blocker counts once however many verdicts leave it unresolved. Before editing, check whether it is: compare this review's blockers with the blockers of this change's earlier reviews and with the fixes made for them, counting findings that report one defect as one finding. Group a new blocker with an earlier fix attempt only when the evidence ties it to what that attempt did, such as a correction that moved faulty state and a blocker that shows the same defect at its new place; a blocker that only cites text a correction wrote is a separate finding. If you cannot identify the earlier blockers and fixes, handle this review's blockers as usual. If you can, take the first of these that applies. When two or more distinct findings or fix attempts across these reviews trace to one design cause in code the change already modifies, and that cause still accounts for one of this review's blockers, refactor that design as your rule on repeated review findings directs, instead of patching each finding, and handle the blockers that do not trace to it as usual. Otherwise, when this review's blockers fall in separate parts of the change that each need their own design, make no edit, request no review and leave the commits unpushed: propose to the user how to split the change. Otherwise handle the blockers as usual.`;

export function stoppedOnOrdinaryBlockers(
  { stopReviewed, limit }: ReviewContinuation,
  { review, repair }: { review?: ReviewBatch; repair?: Repair },
): boolean {
  return !!stopReviewed && !limit && !review && !repair;
}

export interface ReviewRecovery {
  instruction?: string;
}

function publicationInstruction(
  verification: ReviewVerification,
  published: ExpandedCheckout,
) {
  return published.pendingCorrection
    ? `The pull request publishes ${published.tip} without the full checked correction to ${verification.tip}. This outcome does not authorize another push. Finish the remaining checked corrections, verify them and commit them. Request a fresh /review of the remaining changes against the current published head under the push review rule. End this turn after admission without pushing, posting fix replies or writing the receipt. If verification or admission fails, record the affected findings as blocked with the reason.`
    : `The pull request already publishes ${published.tip}. Do not push. Verify the published commit against the settled review of ${verification.tip}, including any final correction's digests and coverage. Recheck the published head and base and complete only the outstanding feedback replies and receipt. Record any failed check as blocked.`;
}

function correctionInstruction(
  correctionDigests: TargetDigests,
  published: boolean,
) {
  return `\n\nWitch mechanically checked the final target snapshot. ${published ? 'Before replying' : 'Before pushing without another review'}, verify that each edit since the reviewers read the targets fixes a non-blocking finding the final correction received. Checked target SHA-256 digests by checkout-relative path: ${JSON.stringify(correctionDigests)}`;
}

export function publishedRecovery(
  verification: ReviewVerification,
  published: ExpandedCheckout,
  digests?: TargetDigests,
) {
  const { packet, result } = verification.batch;
  let instruction = publicationInstruction(verification, published);

  if (digests && !published.pendingCorrection)
    instruction += correctionInstruction(digests, true);

  return (
    instruction +
    '\n\nFeedback packet: ' +
    packet +
    '\nBatch result file: ' +
    result
  );
}

/** repeat the owner's publication rules after a handoff unless another review must run first. */
export function continuationInstruction(
  continuation: ReviewContinuation,
  owner: { review?: ReviewBatch; repair?: Repair; pending: boolean },
): string {
  const { review, repair, pending } = owner;

  const {
    reviewed,
    correctionDigests,
    expansion,
    verification,
    limit,
    stalled,
    stopReviewed,
    typed,
    deferred,
    handoff,
    stagingFailed,
  } = continuation;

  const { binding } = continuation;
  const outsideGit = binding?.head === undefined && !!binding;
  const retry = handoff?.kind === 'retry' ? handoff : undefined;
  const correction = handoff?.kind === 'correction' ? handoff : undefined;
  const published = retry?.checkout?.published ? retry.checkout : undefined;

  let instruction = typed
    ? 'Continue the /review the user typed, using its outcome in the attached report.'
    : 'Continue the task that requested /review, using its outcome in the attached report.';

  if (retry)
    instruction +=
      ' The previous model ran out of usage during this follow-up.';

  if (correction)
    instruction +=
      " The previous model ran out of usage during this review's correction turn, so the review stopped before settling.";

  if (pending)
    instruction +=
      ' Another review is already pending. Leave its changes unpushed and end this turn for that review to run.';
  else if (continuation.mergeReview) {
    const { published, head } = continuation.mergeReview;
    instruction += `\n\nApply the merge section of the push review rule for published head ${published} and screened tip ${head}.`;

    if (correction) {
      instruction += ` This correction stopped before its screening reply. This review authorizes no push. ${repair ? 'First run the live gh pr view check in the repair instruction below and stop unless it passes. ' : ''}Inspect any partial edits and the correction report. Finish only authorized fixes, screen them and obtain fresh coverage under that rule. The prior correction's reply format and ban on requesting review no longer apply.`;
    } else if (continuation.oversizedRepairBrief || stagingFailed) {
      instruction += ` Witch stopped before launching reviewers because ${stagingFailed ? 'the committed context could not be staged' : 'the merge brief exceeded the reviewer input limit'}. This review authorizes no push. Use the single exact-change spell fallback under that rule.`;
    } else if (
      reviewed?.stagedCommit === head &&
      reviewed.source === 'checkout'
    ) {
      instruction += ` The merge review settled. Staged commit ${head}. Verify the findings, dispositions and mechanical diagnostics on the exact candidate before publication. Reviewed target SHA-256 digests by checkout-relative path (checkout): ${JSON.stringify(reviewed.digests)}`;

      if (correctionDigests)
        instruction += `\nWitch checked the single correction. Commit only its covered fixes as one direct child. Checked target SHA-256 digests by checkout-relative path: ${JSON.stringify(correctionDigests)}`;
    } else {
      instruction +=
        ' The merge review did not establish publication coverage. Report the stop and leave the branch unpushed. Do not retry unresolved blockers.';
    }

    if (retry)
      instruction +=
        ' Check work already completed and resume only unfinished steps. Do not repeat a completed push.';

    if (repair) instruction += `\n\n${repairContinuation(repair, false, true)}`;

    if (correction)
      instruction += `\n\nThe interrupted correction had this instruction:\n${correction.instruction}`;

    return instruction;
  } else if (correction) {
    instruction += ` The report holds the correction report prepared for that turn, and the previous model may have applied part of it. ${repair ? 'First run the live gh pr view check in the repair instruction below. Stop unless it passes. Only then check the working files and commits.' : 'Check the working files and commits first.'} Then carry out that turn's instruction, quoted at the end.`;
    instruction += ' Its reply requirements no longer apply.';

    if (!typed)
      instruction += ' Neither does any clause against starting a review.';

    if (typed)
      instruction +=
        ' Once the corrections are done, tell the user what you fixed and declined, and that the stopped review did not re-review the corrections. It authorizes no push. The push review rule still applies to any push.';
    else if (review || repair) {
      instruction += review
        ? ' If a verified blocker requires an authorized edit outside the targets or removal of a target, stop. A discovery correction records this under "expand". This stopped review cannot provide expanded verification. Make no further edit, leave the batch unpushed and record the affected findings as blocked with the reason.'
        : ' This turn is the repair continuation. For verified repair blockers only, make authorized fixes even outside the targets. Override any instruction to defer those fixes to the continuation or decline them solely because they fall outside the targets. Keep all inheritance and authorization checks.';

      instruction += ` Once the corrections are done, commit them and apply the push review rule to ${review ? "this batch's outgoing commits" : 'the whole repair'}. That stopped review authorizes no push. End this turn once Witch admits a /review that rule calls for, without pushing${review ? ', posting fix replies or writing the result file' : ''}. If the rule requires a spell review of the exact outgoing change, push only after that review. If you cannot finish the corrections or a required review is refused, ${review ? 'record the affected findings as blocked with the reason' : 'report it and leave the repair unpushed'}.`;
    } else
      instruction +=
        ' Once the corrections are done, request a fresh /review of the corrected contents under the push review rule, committing first only where that rule calls for it and there are changes to commit.';
  } else if (retry)
    instruction +=
      ' Check the working files, commits and any actions already taken. Resume only unfinished work. Do not rerun the completed review.';

  if (deferred) instruction += `\n\n${deferredInstruction}`;

  if (pending)
    return review || repair ? `${instruction} ${branchStop}` : instruction;

  if (deferred && correction && repair)
    instruction +=
      ' Treat only findings the quoted instruction directs you to handle under its Non-blocking section as received by a final correction. A blockers-only or mechanical correction leaves the separately deferred findings unedited.';

  if (expansion && review)
    instruction += `\n\nWitch requires expanded verification for this batch. This outcome does not authorize a push. Recheck the numbered blockers and the authority for each fix. Complete any required plan review before applying fixes. Finish the authorized fixes, verify them, and commit only this batch's changes on ${expansion.tip}. Query GitHub GraphQL once for the bound pull request's baseRef.target.oid. Use that exact ID for coverage and secret screening, then pass it as --expanded-base <full commit ID> with --review from the checkout root. Cover the union of paths changed by outgoing commits outside the published base's history and paths changed from each merge base of the published base and prepared tip to that tip. Include paths in the published pull request's diff whose entries changed between its published head and the prepared tip. Outgoing merge commits contribute paths that differ from all parents. Name every path in that union still present at the tip, including paths changed on the published pull request before this batch. Use --review '' only when the union contains deletions and no paths still present at the tip. Pass no --outgoing, which this review ignores. End this turn after admission without pushing, posting fix replies, or writing the receipt. If you cannot make the required fix or the request is refused, record the affected findings as blocked and give the reason.`;
  else if (published)
    instruction += '\n\n' + publicationInstruction(verification!, published);
  else if (verification)
    instruction += `\n\n${verificationInstruction(verification)}`;

  if (continuation.planReviewRefused && !repair?.blocked)
    instruction += `\n\nThe review hold refused a required plan review. This stop authorizes no push. ${repair ? 'First pass the live pull request check in the repair instruction below. ' : review ? 'First recheck that the pull request is open, its branch is checked out and your claim still holds it. ' : ''}Complete the required plan review now that the hold has ended. The correction turn's reply format and ban on starting a review no longer apply. Recheck each retained blocker against the current checkout, then finish only authorized fixes. Request fresh review only after applying the authorized changes that resolve the outstanding blockers. If you cannot make those changes, stop. ${review ? 'If a fix requires an edit outside the targets or removal of a target, record the affected findings as blocked because this stop provides no expanded verification. ' : ''}For an authorized push, verify and commit any fixes, then obtain fresh coverage under the push review rule. If Witch admits a review, end this turn${review ? ' without pushing, posting fix replies or writing the batch result' : ' without pushing'}. If the work cannot finish, ${review ? 'record the affected findings as blocked with the reason' : 'report why and leave the branch unpushed'}.`;

  if (stoppedOnOrdinaryBlockers(continuation, owner))
    instruction +=
      "\n\nThis review stopped on blockers and authorizes no push. Resume the original task. The correction turn's reply format and ban on starting a review no longer apply. Unless the instructions below call for a split, fix or decline each outstanding blocker within the original authorization. For an authorized push, verify and commit any fixes, then apply the push review rule to the resulting change. If that rule requires a /review, end the turn once Witch admits it. If blocked, report why and how to resume.";

  // a repair's count never stalls
  if (limit) {
    instruction += `\n\n${loopEnd(!!repair, continuation.verifiedStop)} `;

    instruction += stalled
      ? stalledLimitInstruction(stalled, outsideGit)
      : limitInstruction(!!repair, outsideGit);
  } else if (stalled) instruction += `\n\n${stallInstruction(stalled)}`;

  if (stagingFailed)
    instruction += `\n\nWitch could not stage the ${stagingFailed === 'working-tree copy' ? stagingFailed : "reviewed commit's tree"}, so this review stopped before the affected pass's reviewers launched. Use an exact-change spell review of the outgoing change only if the push review rule explicitly covers this staging failure. Otherwise report the refusal and leave the push blocked. Screen everything the spell would receive, including removed lines. Leave the push blocked if it would receive a secret or any input cannot be screened.`;

  const read = reviewed ?? (limit && !repair ? stopReviewed : undefined);

  if (read && !published) {
    const { source, digests, stagedCommit } = read;

    // a loop end outside Git ends without a push, so its digests carry no push check
    const check =
      outsideGit && limit
        ? ''
        : `${limit && !stalled ? '' : 'Before pushing under this review, verify the outgoing Git blobs against the applicable digests under the push review rule. '}Missing or mismatched evidence requires a fresh review${limit ? ' before any push' : ''}. `;

    instruction += `\n\n${check}Reviewed target SHA-256 digests by checkout-relative path (${source}): ${JSON.stringify(digests)}`;

    if (stagedCommit)
      instruction += `\nReviewers read repository context outside the targets from commit ${stagedCommit}.`;
  }

  if (correctionDigests && !published?.pendingCorrection)
    instruction += correctionInstruction(correctionDigests, !!published);

  if (review)
    instruction += `\n\nThe review-feedback turn this continues had this instruction:\n${reviewInstruction(review)}`;
  else if (repair) instruction += `\n\n${repairContinuation(repair, limit)}`;

  return correction
    ? `${instruction}\n\nThe refused correction turn had this instruction:\n${correction.instruction}`
    : instruction;
}
