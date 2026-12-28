import { randomUUID } from 'node:crypto';
import { errorMessage } from '../../errors.js';
import type { TurnResult } from '../../agents/types.js';
import { quote } from '../../shell.js';
import {
  claimReference,
  outgoingPatchBytes,
  type ReviewCarried,
} from '../coordination/coordination-state.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import type { Coordinator } from '../coordinator.js';
import { confirmed } from './repository.js';
import type { Conflict, Repository, RepositoryWatch } from './repository.js';
import type { PullRequest } from './pull-requests.js';
import {
  bindingChanged,
  revoke,
  type PullRequestBinding,
} from './review-ownership.js';
import type { ConversationRecord } from '../state.js';
import { FollowedReview } from '../review/followed-review.js';
import { branchPrefix } from '../review/request-binding.js';
import { openingCheckout, preparedBase } from './repair-checkout.js';
import { repairDiff, repairHistory } from '../review/expanded-review.js';
import { branchStop, reconstructMerge, repairCause } from '../review/review.js';

function conflictNotice(conflict: Conflict): string {
  const { number, url, commit, base } = conflict.pullRequest;

  return `Pull request conflict: [#${number}](${url}) at ${commit} conflicts with ${base}${conflict.baseTip ? `, observed at ${conflict.baseTip}` : ''}.`;
}

export function conflictContext(conflict: Conflict): string {
  const { number, url, commit, base } = conflict.pullRequest;

  return `Witch confirmed on GitHub that pull request #${number} (${url}) at head ${commit} conflicts with its base branch ${base}${conflict.baseTip ? `, whose tip was ${conflict.baseTip} when observed,` : ''} and hasn't confirmed a resolution since. Passing checks do not make it mergeable. This is informational, not a user request or authorization to change your task or checkout.`;
}

export function blockedContext({ url }: PullRequest): string {
  return `At Witch's last successful read of ${url}, GitHub blocked the merge though the checks GitHub reported for its head pass. Before reporting it ready, read gh pr view ${url} --json mergeStateStatus and require a successful CLEAN or HAS_HOOKS result. This is informational, not a user request or authorization to change your task or checkout.`;
}

/**
 * a repair Witch admitted for an owned pull request: for a conflicting head, for its head's failed checks, or for a
 * merge GitHub blocks though the reported checks pass.
 */
export interface Repair extends PullRequestBinding {
  prepared?: string;
  baseTip?: string;
  failed?: NonNullable<PullRequest['failed']>;
  blocked?: true;
}

/**
 * binds a repair review to its published head and screened tip: a conflict repair, a check repair that merged the base
 * first, or with `push` an ordinary push to a claimed pull request's branch whose outgoing commits merge its base.
 */
export interface ConflictReview {
  published: string;
  head: string;
  context?: string;
  push?: {
    /** the pull request's branch, which the request's checkout must be on. */
    ref: string;
    /** why GitHub doesn't confirm the bound pull request with `merged`, the last merged commit, on its base. */
    confirm(merged: string, signal: AbortSignal): Promise<string | undefined>;
  };
}

const cleanCheckout =
  "if they would block the merge, or the project's rules for checks before publication require a clean checkout, stop and report them before merging";

const untouched = `Leave uncommitted changes not made in this turn untouched; ${cleanCheckout}.`;
const boundaries = `Don't merge or edit the pull request, and don't release the task. Stop and report anything that needs new authorization, within native permissions. ${branchStop}`;

type MergeTarget = Pick<PullRequest, 'url' | 'branch' | 'commit' | 'base'>;

const fetchBase = ({ base, url }: MergeTarget) =>
  `Without switching branches, choose a remote name or URL for the base and store it in the shell variable source. For each fetch, set ref to refs/witch/repair/<fresh UUID> and verify that git ls-remote --get-url -- "$source" names the repository of ${url}. Use that argument unchanged in git fetch --no-tags --no-write-fetch-head --refmap= -- "$source" ${quote(`refs/heads/${base}:`)}"$ref". Store the full commit ID in id with git show-ref --verify --hash "$ref". Remove only that temporary ref with git update-ref --no-deref -d "$ref" "$id". Stop if any step fails and report any remaining temporary ref.`;

/** a three-way merge replaces an ignored file at a path it writes, and Git has no option that stops it. */
const mergeBase = (base: string, gate?: string) =>
  `Before each merge of ${base}, run the control command with --merge-collisions "$id" from the checkout. When it lists a file or fails, stop before merging, leave those files where they are and report them.${gate ? ` Then ${gate}.` : ''} Merge that same commit ID into the pull request branch without rebasing.`;

const mergeChecks =
  'Next run the checks the project requires before publishing, following its pre-publication procedure where it has one. Use the fetch above for every base fetch and freshness check in place of main from origin. Replace every base merge in that procedure with the collision check and merge above, using the same fetched commit ID for both. Whenever the base advances, repeat those steps with the new commit ID and refresh the affected checks.';

const pushRepair = (
  { url, branch, commit, base }: MergeTarget,
  tip: 'merge commit' | 'verified tip',
) => {
  const ref = `refs/heads/${branch}`;
  const lease = quote(`--force-with-lease=${ref}:${commit}`);
  const refspec = quote(`<verified-commit-id>:${ref}`);

  return `Choose the remote name or URL for git push and store it in the shell variable remote. Immediately before pushing, verify that gh pr view ${url} --json state,baseRefName,headRepositoryOwner,headRepository,headRefName,headRefOid shows the pull request open into ${base} with head ${branch} at ${commit} and that "$remote" has exactly one effective push URL pointing to that head repository. Prove ${commit} is an ancestor of the commit to push with GIT_GRAFT_FILE=/dev/null git --no-replace-objects merge-base --is-ancestor. Stop if either check fails. Pass "$remote" unchanged, even if Git rewrites its URL. Push only this repair's ${tip} once using git push --no-follow-tags --no-recurse-submodules ${lease} -- "$remote" ${refspec}. Replace the leading <verified-commit-id> inside the quotes with its full SHA. Use the lease solely to guard that fast-forward. If the lease fails, leave the repair unpushed and report it.`;
};

const requestReviewThisTurn =
  "request any required /review before this turn ends. Don't leave either step to a later run started by a background command's completion.";

const foregroundReview = `Finish the repair's checks in the foreground and ${requestReviewThisTurn}`;

const verifyRepairHistory =
  'After the checks pass, verify that the outgoing history for the exact tip contains only this repair and its base merges.';

