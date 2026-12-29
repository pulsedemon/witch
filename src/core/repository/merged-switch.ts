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
 * progress the next attempt keeps: a fresh start would adopt base tracking, a head remote or a head upstream changed
 * since, clean up off the branch after a switch, or take a branch recreated at the merged commit for the original it saw
 * gone.
 */
export const resumable = ({
  baseTracking,
  remote,
  upstreamChanged,
  moved,
  deleted,
}: MergeCleanup) =>
  !!baseTracking ||
  !!remote ||
  !!upstreamChanged ||
  !!moved ||
  deleted?.length === 0;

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
