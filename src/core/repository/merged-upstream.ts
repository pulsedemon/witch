import { errorMessage } from '../../errors.js';
import { branchLogArgs, branchLogDigest, headGit } from './branch-refs.js';
import { changed as edited, gitIn, read, unlessExit1 } from './checkout-git.js';
import type { Git, lockCheckout } from './checkout-git.js';
import { runCommand } from './command.js';
import {
  keepBranch,
  matchesRegisteredHead,
  mergesOf,
  publishedAt,
  pushesToRequest,
  registeredRemote,
  soleFetchRemote,
  unconfiguredRemote,
} from './head-retention.js';
import type { MergeCleanup } from './merged.js';
import type { PullRequest } from './pull-requests.js';
import { configEnv } from './repository.js';
import { publishTracking } from './tracking-write.js';

type CheckoutLock = NonNullable<Awaited<ReturnType<typeof lockCheckout>>>;

/** a copy, rename or forced creation can inherit reflog entries from the previous branch. */
async function registeredLog(git: Git, branch: string, openedAt: number) {
  const log = await git(...branchLogArgs(branch));
  const suffix = ` to refs/heads/${branch}`;

  const established = log.split('\n').find((row) => {
    const message = row.slice(row.indexOf('\0') + 1);

    return (
      message.startsWith('branch: Created from ') ||
      message.startsWith('branch: Reset to ') ||
      ((message.startsWith('Branch: copied ') ||
        message.startsWith('Branch: renamed ')) &&
        message.endsWith(suffix))
    );
  });

  const second = established?.split('\0', 1)[0]?.match(/@\{(\d+)\}$/)?.[1];

  if (second !== undefined && Number(second) < Math.floor(openedAt / 1000))
    return branchLogDigest(log);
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

/** use one branch and remote witness for the write and every later deletion check. */
export async function publishRegisteredUpstream(
  git: Git,
  lock: CheckoutLock,
  request: PullRequest,
  blocked: () => Promise<boolean>,
  progress: MergeCleanup,
  stopped: (error: unknown) => never,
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

  const write = (progress.upstreamWritten = pending ?? {
    ...(await registeredRemote(git, name).catch(stopped)),
    reflog,
    state: 'declined',
  });

  const env = configEnv();
  const live = gitIn(git.cwd, git.signal, undefined, env);
  let outcome: Awaited<ReturnType<typeof publishTracking>>;

  try {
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
        allowAbsentRef: true,
        reflog,
      },
      verify: async () =>
        (await publishable(live, request)) === name &&
        (await matchesRegisteredHead(live, branch, write)),
      starting: () => {
        write.state = 'writing';
      },
    });
  } catch (error) {
    if (/^Git config is locked$/.test(errorMessage(error))) {
      write.state = 'declined';
      git.signal?.throwIfAborted();
      progress.deferred = 'another process is updating Git config';

      return 'blocked';
    }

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

    progress.deferred = 'Git config changed during the upstream write';

    return 'blocked';
  }

  write.state = 'published';
  const tracking = `refs/remotes/${name}/${branch}`;
  progress.remote = write;

  progress.tracked = {
    name,
    url: write.url,
    merge: `refs/heads/${branch}`,
    upstream: tracking,
  };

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