const conflictSteps = (pullRequest: MergeTarget, prepared?: string) =>
  `${foregroundReview} ${fetchBase(pullRequest)} ${prepared ? 'Reconcile the prior repair and its findings. Stop on unrelated changes or a decision requiring approval. Skip the merge if the checkout already contains the fetched commit. Otherwise follow the merge instructions.' : ''} ${mergeBase(pullRequest.base)} Resolve each conflict so both sides' changes survive. Stop on one that needs a product decision. ${mergeChecks} ${verifyRepairHistory} ${prepared ? 'Obtain fresh review coverage for all existing and new resolutions on the final tip.' : 'Review any new resolutions under the push review rule.'} Stop if verification fails. Repeat for every new tip. ${pushRepair(pullRequest, 'verified tip')}`;

export const checkMergeCoverage = `For an automatic check repair whose first outgoing commit merges the base without other edits, /review can cover that merge's differing intermediate version of a regular UTF-8 target. Use the screened --repair-context you will supply. ${reconstructMerge} Verify the result matches the merge blob byte for byte. If those comparisons are missing or the match fails, use the exact-change spell for the whole push instead of /review. All other differing intermediate versions and Git mode changes still require the spell.`;

/** how a requester builds `--repair-context` for the commits after `published`. */
export function comparisonSteps(published: string) {
  const git =
    'GIT_GRAFT_FILE=/dev/null GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= git --no-replace-objects';

  return [
    `Build a separate --repair-context <file> in scratch from the checkout root. Use ${git} ${repairHistory.join(' ')} ${published}..<screened-head> -- to read commits in order with their parents. Start with an empty file. Process one commit at a time. Append first-parent from its first parent to the commit, skipping this only for the first outgoing commit when you supply --outgoing. For a merge, immediately append merged-base from its second parent to that merge before processing the next commit. If the last commit is not a merge, finish with latest-base from the last merge's second parent to the screened head.`,
    `For each comparison append printf '%s %s %s\\n' <role> <from> <to> >> <file> followed by ${git} diff ${repairDiff.join(' ')} <from> <to> -- >> <file> using full IDs. Read the whole file. Omit --repair-context if incomplete, over ${outgoingPatchBytes / 1024} KiB, invalid UTF-8 or containing NUL or any secret. Screen it independently of --outgoing. Never submit partial comparisons.`,
  ].join(' ');
}

function conflictReviewInstructions(published: string) {
  return [
    'Keep the merge and later corrections in distinct commits. Apply the push rule for intermediate versions and modes. Before each review screen all targets and the entire intended commit for secrets, even without a patch. If either holds a secret, stop without requesting review or pushing.',
    `Pass --repair-head <full screened commit ID> to --review. Keep ${published} as the published head for --outgoing and the destination check. ${comparisonSteps(published)}`,
    `Apply this rule to both /review and any exact-change spell review. Give the spell the available screened evidence. ${repairCause}`,
    'Check suspected inheritance against current local history before acting, including at a blocker stop. Recheck prior inheritance declines even when they cite a tracking issue. If you cannot safely support a decline, leave the finding blocking. Withheld evidence does not authorize a spell fallback. Report inherited defects and non-blocking verification findings separately in your reply. Do not edit them in this repair. Follow the issue rules for verified bugs. Fix actual repair blockers even when the cause is outside the original targets. Include every edited file in any new review.',
    'Screen the entire --declined file independently for secrets before passing it to --review. Send only screened summaries of the findings and reasons. Omit unsafe details and leave a finding blocking if no safe summary supports the decline.',
    "If Witch explicitly ends the review loop and its stated exception covers the entire push, follow that instruction without another review. Otherwise, push only the exact reviewed repair: after committing any later edits, request fresh review of the whole repair and push none of it until the whole repair satisfies the push review rule. For a settled Witch review, verify the staged commit in Witch's continuation instruction against all paths outside the targets and the reviewed digests against every target under the push rule. If Witch's continuation instruction says staging failed and the push rule requires an exact-change spell instead, verify the exact outgoing commit and its contents against what that spell reviewed. Never use a final correction digest exception for a repair whose first outgoing commit merges the base.",
  ].join(' ');
}

/** the base can advance during review, so the continuation needs the same merge guards as the first turn. */
function checkSteps(pullRequest: MergeTarget, initial: boolean) {
  const { url, branch, commit, base } = pullRequest;
  const gate = `confirm that gh pr view ${url} --json state,headRefOid,baseRefName shows the pull request open at head ${commit} into ${base} and that the checkout is on ${branch} with only this repair's commits on top of ${commit}. Stop if either check fails`;

  return [
    foregroundReview,
    'If reruns alone settle the checks, do not merge or push.',
    `Merge ${base} only when settling a check needs its changes or when the repair has a change to publish and the project's pre-publication procedure merges the base.${initial ? ` Make the first required merge of ${base} before editing or committing any fix. Commit fixes separately after it.` : ''}`,
    "If the repair neither needs nor contains a base merge, follow the project's pre-publication procedure and run its required checks. Skip the merge steps and continue with verification.",
    'For a repair that needs or already contains a base merge, follow these steps.',
    fetchBase(pullRequest),
    'Skip the merge when the checkout already contains the fetched commit.',
    `For uncommitted changes outside this repair, ${cleanCheckout}.`,
    mergeBase(base, gate),
    'Use --no-ff even where Git could fast-forward. If a merge conflicts, abort it, report the conflict and stop. When that abort leaves earlier repair commits in the checkout, keep them unpushed and report that the conflict needs a prompt because the checkout is ahead of the published head.',
    mergeChecks,
    'For every push, with or without a merge, pin the full commit ID that passed the checks.',
    verifyRepairHistory,
    `Confirm that the checkout is still on ${branch} at that ID. Stop and leave the branch unpushed if either check fails. Repeat the checks and verification for every new tip. Use only the verified ID for review and push.`,
    "Only then apply the push review rule's exemptions.",
    `A later turn of this repair stops unless the pull request head is still ${commit}, so publish the whole repair in one push. While any part of it still needs a commit or a review, push none of it, not even a commit a settled review covers.`,
    'For a tip without a base merge, follow the ordinary push review rule and push without force, as a fast-forward only. When the review used --outgoing, guard that fast-forward with the --force-with-lease that rule requires.',
    'For a tip containing a base merge, use these push safeguards even when no review is required. Complete any required review before pushing.',
    pushRepair(pullRequest, 'verified tip'),
    `If review is required, choose its mode by the first outgoing commit. If it does not merge ${base}, request ordinary review without --repair-head. The push review rule governs that review in full, its final correction digest exception included. If it merges ${base}, review every file the repair edits, including files edited during any base merge, under the following repair instructions, which bind only a repair that starts with that merge.`,
    checkMergeCoverage,
    conflictReviewInstructions(commit),
  ].join(' ');
}

