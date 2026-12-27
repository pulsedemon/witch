import { errorMessage } from '../../errors.js';
import { configDigest, deleteDirectBranch } from './branch-deletion.js';
import {
  fetchRemote,
  hasBranchConfig,
  isFetchRefConflict,
  refHead,
  symbolicTarget,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { failing, goneUpstreams, pruneChecks } from './head-retention.js';
import type { headRetention } from './head-retention.js';
import type { MergeCleanup } from './merged.js';
import type { PullRequest } from './pull-requests.js';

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

async function recordPruned(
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

const mergedBranches = async (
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

export async function pruneMerged(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
  policy: () => ReturnType<typeof headRetention>,
  unlisted: string,
  signal?: AbortSignal,
): Promise<void> {
  progress.configured ??= [];
  const failures = (progress.failures ??= []);
  const pruned = (progress.pruned ??= []);
  await reconcilePruning(git, progress, signal);
  const detached = !!progress.detached;
  const base = { branch: request.base, head: progress.pull!.head!, detached };

  const readBranches = () =>
    mergedBranches(git, base.branch, base.head, pruned);

  let refs = await readBranches().catch(failing(unlisted, signal));
  const { remote } = progress;

  const retained = (ref: (typeof refs)[number]) =>
    remote &&
    ref.track !== '[gone]' &&
    ref.upstream &&
    ref.remote === remote.name &&
    ref.merges === `refs/heads/${ref.name}`;

  const retainedFailure = 'retained merged branches stayed:';

  for (let index = failures.length - 1; index >= 0; index--)
    if (failures[index]!.startsWith(retainedFailure)) failures.splice(index, 1);

  let keptDefault: string | undefined;

  if (remote && refs.some(retained))
    try {
      const retention = await policy();

      const name =
        retention && !retention.deletes ? retention.defaultBranch : undefined;

      if (name && refs.some((ref) => retained(ref) && ref.name !== name)) {
        const checkRemote = async () => {
          if ((await git('remote', 'get-url', remote.name)) !== remote.url)
            throw new Error(`${remote.name}'s URL changed during cleanup`);
        };

        await checkRemote();

        await fetchRemote(git, remote.name).catch(
          failing(`couldn't refresh ${remote.name}`, signal),
        );

        await checkRemote();
        refs = await readBranches();
        keptDefault = name;
      }
    } catch (error) {
      if (error === signal?.reason || isFetchRefConflict(error)) throw error;

      failures.push(`${retainedFailure} ${errorMessage(error).trim()}`);
    }

  const upstreamGone = goneUpstreams(git, refs);

  for (const ref of refs) {
    const { name, track, head, upstream } = ref;

    if (!name || !head || !upstream) continue;

    const retaining = track !== '[gone]';

    if (retaining && (!keptDefault || name === keptDefault || !retained(ref)))
      continue;

    try {
      // taken before the probe, so the deletion sees a remote URL or fetch source changed during it
      const config = retaining ? undefined : await configDigest(git);

      const checks = retaining
        ? await pruneChecks(git, request, remote!, name, head, upstream)
        : (await upstreamGone(name)) && { upstream, config };

      if (!checks) continue;

      // another process can delete the ref after an abort
      const prepared = () =>
        void (progress.pruning = { name, head, retained: retaining });

      const options = { ...checks, base };
      const kept = await deleteDirectBranch(git, name, head, options, prepared);

      if (kept) throw new Error(kept);
    } catch (error) {
      if (error === signal?.reason) throw error;

      const current = await refHead(git, name).catch((lookup: unknown) => {
        if (lookup === signal?.reason) throw lookup;

        return head;
      });

      // a prepared deletion can commit and still fail, as when git times out afterwards
      if (current || !progress.pruning) {
        pruned.push(name);
        delete progress.pruning;

        // a ref gone before git locked it was deleted by another process, so it isn't reported
        if (current)
          failures.push(`branch ${name} stayed: ${errorMessage(error).trim()}`);

        continue;
      }
    }

    await recordPruned(git, progress, name, retaining, signal);
  }
}
