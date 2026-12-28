import { errorMessage } from '../../errors.js';
import { holdMissingBranch, siblingPresent } from './branch-deletion.js';
import { branchInOperation, worktreeNames } from './branch-operations.js';
import { hasBranchConfig } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import type { MergeCleanup } from './merged.js';

function noteDeletion(progress: MergeCleanup, name: string) {
  if (!progress.deleted!.includes(name)) progress.deleted!.push(name);
}

const recreated = (name: string) =>
  `branch ${name} was recreated, so config cleanup skipped it`;

function finishPruning(progress: MergeCleanup, skipped?: string) {
  if (skipped) progress.failures!.push(skipped);

  progress.pruned!.push(progress.pruning!.name);
  delete progress.pruning;
}

export async function reconcilePruning(
  git: Git,
  progress: MergeCleanup,
  phase: 'interrupt' | 'resume',
): Promise<void> {
  if (!progress.pruning) return;

  const { name } = progress.pruning;

  // Git may have committed before the interruption, even if the same tip is back.
  if (await siblingPresent(git, name)) {
    finishPruning(
      progress,
      progress.deleted!.includes(name)
        ? recreated(name)
        : `branch ${name} exists after interruption, so pruning skipped it`,
    );
  } else if (phase === 'resume') await recordPruned(git, progress);
  // leave the ref lock wait out of the interruption deadline
  else noteDeletion(progress, name);
}

export async function recordPruned(
  git: Git,
  progress: MergeCleanup,
): Promise<void> {
  const { name, retained } = progress.pruning!;
  let settled = false;
  let skipped: string | undefined;
  noteDeletion(progress, name);

  try {
    if (await hasBranchConfig(git, name))
      await holdMissingBranch(
        git,
        name,
        async (common) => {
          if (await siblingPresent(git, name)) skipped = recreated(name);
          else if (
            (await branchInOperation(common, name)) ||
            (await worktreeNames(git, `refs/heads/${name}`)) ||
            (await branchInOperation(common, name))
          )
            skipped = `a worktree holds branch ${name}, so its config stayed`;
          else await git('config', '--remove-section', `branch.${name}`);

          settled = true;
        },
        (directory, error) => {
          progress.failures!.push(
            `could not remove temporary Git directory ${directory}: ${errorMessage(error).trim()}`,
          );
        },
      );
  } catch (error) {
    git.signal?.throwIfAborted();

    if (settled)
      progress.failures!.push(
        `could not confirm release of the ref lock for ${name}: ${errorMessage(error).trim()}`,
      );
    else {
      const present = await siblingPresent(git, name).catch(() => {
        git.signal?.throwIfAborted();

        return false;
      });

      if (present) skipped = recreated(name);
      else if (retained)
        progress.failures!.push(
          `config section branch.${name} stayed: ${errorMessage(error).trim()}`,
        );
      else progress.configured!.push(`branch.${name}`);
    }
  }

  finishPruning(progress, skipped);
}

export const mergedBranches = async (
  git: Git,
  base: string,
  head: string,
  pruned: string[],
) =>
  (
    await git(
      'for-each-ref',
      '--merged',
      head,
      // :short would print heads/<name> for a branch a tag shares a name with
      '--format=%(refname:lstrip=2)%09%(upstream:track)%09%(worktreepath)%09%(objectname)%09%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)',
      'refs/heads',
    )
  )
    .split('\n')
    .map((line) => {
      const [name, track, worktree, head, upstream, remote, merges] =
        line.split('\t');

      return { name, track, worktree, head, upstream, remote, merges };
    })
    .filter(
      ({ name, head, worktree }) =>
        name && head && name !== base && !worktree && !pruned.includes(name),
    );