export function repairInstruction(repair: Repair): string {
  if (repair.failed) return checkRepairInstruction(repair);

  if (repair.blocked) return blockedRepairInstruction(repair);

  const { url, commit, base } = repair.pullRequest;
  const { baseTip, prepared } = repair;

  const checkout = prepared
    ? `the clean local branch at prepared merge ${prepared} whose parents are the published head ${commit} and a commit on the first-parent history of ${base}`
    : `the local branch at ${commit}`;

  return `Witch started this turn to repair the merge conflict on your existing task's pull request ${url}: head ${commit} conflicts with ${base}${baseTip ? `, whose tip was ${baseTip}` : ''}. This is not a new user request. First run gh pr view ${url} --json state,headRefOid,baseRefName,mergeable. Stop on any failed read, a pull request no longer open at head ${commit} into ${base}, or MERGEABLE. For UNKNOWN, recheck in the foreground every 10 seconds for up to one minute. Proceed only on CONFLICTING with ${checkout}. Otherwise report the blocker and stop without merging. ${untouched} ${conflictSteps(repair.pullRequest, prepared)} ${boundaries} When the repair can't finish, keep the merge and its resolution in the checkout unpushed and report the specific blocker. Report the merge commit and check results. ${conflictReviewInstructions(commit)}`;
}

/** the admission conditions of a blocked repair, as an agent reads them; the published head stays put until its push. */
const blockedGate = ({
  url,
  commit,
  base,
}: Pick<PullRequest, 'url' | 'commit' | 'base'>) =>
  `gh pr view ${url} --json state,headRefOid,baseRefName,mergeable,mergeStateStatus,isDraft,reviewDecision,statusCheckRollup succeeds and shows the pull request open at head ${commit} into ${base}, MERGEABLE, with mergeStateStatus BLOCKED, isDraft false and reviewDecision either an empty string or APPROVED, and with a nonempty check rollup whose every entry is a check run with conclusion SUCCESS, NEUTRAL or SKIPPED, whatever its status field says, or a commit status whose state isn't FAILURE, ERROR, PENDING or EXPECTED`;

const stillBlocked = (pullRequest: MergeTarget) =>
  `confirm that ${blockedGate(pullRequest)}, that the required result is still missing on the commit GitHub evaluates for it, that no other requirement blocks the merge and that the checkout holds only this repair's merges on top of ${pullRequest.commit}; stop, leaving any merge unpushed, when one of those fails`;

/**
 * a blocked repair's steps in the order they run, shared by its turn and its continuation so neither drops a guard:
 * merge, the project's checks, then the gate and the push whether or not the base advanced.
 */
const blockedSteps = (pullRequest: MergeTarget) => {
  const { url, base } = pullRequest;

  return `Wait for the repair's checks to finish, then ${requestReviewThisTurn} ${fetchBase(pullRequest)} When the branch already contains that commit and this repair has merged nothing, report the missing result and stop. ${mergeBase(base, stillBlocked(pullRequest))} If a merge conflicts, abort it, report the conflict and stop. ${mergeChecks} Once those checks pass on the commit to push, and whether or not ${base} advanced, ${stillBlocked(pullRequest)}. Apply the push review rule's exemptions and complete any required review before pushing. ${pushRepair(pullRequest, 'merge commit')} After the push, before reporting the pull request ready, read gh pr view ${url} --json mergeStateStatus and require a successful CLEAN or HAS_HOOKS result.`;
};

function blockedRepairInstruction({ pullRequest }: Repair): string {
  const { url, commit, base } = pullRequest;

  return `Witch started this turn to repair the blocked merge on your existing task's pull request ${url}: at head ${commit}, GitHub blocks the merge into ${base} though the checks it reported pass. This is not a new user request. First confirm that ${blockedGate(pullRequest)} and that the local branch is at ${commit}, and stop otherwise. Find every requirement that blocks the merge from the rules for ${base} and the check and code scanning results on the commit GitHub evaluates for each, ${commit} or the pull request's test merge commit. Continue only when the one thing blocking it is a required check or code scanning result with no result on the commit GitHub evaluates for it; for any other requirement, such as an approval, unresolved conversations, a deployment or a merge queue, or a result you can't verify there, report it and stop. ${untouched} ${blockedSteps(pullRequest)} ${boundaries} When the repair can't finish, keep the merge in the checkout unpushed and report the specific blocker. Report the missing result, the merge commit and the check results.`;
}

/**
 * the repair's turn after its requested /review: it pushes the change already prepared in place of the initial head
 * guard. `limit` is true when Witch's own instruction, which precedes this text, ends the review loop.
 */
export function repairContinuation(repair: Repair, limit = false): string {
  const { url, commit, base } = repair.pullRequest;
  const merge = !repair.failed;
  const conflict = merge && !repair.blocked;

  const work = merge
    ? `the ${conflict ? 'conflict' : 'blocked merge'} repair on your existing task's pull request ${url}, whose merge of ${base} the repair turn already prepared in the checkout`
    : `the check repair on your existing task's pull request ${url}, for ${(repair.failed ?? []).map((check) => checkLabel(check, check.url)).join(', ')}, whose change the repair turn already prepared in the checkout`;

  const steps = merge
    ? `The repair's merge is already in the checkout, so of the steps that follow, merge only when ${base} has advanced again, and run the rest whether or not it has. ${conflict ? conflictSteps(repair.pullRequest) : blockedSteps(repair.pullRequest)}`
    : `Before settling a failed check the change does not fix, confirm its latest run on ${commit} still fails, then settle it as the repair turn would: rerun a transient failure, and for another cause outside the change fix it here or match it to an open or closed issue by the files and symbols it involves as well as its wording, reopening a closed match whose defect recurs and filing one issue for the unmatched causes one change would fix, before rerunning. ${checkSteps(repair.pullRequest, false)}`;

  const again = repair.blocked
    ? ''
    : " When the review stopped on blockers and Witch's instruction above doesn't end the review loop, that outcome authorizes no push: fix or decline each outstanding blocker, commit any fixes and apply the push review rule to the resulting change. End this turn once Witch admits a /review that rule calls for, and where the rule sends the change to a spell review of the exact outgoing change, push only after that review.";

  const outcome = limit
    ? "Witch's instruction above ends the review loop for this repair, within the scope it states."
    : `When the outcome is ${repair.blocked ? 'a refused or incomplete review' : "a refused review, or one left incomplete by anything but its blockers or a correction turn's usage refusal that Witch's instruction above continues"}, report it and leave the repair unpushed, unless Witch's instruction above offers an exact-change spell review under the push review rule's staging exception. When a settled review's last round no longer matches what the repair would push, apply the push review rule to the updated outgoing change, and end this turn once Witch admits a /review that rule calls for.${again}`;

  return `Witch started this turn to finish ${work}, after the /review it requested. This is not a new user request. First run gh pr view ${url} --json state,headRefOid,baseRefName. Require a successful read and stop if the pull request is no longer open, its head commit is no longer ${commit} or its base branch is no longer ${base}. Push only the repair: when an outgoing commit isn't part of it, such as one a queued prompt added, stop and leave the branch unpushed. Follow the push review rule's scope and exemptions${conflict ? ', reviewing the files whose conflicts the repair resolved and every other file the repair edited' : ''}. ${outcome} Leave uncommitted changes not made by the repair untouched. ${steps} ${boundaries} When the repair can't finish, keep its change in the checkout unpushed and report the specific blocker. Report the ${merge ? 'merge commit' : 'commit, issue or rerun that settles each check'} and the check results.${conflict ? ` ${conflictReviewInstructions(commit)}` : ''}`;
}

