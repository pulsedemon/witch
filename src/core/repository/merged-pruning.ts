import { errorMessage } from '../../errors.js';
import { hasBranchConfig, refHead, symbolicTarget } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import type { MergeCleanup } from './merged.js';

export async function reconcilePruning(
  git: Git,
  progress: MergeCleanup,
  signal?: AbortSignal,
): Promise<void> {
  if (!progress.pruning) return;

  const { name, head, retained } = progress.pruning;
  const symbolic = await symbolicTarget(git, name);
  const current = await refHead(git, name);

  // the loop records a fresh checkpoint once the branch passes its checks again
  if (!symbolic && current === head) return void delete progress.pruning;

  if (!symbolic && !current)
    return recordPruned(git, progress, name, retained, signal);

  progress.failures!.push(
    `branch ${name} stayed: ${symbolic ? 'it is a symbolic ref' : 'its last commit changed'}`,
  );

  progress.pruned!.push(name);
  delete progress.pruning;
}

export async function recordPruned(
  git: Git,
  progress: MergeCleanup,
  name: string,
  retained: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (!progress.deleted!.includes(name)) progress.deleted!.push(name);

  try {
    if (await hasBranchConfig(git, name))
      await git('config', '--remove-section', `branch.${name}`);
  } catch (error) {
    if (error === signal?.reason) throw error;

    if (retained)
      progress.failures!.push(
        `config section branch.${name} stayed: ${errorMessage(error).trim()}`,
      );
    else progress.configured!.push(`branch.${name}`);
  }

  progress.pruned!.push(name);
  delete progress.pruning;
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
