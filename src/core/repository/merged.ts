import { basename } from 'node:path';
import { errorMessage } from '../../errors.js';
import type { Memory } from '../../memory/memory.js';
import { within } from '../../paths.js';
import { runs } from '../../persistence/process.js';
import type { StateStore } from '../../persistence/store.js';
import { branchInOperation, operationIn } from './branch-operations.js';
import { deleteDirectBranch } from './branch-deletion.js';
import {
  advanceBase,
  branchHeld,
  branchPresent,
  changed,
  commitAt,
  configValue,
  fastForward,
  fetchRemote,
  gitIn,
  hasBranchConfig,
  isFetchRefConflict,
  lockCheckout,
  mergedBranches,
  read,
  reconcilePull,
  refHead,
  symbolicTarget,
  topLevel,
} from './checkout-git.js';
import type { CheckoutProgress, Git } from './checkout-git.js';
import { refreshInstall } from './install-refresh.js';
import type { installNotices, InstallProgress } from './install-refresh.js';
import { InterruptedRebuild } from './shared-rebuild.js';
import {
  checkBaseHead,
  baseTracking,
  branchRemote,
  deletePullRequestBranch,
  deleting,
  headRetention,
  keepsBaseTracking,
  sameRemote,
  keepBranch,
  keepReplacement,
  canPrune,
  goneUpstreams,
  recheckHead,
  remoteChanged,
  sharedHeadProblem,
  RetryHeadLookup,
  waitForHeadDeletion,
} from './head-retention.js';
import type { BaseTracking, HeadCheck } from './head-retention.js';
import { removePlans } from './merged-plans.js';
import type { PlanRemoval } from './merged-plans.js';
import type { Conversation } from '../state.js';
import { gitHubRepository } from './pull-requests.js';
import type { Repository } from './repository.js';
import type { PullRequest } from './pull-requests.js';

export interface MergeCleanup {
  cwd?: string;
  /**
   * the base's upstream, such as `origin/main`, or the merged branch's remote copy of a base with no upstream, where
   * a linked worktree detaches, or a checkout whose base another worktree holds, rebases or bisects, or is symbolic.
   */
  detached?: string;
  switchHead?: string;
  moved?: boolean;
  /** retain the remote used before policy lookup so a resumed cleanup cannot adopt a replacement. */
  remote?: { name: string; url: string };
  baseTracking?: BaseTracking;
  retained?: { upstream: string; tip: string };
  /** the merged branch's remote, read before its config goes. a base pushed by commit ID tracks nothing and pulls from it. */
  baseRemote?: string;
  unset?: string;
  plans?: PlanRemoval;
  pull?: CheckoutProgress;
  deleted?: string[];
  configured?: string[];
  failures?: string[];
  pruned?: string[];
  pruning?: { name: string; head: string; retained: boolean };
  result?: { text: string; cleaned: boolean };
  install?: InstallProgress;
  /** the post-abort reconcile failed, so the checkpoints above may trail the checkout and resuming could repeat a step. */
  unconfirmed?: boolean;
  /** where a cleanup off the merged branch found the checkout, for the steps an unconfirmed one names. */
  left?: 'base' | 'elsewhere';
  /** the base's commit before a cleanup off the merged branch first fast-forwarded it. */
  baseHead?: string;
  /** why the last attempt deferred, for the watch's notice. */
  deferred?: string;
}

export type CleanupResult =
  boolean | 'changed' | 'edited' | 'interrupted' | 'retry';