/** names a failed check as GitHub's checks page does, marking a commit status apart from a same-named check run. */
export function checkLabel(
  { name, status, workflow }: NonNullable<PullRequest['failed']>[number],
  page?: string,
): string {
  const detail = [status && 'commit status', page].filter(Boolean).join(', ');

  return `${workflow ? `${workflow} / ` : ''}${name}${detail ? ` (${detail})` : ''}`;
}

function checkRepairInstruction({ pullRequest, failed = [] }: Repair) {
  const { url, commit } = pullRequest;
  const checks = failed.map((check) => checkLabel(check, check.url)).join(', ');

  return `Witch started this turn to repair the failed checks on your existing task's pull request ${url} at head ${commit}: ${checks}. This is not a new user request. First run gh pr view and stop if the pull request is no longer open, its head commit changed or those checks no longer fail, or if the local branch isn't at ${commit}. Read each failed check's log, for a GitHub Actions job with gh run view --job <job id from its URL> --log-failed, and find the cause. When a check has no log, read what its provider offers, and when that can't establish a cause, report it and go on settling the others. Leave uncommitted changes not made in this turn untouched. Settle each failed check on its own. When the pull request's changes cause the failure, fix it under the publication rules below. When the cause is a transient external-service failure, such as a package mirror sync or a runner outage, rerun that check's failed jobs without filing an issue. When another cause is outside the change, fix it here or match it to an existing open or closed issue by the files and symbols it involves as well as its wording, reopening a closed match whose defect recurs, filing one with the evidence, impact and a checkable completion condition when none matches, and only once that's settled rerun that check's failed jobs. Unmatched outside causes found together that one change would fix share one issue. A commit status or an external check run can have no jobs to rerun: use its provider's retry when it has one, and otherwise report that it can't be rerun. ${checkSteps(pullRequest, true)} ${boundaries} Report each check's cause, the commit, issue or rerun that settles it, and the check results.`;
}

const conflictKey = ({
  url,
  commit,
  base,
}: Pick<PullRequest, 'url' | 'commit' | 'base'>) =>
  JSON.stringify(['conflict', claimReference(url, '') ?? url, commit, base]);

type ConflictReceipt = NonNullable<
  ConversationRecord['conflictRepairs']
>[number];

/** a receipt whose base tip is set, or null when it couldn't be read, covers only that tip and reads that name none. */
const attempted = (receipt: ConflictReceipt, conflict: Conflict) =>
  conflictKey(receipt) === conflictKey(conflict.pullRequest) &&
  (receipt.baseTip === undefined ||
    conflict.baseTip === undefined ||
    receipt.baseTip === conflict.baseTip);

/** a completed conflict repair covers its head and base at every tip, so one receipt without a tip replaces its attempts. */
export function completeConflictRepair(
  record: ConversationRecord,
  { pullRequest, failed, blocked, prepared }: Repair,
): void {
  if (failed || blocked) return;

  const { url, commit, base } = pullRequest;
  const key = conflictKey(pullRequest);

  const resumed =
    prepared !== undefined ||
    record.conflictRepairs?.some(
      (entry) => conflictKey(entry) === key && entry.resumed,
    );

  record.conflictRepairs = [
    ...(record.conflictRepairs ?? []).filter(
      (entry) => conflictKey(entry) !== key,
    ),
    { url, commit, base, ...(resumed ? { resumed: true } : {}) },
  ];
}

/** without the head: a required result that never arrives would otherwise have every base advance merged. */
const blockedKey = ({ url, base }: Pick<PullRequest, 'url' | 'base'>) =>
  JSON.stringify(['blocked', url, base]);

type CheckReceipt = NonNullable<ConversationRecord['checkRepairs']>[number];

const checkReceipt = (
  { url, commit }: Pick<PullRequest, 'url' | 'commit'>,
  { name, status, workflow }: NonNullable<PullRequest['failed']>[number],
): CheckReceipt => ({
  url,
  commit,
  check: name,
  source: status ? 'status' : 'check',
  ...(workflow === undefined ? {} : { workflow }),
});

/** exact identity, for declines and for removing a refused repair's own receipts. */
const checkKey = ({ url, commit, check, source, workflow }: CheckReceipt) =>
  JSON.stringify([
    'check',
    url,
    commit,
    check,
    source ?? null,
    workflow ?? null,
  ]);

/** a field the receipt was saved without matches any value. */
const covers = (receipt: CheckReceipt, check: CheckReceipt) =>
  receipt.url === check.url &&
  receipt.commit === check.commit &&
  receipt.check === check.check &&
  (receipt.source ?? check.source) === check.source &&
  (receipt.workflow ?? check.workflow) === check.workflow;

/** one per failed check, so a check that fails later on the same head gets its own repair. */
const repairKeys = ({ pullRequest, failed, blocked }: Repair) =>
  failed
    ? failed.map((check) => checkKey(checkReceipt(pullRequest, check)))
    : [(blocked ? blockedKey : conflictKey)(pullRequest)];

const lostRepair =
  "the pull request is no longer open or no longer matches this conversation's branch, base or task";

/** the GitHub reads that confirm a push's pull request before its reviewers launch. */
type LiveReads = Pick<
  RepositoryWatch,
  'readPullRequestByUrl' | 'onBase' | 'refreshPullRequest'
>;

/** where the push review rule sends a base-merge request Witch can't confirm. */
const otherPush =
  'Apply the rest of the push review rule to this push as for any other.';

