import { readFile, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../../errors.js';
import { unlessGone } from '../../persistence/json.js';
import {
  branchExists,
  branchTarget,
  branchTip,
  hasBranchConfig,
  headGit,
} from './branch-refs.js';
import {
  changed,
  configValue,
  fatalLine,
  fetchRemote,
  gitIn,
  remoteGit,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { deleteDirectBranch } from './branch-deletion.js';
import type { MergeCleanup } from './merged.js';
import { runCommand, streamCommand } from './command.js';
import { gitHubRepository } from './pull-requests.js';
import type { PullRequest } from './pull-requests.js';
import { gitEnv } from './repository.js';
import type { Repository } from './repository.js';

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

/** the remote, every `branch.<name>.merge` and the tracking ref a merged branch had before the switch. */
export interface HeadBinding extends BaseTracking {
  merge: string;
  upstream: string;
}

/** the branch's `branch.<name>.merge` values, one per line, or '' when it has none. */
const mergesOf = (git: Git, branch: string) =>
  unlessExit1(git('config', '--get-all', `branch.${branch}.merge`), '');

/** a head's `HeadBinding`, or nothing when no tracking ref was read, since a later read then has nothing to match. */
export async function bindHead(
  git: Git,
  branch: string,
  remote: BaseTracking | undefined,
  upstream = '',
): Promise<HeadBinding | undefined> {
  if (remote && upstream)
    return { ...remote, merge: await mergesOf(git, branch), upstream };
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

/** the branch's remote, or nothing once the remote's settings are gone, since `git remote get-url` exits 2 then. */
const remoteOf = (git: Git, branch: string) =>
  branchRemote(git, branch).catch((error: unknown) => {
    if (
      error !== git.signal?.reason &&
      (error as { code?: unknown } | null | undefined)?.code === 2
    )
      return undefined;

    throw error;
  });

export const remoteChanged = 'its head remote changed during cleanup';

/** GitHub can report a merge before it deletes the remote head. */
export const deleting = ({ mergedAt }: PullRequest) =>
  !!mergedAt && Date.now() - Date.parse(mergedAt) < 15_000;

export const waitForHeadDeletion = (signal?: AbortSignal) =>
  delay(2000, undefined, { signal }).catch(() => signal?.throwIfAborted());

export function matchesGitHub(url: string, request: PullRequest): boolean {
  const github = gitHubRepository(request.url);

  if (!github) return false;

  const matchesPath = (path: string) =>
    path.replace(/(?:\.git)?\/?$/, '').toLowerCase() ===
    `/${github.repository.toLowerCase()}`;

  const githubHost = github.host.toLowerCase();
  // GitHub serves `host:/o/r.git` as `host:o/r.git`; Git reads `host://` as a URL scheme.
  const scp = /^(?:[^@/:\s]+@)?([^/:\s]+):\/?([^/][^?#\s]*)$/.exec(url);

  // Git sends an scp-style path as written, so nothing here decodes it or resolves dot segments.
  if (scp)
    return (
      /^[\x21-\x7e]+$/.test(url) &&
      scp[1]!.toLowerCase() === githubHost &&
      matchesPath(`/${scp[2]}`)
    );

  if (!URL.canParse(url)) return false;

  const { protocol, host, hostname, port, pathname, search, hash } = new URL(
    url,
  );

  const remoteHost = protocol === 'ssh:' && port === '22' ? hostname : host;

  if (protocol === 'ssh:') {
    // Git decodes SSH URI paths without resolving dot segments or stripping query delimiters.
    const ssh = /^ssh:\/\/(?:git@)?([^/]+)(\/.*)$/.exec(url);

    if (!ssh) return false;

    const alias = /^ssh\.github\.com:0*443$/i.test(ssh[1]!);

    if ((alias ? 'github.com' : remoteHost.toLowerCase()) !== githubHost)
      return false;

    let path: string;

    try {
      path = decodeURIComponent(ssh[2]!);
    } catch {
      return false;
    }

    return /^[\x21-\x7e]+$/.test(path) && matchesPath(path);
  }

  return (
    protocol === 'https:' &&
    !search &&
    !hash &&
    remoteHost.toLowerCase() === githubHost &&
    matchesPath(pathname)
  );
}

export async function baseTracking(
  git: Git,
  request: PullRequest,
): Promise<BaseTracking | undefined> {
  const { branch, base } = request;
  const head = headGit(git, branch);

  if ((await mergesOf(head, branch)) !== `refs/heads/${base}`) return;

  const remote = await branchRemote(head, branch);

  if (remote && matchesGitHub(remote.url, request)) return remote;
}

export function checkoutMove(base: string, progress?: MergeCleanup): string {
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

export const heldBranch = (request: PullRequest, progress?: MergeCleanup) =>
  keepBranch(
    request,
    `${request.branch} is checked out, rebased or bisected in a worktree`,
    progress,
  );

/**
 * the config files Git reads outside the repository's own, and the repository's, with the spelling Git opens them
 * by: `git var` decides which global and system files apply but normalizes `..`, so the default global files are
 * built from `HOME` and `XDG_CONFIG_HOME` as set, and an override keeps its own spelling.
 */
async function configRoots(git: Git, top = git.cwd) {
  const files = new Set<string>();

  const absolute = (file: string) =>
    file.startsWith('/') ? file : `${top}/${file}`;

  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  const config = `${common}/config`;
  files.add(config);

  // Git reads the extension from the common config file alone
  const worktree = await unlessExit1(
    git(
      'config',
      '--file',
      config,
      '--no-includes',
      '--bool',
      'extensions.worktreeConfig',
    ),
    '',
  );

  if (worktree === 'true')
    files.add(
      `${await git('rev-parse', '--absolute-git-dir')}/config.worktree`,
    );

  const env = git.env ?? process.env;
  const { HOME: home, XDG_CONFIG_HOME: xdg } = env;

  if (await unlessExit1(git('var', 'GIT_CONFIG_GLOBAL'), '')) {
    if (env.GIT_CONFIG_GLOBAL) files.add(absolute(env.GIT_CONFIG_GLOBAL));
    else {
      if (xdg) files.add(absolute(`${xdg}/git/config`));
      else if (home !== undefined) files.add(`${home}/.config/git/config`);

      if (home !== undefined) files.add(`${home}/.gitconfig`);
    }
  }

  // a path with a newline is still one path, and Git normalizes the system override before opening it
  const system = await unlessExit1(git('var', 'GIT_CONFIG_SYSTEM'), '');

  if (system) files.add(absolute(system));

  return files;
}

/** a stamp of each file that changes when it is replaced, written or removed. */
async function stampFiles(files: Iterable<string>, signal?: AbortSignal) {
  const stamps = [];

  for (const file of files) {
    signal?.throwIfAborted();

    // a stat on an unavailable mount must not outlast the stop
    const entry = await abortable(
      unlessGone(stat(file, { bigint: true })),
      signal,
    );

    stamps.push(
      entry?.isFile() ? `${entry.ino}:${entry.ctimeNs}:${entry.size}` : '',
    );
  }

  return stamps.join(',');
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;

  return new Promise<T>((resolvePromise, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });

    promise
      .then(resolvePromise, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
}

/** include targets can gain their first setting during the checkout read. */
async function configFiles(git: Git) {
  const files = await configRoots(git);

  const includes = await unlessExit1(
    git(
      'config',
      '--null',
      '--show-origin',
      '--type=path',
      '--get-regexp',
      '^include(if\\..*)?\\.path$',
    ),
    '',
  );

  const entries = includes.split('\0');

  for (let i = 0; i + 1 < entries.length; i += 2) {
    const origin = entries[i]!.match(/^file:(.+)$/s)?.[1];
    const entry = entries[i + 1]!;
    const target = entry.slice(entry.indexOf('\n') + 1);

    if (origin && target) {
      const source = resolve(git.cwd, origin);
      files.add(source);
      files.add(resolve(dirname(source), target));
    }
  }

  return () => stampFiles(files);
}

/** the NUL-separated fields of a Git config listing, streamed since it can exceed the command buffer. */
async function* configFields(git: Git, args: string[]) {
  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    env: gitEnv(args, git.env ?? process.env),
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();
  // a character split across chunks must not decode to a replacement
  const decoder = new StringDecoder('utf8');
  let pending = '';

  try {
    for await (const chunk of read.output) {
      const fields = (pending + decoder.write(chunk as Buffer)).split('\0');
      pending = fields.pop()!;

      for (const field of fields) {
        // a name that is not UTF-8 cannot be stamped as Git opens it
        if (field.includes('\uFFFD'))
          throw new Error('Git config names a path that is not valid UTF-8');

        yield field;
      }
    }

    await read.finished;
  } finally {
    await read.close();
  }
}

/** Git's own expansion of `~/`, `~user/` and `%(prefix)/`, which a conditional include may not allow. */
async function expandedPath(git: Git, path: string) {
  const c = gitIn(git.cwd, git.signal, 'C', git.env);

  return c(
    'config',
    '--file',
    '/dev/null',
    '--type=path',
    '--default',
    path,
    '--get',
    'witch.path',
  );
}

/**
 * the files base tracking can come from: the repository's config roots and HEAD (or the reftable list holding it),
 * every origin Git reads, and every include target, active or not, which can gain its first setting later.
 * a conditional target that cannot be read stays optional, so it need not exist or expand.
 * relative origins keep Git's spelling from `top`, so `..` after a symlink resolves as Git resolves it.
 */
async function trackingFiles(git: Git, top: string) {
  const required = await configRoots(git, top);
  const gitDir = await git('rev-parse', '--absolute-git-dir');

  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  // the branch an onbranch include sees is HEAD's, through any symbolic refs
  if ((await git('rev-parse', '--show-ref-format')) === 'reftable')
    required.add(
      await git(
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'reftable/tables.list',
      ),
    );
  else {
    let file = `${gitDir}/HEAD`;

    for (let hops = 0; hops < 8; hops++) {
      required.add(file);
      const text = await unlessGone(readFile(file, 'utf8'));
      const target = text?.match(/^ref: (.+)\n?$/s)?.[1];

      if (!target) break;

      file = `${common}/${target}`;
    }
  }

  const absolute = (path: string) =>
    path.startsWith('/') ? path : `${top}/${path}`;

  const origins = configFields(git, [
    'config',
    '--show-origin',
    '--null',
    '--name-only',
    '--list',
  ]);

  let index = 0;

  for await (const field of origins)
    if (index++ % 2 === 0 && field.startsWith('file:'))
      required.add(absolute(field.slice('file:'.length)));

  const optional = new Set<string>();

  const listing = configFields(git, [
    'config',
    '--null',
    '--show-origin',
    '--list',
  ]);

  let origin = '';
  index = 0;

  const includes: { conditional: boolean; source: string; target: string }[] =
    [];

  // drained first, since a probe awaited mid-stream can leave Git blocked on a full pipe
  for await (const field of listing) {
    if (index++ % 2 === 0) {
      origin = field;

      continue;
    }

    const newline = field.indexOf('\n');

    // an include with no value has no target
    if (newline < 0) continue;

    const key = field.slice(0, newline);
    const target = field.slice(newline + 1);

    if (target && /^include(if\..*)?\.path$/s.test(key))
      includes.push({
        conditional: key.startsWith('includeif.'),
        source: origin.startsWith('file:') ? absolute(origin.slice(5)) : '',
        target,
      });
  }

  const expanded = new Map<string, string | undefined>();

  for (const { conditional, source, target: written } of includes) {
    let target = written;
    const prefix = /^(~[^/]*\/?|%\(prefix\)\/)/.exec(target)?.[0];

    if (prefix) {
      if (!expanded.has(prefix))
        expanded.set(
          prefix,
          await expandedPath(git, prefix).catch((error: unknown) => {
            if (
              conditional &&
              fatalLine(error)?.includes('failed to expand user dir')
            )
              return undefined;

            throw error;
          }),
        );

      const path = expanded.get(prefix);

      if (path === undefined) continue;

      target = path + target.slice(prefix.length);
    }

    // a relative target is only meaningful beside a file source
    if (!target.startsWith('/') && !source) continue;

    const file = target.startsWith('/')
      ? target
      : `${source.slice(0, source.lastIndexOf('/'))}/${target}`;

    (conditional ? optional : required).add(file);
  }

  for (const file of required) optional.delete(file);

  return { required, optional };
}

/** one stamp over the files, an unreadable optional one by its error code. */
async function stampTracking(
  { required, optional }: Awaited<ReturnType<typeof trackingFiles>>,
  signal?: AbortSignal,
) {
  const stamps = [await stampFiles(required, signal)];

  for (const file of optional)
    try {
      stamps.push(await stampFiles([file], signal));
    } catch (error) {
      signal?.throwIfAborted();
      stamps.push(`!${(error as { code?: unknown }).code}`);
    }

  return stamps.join('|');
}

const fileKey = ({
  required,
  optional,
}: Awaited<ReturnType<typeof trackingFiles>>) =>
  `${[...required].join('\0')}\n${[...optional].join('\0')}`;

/**
 * the stamp of the files base tracking can come from, taken only if a second look at them finds the same files, so a
 * file that became active during the first look can't escape it. the returned check reads the filesystem alone.
 */
export async function trackingStamp(git: Git, top: string) {
  const files = await trackingFiles(git, top);
  const stamp = await stampTracking(files, git.signal);

  if (
    fileKey(await trackingFiles(git, top)) !== fileKey(files) ||
    stamp !== (await stampTracking(files, git.signal))
  )
    return undefined;

  return async () => stamp === (await stampTracking(files, git.signal));
}

/** config and checkout edits can each arrive while Git reads the other. */
export async function checkReplacementConfig(
  git: Git,
  branch: string | undefined,
  look: () => Promise<Repository>,
  fail: (error: unknown) => never,
) {
  const stopped = (status: Repository) =>
    changed(status) || status.branch === branch;

  const status = await look();

  if (branch === undefined || stopped(status))
    return { status, replacement: false };

  const head = headGit(git, branch);
  const configured = () => hasBranchConfig(head, branch).catch(fail);
  const replacement = await configured();
  const after = await look();

  if (replacement || stopped(after)) return { status: after, replacement };

  const stamp = await configFiles(git).catch(fail);
  const before = await stamp().catch(fail);
  const appeared = await configured();
  const final = await look();

  const retry =
    !stopped(final) && (appeared || before !== (await stamp().catch(fail)))
      ? new RetryHeadLookup('Git config changed during the checkout check')
      : undefined;

  return { status: final, replacement, retry };
}

export async function keepReplacement(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
): Promise<{ text: string; cleaned: false } | undefined> {
  const { deleted, unset } = progress;

  if (!deleted) return;

  // a branch recreated during these reads can share the recorded binding or have no config yet
  const recreated = async () =>
    (await branchExists(git, request.branch))
      ? keepBranch(request, `${request.branch} was recreated`, progress)
      : undefined;

  const kept = await recreated();

  if (kept) return kept;

  const binding = progress.baseTracking ?? progress.remote ?? progress.tracked;
  const head = headGit(git, request.branch);

  if (
    !binding ||
    unset !== undefined ||
    !(await hasBranchConfig(head, request.branch))
  )
    return recreated();

  const current = progress.baseTracking
    ? await baseTracking(git, request)
    : await remoteOf(head, request.branch);

  const remoteSame = sameRemote(current, binding);
  const { tracked } = progress;

  // a replacement can keep the remote and name another upstream branch
  const upstreamSame =
    !tracked ||
    !!progress.baseTracking ||
    (await mergesOf(head, request.branch)) === tracked.merge;

  if (remoteSame && upstreamSame) return recreated();

  const moved = checkoutMove(request.base, progress);

  const removed = deleted.includes(request.branch)
    ? `deleted branch ${request.branch}`
    : `${request.branch} was already gone`;

  const tracking = progress.baseTracking
    ? 'base tracking'
    : remoteSame
      ? 'head upstream'
      : 'head remote';

  return {
    cleaned: false,
    text: `#${request.number} merged: ${moved ? `${moved}${deleted.includes(request.branch) ? ', ' : '. '}` : ''}${removed}, but its ${tracking} changed, so its config and plans stayed.`,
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

/**
 * why the branch no longer tracks what `tracked` recorded before the switch, or nothing while it does. with `gone`, its
 * upstream must also still be missing from the remote. one read of the ref gives both, so a branch that goes between two
 * reads can't pass for one that came back.
 */
async function trackingChanged(
  git: Git,
  branch: string,
  tracked: HeadBinding,
  gone = false,
): Promise<string | undefined> {
  if (!sameRemote(await remoteOf(git, branch), tracked)) return remoteChanged;

  const merge = await mergesOf(git, branch);

  const [upstream, track] = (
    await git(
      'for-each-ref',
      '--format=%(upstream)%09%(upstream:track)',
      `refs/heads/${branch}`,
    )
  ).split('\t');

  if (merge !== tracked.merge || upstream !== tracked.upstream)
    return 'its upstream changed';

  if (gone && track !== '[gone]') return `${branch} is back on its remote`;
}

export async function deletePullRequestBranch(
  git: Git,
  request: PullRequest,
  { baseTracking: binding, retained, tracked }: MergeCleanup,
  prepared?: () => void,
): Promise<string | undefined> {
  const { branch, commit } = request;
  const tip = await branchTip(git, branch);

  // a commit made since the last check keeps the branch, as it does a fresh cleanup's
  if (tip && tip !== commit)
    return `${branch}'s last commit isn't the one it merged`;

  if (binding)
    return deleteDirectBranch(
      git,
      branch,
      commit,
      {
        approve: async () =>
          (await keepsBaseTracking(git, request, binding))
            ? undefined
            : 'its base tracking changed',
      },
      prepared,
    );

  if (!tracked) return remoteChanged;

  const approve = () => trackingChanged(headGit(git, branch), branch, tracked);
  const restored = `fatal: prepare: cannot lock ref '${tracked.upstream}': reference already exists`;
  let locked = false;

  return deleteDirectBranch(
    git,
    branch,
    commit,
    { upstream: tracked.upstream, ...retained, approve },
    () => {
      locked = true;
      prepared?.();
    },
  ).catch((error: unknown) => {
    if (git.signal?.aborted && error === git.signal.reason) throw error;

    const { code, killed, signal, stderr } = error as Record<string, unknown>;

    // a fetch after `listedHead` can restore the tracking ref before Git verifies its absence. Git's own last line
    // names it, after anything a hook printed
    if (
      !retained &&
      !locked &&
      code === 128 &&
      !killed &&
      !signal &&
      typeof stderr === 'string' &&
      stderr.trimEnd().split('\n').at(-1) === restored
    )
      return `its tracking ref ${tracked.upstream} came back`;

    throw error;
  });
}

/**
 * why a gone head stays once its remote lists it again. it lists before cleanup's last checkout read and outside the
 * ref lock a concurrent fetch needs, so a remote recreation between the listing and the deletion's commit is missed.
 */
async function listedHead(
  git: Git,
  { branch }: PullRequest,
  { baseTracking, retained, tracked }: MergeCleanup,
): Promise<HeadFailure | string | null | undefined> {
  if (baseTracking || retained || !tracked) return;

  if (!(await branchExists(git, branch))) return null;

  if (!sameRemote(await remoteOf(headGit(git, branch), branch), tracked))
    return remoteChanged;

  try {
    const listed = [
      { name: branch, remote: tracked.name, merges: `refs/heads/${branch}` },
    ];

    if (!(await goneUpstreams(git, listed)(branch, headGit)))
      return `${branch} is back on its remote`;
  } catch (error) {
    git.signal?.throwIfAborted();

    // raised once cleanup's last checkout checks pass
    return { error, tracked };
  }

  // records an absence seen during the listing, so a branch recreated after it isn't taken for this one
  if (!(await branchExists(git, branch))) return null;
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
      return (await branchExists(git, branch)) ? undefined : null;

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
 * the probes share one time budget under the checkout lock and skip remotes that already failed.
 */
export function goneUpstreams(
  git: Git,
  listed: readonly { name?: string; remote?: string; merges?: string }[],
  budget = 10_000,
) {
  let remaining = budget;
  const failed = new Set<string>();
  const late = 'its remote branch could not be checked in time';

  return async (branch: string, forHead?: typeof headGit) => {
    if (remaining <= 0) throw new Error(late);

    const deadline = AbortSignal.timeout(Math.ceil(remaining));
    const signals = git.signal ? [git.signal, deadline] : [deadline];
    const runner = gitIn(git.cwd, AbortSignal.any(signals), undefined, git.env);
    const bounded = forHead ? forHead(runner, branch) : runner;
    const { remote, merges } = listed.find(({ name }) => name === branch) ?? {};
    const started = performance.now();
    let probing = false;

    try {
      const tracking = await bounded(
        'for-each-ref',
        '--format=%(upstream:remotename)%09%(upstream:remoteref)',
        `refs/heads/${branch}`,
      );

      if (!remote || !merges || tracking !== `${remote}\t${merges}`)
        throw new Error('its upstream changed');

      if (failed.has(remote))
        throw new Error(`an earlier check of ${remote} failed`);

      probing = true;
      // --refs would hide an advertised HEAD
      const refs = await remoteGit(bounded, 'ls-remote', '--', remote, merges);

      // ls-remote also matches suffixes at slash boundaries
      return !refs.split('\n').some((line) => line.endsWith(`\t${merges}`));
    } catch (error) {
      git.signal?.throwIfAborted();

      if (deadline.aborted) {
        remaining = 0;

        throw new Error(late, { cause: error });
      }

      if (probing) failed.add(remote!);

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
export async function pruneChecks(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
  name: string,
  head: string,
  upstream: string,
) {
  if ((await git('rev-parse', '--verify', upstream)) !== head) return;

  const onGitHub = await gitHubHead(git, request, remote, name);

  if (typeof onGitHub === 'string') return;

  if (
    onGitHub &&
    (onGitHub.open || (onGitHub.tip !== null && onGitHub.tip !== head))
  )
    return;

  return {
    upstream,
    tip: head,
    approve: () =>
      trackingChanged(git, name, {
        ...remote,
        merge: `refs/heads/${name}`,
        upstream,
      }),
  };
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

    if (typeof onGitHub === 'string') return onGitHub;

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
 * returns null for a missing branch or a reason to keep a dangling symbolic ref.
 * with a readable tip, a changed commit takes precedence only over a failed lookup.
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
  const tip = await branchTip(git, branch);

  if (!tip)
    return (await branchTarget(git, branch))
      ? `${branch} is a symbolic ref`
      : null;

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

  const current = await branchRemote(
    headGit(git, request.branch),
    request.branch,
  );

  if (current && !sameRemote(current, remote)) return remoteChanged;
}

/** null once the local branch is gone, or why it stays as a symbolic ref to a missing target, which reads as gone. */
async function localHead(
  git: Git,
  branch: string,
  merged?: string,
): Promise<string | null | undefined> {
  const tip = await branchTip(git, branch);

  if (tip)
    return merged && tip !== merged
      ? `${branch}'s last commit isn't the one it merged`
      : undefined;

  return (await branchTarget(git, branch))
    ? `${branch} is a symbolic ref`
    : null;
}

/**
 * why a head stays once it no longer tracks `tracked`. one that went since the caller's last read answers as
 * `localHead` does, since `trackingChanged` finds no upstream on it.
 */
async function boundHead(
  git: Git,
  branch: string,
  tracked: HeadBinding,
  gone = false,
): Promise<string | null | undefined> {
  const changed = await trackingChanged(
    headGit(git, branch),
    branch,
    tracked,
    gone,
  );

  if (!changed) return;

  const local = await localHead(git, branch);

  return local === undefined ? changed : local;
}

/** a failed remote check of a head that tracked `tracked`. */
type HeadFailure = { error: unknown; tracked: HeadBinding };

type HeadFetch = HeadBinding | HeadFailure;

/**
 * fetch before excluding peers so a turn can preempt a slow remote. save failures for `goneHead` after cleanup
 * rechecks the checkout. a string is why to keep a branch still present, null records its absence and undefined
 * skips this check.
 */
export async function fetchGoneHead(
  git: Git,
  { branch, commit }: PullRequest,
  { deleted, baseTracking, retained, remote, tracked }: MergeCleanup,
): Promise<HeadFetch | string | null | undefined> {
  if (deleted || baseTracking || (retained && remote)) return;

  const before = await localHead(git, branch, commit);

  if (before !== undefined) return before;

  if (!tracked) return remoteChanged;

  const changed = await boundHead(git, branch, tracked);

  if (changed !== undefined) return changed;

  const failed = await fetchRemote(git, '--prune', '--', tracked.name).then(
    () => undefined,
    (error: unknown) => {
      git.signal?.throwIfAborted();

      return { error, tracked };
    },
  );

  const after = await localHead(git, branch, commit);

  if (after !== undefined) return after;

  return failed ?? tracked;
}

/**
 * a head still gone locally is listed on its remote. a branch that went while cleanup excluded peers no longer needs
 * the failed fetch; one still at the merged commit returns the failure for cleanup to raise once its worktree check passes.
 */
export async function goneHead(
  git: Git,
  request: PullRequest,
  progress: MergeCleanup,
  fetched?: HeadFetch,
): Promise<HeadFailure | string | null | undefined> {
  const { branch, commit } = request;

  if (!fetched) return listedHead(git, request, progress);

  if (!('error' in fetched)) {
    const bound = await boundHead(git, branch, fetched, true);

    return bound === undefined ? listedHead(git, request, progress) : bound;
  }

  const local = await localHead(git, branch, commit);

  return local === undefined ? fetched : local;
}

/**
 * why a head whose remote check failed stays, or null once it's gone. one still at the merged commit and still tracking
 * what it did raises the failure.
 */
export async function failedCheck(
  git: Git,
  { branch, commit }: PullRequest,
  { error, tracked }: HeadFailure,
): Promise<string | null> {
  const local = await localHead(git, branch, commit);

  if (local !== undefined) return local;

  const changed = await trackingChanged(headGit(git, branch), branch, tracked);

  if (changed) return changed;

  throw error;
}

/** Git decodes SSH URIs once but sends SCP paths literally. */
function cleanupRemote(url: string) {
  if (/^https:\/\//i.test(url)) {
    const { host, pathname, search, hash } = new URL(url);

    if (!search && !hash) return { host, path: pathname.slice(1) };

    return;
  }

  const ssh = /^(?:ssh|git\+ssh|ssh\+git):\/\/([^/]+)\/(.*)$/.exec(url);

  const endpoint = ssh
    ? /^(?:([\w.~-]+)@)?([\w.-]+)(?::(\d*))?$/.exec(decodeURIComponent(ssh[1]!))
    : /^(?:([\w.~-]+)@)?([\w.-]+):\/?([^/].*)$/.exec(url);

  if (!endpoint) return;

  const user = endpoint[1];
  const host = endpoint[2]!;
  const port = ssh ? endpoint[3] : undefined;

  return {
    host,
    user,
    port,
    path: ssh ? decodeURIComponent(ssh[2]!) : endpoint[3]!,
  };
}

/** only the default Git transport lets us check the same OpenSSH configuration as the fetch. */
async function effectiveHost(
  git: Git,
  host: string,
  user?: string,
  port?: string,
) {
  const env = git.env ?? process.env;

  if (
    env.GIT_SSH_COMMAND !== undefined ||
    env.GIT_SSH !== undefined ||
    (await configValue(git, 'core.sshCommand'))
  )
    return;

  const variant =
    env.GIT_SSH_VARIANT ?? (await configValue(git, 'ssh.variant'));

  if (variant && !/^(?:ssh|auto)$/i.test(variant)) return;

  const { stdout } = await runCommand(
    'ssh',
    [
      '-G',
      '-o',
      'BatchMode=yes',
      ...(port ? ['-p', port] : []),
      '--',
      user ? user + '@' + host : host,
    ],
    { cwd: git.cwd, env, signal: git.signal, timeout: 30_000 },
  );

  if (!/^user git$/m.test(stdout)) return;

  const hostname = /^hostname (\S+)$/m.exec(stdout)?.[1]?.toLowerCase();
  const service = /^port (\d+)$/m.exec(stdout)?.[1];

  if (hostname === 'ssh.github.com' && service === '443') return 'github.com';

  if (service === '22') return hostname;
}

async function cleanupMatches(
  git: Git,
  url: string,
  github: NonNullable<ReturnType<typeof gitHubRepository>>,
) {
  let remote;

  try {
    remote = cleanupRemote(url);
  } catch {
    return false;
  }

  if (!remote) return false;

  const repository = remote.path.replace(/(?:\.git)?\/?$/, '');

  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    repository.split('/').some((part) => part === '.' || part === '..')
  )
    return false;

  const expected = github.host.toLowerCase();
  const same = repository.toLowerCase() === github.repository.toLowerCase();
  const host = remote.host.toLowerCase();

  if ('user' in remote) {
    if (!/^[a-z0-9_]/.test(host)) return false;

    const direct =
      host === expected && (!remote.port || Number(remote.port) === 22);

    const alternate =
      host === 'ssh.github.com' &&
      expected === 'github.com' &&
      Number(remote.port) === 443 &&
      (!remote.user || remote.user === 'git');

    if (
      (!same || (!direct && !alternate)) &&
      (await effectiveHost(git, remote.host, remote.user, remote.port)) !==
        expected
    )
      return false;
  } else if (host !== expected) return false;

  if (same) return true;

  // GitHub keeps the old fetch URL working after a rename.
  const { stdout } = await runCommand(
    'gh',
    [
      'repo',
      'view',
      'https://' + expected + '/' + repository,
      '--json',
      'nameWithOwner',
      '--jq',
      '.nameWithOwner',
    ],
    { cwd: git.cwd, signal: git.signal, timeout: 30_000 },
  );

  return stdout.trim().toLowerCase() === github.repository.toLowerCase();
}

/** local paths need no GitHub lookup. a network remote must match before the merged repository can answer for it. */
async function gitHubHead(
  git: Git,
  request: PullRequest,
  remote: BaseTracking,
  name: string,
): Promise<{ tip: string | null; open: boolean } | string | undefined> {
  if (!/^[^/]+:/.test(remote.url) || remote.url.startsWith('file://'))
    return undefined;

  const github = gitHubRepository(request.url);

  if (!github || !(await cleanupMatches(git, remote.url, github)))
    return `${remote.name} does not match the merged pull request's repository`;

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
