import { errorMessage } from '../../errors.js';
import type { Memory } from '../../memory/memory.js';
import { within } from '../../paths.js';
import { runs } from '../../persistence/process.js';
import type { StateStore } from '../../persistence/store.js';
import {
  branchInOperation,
  operationIn,
  ownerRow,
} from './branch-operations.js';
import {
  branchExists,
  branchTarget,
  branchTip,
  hasBranchConfig,
  headGit,
} from './branch-refs.js';
import {
  advanceBase,
  branchHeld,
  changed,
  commitAt,
  commonDirectory,
  configValue,
  fastForward,
  fetchRemote,
  gitIn,
  isFetchRefConflict,
  lockCheckout,
  read,
  reconcilePull,
  refHead,
  symbolicTarget,
  topLevel,
  unlessExit1,
} from './checkout-git.js';
import type { CheckoutProgress, Git } from './checkout-git.js';
import { fetchBranch, trackingRef } from './branch-fetch.js';
import { refreshInstall } from './install-refresh.js';
import type { installNotices, InstallProgress } from './install-refresh.js';
import { InterruptedRebuild } from './shared-rebuild.js';
import {
  checkBaseHead,
  checkReplacementConfig,
  baseTracking,
  bindHead,
  branchRemote,
  checkoutMove,
  deletePullRequestBranch,
  deleting,
  headRetention,
  heldBranch,
  keepsBaseTracking,
  sameRemote,
  keepBranch,
  keepReplacement,
  failedCheck,
  watchAbsence,
  settleListing,
  fetchGoneHead,
  goneHead,
  recheckHead,
  remoteChanged,
  sharedHeadProblem,
  RetryHeadLookup,
  waitForHeadDeletion,
} from './head-retention.js';
import { trackingStamp } from './tracking-stamp.js';
import type { BaseTracking, HeadBinding, HeadCheck } from './head-retention.js';
import { failing, list, removeLeftovers } from './merged-leftovers.js';
import {
  publishRegisteredUpstream,
  rememberUpstream,
  suppressObservedUpstream,
} from './merged-upstream.js';
import { pruneMerged, reconcilePruning } from './merged-pruning.js';
import type { PlanRemoval } from './merged-plans.js';
import { arrived, atSwitch, resumable, resumeCheck } from './merged-switch.js';
import type { Conversation } from '../state.js';
import { fetchPinnedBase } from './pinned-fetch.js';
import { readRegisteredHead } from './registered-head.js';
import type { RegisteredHead } from './registered-head.js';
import { gitHubRepository, type PullRequest } from './pull-requests.js';