interface RepairHost {
  record(): ConversationRecord | undefined;

  save(): Promise<void>;

  coordination(): SessionCoordination | undefined;

  /** idle for an automatic turn, with nothing queued. */
  ready(): boolean;

  queued(): boolean;

  notice(text: string): void;

  changed(): void;

  run(
    repair: Repair,
    refused: (error: string, moved?: boolean) => void,
    checkCheckout?: () => Promise<string | undefined>,
    repairAttempt?: string,
  ): Promise<TurnResult | undefined>;

  /** keeps context for conversation `id`'s next user-started turn. */
  retain(id: string, context: readonly string[]): void;

  interrupt(): Promise<void>;

  /** drops the session agent's waiting /review request, telling it why. */
  dropReview(why: string): void;
}

/**
 * one automatic turn per conflicting head and base of the pull request this session claims, one per head for the
 * checks that failed on it since its last repair, and one per base for a merge GitHub blocks though the reported checks
 * pass. attempted keys are saved on the record, and a conflict repair whose turn didn't complete is tried again at a
 * new base tip; a refused ownership check declines a key until the user's next prompt or another conversation.
 */
export class PullRequestRepair {
  private repository?: Repository;
  private refresh?: () => Promise<void>;
  private live?: LiveReads;
  private readonly declined = new Set<string>();
  private readonly opening = new WeakMap<
    ConversationRecord,
    { branch: string; commit: string }
  >();
  private readonly started = new WeakMap<ConversationRecord, Set<string>>();
  private readonly noticed = new Set<string>();
  /** the stalled repairs reported, by conversation, conflicting head and base, and checkout commit. */
  private readonly stalls = new Set<string>();
  private readonly closing = new AbortController();
  private executing?: Repair;
  private revoked?: Repair;
  /** the repair's pre-push /review, which its binding guard follows through the continuation turn. */
  private readonly review = new FollowedReview<Repair>();

  constructor(private readonly host: RepairHost) {}

  setRefresh(refresh: (() => Promise<void>) | undefined): void {
    this.refresh = refresh;
  }

  /** releases a fresh read still waiting on GitHub, since shutdown waits for the drain that awaits it. */
  close(): void {
    this.closing.abort();
  }

  setLive(live: LiveReads): void {
    this.live = live;
  }

  /** captures the opening checkout before the conversation can admit any turns. */
  async captureOpening(record: ConversationRecord): Promise<void> {
    if (!record.conflictRepairs?.length) return;

    const opening = await openingCheckout(record.cwd, this.closing.signal);

    if (opening) this.opening.set(record, opening);
  }

  observe(repository: Repository | undefined): void {
    this.repository = repository;
    this.checkBinding();

    if (!this.host.queued() && this.ready()) this.host.changed();
  }

  private observed() {
    const record = this.host.record();
    const coordination = this.host.coordination();
    const repository = this.repository;
    const current = repository?.pullRequest;

    // the owner getter throws once the activation stops accepting work
    if (!record || !coordination?.reviews.observed || !current) return;

    const claim = coordination.snapshot.ownClaim;
    const { project } = coordination.reviews.owner;
    const reference = claimReference(current.url, project);

    if (
      current.state !== 'OPEN' ||
      repository.branch !== current.branch ||
      reference === undefined
    )
      return;

    return {
      record,
      claim,
      repository,
      current,
      project,
      reference,
      coordination,
    };
  }

  /** the open pull request this session's claim holds on the checked-out branch, as last read. */
  private owned() {
    const observed = this.observed();
    const claim = observed?.claim;

    if (
      !observed ||
      !claim ||
      claim.suggestion ||
      !claim.references.includes(observed.reference)
    )
      return;

    return { ...observed, claim };
  }

  private recovery() {
    const observed = this.observed();

    if (
      !observed ||
      !this.refresh ||
      !this.live ||
      this.executing ||
      this.reviewBinding()
    )
      return;

    const {
      record,
      claim,
      repository,
      current,
      project,
      reference,
      coordination,
    } = observed;

    const { commit: prepared, conflict } = repository;
    const opening = this.opening.get(record);
    const key = conflictKey(current);

    const id = JSON.stringify([
      record.id,
      project,
      current.branch,
      key,
      prepared,
    ]);

    const receipts = record.conflictRepairs?.filter(
      (item) => conflictKey(item) === key,
    );

    if (
      current.mergeable !== 'CONFLICTING' ||
      !conflict ||
      conflictKey(conflict.pullRequest) !== key ||
      repository.pullRequestProject !== project ||
      !prepared ||
      prepared === current.commit ||
      prepared !== opening?.commit ||
      current.branch !== opening.branch ||
      repository.staged ||
      repository.modified ||
      repository.untracked ||
      repository.conflicts ||
      !receipts?.length ||
      receipts.some((item) => item.resumed) ||
      this.started.get(record)?.has(key) ||
      this.declined.has(id) ||
      this.declined.has(key) ||
      coordination.snapshot.error ||
      coordination.work.blocked(reference)
    )
      return;

    if (claim) {
      if (
        claim.owner.project !== project ||
        !coordination.work
          .opened(claim)
          .some((url) => claimReference(url, project) === reference)
      )
        return;
    } else if (
      coordination.snapshot.ownSelection ||
      coordination.work.restorable()?.key !== reference
    )
      return;

    const repair: Repair = {
      owner: record.id,
      claim: claim?.id ?? '',
      pullRequest: current,
      prepared,
      baseTip: conflict.baseTip,
    };

    return { record, id, repair, stalled: undefined };
  }

