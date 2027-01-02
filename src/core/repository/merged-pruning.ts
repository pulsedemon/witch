import { errorMessage } from '../../errors.js';
import {
  configDigest,
  deleteDirectBranch,
  holdMissingBranch,
  siblingPresent,
} from './branch-deletion.js';
import { branchInOperation, worktreeNames } from './branch-operations.js';
import { hasBranchConfig } from './branch-refs.js';
import { fetchRemote, gitIn, isFetchRefConflict } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import {
  goneUpstreams,
  pruneChecks,
  RetryHeadLookup,
} from './head-retention.js';
import type { headRetention } from './head-retention.js';
import { failing } from './merged-leftovers.js';
import type { PullRequest } from './pull-requests.js';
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

/** runs to completion once started, since stopping it when the hold is lost would leave unknown whether the section went. */
async function removeSection(git: Git, held: Git, name: string) {
  held.signal?.throwIfAborted();

  // on cancellation, SIGKILL would leave config.lock behind
  const write = gitIn(git.cwd, git.signal, undefined, git.env, {
    killSignal: 'SIGTERM',
    killGraceMs: 250,
  });

  await write('config', '--remove-section', `branch.${name}`);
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
        async (common, held) => {
          if (await siblingPresent(held, name)) skipped = recreated(name);
          else if (
            (await branchInOperation(common, name)) ||
            (await worktreeNames(held, `refs/heads/${name}`)) ||
            (await branchInOperation(common, name))
          )
            skipped = `a worktree holds branch ${name}, so its config stayed`;
          else await removeSection(git, held, name);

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
        void (progress.pruning = { name, retained: retaining });

      const options = { ...checks, base };
      const kept = await deleteDirectBranch(git, name, head, options, prepared);

      if (kept) throw new Error(kept);
    } catch (error) {
      if (error === signal?.reason || error instanceof RetryHeadLookup)
        throw error;

      const current = await siblingPresent(git, name).catch(
        (lookup: unknown) => {
          if (lookup === signal?.reason) throw lookup;

          return true;
        },
      );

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

    await recordPruned(git, progress);
  }
}
