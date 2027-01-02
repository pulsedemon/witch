import { errorMessage } from '../../errors.js';
import { headGit } from './branch-refs.js';
import {
  changed as edited,
  commonDirectory,
  gitIn,
  read,
  unlessExit1,
} from './checkout-git.js';
import type { Git, lockCheckout } from './checkout-git.js';
import { runCommand } from './command.js';
import {
  keepBranch,
  mergesOf,
  publishedAt,
  pushesToRequest,
  soleFetchRemote,
  unconfiguredRemote,
} from './head-retention.js';
import type { MergeCleanup } from './merged.js';
import { resumable } from './merged-switch.js';
import type { PullRequest } from './pull-requests.js';
import {
  matchesRegisteredHead,
  readRegisteredHead,
  registeredLog,
  registeredRemote,
  registeredTracking,
  registrationProof,
} from './registered-head.js';
import type { RegisteredHead } from './registered-head.js';
import { configEnv } from './repository.js';
import { publishTracking, UnpublishedTrackingWrite } from './tracking-write.js';
import {
  intentPath,
  lockUpstreamObservation,
  unrecordedObservation,
  upstreamObservation,
  upstreamUnseen,
} from './upstream-observation.js';

type CheckoutLock = NonNullable<Awaited<ReturnType<typeof lockCheckout>>>;

function rememberUpstream(
  progress: MergeCleanup,
  branch: string,
  binding: RegisteredHead,
) {
  progress.upstreamWritten = { ...binding, state: 'published' };
  progress.remote = progress.upstreamWritten;
  progress.tracked = registeredTracking(branch, binding);

  return progress.tracked.upstream;
}

async function publishable(git: Git, request: PullRequest) {
  const { branch, commit } = request;
  const remote = await soleFetchRemote(git);

  if (
    remote &&
    (await unconfiguredRemote(git, branch, remote, request)) &&
    (await pushesToRequest(git, remote, request)) &&
    (await publishedAt(git, branch, remote, commit, true))
  )
    return remote;
}

async function observedUpstream(git: Git, request: PullRequest) {
  const marker = upstreamObservation(await commonDirectory(git), request);

  return !!marker && !upstreamUnseen(marker);
}

/** cleanup off the branch can't retry a write, so one that never published keeps it. */
export async function keepUnpublished(
  git: Git,
  request: PullRequest,
  { upstreamWritten: written }: MergeCleanup,
) {
  if (!written || written.state === 'published') return;

  const observed =
    written.state === 'declined' && (await observedUpstream(git, request));

  return keepBranch(
    request,
    observed
      ? `an upstream was observed on ${request.branch}`
      : 'its upstream write was never confirmed',
  );
}

export async function suppressObservedUpstream(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
): Promise<void> {
  if (progress.openedAt === undefined || progress.upstreamWritten) return;

  if (await observedUpstream(git, request)) delete progress.openedAt;
}

export async function registeredUpstreamProblem(
  git: Git,
  pullRequest: PullRequest,
  progress: MergeCleanup,
) {
  if (progress.upstreamChanged) return 'its upstream changed';

  if (!resumable(progress) && !progress.deleted && !progress.tracked) {
    const { branch, commit } = pullRequest;

    const binding = await readRegisteredHead(
      git,
      branch,
      commit,
      pullRequest,
      progress.openedAt === undefined ? 'fresh' : 'registered',
    );

    if (binding === false) return 'its branch or remote changed';

    if (binding) rememberUpstream(progress, branch, binding);
  }

  const written = progress.upstreamWritten;

  if (
    written?.state === 'published' &&
    !written.observations.every(upstreamUnseen)
  )
    return `an upstream was observed on ${pullRequest.branch}`;
}

