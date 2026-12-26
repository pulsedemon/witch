import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../../errors.js';
import {
  branchPresent,
  hasBranchConfig,
  configValue,
  gitIn,
  refHead,
  remoteGit,
  symbolicTarget,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { deleteDirectBranch } from './branch-deletion.js';
import type { MergeCleanup } from './merged.js';
import { runCommand } from './command.js';
import { gitHubRepository } from './pull-requests.js';
import type { PullRequest } from './pull-requests.js';

/** forks do not inherit the base repository's head-retention policy. */
export async function headRetention(
  { url, number }: Pick<PullRequest, 'url' | 'number'>,
  cwd: string,
  signal?: AbortSignal,
  headRef?: string,
): Promise<
  { defaultBranch: string; deletes: boolean; head?: string | null } | undefined
> {
  const github = gitHubRepository(url);

  if (!github) return undefined;

  const [owner, name] = github.repository.split('/');

  const { stdout } = await runCommand(
    'gh',
    [
      'api',
      'graphql',
      '--hostname',
      github.host,
      '-f',
      `query=query($owner: String!, $name: String!, $number: Int!${headRef ? ', $head: String!' : ''}) { repository(owner: $owner, name: $name) { deleteBranchOnMerge defaultBranchRef { name } pullRequest(number: $number) { isCrossRepository }${headRef ? ' head: ref(qualifiedName: $head) { target { oid } }' : ''} } }`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${number}`,
      ...(headRef ? ['-f', `head=${headRef}`] : []),
      '--jq',
      `.data.repository | .deleteBranchOnMerge, .defaultBranchRef.name, .pullRequest.isCrossRepository${headRef ? ', (if has("head") and .head == null then "absent" else .head.target.oid end)' : ''}`,
    ],
    { cwd, timeout: 30_000, ...(signal ? { signal } : {}) },
  ).catch((error: unknown) => {
    if (error === signal?.reason) throw error;

    // the command line carries the whole query, so the error names gh's timeout, stderr or exit code where it has one
    const { stderr, killed, code } = error as {
      stderr?: unknown;
      killed?: unknown;
      code?: unknown;
    };

    throw new Error(
      [killed && 'gh timed out', String(stderr ?? '').trim()]
        .filter(Boolean)
        .join(': ') ||
        (typeof code === 'number'
          ? `gh exited with code ${code}`
          : errorMessage(error)),
      { cause: error },
    );
  });

  const [deletes, base, fork, head] = stdout.trim().split('\n');

  if (deletes !== 'true' && deletes !== 'false')
    throw new Error(`deleteBranchOnMerge was ${deletes || 'empty'}`);

  if (!base || base === 'null')
    throw new Error('the default branch was missing');

  if (fork !== 'true' && fork !== 'false')
    throw new Error(`isCrossRepository was ${fork || 'empty'}`);

  if (fork === 'true') return undefined;

  if (headRef && head !== 'absent' && !/^[0-9a-f]{40}$/.test(head ?? ''))
    throw new Error('the head ref was unreadable');

  return {
    defaultBranch: base,
    deletes: deletes === 'true',
    ...(headRef && { head: head === 'absent' ? null : head! }),
  };
}

export interface BaseTracking {
  name: string;
  url: string;
}

export async function branchRemote(
  git: Git,
  branch: string,
  remote?: string,
): Promise<BaseTracking | undefined> {
  const name = remote ?? (await configValue(git, `branch.${branch}.remote`));

  if (name && name !== '.')
    return { name, url: await git('remote', 'get-url', '--', name) };
}

export const remoteChanged = 'its head remote changed during cleanup';

/** GitHub can report a merge before it deletes the remote head. */
export const deleting = ({ mergedAt }: PullRequest) =>
  !!mergedAt && Date.now() - Date.parse(mergedAt) < 15_000;

export const waitForHeadDeletion = (signal?: AbortSignal) =>
  delay(2000, undefined, { signal }).catch(() => signal?.throwIfAborted());

export function matchesGitHub(url: string, request: PullRequest): boolean {
  const github = gitHubRepository(request.url);
  const scp = /^(?:[^@/:\s]+@)?([^/:\s]+):([^/][^?#\s]*)$/.exec(url);
  const address = scp ? `ssh://${scp[1]}/${scp[2]}` : url;

  if (!github || !URL.canParse(address)) return false;

  const { protocol, host, hostname, port, pathname, search, hash } = new URL(
    address,
  );

  const remoteHost = protocol === 'ssh:' && port === '22' ? hostname : host;

  return (
    (protocol === 'https:' || protocol === 'ssh:') &&
    !search &&
    !hash &&
    remoteHost.toLowerCase() === github.host.toLowerCase() &&
    pathname.replace(/(?:\.git)?\/?$/, '').toLowerCase() ===
      `/${github.repository.toLowerCase()}`
  );
}

export async function baseTracking(
  git: Git,
  request: PullRequest,
): Promise<BaseTracking | undefined> {
  const { branch, base } = request;

  const merges = await unlessExit1(
    git('config', '--get-all', `branch.${branch}.merge`),
    '',
  );

  if (merges !== `refs/heads/${base}`) return;

  const remote = await branchRemote(git, branch);

  if (remote && matchesGitHub(remote.url, request)) return remote;
}

function checkoutMove(base: string, progress?: MergeCleanup): string {
  if (!progress?.moved) return '';

  return progress.detached
    ? `detached at ${progress.detached}`
    : `switched to ${base}`;
}

export function keepBranch(
  { number, base }: PullRequest,
  why: string,
  progress?: MergeCleanup,
): { text: string; cleaned: false } {
  const moved = checkoutMove(base, progress);

  return {
    text: `#${number} merged${moved ? `: ${moved}` : ''}, but ${why}, so it stays.`,
    cleaned: false,
  };
}

export async function keepReplacement(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
): Promise<{ text: string; cleaned: false } | undefined> {
  const { deleted, unset } = progress;

  if (deleted?.length !== 0) return;

  if (await branchPresent(git, request.branch))
    return keepBranch(request, `${request.branch} was recreated`, progress);

  const binding = progress.baseTracking ?? progress.remote;

  if (
    !binding ||
    unset !== undefined ||
    !(await hasBranchConfig(git, request.branch))
  )
    return;

  const current = progress.baseTracking
    ? await baseTracking(git, request)
    : await branchRemote(git, request.branch);

  if (sameRemote(current, binding)) return;

  const moved = checkoutMove(request.base, progress);
  const tracking = progress.baseTracking ? 'base tracking' : 'head remote';

  return {
    cleaned: false,
    text: `#${request.number} merged: ${moved ? `${moved}. ` : ''}${request.branch} was already gone, but its ${tracking} changed, so its config and plans stayed.`,
  };
}

export function sameRemote(
  current: BaseTracking | undefined,
  binding: BaseTracking,
): boolean {
  return current?.name === binding.name && current.url === binding.url;
}

export async function keepsBaseTracking(
  git: Git,
  request: PullRequest,
  binding: BaseTracking,
): Promise<boolean> {
  return sameRemote(await baseTracking(git, request), binding);
}

export async function deletePullRequestBranch(
  git: Git,
  request: PullRequest,
  { baseTracking: binding, retained, remote }: MergeCleanup,
): Promise<string | undefined> {
  const { branch, commit } = request;

  if (binding)
    return deleteDirectBranch(git, branch, commit, {
      approve: async () =>
        (await keepsBaseTracking(git, request, binding))
          ? undefined
          : 'its base tracking changed',
    });

  return deleteDirectBranch(
    git,
    branch,
    commit,
    retained && {
      ...retained,
      approve: async () => {
        const current = await branchRemote(git, branch).catch(
          (error: unknown) => {
            // `git remote get-url` exits 2 once the remote's settings are gone
            if (
              error !== git.signal?.reason &&
              (error as { code?: unknown } | null | undefined)?.code === 2
            )
              return undefined;

            throw error;
          },
        );

        return remote && sameRemote(current, remote)
          ? undefined
          : 'its head remote changed during cleanup';
      },
    },
  );
}

async function baseHeadProblem(
  git: Git,
  request: PullRequest,
  cwd: string,
  binding: BaseTracking,
  signal?: AbortSignal,
  wait = false,
): Promise<string | null | undefined> {
  const { branch, commit } = request;

  for (;;) {
    if (!(await keepsBaseTracking(git, request, binding)))
      return 'its base tracking changed';

    let policy: Awaited<ReturnType<typeof headRetention>>;

    try {
      policy = await headRetention(
        request,
        cwd,
        signal,
        `refs/heads/${branch}`,
      );
    } catch (error) {
      if (error === signal?.reason) throw error;

      return `its remote head couldn't be verified: ${errorMessage(error)}`;
    }

    if (!(await keepsBaseTracking(git, request, binding)))
      return 'its base tracking changed';

    if (!policy || policy.defaultBranch === branch)
      return 'its remote head is a fork or the default branch';

    if (policy.head === null)
      return (await branchPresent(git, branch)) ? undefined : null;

    if (policy.head !== commit)
      return `${branch}'s remote branch has changed since`;

    const lookup = await lookupHead(git, request, binding);

    if (lookup === null || typeof lookup === 'string') return lookup;

    if (lookup) throw lookup;

    if (!wait || !policy.deletes || !deleting(request)) return;

    await waitForHeadDeletion(signal);
  }
}

/**
 * checks a gone upstream just before its deletion, so a branch recreated meanwhile is seen. the checks share one time
 * budget under the checkout lock, and a remote that fails once is not asked again.
 */
export function goneUpstreams(git: Git, budget = 10_000) {
  let remaining = budget;
  const failed = new Set<string>();
  const late = 'its remote branch could not be checked in time';

  return async (remote?: string, ref?: string) => {
    if (!remote || !ref) return false;

    if (remaining <= 0) throw new Error(late);

    if (failed.has(remote))
      throw new Error(`an earlier check of ${remote} failed`);

    const deadline = AbortSignal.timeout(Math.ceil(remaining));
    const signals = git.signal ? [git.signal, deadline] : [deadline];
    const started = performance.now();

    try {
      const refs = await remoteGit(
        gitIn(git.cwd, AbortSignal.any(signals)),
        'ls-remote',
        '--refs',
        '--',
        remote,
        ref,
      );

      // ls-remote also matches suffixes at slash boundaries
      return !refs.split('\n').some((line) => line.endsWith(`\t${ref}`));
    } catch (error) {
      git.signal?.throwIfAborted();

      if (deadline.aborted) {
        remaining = 0;

        throw new Error(late, { cause: error });
      }

      failed.add(remote);

      throw error;
    } finally {
      remaining -= performance.now() - started;
    }
  };
}

/**
 * an ancestor of the merged base can still have an open pr against another base, and its remote branch can move after
 * the fetch that set `upstream`.
 */
export async function canPrune(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
  name: string,
  head: string,
  upstream: string,
) {
  if ((await git('rev-parse', '--verify', upstream)) !== head) return false;

  const onGitHub = await gitHubHead(git, request, remote, name);

  return (
    !onGitHub ||
    (!onGitHub.open && (onGitHub.tip === null || onGitHub.tip === head))
  );
}

/** a base-tracking `reason` is null when a lookup saw the local branch gone, which leaves nothing to keep. */
export type HeadCheck =
  HeadRemote | { baseTracking: true; reason?: string | null };

export async function checkBaseHead(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
  signal?: AbortSignal,
  wait = false,
): Promise<Extract<HeadCheck, { baseTracking: true }>> {
  return {
    baseTracking: true,
    reason: await baseHeadProblem(
      git,
      request,
      progress.cwd!,
      progress.baseTracking!,
      signal,
      wait,
    ),
  };
}

export class RetryHeadLookup extends Error {}

export async function sharedHeadProblem(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
) {
  try {
    const onGitHub = await gitHubHead(git, request, remote, request.branch);

    if (onGitHub?.tip && onGitHub.tip !== request.commit)
      return `${request.branch}'s remote branch has changed since`;

    if (onGitHub?.open)
      return request.branch + ' still heads an open pull request';
  } catch (error) {
    git.signal?.throwIfAborted();

    throw new RetryHeadLookup(
      'could not check for open pull requests: ' + errorMessage(error),
      { cause: error },
    );
  }

  return undefined;
}

/**
 * the shared lookup read against the local branch it answered for: null once that branch went, why it stays when a
 * newer commit or a symbolic ref keeps it whatever the lookup said, or else the lookup's own answer, failed or not.
 */
async function lookupHead(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
): Promise<string | RetryHeadLookup | null | undefined> {
  const { branch, commit } = request;

  const lookup = await sharedHeadProblem(git, request, remote).catch(
    (error: unknown) => {
      if (error instanceof RetryHeadLookup) return error;

      throw error;
    },
  );

  // one read, so a branch deleted between two reads can't pass for a newer commit
  const tip = await refHead(git, branch);

  // the branch can go while the lookup runs, whatever the lookup then reports. a symbolic ref to a missing target reads
  // the same
  if (!tip)
    return (await symbolicTarget(git, branch))
      ? `${branch} is a symbolic ref`
      : null;

  // a newer commit keeps the branch whatever the lookup would say
  if (lookup instanceof RetryHeadLookup && tip !== commit)
    return `${branch}'s last commit isn't the one it merged`;

  return lookup;
}

/**
 * why a retained head stays once the checkout has switched, since a push or a new pull request can reach it meanwhile,
 * or null when its local branch went during the lookup. a failed lookup comes back rather than throwing, so the
 * checkout's own state can settle cleanup first.
 */
export async function recheckHead(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
): Promise<string | RetryHeadLookup | null | undefined> {
  const lookup = await lookupHead(git, request, remote);

  if (lookup !== undefined) return lookup;

  const current = await branchRemote(git, request.branch);

  if (current && !sameRemote(current, remote)) return remoteChanged;
}

/** GitHub's tip of `name`, null once deleted, and whether an open pr heads it, or nothing for another repository. */
async function gitHubHead(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
  name: string,
): Promise<{ tip: string | null; open: boolean } | undefined> {
  if (!matchesGitHub(remote.url, request)) return undefined;

  const github = gitHubRepository(request.url)!;
  const [owner, repo] = github.repository.split('/');

  const { stdout } = await runCommand(
    'gh',
    [
      'api',
      'graphql',
      '--hostname',
      github.host,
      '-f',
      `query=query($owner: String!, $name: String!, $head: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $head) { target { oid } associatedPullRequests(first: 1, states: [OPEN]) { totalCount } } } }`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${repo}`,
      '-f',
      `head=refs/heads/${name}`,
      '--jq',
      '.data.repository | if has("ref") and .ref == null then "absent" else .ref.target.oid, .ref.associatedPullRequests.totalCount end',
    ],
    { cwd: git.cwd, timeout: 30_000, signal: git.signal },
  );

  const [tip, count] = stdout.trim().split('\n');

  if (tip === 'absent') return { tip: null, open: false };

  if (!/^[0-9a-f]{40}$/.test(tip ?? ''))
    throw new Error('the head ref was unreadable');

  if (!/^\d+$/.test(count ?? ''))
    throw new Error('the open pull request count was unreadable');

  return { tip: tip!, open: count !== '0' };
}

interface HeadRemote {
  upstream?: string;
  tracking?: string;
  merges?: string;
  /** a same-repository, non-default head can be cleaned up while its remote tip is unchanged */
  eligible: boolean;
  /** why the retention policy couldn't be read */
  unread: string;
  problem?: string;
}