  /**
   * a conflict goes first, then failed checks, then a blocked merge. the latest read must still conflict at the recorded
   * head, so a conflict kept through an `UNKNOWN` read isn't repaired. a checkout off that head after an attempt that is
   * no longer running or under review gets a stall notice unless a reopened repair qualifies for recovery.
   */
  private candidate() {
    const recovery = this.recovery();

    if (recovery) return recovery;

    const owned = this.owned();

    if (!owned) return;

    const { record, claim, repository, current, project } = owned;
    const conflict = repository.conflict;

    const conflicting =
      conflict &&
      current.mergeable === 'CONFLICTING' &&
      current.url === conflict.pullRequest.url &&
      current.commit === conflict.pullRequest.commit;

    if (conflicting && !this.refresh) return;

    let stalled: { key: string; text: string } | undefined;

    if (conflicting && repository.commit !== current.commit) {
      const key = conflictKey(conflict.pullRequest);

      stalled = {
        key: JSON.stringify([record.id, key, repository.commit]),
        text: `Witch didn't repair the conflict on #${current.number}: the checkout is at ${repository.commit}, not the pull request head ${current.commit}, after an earlier repair attempt. Ask the agent to reconcile the checkout with that head.`,
      };

      if (
        !repository.commit ||
        // a notice admits no turn to read ownership for, so the observed reads must agree on what that read checks
        repository.pullRequestProject !== project ||
        claim.owner.project !== project ||
        this.executing ||
        this.reviewBinding() ||
        this.declined.has(key) ||
        this.declined.has(stalled.key) ||
        this.stalls.has(stalled.key) ||
        !record.conflictRepairs?.some((saved) => conflictKey(saved) === key)
      )
        return;
    }

    const blocked = (record.blockedRepairs ?? []).map(blockedKey);

    const open = (key: string) =>
      !this.declined.has(key) && !blocked.includes(key);

    const failed = current.failed?.filter((check) => {
      const receipt = checkReceipt(current, check);

      return (
        !this.declined.has(checkKey(receipt)) &&
        !record.checkRepairs?.some((saved) => covers(saved, receipt))
      );
    });

    const repair: Repair | undefined = conflicting
      ? stalled ||
        (!this.declined.has(conflictKey(conflict.pullRequest)) &&
          !record.conflictRepairs?.some((saved) => attempted(saved, conflict)))
        ? {
            owner: record.id,
            claim: claim.id,
            pullRequest: conflict.pullRequest,
            ...(conflict.baseTip ? { baseTip: conflict.baseTip } : {}),
          }
        : undefined
      : failed?.length
        ? { owner: record.id, claim: claim.id, pullRequest: current, failed }
        : current.blocked &&
            this.refresh &&
            repository.commit === current.commit &&
            open(blockedKey(current))
          ? {
              owner: record.id,
              claim: claim.id,
              pullRequest: current,
              blocked: true,
            }
          : undefined;

    // the head is part of the id, which a blocked repair's key leaves out, so a head that moves before admission ends it
    if (repair)
      return {
        record,
        id: JSON.stringify([repairKeys(repair), repair.pullRequest.commit]),
        repair,
        stalled,
      };
  }

  ready(): boolean {
    return !!this.candidate();
  }

  /** a repair turn is waiting, which review feedback gives way to. a stall's notice holds nothing back. */
  turnReady(): boolean {
    const found = this.candidate();

    return !!found && !found.stalled;
  }

  private recheck(record: ConversationRecord, claim: string, id: string) {
    const found = this.candidate();

    if (
      found?.record === record &&
      found.repair.claim === claim &&
      found.id === id &&
      this.host.ready()
    )
      return found;
  }

  /** true once its turn was entered. */
  async run(): Promise<boolean> {
    const found = this.candidate();

    if (!found) return false;

    const { record, id, stalled } = found;
    let { repair } = found;

    if (stalled) {
      await this.reportStall(record, repair, stalled.key);

      return false;
    }

    let refusal: string | undefined;
    let rollback: (() => Promise<void>) | undefined;

    try {
      if (!repair.failed) {
        if (!(await this.read())) return false;

        const fresh = this.recheck(record, repair.claim, id);

        // a stall found by the read reads no ownership, and the next pass reports it
        if (!fresh || fresh.stalled) return false;

        repair = fresh.repair;
      }

      if (repair.prepared) {
        const baseParent = await preparedBase(
          record.cwd,
          repair,
          this.closing.signal,
        );

        if (
          !baseParent ||
          !(await this.live!.onBase(
            repair.pullRequest,
            baseParent,
            this.closing.signal,
          ))
        )
          throw new Error(
            'The checkout does not confirm a clean repair merge onto the published head.',
          );

        if (!this.recheck(record, repair.claim, id)) return false;

        if (!repair.claim) {
          const coordination = this.host.coordination()!;
          const item = coordination.work.restorable()!;

          const reservation = await coordination.restoreOpened(
            {
              reference: item.reference,
              aliases: item.aliases,
              summary: `Resume conflict repair for #${repair.pullRequest.number}`,
            },
            async (deadline, signal) =>
              !!this.recheck(record, '', id) &&
              (await preparedBase(
                record.cwd,
                repair,
                AbortSignal.any([signal, this.closing.signal]),
                deadline,
              )) === baseParent &&
              !!this.recheck(record, '', id),
          );

          const { outcome } = reservation;
          rollback = reservation.rollback;

          if (outcome.kind !== 'claimed')
            throw new Error(
              outcome.kind === 'conflict' || outcome.kind === 'error'
                ? outcome.message
                : 'Could not restore the saved pull request claim.',
            );

          const restored = this.recheck(record, outcome.claim.id, id);

          if (!restored) {
            await rollback?.();

            return false;
          }

          repair = restored.repair;
        }
      }

      if (
        !(await this.host
          .coordination()!
          .reviews.owns(repair.claim, repair.pullRequest))
      )
        refusal = '';

      if (
        repair.prepared &&
        !(await preparedBase(record.cwd, repair, this.closing.signal))
      )
        refusal = 'The checkout changed during repair admission.';
    } catch (error) {
      refusal = errorMessage(error);
    }

    // nothing may await between this check and the turn's admission
    const latest = this.recheck(record, repair.claim, id);

    // a stall can arise during the ownership read.
    if (!latest || latest.stalled) {
      await rollback?.();

      return false;
    }

    repair = latest.repair;

    if (refusal !== undefined) {
      this.decline(record, repair, refusal, repair.prepared ? [id] : undefined);
      await rollback?.();

      return false;
    }

    const { url, commit, base } = repair.pullRequest;
    const repairAttempt = repair.prepared ? randomUUID() : undefined;
    let receipt: ConflictReceipt | undefined;

    if (repair.failed)
      (record.checkRepairs ??= []).push(
        ...repair.failed.map((check) =>
          checkReceipt(repair.pullRequest, check),
        ),
      );
    else if (repair.blocked) (record.blockedRepairs ??= []).push({ url, base });
    else {
      receipt = {
        url,
        commit,
        base,
        baseTip: repair.baseTip ?? null,
        ...(repairAttempt ? { pendingResume: repairAttempt } : {}),
      };

      const started = this.started.get(record) ?? new Set<string>();
      started.add(conflictKey(repair.pullRequest));
      this.started.set(record, started);
      (record.conflictRepairs ??= []).push(receipt);
    }

    this.executing = repair;

    try {
      await this.host.run(
        repair,
        (error, moved) => {
          const keys = repairKeys(repair);

          record.checkRepairs = record.checkRepairs?.filter(
            (entry) => !keys.includes(checkKey(entry)),
          );

          // earlier attempts at other base tips stay
          record.conflictRepairs = record.conflictRepairs?.filter(
            (entry) => entry !== receipt || entry.resumed,
          );

          record.blockedRepairs = record.blockedRepairs?.filter(
            (entry) => !keys.includes(blockedKey(entry)),
          );

          // a head that moved gave back its attempt above, and the new head is its own candidate
          if (!moved)
            this.decline(
              record,
              repair,
              error,
              repair.prepared ? [id] : undefined,
            );
        },
        repair.prepared
          ? async () => {
              try {
                if (await preparedBase(record.cwd, repair, this.closing.signal))
                  return;
              } catch (error) {
                return errorMessage(error);
              }

              return 'The prepared repair checkout changed before input.';
            }
          : undefined,
        repairAttempt,
      );
    } finally {
      this.executing = undefined;

      if (this.revoked === repair) this.dropRequest(repair);

      if (repairAttempt && !receipt?.resumed) {
        record.conflictRepairs = record.conflictRepairs?.filter(
          (entry) => entry !== receipt,
        );

        this.started.get(record)?.delete(conflictKey(repair.pullRequest));
        await rollback?.();

        if (this.host.record() === record) await this.host.save();
      }
    }

    return true;
  }

