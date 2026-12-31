import { errorMessage } from '../../errors.js';
import type { Coordinator } from '../coordinator.js';
import { changed } from './checkout-git.js';
import {
  clearDeletedBases,
  retryDue,
  retryRefresh,
} from './install-refresh.js';
import { peerTurnIn } from './merged.js';
import { resumable } from './merged-switch.js';
import type { MergeCleanup } from './merged.js';
import type { Repository, RepositoryWatch } from './repository.js';
import { pullRequestIdentity, type PullRequest } from './pull-requests.js';

const changedState =
  "the checkout isn't in the state the cleanup needs, so it waits for a repository update";

const editedState = 'the checkout has uncommitted changes';

/** cleanup can fetch before it finds an edit, so the retries for one the status line misses back off from 5 s to 5 minutes. */
const editedRetry = (edits: number) =>
  Math.min(5000 * 2 ** (edits - 1), 300_000);

/** what the watch holds for one merged pull request at one head commit. */
interface Merge {
  settled?: boolean;
  /** its cleanup runs now, or waits for a repository change or its retry timer */
  waiting?: boolean;
  timer?: NodeJS.Timeout;
  /** a repository update clears `waiting` even while an attempt is running */
  running?: boolean;
  /** why this merge is held and for whom. `due` once it has been held 15 s */
  held?: {
    reason: string;
    owner: string;
    due?: boolean;
    timer: NodeJS.Timeout;
  };
  /** deferred attempts that gave a reason, reset when cleanup is interrupted or settles. a deferral without one doesn't reset it */
  deferrals?: number;
  /** consecutive attempts that found tracked changes */
  edits?: number;
  /** a reason a repository update overtook, said only if the very next attempt defers for it again */
  unconfirmed?: string;
  /** reasons already posted */
  told?: Set<string>;
  /** cleanup progress retained across retry or interruption */
  continuation?: {
    request: PullRequest;
    progress: MergeCleanup;
    owner?: string;
  };
}

/** why Witch's own work on a checkout has to wait for the conversation. the notice ends every reason with its own period. */
export function busy(
  coordinator: Pick<Coordinator, 'snapshot' | 'coordination' | 'peerPaused'>,
): string | undefined {
  const {
    phase,
    error,
    conversation,
    nativeRunning,
    sourceReserved,
    queue,
    automatic,
  } = coordinator.snapshot;

  if (error)
    return `an error is showing: ${error.trim().replace(/\s+/g, ' ').replace(/\.$/, '')}`;

  if (phase !== 'idle') return `the conversation's phase is ${phase}`;

  // a usage switch checks the checkout at idle and fails if another operation still holds the phase when it starts
  if (automatic)
    return 'Witch is running an automatic step in the conversation';

  if (coordinator.peerPaused) return 'a peer paused this conversation';

  if (
    coordinator.coordination &&
    conversation &&
    !coordinator.coordination.events.pauses(conversation.id)
  )
    return "Witch hasn't read this conversation's pauses yet";

  if (nativeRunning) return 'the native agent is still running';

  if (sourceReserved) return 'the source still owns a steered prompt';

  if (queue.length) return 'a prompt is queued';

  return undefined;
}

/**
 * each merged head keeps its own progress and retry schedule after the checkout leaves its branch.
 * cleanup waits for an idle, unpaused conversation with no automatic work and a checkout without staged changes, tracked
 * modifications or conflicts. recorded install retries use the same conversation checks but assess the install checkout
 * independently.
 */
