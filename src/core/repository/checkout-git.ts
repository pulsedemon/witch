import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tryOpenLocked } from '../../persistence/lock.js';
import { escapeRegExp } from '../../regexp.js';
import { parseStatus, statusArgs } from './repository.js';
import type { Repository } from './repository.js';
import { branchInOperation } from './branch-operations.js';
import { runCommand } from './command.js';

/** a password prompt would draw over the TUI, and nothing could answer it. */
export const gitIn = (cwd: string, signal?: AbortSignal, locale?: string) =>
  Object.assign(
    async (...args: string[]) =>
      (
        await runCommand('git', args, {
          cwd,
          timeout: 60_000,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            ...(locale && { LC_ALL: locale }),
          },
          signal,
        })
      ).stdout.replace(/\n$/, ''),
    { cwd, signal },
  );

export type Git = ReturnType<typeof gitIn>;

type GitRead = (...args: string[]) => Promise<string>;

export const unlessExit1 = <T>(promise: Promise<T>, absent: T): Promise<T> =>
  promise.catch((error: unknown) => {
    if ((error as { code?: unknown } | null | undefined)?.code === 1)
      return absent;

    throw error;
  });

/** a Git config value, or '' when it's unset, which Git reports with exit 1. any other failure throws. */
export const configValue = (git: Git, key: string) =>
  unlessExit1(git('config', key), '');

class FetchRefConflict extends Error {}

/** uses ssh batch mode to avoid passphrase and host key prompts unless the user configured an ssh command. */
export const fetchRemote = async (git: Git, ...args: string[]) => {
  const own =
    process.env.GIT_SSH || (await configValue(git, 'core.sshCommand'));

  try {
    await git(
      ...(own ? [] : ['-c', 'core.sshCommand=ssh -o BatchMode=yes']),
      'fetch',
      ...args,
    );
  } catch (error) {
    if (!(error instanceof Error)) throw error;

    const { code, stderr, killed } = error as {
      code?: unknown;
      stderr?: unknown;
      killed?: unknown;
    };

    const diagnostics =
      typeof stderr === 'string'
        ? stderr
            .split(/\r?\n/)
            .filter((line) => /^(?:remote: )?(?:error|fatal):/.test(line))
        : [];

    if (
      code === 1 &&
      !killed &&
      diagnostics.length &&
      diagnostics.every(
        (line) =>
          /^error: cannot lock ref 'refs\/remotes\/[^\r\n]+': is at [0-9a-f]+ but expected [0-9a-f]+$/.test(
            line,
          ) ||
          /^error: fetching ref refs\/remotes\/[^\r\n]+ failed: incorrect old value provided$/.test(
            line,
          ),
      )
    )
      throw new FetchRefConflict(error.message, { cause: error });

    throw error;
  }
};

/** cleanup wrappers retain the fetch failure as their cause. */
export function isFetchRefConflict(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof FetchRefConflict) return true;

  return false;
}

export interface CheckoutProgress {
  head?: string;
  target?: string;
  done?: boolean;
}

export const topLevel = (git: Git) => git('rev-parse', '--show-toplevel');

/**
 * the first fatal line of a Git call that exited 128 under `LC_ALL=C`. warnings can precede it, and a later line can be
 * the rest of a path with a line break in it.
 */
export function fatalLine(error: unknown): string | undefined {
  const { code, stderr } = error as { code?: unknown; stderr?: unknown };

  return code === 128 && typeof stderr === 'string'
    ? /^fatal: .*/m.exec(stderr)?.[0]
    : undefined;
}

/** whether a Git call failed on Git's own answer that its directory is outside a repository. a broken .git file says `not a git repository: <path>` instead. */
export const outsideRepository = (error: unknown): boolean =>
  !!fatalLine(error)?.startsWith('fatal: not a git repository (');

/**
 * the commit `ref` names. --end-of-options keeps a ref named like an option from being read as a flag, and --verify
 * keeps rev-parse from echoing that separator ahead of the commit.
 */
export const commitAt = (git: GitRead, ref: string) =>
  git('rev-parse', '--verify', '--end-of-options', ref);

export const read = async (git: Git) => parseStatus(await git(...statusArgs));

/**
 * what a switch would carry along or stop at. untracked files don't count, since `git switch` refuses to overwrite one.
 */
export const changed = ({ staged, modified, conflicts }: Repository) =>
  !!(staged || modified || conflicts);

