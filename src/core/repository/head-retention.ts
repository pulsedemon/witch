import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import {
  configValue,
  deleteDirectBranch,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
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

export async function keepsBaseTracking(
  git: Git,
  request: PullRequest,
  binding: BaseTracking,
): Promise<boolean> {
  const current = await baseTracking(git, request);

  return current?.name === binding.name && current.url === binding.url;
}

export async function deletePullRequestBranch(
  git: Git,
  request: PullRequest,
  { baseTracking: binding, retained }: MergeCleanup,
): Promise<string | undefined> {
  let reason = retained
    ? 'its upstream changed'
    : `${request.branch} is a symbolic ref`;

  const deleted = await deleteDirectBranch(
    git,
    request.branch,
    request.commit,
    binding
      ? async () => {
          reason = 'its base tracking changed';

          return keepsBaseTracking(git, request, binding);
        }
      : retained,
  );

  return deleted ? undefined : reason;
}

async function baseHeadProblem(
  git: Git,
  request: PullRequest,
  cwd: string,
  binding: BaseTracking,
  signal?: AbortSignal,
  wait = false,
): Promise<string | undefined> {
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

    if (policy.head === null) return;

    if (policy.head !== commit)
      return `${branch}'s remote branch has changed since`;

    if (!wait || !policy.deletes || !deleting(request)) return;

    await waitForHeadDeletion(signal);
  }
}

/** an ancestor of the merged base can still have an open pr against another base. */
export async function canPrune(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
  name: string,
  head: string,
  upstream: string,
) {
  if ((await git('rev-parse', '--verify', upstream)) !== head) return false;

  return !(await hasOpenPullRequest(git, request, remote, name));
}

export type HeadCheck = HeadRemote | { baseTracking: true; reason?: string };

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
    if (await hasOpenPullRequest(git, request, remote, request.branch))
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

async function hasOpenPullRequest(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
  name: string,
) {
  if (!matchesGitHub(remote.url, request)) return false;

  const github = gitHubRepository(request.url)!;

  const { stdout } = await runCommand(
    'gh',
    [
      'api',
      '--hostname',
      github.host,
      '--method',
      'GET',
      `repos/${github.repository}/pulls`,
      '-f',
      'state=open',
      '-f',
      `head=${github.repository.split('/')[0]}:${name}`,
      '--paginate',
      '--slurp',
    ],
    { cwd: git.cwd, timeout: 30_000, signal: git.signal },
  );

  const pull = z.object({
    head: z.object({
      ref: z.string(),
      repo: z.object({ full_name: z.string() }),
    }),
  });

  const pages = z.array(z.array(pull)).min(1).parse(JSON.parse(stdout));

  return pages
    .flat()
    .some(
      ({ head }) =>
        head.ref === name &&
        head.repo.full_name.toLowerCase() === github.repository.toLowerCase(),
    );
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
