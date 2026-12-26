import { operationIn } from './branch-operations.js';
import { branchPresent, changed, read, reconcilePull } from './checkout-git.js';
import type { Git } from './checkout-git.js';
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

/** the checkout the install refresh updates, when it runs in the cleanup's own. */
const installing = ({ install, plans }: MergeCleanup) =>
  install?.root === plans?.root ? install?.checkout : undefined;

/**
 * progress the next attempt keeps: a fresh start would adopt base tracking changed since, clean up off the branch after a
 * switch, or take a branch recreated at the merged commit for the original it saw gone.
 */
export const resumable = ({ baseTracking, moved, deleted }: MergeCleanup) =>
  !!baseTracking || !!moved || deleted?.length === 0;

/** whether the checkout is where the switch moved it, at the commit cleanup last recorded there. */
export function atSwitch(
  progress: MergeCleanup,
  base: string,
  status: Repository,
): boolean {
  const head = status.commit;

  if (!head || !arrived(progress, base, status, head)) return false;

  const installed = installing(progress);

  const expected = installed?.done
    ? installed.head
    : progress.pull?.done
      ? progress.pull.head
      : (progress.pull?.published ?? progress.switchHead);

  return (
    head === expected ||
    (!progress.pull?.done && head === progress.pull?.target)
  );
}

/** whether the checkout is where a finished cleanup left it: where it finished off the switch, or else at the switch. */
function atFinish(
  progress: MergeCleanup,
  base: string,
  status: Repository,
): boolean {
  const { away } = progress;

  if (!away) return atSwitch(progress, base, status);

  const installed = installing(progress);

  // the refresh moves the checkout from its head to the commit it published before it records the move done
  const commits = installed?.done
    ? [installed.head]
    : [away.commit, installed?.published];

  return status.branch === away.branch && commits.includes(status.commit);
}

/**
 * whether a cleanup that recorded its switch can go on. an unfinished one the switch moved finishes wherever the checkout
 * went since, except on an unborn branch, on the merged branch, or while it rebases or bisects that branch. a finished one
 * is back for its install refresh, which waits for the checkout to stay where cleanup left it.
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
        : status.branch === branch || (await operationIn(gitDir, branch))
    )
      return 'changed';
  } else if (!here && (status.branch !== branch || status.commit !== commit))
    return 'changed';

  if (changed(status)) return 'edited';

  if (here) {
    progress.moved = true;

    if (progress.pull) reconcilePull(progress.pull, status.commit);
  }

  if (progress.deleted?.length && (await branchPresent(git, branch)))
    return 'changed';
}