export interface MergeCleanup {
  cwd?: string;
  /** when this conversation first registered the checked-out pull request, in milliseconds. */
  openedAt?: number;
  /** the exact binding kept from the first attempt to set up tracking. */
  upstreamWritten?: RegisteredHead & {
    state: 'declined' | 'writing' | 'published';
  };
  /**
   * the base's upstream, such as `origin/main`, or the merged branch's remote copy of a base with no upstream, where
   * a linked worktree detaches, or a checkout whose base another worktree holds, rebases or bisects, or is symbolic.
   */
  detached?: string;
  switchHead?: string;
  moved?: boolean;
  /** where a cleanup the switch moved finished once its checkout had left the switch, for a retry of its install refresh. */
  away?: { branch: string; commit?: string };
  /** retain the remote used before policy lookup so a resumed cleanup cannot adopt a replacement. */
  remote?: { name: string; url: string };
  /** what the merged branch tracked before the switch, for any pull request. `remote` is GitHub's only. */
  tracked?: HeadBinding;
  upstreamChanged?: boolean;
  baseTracking?: BaseTracking;
  retained?: { upstream: string; tip: string };
  /** the merged branch's remote, read before its config goes. a base pushed by commit ID tracks nothing and pulls from it. */
  baseRemote?: string | BaseTracking;
  unset?: string;
  configAfterUnset?: string;
  plans?: PlanRemoval;
  pull?: CheckoutProgress;
  deleted?: string[];
  /** only an approved deletion can be credited with a missing branch on resume. */
  deletionLocked?: boolean;
  configured?: string[];
  failures?: string[];
  pruned?: string[];
  pruning?: { name: string; retained: boolean };
  result?: { text: string; cleaned: boolean };
  install?: InstallProgress;
  /** cleanup could not verify its progress, so resuming could repeat a step. */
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
      { signal, progress, closing: options.closing },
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

/** switches off the merged branch before pruning. a resumed cleanup pulls and prunes only at that switch. */
export async function cleanUpMerge(
  cwd: string,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  {
    signal,
    progress = {},
    closing,
  }: {
    signal?: AbortSignal;
    progress?: MergeCleanup;
    /** aborts when the conversation closes, which detaches the upstream write's worker from its caller. */
    closing?: AbortSignal;
  } = {},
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
  const deferred = () => (resumable(progress) ? ('retry' as const) : undefined);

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
    await suppressObservedUpstream(git, pullRequest, progress).catch(stopped);

    if (await branchTarget(git, pullRequest.branch).catch(stopped))
      return keepBranch(
        pullRequest,
        `${pullRequest.branch} is a symbolic ref`,
        progress,
      );

    let keepReason = progress.upstreamChanged
      ? 'its upstream changed'
      : undefined;

    if (!resumable(progress) && !progress.deleted && !progress.tracked) {
      const { branch, commit } = pullRequest;

      const binding = await readRegisteredHead(
        git,
        branch,
        commit,
        pullRequest,
        progress.openedAt === undefined ? 'fresh' : 'registered',
      ).catch(stopped);

      if (binding === false) keepReason = 'its branch or remote changed';
      else if (binding) rememberUpstream(progress, branch, binding);
    }

    if (keepReason && !progress.deleted) {
      if (await branchExists(git, pullRequest.branch).catch(stopped))
        return keepBranch(pullRequest, keepReason);

      progress.deleted = [];
    }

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

    const result = await run(
      git,
      lock,
      pullRequest,
      occupied,
      progress,
      closing,
    );

    return result ?? deferred();
  } catch (error) {
    if (error instanceof RetryHeadLookup) {
      if (progress.unconfirmed)
        return {
          cleaned: false,
          text: `#${pullRequest.number} merged, but Witch couldn't confirm whether ${pullRequest.branch} still exists after this error, so it stays and cleanup won't resume: ${errorMessage(error).trim()}.`,
        };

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
      ).catch(() => (progress.unconfirmed = true));
    }

    throw error;
  } finally {
    await lock.close();
  }
}

const stopping = ({ number, branch }: PullRequest, signal?: AbortSignal) =>
  failing(
    `#${number} merged, but its cleanup failed before deleting ${branch}`,
    signal,
  );