/** keep cancellation out of the error state so queued turns can run before cleanup resumes. */
export async function runMergeCleanup(
  pullRequest: PullRequest,
  progress: MergeCleanup,
  options: {
    store: StateStore;
    memory: Memory;
    conversation: Conversation;
    install?: string;
    signal: AbortSignal;
    closing?: AbortSignal;
    notice(text: string): void;

    rebuilding?(): void;
    installNotice: ReturnType<typeof installNotices>;
  },
): Promise<CleanupResult> {
  const { store, memory, install, signal, notice } = options;
  const { id, cwd } = options.conversation;
  delete progress.deferred;

  try {
    const reported = progress.result;

    const outcome = await cleanUpMerge(
      cwd,
      pullRequest,
      async () => {
        const peer = await peerTurnIn(store, id, cwd, signal);

        if (peer) progress.deferred = peer;

        return !!peer;
      },
      { signal, progress },
    );

    if (typeof outcome !== 'object') return outcome ?? false;

    // first, so a failed rebuild doesn't lose the completed cleanup's notice
    if (!reported) notice(outcome.text);

    if (
      outcome.cleaned &&
      install &&
      (await memory.scopePaths(cwd)).project ===
        (await memory.scopePaths(install)).project
    ) {
      options.rebuilding?.();
      const refresh: InstallProgress = (progress.install ??= {});

      const text = await refreshInstall(install, pullRequest.base, undefined, {
        pullRequest: pullRequest.url,
        signal,
        closing: options.closing,
        progress: refresh,
        held: () => peerTurnIn(store, id, install, signal),
        notice,
      });

      options.installNotice(
        pullRequest.base,
        text,
        refresh.built ? 'built' : refresh.retrying ? 'failed' : 'skipped',
      );
    }

    signal.throwIfAborted();

    // a completed build interrupted during reporting still owes its revision notice
    return !progress.install?.built || !!progress.install.result;
  } catch (error) {
    if (error !== signal.reason) {
      if (isFetchRefConflict(error)) {
        progress.deferred = 'a shared remote ref changed during fetch';

        return 'retry';
      }

      const message = errorMessage(error).trim();

      // the cleanup's and the rebuild's own sentences already say what failed
      notice(
        /^(#\d+ merged|Witch's checkout at|Another Witch)/.test(message)
          ? message
          : `#${pullRequest.number} merged, but its cleanup failed: ${message}`,
      );

      // the joiner's recorded refresh needs an idle conversation to retry
      if (error instanceof InterruptedRebuild) return true;

      throw error;
    }

    notice('Merge cleanup interrupted.');

    if (!progress.unconfirmed && !progress.install?.unconfirmed)
      return 'interrupted';

    const left = unconfirmedSteps(pullRequest, progress, install);

    notice(
      `Witch couldn't confirm how far merge cleanup got, so it won't resume.${left.length ? ` Left to check: ${list(left)}.` : ''}`,
    );

    // settled, so the watch doesn't resume from checkpoints that may trail the checkout
    return true;
  }
}

/** the steps an interrupted cleanup's progress doesn't record as done, in the order cleanup runs them. */
function unconfirmedSteps(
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

/** why another conversation holds `cwd`'s checkout, or nothing: its turn runs there, or a record that could be one is unreadable. */
export async function peerTurnIn(
  store: StateStore,
  id: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { records, unreadable } = await store.records();
  const [broken] = unreadable;

  // named with its cause: one that broke after launch missed the launch's sweep
  if (broken)
    return `${broken.file} can't be read: ${broken.error.replace(/\s+/g, ' ')}`;

  const top = await topLevel(gitIn(cwd, signal));

  for (const record of records)
    if (
      record.id !== id &&
      within(record.cwd, top) &&
      record.activity &&
      record.process &&
      (await runs(record.process))
    )
      return 'another Witch conversation has a turn running in this checkout';

  return undefined;
}

const list = (items: string[]) =>
  items.length > 1
    ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
    : items[0]!;

/** whether the checkout sits where the cleanup moves it: on the base, or detached at the target when it detaches. */
const arrived = (
  progress: MergeCleanup,
  base: string,
  { branch }: Repository,
  head: string,
) =>
  progress.detached
    ? branch === 'HEAD' && head === progress.switchHead
    : branch === base;

/**
 * what a merged pull request leaves in the checkout at `cwd`: switches to the base and brings it up to date, or detaches
 * at the base's remote branch in a linked worktree, while the base is held, rebased or bisected in one, or while it is
 * symbolic. it deletes the branch and its gitignored plans with their gitignored ledgers unless GitHub reports the
 * branch as an open pr's head, and prunes unused merged branches with gone upstreams. when the repository retains its
 * own merged heads, it also prunes branches at their own upstream tip on the head's remote, excluding the base, the
 * default branch and open pr heads. a checkout that left the branch stays where it is and fast-forwards if on the base.
 * returns a sentence saying what it did, with `cleaned` false when the branch stays and otherwise whether it deleted the
 * merged branch or moved the checkout or the base, `'edited'` for tracked edits, `'changed'` for checkout changes,
 * `'retry'` for deferred checks, or nothing when cleanup has to wait.
 */
export async function cleanUpMerge(
  cwd: string,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  {
    signal,
    progress = {},
  }: { signal?: AbortSignal; progress?: MergeCleanup } = {},
): Promise<
  | { text: string; cleaned: boolean }
  | 'changed'
  | 'edited'
  | 'retry'
  | undefined
> {
  signal?.throwIfAborted();

  if (progress.cwd && progress.cwd !== cwd) return 'changed';

  progress.cwd = cwd;

  // a moved checkout keeps its progress, since a fresh start on the base would clean up off the branch
  const deferred = () =>
    progress.baseTracking || progress.moved ? ('retry' as const) : undefined;

  if (await blocked()) return deferred();

  const git = gitIn(cwd, signal);

  const lock = await lockCheckout(git).catch(
    failing(
      `#${pullRequest.number} merged, but its cleanup failed while locking ${pullRequest.branch}`,
      signal,
    ),
  );

  if (!lock) {
    progress.deferred = 'another Witch is updating this checkout';

    return deferred();
  }

  const occupied = async () => {
    if (await blocked()) return true;

    if (await lock.write()) return false;

    progress.deferred = 'another Witch is using this checkout';

    return true;
  };

  try {
    const stopped = stopping(pullRequest, signal);

    if (await symbolicTarget(git, pullRequest.branch).catch(stopped))
      return keepBranch(
        pullRequest,
        `${pullRequest.branch} is a symbolic ref`,
        progress,
      );

    if (
      progress.baseTracking &&
      !progress.deleted &&
      !(await keepsBaseTracking(git, pullRequest, progress.baseTracking).catch(
        stopped,
      ))
    )
      return keepBranch(pullRequest, 'its base tracking changed', progress);

    const onBranch =
      !!progress.switchHead ||
      (!progress.deleted &&
        (await read(git).catch(stopped)).branch === pullRequest.branch);

    if (onBranch) delete progress.left;

    const run = onBranch ? clean : cleanLeft;
    const result = await run(git, lock, pullRequest, occupied, progress);

    return result ?? deferred();
  } catch (error) {
    if (error instanceof RetryHeadLookup) {
      progress.deferred = error.message;

      return 'retry';
    }

    if (error === signal?.reason && progress.switchHead) {
      const reconcile = AbortSignal.timeout(1000);

      // a failed reconcile must not replace the interruption
      await reconcileCleanup(
        gitIn(cwd, reconcile),
        pullRequest,
        progress,
        reconcile,
      ).catch(() => (progress.unconfirmed = true));
    }

    throw error;
  } finally {
    await lock.close();
  }
}

/** cancellation identity keeps interrupted cleanup resumable. */
const failing =
  (did: string, signal?: AbortSignal) =>
  (error: unknown): never => {
    if (error === signal?.reason || error instanceof RetryHeadLookup)
      throw error;

    throw new Error(`${did}: ${errorMessage(error).trim()}`, { cause: error });
  };

const stopping = ({ number, branch }: PullRequest, signal?: AbortSignal) =>
  failing(
    `#${number} merged, but its cleanup failed before deleting ${branch}`,
    signal,
  );

async function pullBase(
  git: Git,
  base: string,
  progress?: CheckoutProgress,
  remote?: string,
): Promise<void> {
  if (!(await fastForward(git, base, progress, undefined, remote)))
    throw new Error(`the checkout left ${base} or changed during the fetch`);
}

/**
 * the merged branch's remote copy once GitHub had its chance to delete it. an unqualified fetch reads the checked-out
 * branch's remote, so a checkout off the merged branch names `remote`.
 */
async function headRemote(
  git: Git,
  pullRequest: PullRequest,
  progress: MergeCleanup,
  policy: () => ReturnType<typeof headRetention>,
  stopped: (error: unknown) => never,
  signal?: AbortSignal,
  remote?: string,
): Promise<HeadCheck> {
  const { branch } = pullRequest;
  delete progress.retained;
  const original = await branchRemote(git, branch, remote).catch(stopped);

  if (progress.remote && !sameRemote(original, progress.remote))
    return { eligible: false, unread: '', problem: remoteChanged };

  const binding =
    progress.baseTracking ??
    (await baseTracking(git, pullRequest).catch(stopped));

  if (binding) {
    progress.baseTracking = binding;
    progress.remote ??= binding;
    await fetchRemote(git, '--prune', '--', binding.name).catch(stopped);

    return checkBaseHead(git, pullRequest, progress, signal, true).catch(
      stopped,
    );
  }

  if (gitHubRepository(pullRequest.url)) progress.remote ??= original;

  let problem: string | undefined;

  const track = async () => {
    await fetchRemote(git, '--prune', ...(remote ? [remote] : [])).catch(
      stopped,
    );

    const current =
      original && (await branchRemote(git, branch).catch(stopped));

    if (original && !sameRemote(current, original)) {
      problem = remoteChanged;

      return [];
    }

    return (
      await git(
        'for-each-ref',
        '--format=%(upstream:short)%09%(upstream:track)%09%(upstream:remoteref)%09%(upstream)',
        `refs/heads/${branch}`,
      ).catch(stopped)
    ).split('\t');
  };

  let [upstream, tracking, merges, ref] = await track();

  const onRemote = () =>
    !!upstream && merges === `refs/heads/${branch}` && tracking !== '[gone]';

  // a failed lookup falls back to waiting for GitHub's deletion, and is named only if the branch stays
  let unread = '';

  const retention = onRemote()
    ? await policy().catch((error: unknown) => {
        if (error === signal?.reason) throw error;

        unread = errorMessage(error).trim();

        return undefined;
      })
    : undefined;

  const eligible =
    retention !== undefined && retention.defaultBranch !== branch;

  // GitHub can delete the branch, or someone push to it, while the lookup runs
  if (onRemote()) [upstream, tracking, merges, ref] = await track();

  while (
    (!eligible || retention?.deletes) &&
    onRemote() &&
    deleting(pullRequest)
  ) {
    await waitForHeadDeletion(signal);
    [upstream, tracking, merges, ref] = await track();
  }

  if (eligible && onRemote() && !tracking && original && ref) {
    progress.retained = { upstream: ref, tip: pullRequest.commit };
    problem = await sharedHeadProblem(git, pullRequest, original);
  }

  return { upstream, tracking, merges, eligible, unread, problem };
}

/** why a merged branch whose last commit is `tip` has to stay, or nothing when it can go. */
function staying(
  request: PullRequest,
  tip: string,
  remote: HeadCheck,
): { text: string; cleaned: false } | undefined {
  const { number, branch, commit } = request;
  const stays = (why: string) => keepBranch(request, why);

  if (tip !== commit)
    return stays(`${branch}'s last commit isn't the one it merged`);

  if ('baseTracking' in remote)
    return remote.reason ? stays(remote.reason) : undefined;

  if (remote.problem) return stays(remote.problem);

  const { upstream, tracking, merges, eligible, unread } = remote;

  if (!upstream) return stays(`${branch} tracks no remote branch`);

  // `git switch -c feat/x origin/main` makes a branch that tracks main
  if (merges !== `refs/heads/${branch}`)
    return stays(
      `${branch} tracks ${upstream} rather than its own remote branch`,
    );

  // only an unchanged remote tip permits deleting a local head whose remote branch remains
  if (eligible && tracking && tracking !== '[gone]')
    return stays(`${branch}'s remote branch has changed since`);

  if (!eligible && tracking !== '[gone]')
    return {
      text: `#${number} merged, but ${branch} is still on its remote, so it stays${unread && ` (couldn't read whether the repository keeps merged branches: ${unread})`}.`,
      cleaned: false,
    };

  return undefined;
}

/**
 * removes the merged branch's config section and its plans. returns the plans it removed, named, and what stayed with
 * the reason. `did` opens the error for a config it couldn't read or plans it couldn't locate.
 */
async function removeLeftovers(
  git: Git,
  branch: string,
  progress: MergeCleanup,
  did: string,
  signal?: AbortSignal,
): Promise<{ plans: string; kept: string }> {
  // branch -D would drop it too, and a later branch of the same name would inherit its upstream
  const hasConfig =
    progress.unset === undefined &&
    (await hasBranchConfig(git, branch).catch(
      failing(`${did}, but could not read its config`, signal),
    ));

  const unset = (progress.unset ??= hasConfig
    ? await git('config', '--remove-section', `branch.${branch}`).then(
        () => '',
        (error: unknown) => {
          if (error === signal?.reason) throw error;

          return `config section branch.${branch} stayed: ${errorMessage(error).trim()}`;
        },
      )
    : '');

  const { removed, stayed, mentioned, reason, unlisted } = await removePlans(
    git,
    branch,
    (progress.plans ??= {
      removed: [],
      stayed: [],
      mentioned: [],
      ledgers: [],
    }),
    signal,
  ).catch(
    failing(
      `${did}${unset && ` (${unset})`}, but could not locate its plans`,
      signal,
    ),
  );

  const named = (paths: string[]) =>
    `${paths.length > 1 ? 'plans' : 'plan'} ${list(paths.map((path) => basename(path)))}`;

  return {
    plans: removed.length ? named(removed) : '',
    kept: [
      unset,
      reason && `${named(stayed)} stayed: ${reason}`,
      mentioned.length &&
        `${named(mentioned)} stayed: not recognized as for ${branch} alone`,
      unlisted && `plans stayed: ${unlisted}`,
    ]
      .filter(Boolean)
      .join(' and '),
  };
}

type CheckoutLock = NonNullable<Awaited<ReturnType<typeof lockCheckout>>>;

async function clean(
  git: Git,
  lock: CheckoutLock,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
): Promise<
  { text: string; cleaned: boolean } | 'changed' | 'edited' | undefined
> {
  const { cwd, signal } = git;
  const { number, branch, base } = pullRequest;
  let retention: ReturnType<typeof headRetention> | undefined;
  const policy = () => (retention ??= headRetention(pullRequest, cwd, signal));
  const resumed = await resumeCheck(git, pullRequest, progress);

  if (resumed) return resumed;

  if (progress.result) return progress.result;

  if (progress.moved && (await blocked())) return;

  if (!progress.moved) {
    const result = await leaveBranch(
      git,
      lock,
      pullRequest,
      blocked,
      progress,
      policy,
      signal,
    );

    if (result === 'blocked') return undefined;

    if (result) return result;
  }

  const moved = progress.detached
    ? `detached at ${progress.detached}`
    : `switched to ${base}`;

  const pulled = progress.detached ? moved : `${moved} and pulled`;

  if (!progress.deleted?.length) {
    const stopped = stopping(pullRequest, signal);
    const { remote } = progress;
    let lookup: string | RetryHeadLookup | null | undefined;

    if (!progress.deleted && progress.baseTracking) {
      const { reason } = await checkBaseHead(
        git,
        pullRequest,
        progress,
        signal,
      ).catch(stopped);

      // remember the absence across a deferral at the peer check
      if (reason === null) progress.deleted = [];
      else if (reason) return keepBranch(pullRequest, reason, progress);

      if (await blocked()) return;
    } else if (!progress.deleted && progress.retained && remote) {
      lookup = await recheckHead(git, pullRequest, remote).catch(stopped);

      if (lookup === null) progress.deleted = [];

      if (await blocked()) return;
    }

    const resumed = await resumeCheck(git, pullRequest, progress).catch(
      stopped,
    );

    if (resumed) return resumed;

    if (typeof lookup === 'string')
      return keepBranch(pullRequest, lookup, progress);

    if (await branchHeld(git, branch).catch(stopped))
      return keepBranch(
        pullRequest,
        `${branch} is checked out, rebased or bisected in a worktree`,
        progress,
      );

    // only the checkout's own state settles cleanup without GitHub's answer
    if (lookup) throw lookup;
  }

  // deleted only while still at the merged commit, since another terminal can commit to it after the tip check
  if (!progress.deleted)
    try {
      if (await symbolicTarget(git, branch))
        return keepBranch(pullRequest, `${branch} is a symbolic ref`, progress);

      if (await branchPresent(git, branch)) {
        const reason = await deletePullRequestBranch(
          git,
          pullRequest,
          progress,
        );

        if (reason) return keepBranch(pullRequest, reason, progress);
      }
    } catch (error) {
      failing(
        `#${number} merged: ${moved}, but ${branch} wasn't deleted`,
        signal,
      )(error);
    }

  if (!progress.deleted?.length) {
    const kept = await keepReplacement(git, pullRequest, progress);

    if (kept) return kept;

    progress.deleted = [branch];
  }

  const { plans, kept } = await removeLeftovers(
    git,
    branch,
    progress,
    `#${number} merged: ${moved} and deleted branch ${branch}`,
    signal,
  );

  const removed = plans && `, and ${plans}`;

  // after the branch and its plans go, so a base that can't fast-forward still deletes them
  try {
    // fetch again on the base, which can track a different remote
    progress.pull ??= { head: progress.switchHead };

    if (!progress.pull.done)
      await pullBase(git, base, progress.pull, progress.baseRemote);
  } catch (error) {
    failing(
      `#${number} merged: ${moved} and deleted branch ${branch}${removed}${kept && ` (${kept})`}, but ${base} didn't fast-forward`,
      signal,
    )(error);
  }

  await pruneMerged(
    git,
    pullRequest,
    progress,
    policy,
    `#${number} merged: ${pulled}, deleted branch ${branch}${removed}${kept && ` (${kept})`}, but could not list other merged branches`,
    signal,
  );

  const deleted = progress.deleted!;
  const configured = progress.configured!;
  const failures = progress.failures!;
  const branches = `${deleted.length > 1 ? 'branches' : 'branch'} ${list(deleted)}`;

  const left = [
    kept,
    ...failures,
    configured.length &&
      `config ${configured.length > 1 ? 'sections' : 'section'} ${list(configured)} stayed`,
  ]
    .filter(Boolean)
    .join(' and ');

  return (progress.result = {
    text: `#${number} merged: ${pulled}, deleted ${branches}${removed}${left && `, but ${left}`}.`,
    cleaned: true,
  });
}

async function resumeCheck(
  git: Git,
  pullRequest: PullRequest,
  progress: MergeCleanup,
): Promise<'changed' | 'edited' | undefined> {
  const { branch, commit, base } = pullRequest;

  if (progress.switchHead) {
    const status = await read(git);

    // an unborn branch has no HEAD to read, and is never the recorded switch
    if (!status.commit) return 'changed';

    const head = await git('rev-parse', 'HEAD');
    const here = arrived(progress, base, status, head);

    if (here) {
      const installed =
        progress.install?.root === progress.plans?.root
          ? progress.install?.checkout
          : undefined;

      const expected = installed?.done
        ? installed.head
        : progress.pull?.done
          ? progress.pull.head
          : progress.switchHead;

      if (
        head !== expected &&
        (progress.pull?.done || head !== progress.pull?.target)
      )
        return 'changed';
    } else if (progress.moved || status.branch !== branch || head !== commit)
      return 'changed';

    // only a checkout still at the recorded switch can resume once its edit is gone
    if (changed(status)) return 'edited';

    if (here) progress.moved = true;

    if (here && progress.pull) reconcilePull(progress.pull, head);

    if (progress.deleted?.length && (await branchPresent(git, branch)))
      return 'changed';
  }
}

function commonDirectory(git: Git) {
  return git('rev-parse', '--path-format=absolute', '--git-common-dir');
}

async function leaveBranch(
  git: Git,
  { gitDir, top }: CheckoutLock,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
  policy: () => ReturnType<typeof headRetention>,
  signal?: AbortSignal,
): Promise<
  | { text: string; cleaned: false }
  | 'changed'
  | 'edited'
  | 'blocked'
  | undefined
> {
  const { branch, commit, base } = pullRequest;
  const stopped = stopping(pullRequest, signal);
  const commonDir = await commonDirectory(git).catch(stopped);

  const remoteName = await configValue(git, `branch.${branch}.remote`).catch(
    stopped,
  );

  // a linked worktree never takes the base, which would leave the main checkout unable to switch back to it. the main
  // checkout detaches only while the base is held, rebased or bisected in a worktree, or symbolic, and keeps that
  // decision, so a retry after it lets go still detaches
  if (progress.detached === undefined) {
    const holder = await git(
      'for-each-ref',
      '--format=%(worktreepath)',
      `refs/heads/${base}`,
    ).catch(stopped);

    const symbolic = await symbolicTarget(git, base).catch(stopped);

    // a stacked pull request's base can exist only on the merged branch's remote
    if (
      gitDir !== commonDir ||
      (holder && holder !== top) ||
      symbolic ||
      (await branchInOperation(commonDir, base).catch(stopped))
    ) {
      const upstream = await git(
        'for-each-ref',
        '--format=%(upstream:short)',
        `refs/heads/${base}`,
      ).catch(stopped);

      progress.detached = upstream || `${remoteName}/${base}`;
    }
  }

  let remote = await headRemote(
    git,
    pullRequest,
    progress,
    policy,
    stopped,
    signal,
  );

  // a lookup that saw the checked-out branch gone hands cleanup to a run off it, which keeps one recreated since
  const handOff = () => {
    progress.deleted = [];

    return 'blocked' as const;
  };

  const problem = 'baseTracking' in remote ? remote.reason : remote.problem;

  if (problem === null) return handOff();

  if (problem) return keepBranch(pullRequest, problem);

  // fetch before excluding peers so a turn can still preempt a slow fetch
  const [local, tracking] = await Promise.all([
    refHead(git, base),
    git(
      'for-each-ref',
      '--format=%(upstream)%09%(upstream:short)%09%(upstream:remotename)',
      `refs/heads/${base}`,
    ),
  ]).catch(stopped);

  const [upstream, upstreamName, upstreamRemote] = tracking.split('\t');

  if (
    local &&
    upstream &&
    upstreamRemote &&
    upstreamRemote !== '.' &&
    upstreamRemote !== remoteName
  )
    await fetchRemote(git, upstreamRemote).catch(stopped);

  if (await blocked()) return 'blocked';

  if (local && upstream && !progress.detached)
    await advanceBase(git, base, commonDir).catch(stopped);

  if ('baseTracking' in remote)
    remote = await checkBaseHead(git, pullRequest, progress, signal).catch(
      stopped,
    );

  if ('baseTracking' in remote && remote.reason === null) return handOff();

  // after the fetch, which can be slow: the watch's status is seconds old, and a newer commit would go with the branch
  const status = await read(git).catch(stopped);

  if (changed(status)) return 'edited';

  if (status.branch !== branch) return 'changed';

  const stays = staying(
    pullRequest,
    await git('rev-parse', 'HEAD').catch(stopped),
    remote,
  );

  if (stays) return stays;

  let created: string | undefined;

  if (progress.detached) {
    progress.detached =
      local && upstream ? upstreamName! : `${remoteName}/${base}`;

    const targetRef =
      local && upstream
        ? `${base}@{upstream}`
        : `refs/remotes/${progress.detached}`;

    const target = await commitAt(git, `${targetRef}^{commit}`).catch(stopped);
    progress.switchHead = target;
    // already at the fetched upstream, so there's nothing to fast-forward
    progress.pull = { head: target, target, done: true };
  } else {
    if (await symbolicTarget(git, base).catch(stopped)) {
      progress.deferred = `${base} became a symbolic ref`;

      return 'blocked';
    }

    const current = await refHead(git, base).catch(stopped);

    if (current && (await branchInOperation(commonDir, base).catch(stopped))) {
      progress.deferred = `another worktree owns ${base}`;

      return 'blocked';
    }

    // a stacked pull request's base can exist only on the merged branch's remote, and the switch creates it from there
    if (!current) created = `refs/remotes/${remoteName}/${base}`;

    progress.baseRemote = remoteName === '.' ? undefined : remoteName;

    progress.switchHead =
      current ?? (await commitAt(git, `${created}^{commit}`).catch(stopped));
  }

  // a plain switch overwrites an ignored file the base tracks, and that file was never committed
  const failed = await git(
    'switch',
    '--no-overwrite-ignore',
    ...(progress.detached ? ['--detach'] : created ? ['--track'] : []),
    '--end-of-options',
    progress.detached ? progress.switchHead : (created ?? base),
  ).then(
    () => undefined,
    (error: unknown) => {
      if (error === signal?.reason) throw error;

      return error;
    },
  );

  // a post-checkout hook runs after the switch has moved the checkout, can fail it, and can move it again
  const after = await read(git).catch(stopped);
  const head = await git('rev-parse', 'HEAD').catch(stopped);

  if (!arrived(progress, base, after, head)) {
    if (failed && after.branch === branch && head === commit) stopped(failed);

    return 'changed';
  }

  progress.moved = true;
}

/** retries start from the top, so progress.deleted must distinguish a recreated branch from the original. */
async function cleanLeft(
  git: Git,
  { gitDir, top }: CheckoutLock,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
): ReturnType<typeof clean> {
  const { cwd, signal } = git;
  const { number, branch, base } = pullRequest;

  // a run that resumes after its deletion can't say the branch is still there
  const stopped = progress.deleted?.includes(branch)
    ? failing(
        `#${number} merged and branch ${branch} was deleted, but the rest of its cleanup failed`,
        signal,
      )
    : stopping(pullRequest, signal);

  const look = async () => {
    const status = await read(git).catch(stopped);
    progress.left = status.branch === base ? 'base' : 'elsewhere';

    return status;
  };

  let status = await look();

  if (changed(status)) return 'edited';

  // a finished cleanup is here again for its install refresh. one interrupted in this very checkout waits for it to be
  // back on the base, where a refresh elsewhere resumes at once
  if (progress.result)
    return progress.install?.root !== undefined &&
      progress.install.root === progress.plans?.root &&
      status.branch !== base
      ? 'changed'
      : progress.result;

  const place = (pulled = false) =>
    status.branch === base
      ? `stayed on ${base}${pulled ? ' and pulled' : ''}`
      : status.branch === 'HEAD'
        ? 'left the detached checkout where it was'
        : `left ${status.branch} checked out`;

  const held = {
    text: `#${number} merged, but ${branch} is checked out, rebased or bisected in a worktree, so it stays.`,
    cleaned: false,
  };

  const present = await branchPresent(git, branch).catch(stopped);

  if (!present) {
    progress.deleted ??= [];

    if (await blocked()) return;
  } else {
    if (progress.deleted)
      return keepBranch(pullRequest, `${branch} was recreated`);

    // the checkout is still the branch's while it rebases or bisects it, so its cleanup waits for it to come back
    if (await operationIn(gitDir, branch).catch(stopped)) return 'changed';

    const name = await configValue(git, `branch.${branch}.remote`).catch(
      stopped,
    );

    progress.baseRemote = name === '.' ? undefined : name;

    let remote = await headRemote(
      git,
      pullRequest,
      progress,
      () => headRetention(pullRequest, cwd, signal),
      stopped,
      signal,
      name && name !== '.' ? name : undefined,
    );

    // an absence a lookup saw is recorded before each peer check, so a branch recreated since stays
    if (
      'baseTracking' in remote
        ? remote.reason === null
        : !(await branchPresent(git, branch).catch(stopped))
    )
      progress.deleted = [];

    // a turn that started during the fetch changes nothing the status shows
    if (await blocked()) return undefined;

    if (!progress.deleted && 'baseTracking' in remote && !remote.reason) {
      remote = await checkBaseHead(git, pullRequest, progress, signal).catch(
        stopped,
      );

      if (remote.reason === null) progress.deleted = [];

      if (await blocked()) return undefined;
    }

    const common = await commonDirectory(git).catch(stopped);
    const tip = await refHead(git, branch).catch(stopped);

    if (await symbolicTarget(git, branch).catch(stopped))
      return keepBranch(pullRequest, `${branch} is a symbolic ref`);

    if (tip) {
      const stays = progress.deleted
        ? keepBranch(pullRequest, `${branch} was recreated`)
        : staying(pullRequest, tip, remote);

      if (stays) return stays;

      status = await look();

      if (changed(status)) return 'edited';

      if (status.branch === branch) return 'changed';

      // again: one this checkout started during the fetch is its own to finish, not a worktree's hold
      if (await operationIn(gitDir, branch).catch(stopped)) return 'changed';

      if (await branchInOperation(common, branch).catch(stopped)) return held;

      // tells this checkout, which went back onto the branch, from another worktree holding it
      const line = await git(
        'for-each-ref',
        '--format=%(refname)%09%(worktreepath)',
        `refs/heads/${branch}`,
      ).catch(stopped);

      const holder = line.includes('\t')
        ? line.slice(line.indexOf('\t') + 1)
        : '';

      if (holder === top) return 'changed';

      if (holder) return held;

      if (line) {
        // a worktree's rebase or bisect detaches it, which empties its path above
        if (await branchInOperation(common, branch).catch(stopped)) return held;

        try {
          const reason = await deletePullRequestBranch(
            git,
            pullRequest,
            progress,
          );

          if (reason) return keepBranch(pullRequest, reason);
        } catch (error) {
          if (error !== signal?.reason)
            throw new Error(
              `#${number} merged: ${place()}, but ${branch} wasn't deleted: ${errorMessage(error)}`,
              { cause: error },
            );

          const check = AbortSignal.timeout(1000);

          // a failed check must not replace the interruption
          await branchPresent(gitIn(cwd, check), branch).then(
            (present) => {
              if (!present) progress.deleted = [branch];
            },
            () => (progress.unconfirmed = true),
          );

          throw error;
        }

        progress.deleted = [branch];
      }
    }
  }

  const gone = !(progress.deleted ??= []).includes(branch);

  if (!present || gone) {
    if (await branchHeld(git, branch).catch(stopped)) return held;

    const kept = await keepReplacement(git, pullRequest, progress).catch(
      stopped,
    );

    if (kept) return kept;

    status = await look();

    if (changed(status)) return 'edited';

    if (status.branch === branch) return held;

    // tracking and status can both finish after the missing ref comes back
    if (gone && (await branchPresent(git, branch).catch(stopped)))
      return keepBranch(pullRequest, `${branch} was recreated`);
  }

  const did = (pulled = false) =>
    gone
      ? `${place(pulled)}. ${branch} was already gone`
      : `${place()} and deleted branch ${branch}`;

  const { plans, kept } = await removeLeftovers(
    git,
    branch,
    progress,
    `#${number} merged: ${did()}`,
    signal,
  );

  const removed = plans && (gone ? `; removed ${plans}` : `, and ${plans}`);
  const onBase = status.branch === base;

  if (onBase)
    try {
      progress.baseHead ??= await git('rev-parse', `refs/heads/${base}`);
      // new progress on each run: the base may have moved since an interrupted one, and --ff-only refuses anything else
      await pullBase(git, base, undefined, progress.baseRemote);
    } catch (error) {
      failing(
        `#${number} merged: ${did()}${removed}${kept && ` (${kept})`}, but ${base} didn't fast-forward`,
        signal,
      )(error);
    }

  // the base's own ref, so a run interrupted inside the fast-forward still counts it after the checkout went elsewhere
  const advanced =
    progress.baseHead !== undefined &&
    (await refHead(git, base).catch(
      failing(
        `#${number} merged: ${did(onBase)}${removed}${kept && ` (${kept})`}, but ${base} couldn't be read`,
        signal,
      ),
    )) !== progress.baseHead;

  return (progress.result = {
    text: gone
      ? `#${number} merged: ${did(onBase)}${removed}${kept && `, but ${kept}`}.`
      : `#${number} merged: ${place(onBase)}, deleted branch ${branch}${removed}${kept && `, but ${kept}`}.`,
    cleaned: !gone || advanced,
  });
}

/** checkpoint mutations while the lock and cleaning phase still exclude queued work that could recreate a name. */
async function reconcileCleanup(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
  signal: AbortSignal,
): Promise<void> {
  const status = await read(git);
  const head = await git('rev-parse', 'HEAD');

  if (arrived(progress, request.base, status, head)) progress.moved = true;

  if (!progress.moved) return;

  if (!progress.deleted && !(await branchPresent(git, request.branch)))
    progress.deleted = [request.branch];

  if (
    progress.deleted &&
    progress.unset === undefined &&
    !(await hasBranchConfig(git, request.branch))
  )
    progress.unset = '';

  if (progress.pull) reconcilePull(progress.pull, head);

  await reconcilePruning(git, progress, signal);
}

async function pruneMerged(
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

  const readBranches = () =>
    mergedBranches(git, request.base, progress.pull!.head!, pruned);

  let refs = await readBranches().catch(failing(unlisted, signal));

  const retained = (ref: (typeof refs)[number]) =>
    progress.remote &&
    ref.track !== '[gone]' &&
    ref.upstream &&
    ref.remote === progress.remote.name &&
    ref.merges === `refs/heads/${ref.name}`;

  const retainedFailure = 'retained merged branches stayed:';

  for (let index = failures.length - 1; index >= 0; index--)
    if (failures[index]!.startsWith(retainedFailure)) failures.splice(index, 1);

  let keptDefault: string | undefined;

  if (refs.some(retained))
    try {
      const retention = await policy();

      const name =
        retention && !retention.deletes ? retention.defaultBranch : undefined;

      if (name && refs.some((ref) => retained(ref) && ref.name !== name)) {
        const remote = progress.remote!;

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

  const upstreamGone = goneUpstreams(git);

  for (const ref of refs) {
    const { name, track, head, upstream } = ref;

    if (!name || !head || !upstream) continue;

    const retaining = track !== '[gone]';

    if (retaining && (!keptDefault || name === keptDefault || !retained(ref)))
      continue;

    try {
      const safe = retaining
        ? await canPrune(git, request, progress.remote!, name, head, upstream)
        : await upstreamGone(ref.remote, ref.merges);

      if (!safe) continue;

      // set once git locks the ref, which it holds until it commits or aborts, so an earlier deletion isn't ours
      const prepared = () =>
        void (progress.pruning = { name, head, retained: retaining });

      const checks = { upstream, ...(retaining && { tip: head }) };
      const kept = await deleteDirectBranch(git, name, head, checks, prepared);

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

async function reconcilePruning(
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