export function watchMerges(
  repository: Pick<RepositoryWatch, 'snapshot' | 'subscribe' | 'unfollow'> &
    Partial<Pick<RepositoryWatch, 'upstreamObserved'>>,
  coordinator: Pick<
    Coordinator,
    | 'snapshot'
    | 'subscribe'
    | 'coordination'
    | 'peerPaused'
    | 'cleanUpMerge'
    | 'cleaning'
    | 'notice'
    | 'installNotice'
  >,
  install?: string,
  due: typeof retryDue = retryDue,
  clear: typeof clearDeletedBases = clearDeletedBases,
): () => void {
  const { coordination } = coordinator;
  const merges = new Map<string, Merge>();
  const observationWarnings = new Set<string>();
  let pending: NodeJS.Immediate | undefined;
  let stopped = false;

  const key = (request: PullRequest) =>
    `${pullRequestIdentity(request) ?? request.url}\n${request.commit}`;

  /** a notice can't be saved before a conversation opens or while its files open or close. */
  const unsaveable = () => {
    const { conversation, phase } = coordinator.snapshot;

    return !conversation || phase === 'starting' || phase === 'closing';
  };

  const gate = (status: Repository | undefined) =>
    busy(coordinator) ?? (status && changed(status) ? editedState : undefined);

  const tell = (merge: Merge, { number }: PullRequest, reason: string) => {
    if (stopped || unsaveable() || merge.told?.has(reason)) return;

    (merge.told ??= new Set()).add(reason);

    coordinator.notice(
      `#${number} merged, but its cleanup is waiting: ${reason}.`,
    );
  };

  const release = (merge: Merge) => {
    clearTimeout(merge.held?.timer);
    merge.held = undefined;
  };

  /** one continuous hold keeps its 15 s across changing reasons. check posts, against the state it reads then. */
  const hold = (merge: Merge, reason: string) => {
    const owner = coordinator.snapshot.conversation?.id;

    if (stopped || !owner) return;

    if (merge.held) {
      merge.held.reason = reason;

      return;
    }

    const held: NonNullable<Merge['held']> = {
      reason,
      owner,
      timer: setTimeout(() => {
        held.due = true;
        schedule();
      }, 15_000),
    };

    held.timer.unref();
    merge.held = held;
  };

  const check = () => {
    pending = undefined;
    const status = repository.snapshot;
    const owner = coordinator.snapshot.conversation?.id;
    const candidates = new Map<string, PullRequest>();

    const add = (pullRequest: PullRequest) => {
      if (!candidates.has(key(pullRequest)))
        candidates.set(key(pullRequest), pullRequest);
    };

    for (const merge of merges.values()) {
      if (merge.continuation && merge.continuation.owner !== owner)
        merge.continuation = undefined;

      if (merge.continuation) add(merge.continuation.request);
    }

    if (status?.pullRequest && status.branch === status.pullRequest.branch)
      add(status.pullRequest);

    for (const followed of status?.followed ?? [])
      // the watch follows a merged pull request again after its own cleanup's switch
      if (merges.get(key(followed))?.settled)
        repository.unfollow(followed.url, pullRequestIdentity(followed));
      else add(followed);

    const due = (candidate: PullRequest) =>
      candidate.state === 'MERGED' && !merges.get(key(candidate))?.settled;

    const reason = gate(status);

    for (const [id, merge] of merges) {
      if (!merge.held) continue;

      const candidate = candidates.get(id);

      if (!candidate || !due(candidate)) release(merge);
      else if (merge.held.owner !== owner) {
        // a wait that outlives a conversation switch restarts its 15 s for the one now open. a reason already said isn't repeated
        const kept = merge.held.reason;
        release(merge);
        hold(merge, kept);
      }
    }

    for (const candidate of candidates.values()) {
      if (!due(candidate)) continue;

      let merge = merges.get(key(candidate));

      if (merge?.waiting || merge?.running) continue;

      if (reason && !unsaveable()) {
        if (!merge) merges.set(key(candidate), (merge = {}));

        hold(merge, reason);
      } else if (merge) release(merge);
    }

    for (const [id, merge] of merges)
      if (merge.held?.due) tell(merge, candidates.get(id)!, merge.held.reason);

    if (reason) return;

    const pullRequest = [...candidates.values()].find((candidate) => {
      const merge = merges.get(key(candidate));

      return due(candidate) && !merge?.waiting;
    });

    if (!pullRequest) return;

    const merge = merges.get(key(pullRequest)) ?? {};
    merges.set(key(pullRequest), merge);
    clearTimeout(merge.timer);
    merge.timer = undefined;
    merge.waiting = true;
    merge.running = true;
    const identity = pullRequestIdentity(pullRequest);

    const openedAt =
      owner && identity && !repository.upstreamObserved?.(identity)
        ? coordination?.work.registeredAt(owner, identity)
        : undefined;

    const work = merge.continuation ?? {
      request: pullRequest,
      progress:
        openedAt !== undefined &&
        status?.branch === pullRequest.branch &&
        status.commit === pullRequest.commit
          ? { openedAt }
          : {},
      owner,
    };

    const ended = () => {
      merge.running = false;
      merge.deferrals = undefined;
      release(merge);
    };

    const settle = () => {
      ended();
      merge.continuation = undefined;
      merge.settled = true;
      repository.unfollow(pullRequest.url, pullRequestIdentity(pullRequest));
    };

    void coordinator.cleanUpMerge(pullRequest, install, work.progress).then(
      (acted) => {
        // a repository update during the run already ended this wait, so the next attempt can start at once
        const overtaken = !merge.waiting;
        const unconfirmed = merge.unconfirmed;
        merge.unconfirmed = undefined;
        merge.edits = acted === 'edited' ? (merge.edits ?? 0) + 1 : undefined;

        const deferred = (why: string | undefined) => {
          merge.running = false;

          if (!why) return;

          merge.deferrals = (merge.deferrals ?? 0) + 1;

          if (merge.deferrals < 3) return;

          if (overtaken && unconfirmed !== why) merge.unconfirmed = why;
          else tell(merge, pullRequest, why);
        };

        if (acted === 'interrupted') {
          ended();
          merge.continuation = work;
          merge.waiting = false;
        } else if (acted === 'retry') {
          merge.continuation = work;
          deferred(work.progress.deferred);
        } else if (acted === true) {
          settle();

          if (work.progress.install?.built) clearDeleted();
        } else if (acted === 'changed' || acted === 'edited') {
          if (resumable(work.progress)) merge.continuation = work;

          deferred(acted === 'edited' ? editedState : changedState);

          // a moved checkout shows on the status line, so it waits for the next update
          if (acted === 'changed' && !overtaken) hold(merge, changedState);
        } else deferred(work.progress.deferred);

        const delay =
          acted === 'edited'
            ? editedRetry(merge.edits!)
            : acted === false || acted === 'retry'
              ? 5000
              : undefined;

        if (delay && !overtaken && !stopped) {
          merge.timer = setTimeout(() => {
            merge.timer = undefined;
            merge.waiting = false;
            schedule();
          }, delay);

          merge.timer.unref();
        }

        // another pull request may be due, and a repository change during the run already ended this one's wait
        schedule();
      },
      // operate checks the phase in the same tick, so a rejection is a reported cleanup failure
      () => {
        settle();
        schedule();
      },
    );
  };

  // a turn settles its queue and error after publishing idle
  const schedule = () => {
    if (!stopped) pending ??= setImmediate(check);
  };

  const retry = () => {
    for (const merge of merges.values()) {
      // ends a wait for this update. a gate's hold keeps its timer, so updates during one long turn don't postpone it
      if (merge.waiting && !merge.running) release(merge);

      clearTimeout(merge.timer);
      merge.timer = undefined;
      merge.waiting = false;
    }

    schedule();
  };

  let refreshing = false;
  let clearing = false;
  const probing = new AbortController();

  /** each record waits on a GitHub lookup, so this starts only once the build's operation has ended. */
  const clearDeleted = () => {
    if (!install || clearing || stopped) return;

    clearing = true;

    void clear(install, undefined, probing.signal)
      .catch((error: unknown) => {
        if (!stopped && !unsaveable())
          coordinator.notice(
            `Witch couldn't clear pending rebuilds for deleted bases: ${errorMessage(error)}`,
          );
      })
      .finally(() => {
        clearing = false;
      });
  };

  /**
   * retries a recorded refresh of the checkout Witch runs from. only this timer starts one, so a retry's own publishes
   * can't schedule the next, and a tick that finds none due leaves the conversation alone.
   */
  const refresh = async () => {
    // the session checkout's own changes say nothing about the install checkout
    if (!install || refreshing || gate(undefined) || unsaveable()) return;

    refreshing = true;

    try {
      const base = await due(install, probing.signal).catch(() => undefined);
      const { conversation } = coordinator.snapshot;

      if (!base || !conversation || stopped || gate(undefined)) return;

      let built = false;

      const failure = await coordinator.cleaning(
        (signal, store, closing) =>
          retryRefresh(
            install,
            base,
            signal,
            (text) => {
              built = true;
              coordinator.installNotice(base, text, 'built');
            },
            {
              held: () => peerTurnIn(store, conversation.id, install, signal),
              closing,
            },
          ),
        'rebuilding',
      );

      if (failure && !stopped && !unsaveable())
        coordinator.installNotice(base, failure, 'failed');

      if (built) clearDeleted();
    } finally {
      refreshing = false;
    }
  };

  const refreshes = install
    ? setInterval(() => void refresh().catch(() => undefined), 30_000).unref()
    : undefined;

  const observed = () => {
    const status = repository.snapshot;
    const request = status?.pullRequest;
    const identity = request && pullRequestIdentity(request);

    if (
      request &&
      identity &&
      status.upstreamObservationFailure &&
      !unsaveable() &&
      !observationWarnings.has(identity)
    ) {
      observationWarnings.add(identity);

      coordinator.notice(
        `Witch couldn't record upstream tracking for #${request.number}: ${status.upstreamObservationFailure}`,
        { warning: true },
      );
    }

    retry();
  };

  const stops = [
    repository.subscribe(observed),
    coordinator.subscribe(schedule),
    ...(coordination ? [coordination.subscribe(schedule)] : []),
  ];

  observed();

  return () => {
    stopped = true;
    clearImmediate(pending);
    clearInterval(refreshes);
    probing.abort();

    for (const { timer, held } of merges.values()) {
      clearTimeout(timer);
      clearTimeout(held?.timer);
    }

    stops.forEach((stop) => stop());
  };
}