async function pullBase(
  git: Git,
  base: string,
  progress?: CheckoutProgress,
  remote?: MergeCleanup['baseRemote'],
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
  remote?: string,
): Promise<HeadCheck> {
  const { signal } = git;
  const { branch } = pullRequest;
  delete progress.retained;
  const head = headGit(git, branch);
  const original = await branchRemote(head, branch, remote).catch(stopped);

  if (progress.remote && !sameRemote(original, progress.remote))
    return { eligible: false, unread: '', problem: remoteChanged };

  const binding =
    progress.baseTracking ??
    (await baseTracking(git, pullRequest).catch(stopped));

  // a head cleanup published an upstream for never takes the base's path, even once the user points it at the base
  if (binding && progress.upstreamWritten)
    return { eligible: false, unread: '', problem: 'its upstream changed' };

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
      original && (await branchRemote(head, branch).catch(stopped));

    if (original && !sameRemote(current, original)) {
      problem = remoteChanged;

      return [];
    }

    return (
      await head(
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

  const tracked =
    progress.tracked ??
    (await bindHead(head, branch, original, ref).catch(stopped));

  if (tracked && ref && tracked.merge.split('\n', 1)[0] !== merges) {
    progress.upstreamChanged = true;
    progress.baseRemote = progress.upstreamWritten ?? tracked;
    problem = 'its upstream changed';
  } else progress.tracked = tracked;

  if (!problem && eligible && onRemote() && !tracking && original && ref) {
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
}

type CheckoutLock = NonNullable<Awaited<ReturnType<typeof lockCheckout>>>;

async function clean(
  git: Git,
  lock: CheckoutLock,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
  closing?: AbortSignal,
): Promise<
  { text: string; cleaned: boolean } | 'changed' | 'edited' | undefined
> {
  const { cwd, signal } = git;
  const { number, branch, base } = pullRequest;
  const head = headGit(git, branch);
  let retention: ReturnType<typeof headRetention> | undefined;
  const policy = () => (retention ??= headRetention(pullRequest, cwd, signal));
  const stopped = stopping(pullRequest, signal);
  const resumed = await resumeCheck(git, lock.gitDir, pullRequest, progress);

  if (resumed) return resumed;

  if (progress.result) return progress.result;

  const held = () => heldBranch(pullRequest, progress);

  if (
    progress.moved &&
    !progress.deleted &&
    (await branchHeld(head, branch).catch(stopped))
  )
    return held();

  const fetched = progress.moved
    ? await fetchGoneHead(git, pullRequest, progress).catch(stopped)
    : undefined;

  if (fetched === null) progress.deleted = [];

  if (progress.moved && (await blocked())) return;

  if (progress.moved) {
    const edited = await resumeCheck(git, lock.gitDir, pullRequest, progress);

    if (edited) return edited;
  }

  if (!progress.moved) {
    const result = await leaveBranch(
      git,
      lock,
      pullRequest,
      blocked,
      progress,
      policy,
      signal,
      closing,
    );

    if (result === 'blocked') return undefined;

    if (result) return result;
  }

  const moved = checkoutMove(base, progress);

  if (!progress.deleted?.length) {
    const { remote } = progress;

    let lookup: Awaited<ReturnType<typeof goneHead>> | RetryHeadLookup =
      typeof fetched === 'string' ? fetched : undefined;

    if (!progress.deleted && progress.baseTracking) {
      const { reason } = await checkBaseHead(
        git,
        pullRequest,
        progress,
        signal,
      ).catch(stopped);

      if (reason) return keepBranch(pullRequest, reason, progress);

      if (reason === null) progress.deleted = [];

      if (await blocked()) return;
    } else if (!progress.deleted && typeof fetched !== 'string') {
      lookup = await (
        progress.retained && remote
          ? recheckHead(git, pullRequest, remote)
          : goneHead(git, pullRequest, progress, fetched ?? undefined)
      ).catch(stopped);

      if (lookup === null) progress.deleted = [];

      if (await blocked()) return;
    }

    const resumed = await resumeCheck(
      git,
      lock.gitDir,
      pullRequest,
      progress,
    ).catch(stopped);

    if (resumed) return resumed;

    if (await branchHeld(head, branch).catch(stopped)) return held();

    if (lookup instanceof RetryHeadLookup) stopped(lookup);
    else if (lookup && typeof lookup === 'object')
      lookup = await failedCheck(git, pullRequest, lookup).catch(stopped);

    if (typeof lookup === 'string') {
      if (
        (progress.retained && remote) ||
        (await branchExists(git, branch).catch(stopped))
      )
        return keepBranch(pullRequest, lookup, progress);

      progress.deleted = [];
    } else if (lookup === null) progress.deleted = [];
  }

  if (!progress.deleted)
    try {
      if (await branchTarget(git, branch))
        return keepBranch(pullRequest, `${branch} is a symbolic ref`, progress);

      if (await branchExists(git, branch)) {
        const reason = await deletePullRequestBranch(
          git,
          pullRequest,
          progress,
          () => void (progress.deletionLocked = true),
        );

        if (reason) return keepBranch(pullRequest, reason, progress);

        progress.deleted = [branch];
      } else progress.deleted = [];
    } catch (error) {
      failing(
        `#${number} merged: ${moved}, but ${branch} wasn't deleted`,
        signal,
      )(error);
    }

  const deleted = progress.deleted!;

  const absent = () =>
    deleted.includes(branch) ? '' : `. ${branch} was already gone`;

  const did = `#${number} merged: ${moved}${absent() || ` and deleted branch ${branch}`}`;

  const replacement = await keepReplacement(git, pullRequest, progress).catch(
    failing(`${did}, but could not read its config`, signal),
  );

  if (replacement) return replacement;

  const leftovers = await removeLeftovers(git, pullRequest, progress, did);

  if ('text' in leftovers) return leftovers;

  const { plans, kept } = leftovers;

  const removed = () =>
    plans && (absent() ? `; removed ${plans}` : `, and ${plans}`);

  const removals = `${removed()}${kept && ` (${kept})`}`;
  const pull = (progress.pull ??= { head: progress.switchHead });
  let here = false;

  try {
    const status = await read(git);
    // a checkout taken elsewhere since the switch keeps its commit, and pruning against pull.head there could delete a
    // branch its base no longer has
    here = atSwitch(progress, base, status);

    progress.away = here
      ? undefined
      : { branch: status.branch, commit: status.commit };

    if (here && !pull.done)
      await pullBase(git, base, pull, progress.baseRemote);
  } catch (error) {
    failing(
      `#${number} merged: ${moved}${absent() || ` and deleted branch ${branch}`}${removals}, but ${base} didn't fast-forward`,
      signal,
    )(error);
  }

  const pulled =
    !progress.detached && (pull.done || pull.published)
      ? `${moved} and pulled`
      : moved;

  await reconcilePruning(git, progress, 'resume');

  if (here)
    await pruneMerged(
      git,
      pullRequest,
      progress,
      policy,
      `#${number} merged: ${pulled}${absent() || `, deleted branch ${branch}`}${removals}, but could not list other merged branches`,
      signal,
    );

  const configured = progress.configured ?? [];
  const failures = progress.failures ?? [];

  const branches = deleted.length
    ? `, deleted ${deleted.length > 1 ? 'branches' : 'branch'} ${list(deleted)}`
    : '';

  const left = [
    kept,
    ...failures,
    configured.length &&
      `config ${configured.length > 1 ? 'sections' : 'section'} ${list(configured)} stayed`,
  ]
    .filter(Boolean)
    .join(' and ');

  return (progress.result = {
    text: `#${number} merged: ${pulled}${branches}${absent()}${removed()}${left && `, but ${left}`}.`,
    cleaned: true,
  });
}

async function leaveBranch(
  git: Git,
  lock: CheckoutLock,
  pullRequest: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
  policy: () => ReturnType<typeof headRetention>,
  signal?: AbortSignal,
  closing?: AbortSignal,
): Promise<ReturnType<typeof staying> | 'changed' | 'edited' | 'blocked'> {
  const { gitDir, top } = lock;
  const { branch, commit, base } = pullRequest;
  const stopped = stopping(pullRequest, signal);
  const commonDir = await commonDirectory(git).catch(stopped);

  const published = await publishRegisteredUpstream(
    git,
    lock,
    pullRequest,
    blocked,
    progress,
    stopped,
    commonDir,
    closing,
  );

  if (published) return published;

  const remoteName = await configValue(
    headGit(git, branch),
    `branch.${branch}.remote`,
  ).catch(stopped);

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

  let remote = await headRemote(git, pullRequest, progress, policy, stopped);

  const handOff = () => {
    progress.deleted = [];

    return 'blocked' as const;
  };

  const problem = 'baseTracking' in remote ? remote.reason : remote.problem;

  if (
    problem === null ||
    (progress.upstreamChanged &&
      !(await branchExists(git, branch).catch(stopped)))
  )
    return handOff();

  if (problem) return keepBranch(pullRequest, problem);

  // a peer can preempt these fetches unless the upstream write already took the writer lock
  const [local, tracking] = await Promise.all([
    refHead(git, base),
    git(
      'for-each-ref',
      '--format=%(refname)%09%(upstream)%09%(upstream:short)%09%(upstream:remotename)',
      `refs/heads/${base}`,
    ),
  ]).catch(stopped);

  // the pattern also lists branches under `<base>/`
  const [, upstream, upstreamName, upstreamRemote] =
    tracking
      .split('\n')
      .map((row) => row.split('\t'))
      .find(([ref]) => ref === `refs/heads/${base}`) ?? [];

  if (
    local &&
    upstream &&
    upstreamRemote &&
    upstreamRemote !== '.' &&
    upstreamRemote !== remoteName
  )
    await fetchRemote(git, upstreamRemote).catch(stopped);

  // a remote-tracking ref can hold another branch under a custom refspec. a failure waits for the keep-branch check,
  // since a kept branch whose stacked base was deleted still says why it stays
  const fetchBase = () =>
    progress.upstreamWritten
      ? fetchPinnedBase(git, progress.upstreamWritten, base)
      : fetchBranch(
          git,
          progress.remote ?? progress.tracked ?? remoteName,
          base,
        );

  const fetched =
    (progress.detached ? !upstream : !local) &&
    (await fetchBase().then(
      (tip) => ({ tip }),
      (error: unknown) => {
        if (error === signal?.reason) throw error;

        return { error };
      },
    ));

  const baseTip = () =>
    fetched && 'tip' in fetched
      ? fetched.tip
      : stopped(fetched && fetched.error);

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
  let track: string | undefined;

  const peeled = (ref: string) =>
    unlessExit1(
      git(
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${ref}^{commit}`,
      ),
      '',
    );

  if (progress.detached) {
    const target = upstream
      ? await commitAt(git, `${base}@{upstream}^{commit}`).catch(stopped)
      : baseTip();

    // a tag or a remote-tracking ref of the remote branch's short name can hold another commit
    const named = `${remoteName}/${base}`;
    const resolved = await peeled(named).catch(stopped);

    progress.detached = upstream
      ? upstreamName!
      : resolved === target
        ? named
        : `${base} on ${remoteName}`;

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

    // a base deleted since the fetch decision gets its fetch, ahead of the checkout checks, on the next attempt
    if (!current && local) {
      progress.deferred = `${base} was deleted during cleanup`;

      return 'blocked';
    }

    // a stacked pull request's base can exist only on the merged branch's remote, and the switch creates it from there.
    // git sets up tracking only from the ref the remote's refspec maps the base to, when that ref holds the fetched tip
    if (!current) {
      created = baseTip();
      const ref = await trackingRef(git, remoteName, base).catch(stopped);

      if (ref && (await peeled(ref).catch(stopped)) === created) track = ref;
    }

    progress.baseRemote =
      progress.upstreamWritten ?? (remoteName === '.' ? undefined : remoteName);

    progress.switchHead = current ?? created;
  }

  // a plain switch overwrites an ignored file the base tracks, and that file was never committed
  const failed = await git(
    'switch',
    '--no-overwrite-ignore',
    ...(progress.detached
      ? ['--detach']
      : created
        ? ['--create', base, ...(track ? ['--track=direct'] : [])]
        : []),
    '--end-of-options',
    track ?? (progress.detached || created ? progress.switchHead! : base),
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
  const head = headGit(git, branch);

  if (
    progress.upstreamWritten &&
    progress.upstreamWritten.state !== 'published'
  )
    return keepBranch(pullRequest, 'its upstream write was never confirmed');

  if (progress.upstreamWritten) progress.baseRemote = progress.upstreamWritten;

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

  const held = heldBranch(pullRequest);
  const common = await commonDirectory(git).catch(stopped);
  const present = await branchExists(git, branch).catch(stopped);

  if (!present) {
    progress.deleted ??= [];

    if (await blocked()) return;
  } else {
    if (progress.deleted)
      return keepBranch(pullRequest, `${branch} was recreated`);

    // the checkout is still the branch's while it rebases or bisects it, so its cleanup waits for it to come back
    if (await operationIn(gitDir, branch, common).catch(stopped))
      return 'changed';

    const name = await configValue(head, `branch.${branch}.remote`).catch(
      stopped,
    );

    progress.baseRemote =
      progress.upstreamWritten ?? (name === '.' ? undefined : name);

    let remote = await headRemote(
      git,
      pullRequest,
      progress,
      () => headRetention(pullRequest, cwd, signal),
      stopped,
      name && name !== '.' ? name : undefined,
    );

    if (
      'baseTracking' in remote
        ? remote.reason === null
        : !(await branchExists(git, branch).catch(stopped))
    )
      progress.deleted = [];

    if (await blocked()) return undefined;

    if (!progress.deleted && 'baseTracking' in remote && !remote.reason) {
      remote = await checkBaseHead(git, pullRequest, progress, signal).catch(
        stopped,
      );

      if (remote.reason === null) progress.deleted = [];

      if (await blocked()) return undefined;
    }

    const tip = await branchTip(git, branch).catch(stopped);

    if (await branchTarget(git, branch).catch(stopped))
      return keepBranch(pullRequest, `${branch} is a symbolic ref`);

    if (tip) {
      const stays = progress.deleted
        ? keepBranch(pullRequest, `${branch} was recreated`)
        : staying(pullRequest, tip, remote);

      if (stays) return stays;

      let lookup: Awaited<ReturnType<typeof goneHead>>;
      let line = '';

      // the listing can take seconds, so these run again after it
      const ownership = async () => {
        status = await look();

        if (changed(status)) return 'edited';

        if (status.branch === branch) return 'changed';

        // again: one this checkout started during the fetch is its own to finish, not a worktree's hold
        if (await operationIn(gitDir, branch, common).catch(stopped))
          return 'changed';

        if (await branchInOperation(common, branch).catch(stopped)) return held;

        // tells this checkout, which went back onto the branch, from another worktree holding it
        line = await ownerRow(head, branch).catch(stopped);

        if (!line) progress.deleted = [];

        const holder = line.slice(line.indexOf('\t') + 1);

        if (holder === top) return 'changed';

        if (holder) return held;

        // a worktree's rebase or bisect detaches it, which empties its path above
        if (line && (await branchInOperation(common, branch).catch(stopped)))
          return held;

        return undefined;
      };

      const owned = await ownership();

      if (owned) return owned;

      const listed = async () => {
        if (!line) return 'next';

        if (!('baseTracking' in remote) && remote.tracking === '[gone]') {
          lookup = await goneHead(git, pullRequest, progress).catch(stopped);

          if (lookup === null) progress.deleted = [];

          if (await blocked()) return undefined;

          const again = await ownership();

          if (again) return again;
        }

        if (progress.deleted) return 'next';

        lookup = await settleListing(
          git,
          pullRequest,
          lookup,
          progress.tracked,
        ).catch(stopped);

        // recorded now: a replacement made before the closing probe would hide the absence from an interrupted attempt
        if (lookup === null) progress.deleted = [];

        return 'next';
      };

      const early = await watchAbsence(git, branch, progress)(listed());

      if (early !== 'next') return early;

      if (!progress.deleted && typeof lookup === 'string')
        return keepBranch(pullRequest, lookup);

      if (line && !progress.deleted) {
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
          await branchExists(gitIn(cwd, check), branch).then(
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

  const did = (pulled = false) =>
    gone
      ? `#${number} merged: ${place(pulled)}. ${branch} was already gone`
      : `#${number} merged: ${place()} and deleted branch ${branch}`;

  const fail = (error: unknown) =>
    failing(`${did()}, but could not read its config`, signal)(error);

  if (!present || gone) {
    if (await operationIn(gitDir, branch, common).catch(stopped))
      return 'changed';

    if (await branchHeld(head, branch).catch(stopped)) return held;

    const unchanged = progress.baseTracking
      ? await trackingStamp(git, top).catch(fail)
      : undefined;

    if (progress.baseTracking && !unchanged)
      throw new RetryHeadLookup('Git config changed during the checkout check');

    const kept = await keepReplacement(git, pullRequest, progress).catch(fail);

    if (kept) return kept;

    const probe = progress.upstreamChanged ? branch : undefined;
    const check = await checkReplacementConfig(git, probe, look, fail);
    status = check.status;

    if (changed(status)) return 'edited';

    if (status.branch === branch) return held;

    if (unchanged && !(await unchanged().catch(fail)))
      throw new RetryHeadLookup('Git config changed during the checkout check');

    const owned = async () => {
      const occupied = await branchHeld(head, branch).catch(stopped);

      if (gone && (await branchExists(git, branch).catch(stopped)))
        return keepBranch(pullRequest, `${branch} was recreated`);

      if (occupied) return held;
    };

    const taken = await owned();

    if (taken) return taken;

    // the stamp reads are slow, so the ref and worktree are read again after them
    if (unchanged) {
      if (!(await unchanged().catch(fail)))
        throw new RetryHeadLookup(
          'Git config changed during the checkout check',
        );

      const again = await owned();

      if (again) return again;
    }

    if (check.retry) throw check.retry;

    if (check.replacement)
      return {
        cleaned: false,
        text: `${did()}, but its head upstream changed, so its config and plans stayed.`,
      };

    if (progress.upstreamChanged) progress.unset = '';
  }

  const leftovers = await removeLeftovers(git, pullRequest, progress, did());

  if ('text' in leftovers) return leftovers;

  const { plans, kept } = leftovers;
  const removed = plans && (gone ? `; removed ${plans}` : `, and ${plans}`);
  const onBase = status.branch === base;

  if (onBase)
    try {
      progress.baseHead ??= await git('rev-parse', `refs/heads/${base}`);
      // new progress on each run: the base may have moved since an interrupted one, and --ff-only refuses anything else
      await pullBase(git, base, undefined, progress.baseRemote);
    } catch (error) {
      failing(
        `${did()}${removed}${kept && ` (${kept})`}, but ${base} didn't fast-forward`,
        signal,
      )(error);
    }

  // the base's own ref, so a run interrupted inside the fast-forward still counts it after the checkout went elsewhere
  const advanced =
    progress.baseHead !== undefined &&
    (await refHead(git, base).catch(
      failing(
        `${did(onBase)}${removed}${kept && ` (${kept})`}, but ${base} couldn't be read`,
        signal,
      ),
    )) !== progress.baseHead;

  return (progress.result = {
    text: gone
      ? `${did(onBase)}${removed}${kept && `, but ${kept}`}.`
      : `#${number} merged: ${place(onBase)}, deleted branch ${branch}${removed}${kept && `, but ${kept}`}.`,
    cleaned: !gone || advanced,
  });
}

/** checkpoint mutations while the lock and cleaning phase still exclude queued work that could recreate a name. */
async function reconcileCleanup(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
): Promise<void> {
  const status = await read(git);
  const head = await git('rev-parse', 'HEAD');

  if (arrived(progress, request.base, status, head)) progress.moved = true;

  if (!progress.moved) return;

  if (!progress.deleted && !(await branchExists(git, request.branch)))
    progress.deleted = progress.deletionLocked ? [request.branch] : [];

  delete progress.deletionLocked;

  if (
    progress.deleted &&
    progress.unset === undefined &&
    !(await hasBranchConfig(headGit(git, request.branch), request.branch))
  )
    progress.unset = '';

  if (progress.pull) reconcilePull(progress.pull, head);

  await reconcilePruning(git, progress, 'interrupt');
}