export const upstreamCommit = (git: Git, base: string) =>
  unlessExit1(
    git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${base}@{upstream}^{commit}`,
    ),
    undefined,
  );

/** an install fetches separately to recheck peer turns before moving files. both paths recheck the checkout before merging. */
export async function fastForward(
  git: Git,
  base: string,
  progress: CheckoutProgress = {},
  fetched?: string,
): Promise<boolean> {
  if (!fetched) await fetchRemote(git);

  const left = (status: Repository) =>
    status.branch !== base || changed(status);

  const before = await read(git);

  if (left(before) || !before.commit) return false;

  const target =
    fetched ?? (await commitAt(git, `${base}@{upstream}^{commit}`));

  const ahead =
    target !== before.commit && (await isAncestor(git, target, before.commit));

  const status = await read(git);
  const head = status.commit;

  if (left(status) || !head || head !== before.commit) return false;

  if (progress.head && head !== progress.head && head !== progress.target)
    return false;

  progress.head = head;
  progress.target = ahead ? head : target;
  await git('merge', '--ff-only', '--no-overwrite-ignore', target);
  progress.head = progress.target;
  progress.done = true;

  return true;
}

/** git answers no with exit 1; any other failure throws. */
export const isAncestor = (git: GitRead, ancestor: string, commit: string) =>
  unlessExit1(
    git('merge-base', '--is-ancestor', ancestor, commit).then(() => true),
    false,
  );

/** the ref a symbolic branch points at, even one that doesn't exist yet, or nothing for an ordinary branch. */
export const symbolicTarget = (git: Git, branch: string) =>
  unlessExit1<string | undefined>(
    git('symbolic-ref', '--quiet', `refs/heads/${branch}`),
    undefined,
  );

/** skips a checkout another Witch is updating; locking the git directory leaves no file behind. */
export async function lockCheckout(git: Git): Promise<FileHandle | undefined> {
  return tryOpenLocked(
    await git('rev-parse', '--absolute-git-dir'),
    constants.O_RDONLY,
  );
}

/** an absent ref is expected after an interrupted deletion, but a Git failure is not absence. */
export async function refHead(
  git: Git,
  branch: string,
): Promise<string | undefined> {
  return unlessExit1<string | undefined>(
    git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`),
    undefined,
  );
}

export async function branchHeld(git: Git, branch: string): Promise<boolean> {
  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  if (await branchInOperation(common, branch)) return true;

  const ref = `refs/heads/${branch}`;

  const refs = await git(
    'for-each-ref',
    '--format=%(refname)%09%(worktreepath)',
    ref,
  );

  const holder = refs.split('\n').find((line) => line.startsWith(`${ref}	`));

  return (
    !!holder?.slice(ref.length + 1) || (await branchInOperation(common, branch))
  );
}

export async function branchPresent(
  git: Git,
  branch: string,
): Promise<boolean> {
  return !!(
    (await refHead(git, branch)) || (await symbolicTarget(git, branch))
  );
}

/** once prepared, git holds the ref locks until it acknowledges commit or abort. */
async function transactRefs(
  git: Git,
  commands: string[],
  approve: () => Promise<boolean>,
): Promise<boolean> {
  let approved = false;

  await runCommand(
    'git',
    ['update-ref', '--stdin'],
    {
      cwd: git.cwd,
      timeout: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      killSignal: 'SIGTERM',
      signal: git.signal,
    },
    async (stdin, stdout) => {
      const lines = createInterface({ input: stdout });
      let action: 'commit' | 'abort' | undefined;

      try {
        stdin.write(['start', ...commands, 'prepare', ''].join('\n'));

        for await (const line of lines) {
          if (action && line === `${action}: ok`) return;

          if (line !== 'prepare: ok' || action) continue;

          approved = await approve();
          action = approved ? 'commit' : 'abort';
          stdin.write(`${action}\n`);
        }

        throw new Error('Git did not confirm the ref transaction');
      } finally {
        lines.close();
      }
    },
  );

  return approved;
}

export async function deleteDirectBranch(
  git: Git,
  branch: string,
  commit: string,
  checks?: { upstream: string; tip?: string } | (() => Promise<boolean>),
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  await git('check-ref-format', ref);

  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit))
    throw new Error('the branch tip was not a Git object ID');

  const commands = [];

  if (checks && typeof checks !== 'function') {
    await git('check-ref-format', checks.upstream);
    const expected = checks.tip ?? '0'.repeat(commit.length);
    commands.push('option no-deref', `verify ${checks.upstream} ${expected}`);
  }

  commands.push('option no-deref', `delete ${ref} ${commit}`);

  return transactRefs(git, commands, async () => {
    if (await symbolicTarget(git, branch)) return false;

    if (await branchHeld(git, branch))
      throw new Error(`branch ${branch} is held by a worktree`);

    if (!checks) return true;

    if (typeof checks === 'function') return checks();

    const upstream = await git('for-each-ref', '--format=%(upstream)', ref);

    if (upstream !== checks.upstream) return false;

    return !(await unlessExit1(git('symbolic-ref', '--quiet', upstream), ''));
  });
}

export async function hasBranchConfig(
  git: Git,
  branch: string,
): Promise<boolean> {
  const section = `^branch\\.${escapeRegExp(branch)}\\.`;

  return unlessExit1(
    git('config', '--get-regexp', section).then(() => true),
    false,
  );
}

export function reconcilePull(progress: CheckoutProgress, head: string): void {
  if (progress.target && head === progress.target) {
    progress.head = progress.target;
    progress.done = true;
  }
}

export const mergedBranches = async (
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
