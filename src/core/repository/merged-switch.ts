import { operationIn } from './branch-operations.js';
import { branchExists } from './branch-refs.js';
import {
  changed,
  commonDirectory,
  read,
  reconcilePull,
} from './checkout-git.js';
import type { CheckoutProgress, Git } from './checkout-git.js';
import type { MergeCleanup } from './merged.js';
import type { PullRequest } from './pull-requests.js';
import type { Repository } from './repository.js';

/** whether the checkout sits where the cleanup moves it: on the base, or detached at the target when it detaches. */
export const arrived = (
  progress: MergeCleanup,
  base: string,
  { branch }: Repository,
  head: string,
) =>
  progress.detached
    ? branch === 'HEAD' && head === progress.switchHead
    : branch === base;

/**
 * keep the branch and remote already checked when retrying, including during upstream setup and after a switch.
 */
export const resumable = ({
  baseTracking,
  remote,
  upstreamChanged,
  upstreamWritten,
  moved,
  deleted,
}: MergeCleanup) =>
  !!baseTracking ||
  !!remote ||
  !!upstreamChanged ||
  !!upstreamWritten ||
  !!moved ||
  deleted?.length === 0;

/** a completed build can still owe its notice after a queued turn edits or switches the checkout. */
export const reportingBuild = (progress?: MergeCleanup) =>
  progress?.install?.built ? progress.result : undefined;

/** the steps an interrupted cleanup's progress doesn't record as done, in the order cleanup runs them. */
export function unconfirmedSteps(
  { branch, base }: PullRequest,
  progress: MergeCleanup,
  install?: string,
): string[] {
  const steps: string[] = [];

  // a finished cleanup did all of its own steps, and one off the merged branch never moves or prunes
  if (!progress.result) {
    if (!progress.left && !progress.moved)
      steps.push(
        progress.detached
          ? `detaching at ${progress.detached}`
          : `switching to ${base}`,
      );

    if (
      !progress.deleted ||
      progress.unset === undefined ||
      !progress.plans?.done
    )
      steps.push(`deleting ${branch} with its config and plans`);

    if (progress.left ? progress.left === 'base' : !progress.pull?.done)
      steps.push(`fast-forwarding ${base}`);

    if (!progress.left) steps.push('pruning merged branches');
  }

  // without install progress, cleanup stopped before checking whether the rebuild applies
  if (progress.install) {
    if (!progress.install.built && !progress.install.recorded)
      steps.push("updating and rebuilding Witch's checkout");
  } else if (install)
    steps.push("whether Witch's checkout needs updating and rebuilding");

  return steps;
}

/** a completed retry can leave the ref in place and retain an earlier publication. */
const checkpoint = (update?: CheckoutProgress) =>
  update?.done ? update.head : update?.published;

/** whether the checkout is where the switch moved it, at the commit cleanup last recorded there. */
export function atSwitch(
  progress: MergeCleanup,
  base: string,
  status: Repository,
): boolean {
  const head = status.commit;

  if (!head || !arrived(progress, base, status, head)) return false;

  return head === (checkpoint(progress.pull) ?? progress.switchHead);
}

/** a refresh can finish without moving the ref, even after a manual commit during fetch. */
function atFinish(
  progress: MergeCleanup,
  base: string,
  status: Repository,
): boolean {
  const { away, install, plans, pull } = progress;
  const { commit } = status;

  if (!commit) return false;

  if (
    away
      ? status.branch !== away.branch
      : !arrived(progress, base, status, commit)
  )
    return false;

  const finish = away ? away.commit : checkpoint(pull);
  const refresh = install?.root === plans?.root ? install?.checkout : undefined;

  // a retry that planned again keeps a publication it no longer resumes from
  const published = [refresh?.head, refresh?.target].includes(
    refresh?.published,
  )
    ? refresh?.published
    : undefined;

  if (commit !== finish && commit !== published) return false;

  if (!published || commit === checkpoint(refresh)) return true;

  return (
    !refresh?.done &&
    refresh?.phase === 'checking' &&
    commit === finish &&
    commit === refresh.head
  );
}

/**
 * whether a cleanup that recorded its switch can go on. an unfinished one the switch moved finishes wherever the checkout
 * went since, except on an unborn branch, on the merged branch, or while it rebases or bisects that branch, and reports a
 * branch recreated after its deletion. a finished one is back for its install refresh, which waits for the checkout to
 * stay where cleanup left it, and for a recreated branch to go.
 */
export async function resumeCheck(
  git: Git,
  gitDir: string,
  pullRequest: PullRequest,
  progress: MergeCleanup,
): Promise<'changed' | 'edited' | undefined> {
  const { branch, commit, base } = pullRequest;

  if (!progress.switchHead) return;

  const status = await read(git);

  // an unborn branch has no HEAD to read, and is never the recorded switch
  if (!status.commit) return 'changed';

  const here = atSwitch(progress, base, status);

  if (progress.moved) {
    // a bisect of the merged branch waits even at the switch
    if (
      progress.result
        ? !atFinish(progress, base, status)
        : status.branch === branch ||
          (await operationIn(gitDir, branch, await commonDirectory(git)))
    )
      return 'changed';
  } else if (!here && (status.branch !== branch || status.commit !== commit))
    return 'changed';

  if (changed(status)) return 'edited';

  if (here) {
    progress.moved = true;

    if (progress.pull) reconcilePull(progress.pull, status.commit);
  }

  if (
    progress.result &&
    progress.deleted?.length &&
    (await branchExists(git, branch))
  )
    return 'changed';
}