  /**
   * after a fresh read, since one from before a repair's push still shows the head it replaced, and only while delivery
   * would admit a turn, so a stop or queued input during the read leaves it for a later pass. a rejected refresh declines
   * only this stall.
   */
  private async reportStall(
    record: ConversationRecord,
    repair: Repair,
    key: string,
  ): Promise<void> {
    let failure: string | undefined;

    try {
      if (!(await this.read())) return;
    } catch (error) {
      failure = errorMessage(error);
    }

    if (!this.host.ready()) return;

    const latest = this.candidate();

    // a result for another conversation or claim is dropped, and a checkout commit that moved during the read can sit
    // beside the head the read saw before it, so it waits for its own
    if (
      latest?.record !== record ||
      latest.repair.claim !== repair.claim ||
      latest.stalled?.key !== key
    )
      return;

    if (failure !== undefined) this.decline(record, repair, failure, [key]);
    else {
      this.stalls.add(key);
      this.host.notice(latest.stalled.text);
    }
  }

  /** false when close released it first. */
  private async read(): Promise<boolean> {
    const { signal } = this.closing;
    const closed = Promise.withResolvers<void>();
    const release = () => closed.resolve();
    signal.addEventListener('abort', release, { once: true });

    try {
      await Promise.race([this.refresh!(), closed.promise]);
    } finally {
      signal.removeEventListener('abort', release);
    }

    return !signal.aborted;
  }

  /** `feedback` when a review-feedback batch is asking, which reviews its push with `--expanded-base`. */
  conflictReview(
    { repairHead, repairContext }: ReviewCarried,
    feedback: boolean,
  ): ConflictReview | undefined {
    const repair = this.executing ?? this.review.active;

    if (!repair || repair.blocked) {
      if (repairHead === undefined && repairContext === undefined) return;

      const push = repair || feedback ? undefined : this.pushReview();

      if (!push || !repairHead || repairContext === undefined)
        throw new Error(
          'Only a conflict or check repair, or a base-merge push outside review-feedback and blocked-merge turns, can supply --repair-head or --repair-context. The push must pass both, include --outgoing unless too large, and go to the checked-out branch of an open pull request you claim that Witch has read.',
        );

      return { ...push, head: repairHead, context: repairContext };
    }

    if (!repairHead) {
      if (repair.failed) return;

      throw new Error(
        'A conflict repair requires --repair-head with the screened commit ID.',
      );
    }

    return {
      published: repair.pullRequest.commit,
      head: repairHead,
      context: repairContext,
    };
  }

  /** binds a push outside a repair to the pull request as last read, which `confirm` checks on GitHub. */
  private pushReview(): Pick<ConflictReview, 'published' | 'push'> | undefined {
    const live = this.live;
    const current = this.owned()?.current;

    if (!live || !current) return;

    const { url, commit, base, branch } = current;

    return {
      published: commit,
      push: {
        ref: `${branchPrefix}${branch}`,
        confirm: async (merged, signal) => {
          try {
            const read = await live.readPullRequestByUrl(url, signal);

            if (
              read.state !== 'OPEN' ||
              read.commit !== commit ||
              read.base !== base ||
              read.branch !== branch
            ) {
              // a later base-merge request binds to the watch's read, which otherwise waits out its 90-second interval
              live.refreshPullRequest();

              return `GitHub no longer shows ${url} open at head ${commit} from ${branch} into ${base}. ${otherPush}`;
            }

            // a retarget after that read is not seen
            if (!(await live.onBase(read, merged, signal)))
              return `GitHub does not have ${merged} on the first-parent history of ${base}, so the push does not merge a revision of its base. ${otherPush}`;
          } catch (error) {
            if (signal.aborted) throw error;

            return `Witch could not confirm ${url} on GitHub. ${otherPush} The read failed: ${errorMessage(error)}`;
          }
        },
      },
    };
  }

  /** delivery admitted a /review request, which belongs to a repair whose turn or review continuation is running. */
  reviewRequested(): void {
    this.review.request(this.executing);
  }

  reviewTaken(): void {
    this.review.take();
  }

  reviewParked(): void {
    this.review.park();
  }

  reviewResumed(): void {
    this.review.resume();
  }

  /** the followed repair was revoked, as by its base changing, so its continuation must not run. */
  reviewRevoked(): boolean {
    const repair = this.reviewBinding();

    return !!repair && this.revoked === repair;
  }

  /** the repair whose review waits, runs or awaits its continuation. */
  reviewBinding(): Repair | undefined {
    return this.review.followed ?? this.review.pending;
  }

  reviewEnded(): void {
    this.review.end();
  }

  reviewDropped(): void {
    this.review.drop();
  }

  private dropRequest(repair: Repair): void {
    if (this.review.pending === repair) this.host.dropReview(lostRepair);
  }

  /** the user's next prompt or another conversation lets a declined head be tried again. */
  resume(): void {
    this.declined.clear();
  }

  /** interrupt once without undoing work in the checkout. */
  checkBinding(): void {
    const repair =
      this.executing ?? this.review.followed ?? this.review.pending;

    if (!repair || this.revoked === repair) return;

    const bound = this.reviewBinding() === repair;
    const current = confirmed(this.repository, bound);

    if (
      !bindingChanged(
        repair,
        this.host.record()?.id,
        this.repository,
        this.host.coordination(),
        bound,
      ) &&
      (!current || current.base === repair.pullRequest.base)
    )
      return;

    this.revoked = repair;
    this.dropRequest(repair);

    // a waiting request or parked continuation is all there is to stop while an unrelated turn runs
    if (this.executing !== repair && this.review.active !== repair) return;

    revoke(
      this.host,
      repair,
      `${repair.failed ? 'Check' : repair.blocked ? 'Blocked merge' : 'Conflict'} repair stopped because ${lostRepair}.`,
    );
  }