/** use one branch and remote witness for the write and every later deletion check. */
export async function publishRegisteredUpstream(
  git: Git,
  lock: CheckoutLock,
  request: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
  stopped: (error: unknown) => never,
  commonDir: string,
  closing?: AbortSignal,
): Promise<'blocked' | 'edited' | ReturnType<typeof keepBranch> | undefined> {
  const { branch, commit } = request;
  const { openedAt, upstreamWritten: pending } = progress;

  if (
    openedAt === undefined ||
    request.fork ||
    (!pending && (progress.remote || progress.baseTracking || progress.tracked))
  )
    return;

  const keep = (reason: string) => keepBranch(request, reason, progress);
  const changed = () => keep('its branch or remote changed');

  if (pending) {
    if (pending.state === 'writing')
      return keep('its earlier upstream write has no result');

    if (!(await matchesRegisteredHead(git, branch, pending).catch(stopped)))
      return changed();

    if (pending.state === 'published') {
      const head = headGit(git, branch);

      const [remote, merge] = await Promise.all([
        unlessExit1(
          head('config', '--get-all', `branch.${branch}.remote`),
          '',
        ).catch(stopped),
        mergesOf(head, branch).catch(stopped),
      ]);

      return remote === pending.name && merge === `refs/heads/${branch}`
        ? undefined
        : keep('its upstream changed');
    }
  }

  const upstreamMarker = upstreamObservation(commonDir, request);

  const upstreamVeto = () => {
    if (pending) {
      pending.state = 'declined';

      return keep(`an upstream was observed on ${branch}`);
    }

    delete progress.upstreamWritten;
    delete progress.openedAt;
  };

  if (!upstreamMarker || !upstreamUnseen(upstreamMarker)) return upstreamVeto();

  const name = await publishable(git, request).catch(stopped);

  if (!name || (pending && name !== pending.name))
    return pending ? keep('its upstream changed') : undefined;

  const reflog =
    pending?.reflog ??
    (await registeredLog(git, branch, openedAt).catch(stopped));

  if (!reflog) return;

  if (await blocked()) return 'blocked';

  // the watch's status is seconds old, and the write changes branch config before cleanup checks for edits
  if (edited(await read(git).catch(stopped))) return 'edited';

  const write = pending ?? {
    ...(await registeredRemote(git, name).catch(stopped)),
    reflog,
    observations: [upstreamMarker],
    state: 'declined' as const,
  };

  const env = configEnv();
  const live = gitIn(git.cwd, git.signal, undefined, env);
  let outcome: Awaited<ReturnType<typeof publishTracking>>;

  try {
    const registration = await registrationProof(
      git,
      request,
      openedAt,
      write,
      closing,
    );

    if (!registration) return changed();

    if (await blocked()) return 'blocked';

    const observationLock = (await unrecordedObservation(upstreamMarker).catch(
      () => true,
    ))
      ? undefined
      : await lockUpstreamObservation(upstreamMarker).catch(() => undefined);

    if (!observationLock) {
      progress.deferred = 'upstream observation is pending or unavailable';

      return 'blocked';
    }

    try {
      if (!upstreamUnseen(upstreamMarker)) return upstreamVeto();

      progress.upstreamWritten = write;

      outcome = await publishTracking({
        git: live,
        env,
        run: runCommand,
        lock,
        signal: git.signal,
        release: closing,
        write: {
          branch,
          remote: name,
          base: '',
          commit,
          registration,
        },
        verify: async () =>
          (await publishable(live, request)) === name &&
          (await matchesRegisteredHead(live, branch, write)),
        observation: {
          lock: observationLock,
          intent: intentPath(upstreamMarker),
        },
        starting: () => {
          write.state = 'writing';
        },
      });
    } finally {
      await observationLock.close();
    }
  } catch (error) {
    if (/^Git config is locked$/.test(errorMessage(error))) {
      write.state = 'declined';
      git.signal?.throwIfAborted();
      progress.deferred = 'another process is updating Git config';

      return 'blocked';
    }

    if (error instanceof UnpublishedTrackingWrite) write.state = 'declined';

    if (write.state === 'writing') progress.unconfirmed = true;

    git.signal?.throwIfAborted();

    return stopped(error);
  }

  if (outcome !== 'published') {
    write.state = 'declined';

    if (outcome === 'edited') return 'edited';

    if (outcome === 'busy') {
      progress.deferred = 'another process holds the branch ref';

      return 'blocked';
    }

    progress.deferred =
      'the branch, remote-tracking ref, Git config or merge proof history changed, or an upstream observation arrived, during the upstream write';

    return 'blocked';
  }

  const tracking = rememberUpstream(progress, branch, write);

  const confirmation = AbortSignal.any(
    [git.signal, closing, AbortSignal.timeout(30_000)].filter(
      (signal) => signal !== undefined,
    ),
  );

  const upstream = await headGit(
    gitIn(git.cwd, confirmation, undefined, env),
    branch,
  )('for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`).catch(
    (error: unknown) => {
      git.signal?.throwIfAborted();

      return stopped(error);
    },
  );

  return upstream === tracking ? undefined : keep('its upstream changed');
}