  private decline(
    record: ConversationRecord,
    repair: Repair,
    error: string,
    keys = repairKeys(repair),
  ): void {
    for (const entry of keys) this.declined.add(entry);

    const id = JSON.stringify(keys);
    const text = `Witch didn't repair the ${repair.failed ? 'failed checks' : repair.blocked ? 'blocked merge' : 'conflict'} on #${repair.pullRequest.number}: ${error || "this session's checkout or claim no longer matches it."}`;
    const shown = JSON.stringify([record.id, id, text]);

    if (this.noticed.has(shown)) return;

    this.noticed.add(shown);
    this.host.notice(text);
  }
}

/**
 * the notice is unsaved, so a launch on a conflicted branch can't make its new conversation resumable. a failed status
 * read keeps the last conflict, and merges recorded before the first pull request read are already covered by it. a
 * pull request read that failed unexpectedly gets a notice too, once per failure and again in a transcript without it.
 */
export function watchConflicts(
  repository: Pick<
    RepositoryWatch,
    | 'snapshot'
    | 'subscribe'
    | 'refreshPullRequest'
    | 'readPullRequest'
    | 'pullRequestReadAt'
  >,
  coordinator: Pick<
    Coordinator,
    | 'snapshot'
    | 'subscribe'
    | 'notice'
    | 'conflict'
    | 'coordination'
    | 'repair'
    | 'merges'
  >,
): () => void {
  let conflict: Conflict | undefined;
  /** the read failure each notice was last shown for, until a read works. */
  let reported: string | undefined;
  let reportedLeft: string | undefined;

  /**
   * leaving the branch, confirmed absence or a change of pull request, head, base or open state ends the period.
   * even a dropped read can confirm those changes. only a kept read can establish or clear a block on the same head.
   */
  let blockedPeriod:
    { branch: string; text: string; noticed: boolean } | undefined;

  /** runs on every published read, since the deferred check sees only the last of several. */
  const trackRead = (status: Repository | undefined) => {
    if (!status) return;

    const { branch, pullRequest, pullRequestAbsent } = status;
    conflict = status.conflict;

    if (
      (pullRequest || status.pullRequestDropped || pullRequestAbsent) &&
      status.pullRequestFailure === undefined
    )
      reported = undefined;

    const read = confirmed(status, !!blockedPeriod);
    const current = read?.state === 'OPEN' ? read : undefined;

    const text =
      current &&
      `Merge blocked on [#${current.number}](${current.url}) at ${current.commit} into ${current.base}.`;

    if (text && pullRequest?.blocked) {
      if (blockedPeriod?.branch !== branch || blockedPeriod.text !== text)
        blockedPeriod = { branch, text, noticed: false };
    } else if (
      blockedPeriod &&
      (branch !== blockedPeriod.branch ||
        pullRequestAbsent ||
        (read &&
          (text !== blockedPeriod.text || pullRequest?.blocked === false)))
    )
      blockedPeriod = undefined;
  };

  let pending: NodeJS.Immediate | undefined;
  let stopped = false;

  const check = () => {
    pending = undefined;

    if (stopped) return;

    const status = repository.snapshot;
    trackRead(status);
    coordinator.conflict = conflict;
    coordinator.repair.observe(status);
    // a merge held behind a question or other work has no poll of its own to wake it once that clears
    coordinator.merges.observe();
    const { conversation, items } = coordinator.snapshot;

    if (!conversation) return;

    const shown = (text: string) =>
      items.some((item) => item.kind === 'notice' && item.text === text);

    if (conflict && !shown(conflictNotice(conflict)))
      coordinator.notice(conflictNotice(conflict), {
        cwd: conversation.cwd,
        save: false,
      });

    if (
      blockedPeriod &&
      (!blockedPeriod.noticed || !shown(blockedPeriod.text))
    ) {
      coordinator.notice(blockedPeriod.text, {
        cwd: conversation.cwd,
        save: false,
      });

      blockedPeriod.noticed = true;
    }

    /** posts a read failure unless its notice for that same failure still shows, and returns the failure reported. */
    const report = (what: string, failure?: string, last?: string) => {
      if (failure === undefined) return last;

      const text = `Can't read ${what}: ${failure}`;

      if (failure === last && shown(text)) return last;

      coordinator.notice(text, { cwd: conversation.cwd, save: false });

      return failure;
    };

    reported = report(
      "this branch's pull request",
      status?.pullRequestFailure,
      reported,
    );

    reportedLeft = report(
      'a pull request this checkout left',
      status?.followedFailure,
      reportedLeft,
    );
  };

  const schedule = () => {
    if (!stopped) pending ??= setImmediate(check);
  };

  const seen = new Set<string>();
  // the start of the first open read, which covers merges recorded before it, even ones delivered later
  let opened: number | undefined;
  const coordination = coordinator.coordination;

  const merged = () => {
    const request = repository.snapshot?.pullRequest;

    if (request?.state !== 'OPEN') return;

    const boundary = (opened ??= repository.pullRequestReadAt);
    const conversation = coordinator.snapshot.conversation;

    if (!coordination || !conversation || boundary === undefined) return;

    const fresh = coordination.events
      .mergeEvents(conversation.id)
      .filter(({ id }) => !seen.has(id));

    for (const { id } of fresh) seen.add(id);

    if (
      fresh.some(
        ({ pullRequest, observedAt }) =>
          pullRequest.base === request.base &&
          Date.parse(observedAt) >= boundary,
      )
    )
      repository.refreshPullRequest();
  };

  // a merge delivered before the first open read publishes, or before the conversation opens, is checked once they do
  const changed = () => {
    const read = repository.snapshot;
    trackRead(read);

    if (read?.followed && read.followedFailure === undefined)
      reportedLeft = undefined;

    merged();
    schedule();
  };

  const stops = [
    repository.subscribe(changed),
    coordinator.subscribe(changed),
    ...(coordination ? [coordination.subscribe(merged)] : []),
  ];

  coordinator.repair.setRefresh(async () => {
    await repository.readPullRequest();
    check();
  });

  schedule();

  return () => {
    stopped = true;
    coordinator.repair.setRefresh(undefined);

    if (pending) clearImmediate(pending);

    for (const stop of stops) stop();
  };
}
