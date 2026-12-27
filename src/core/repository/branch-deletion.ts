import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { gone } from '../../persistence/json.js';
import {
  branchHeld,
  checkObjectId,
  symbolicTarget,
  transactRefs,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { streamCommand } from './command.js';
import { gitEnv } from './repository.js';

/** a digest of the whole config, hashed as it streams, since the list can exceed the command buffer. */
export async function configDigest(git: Git): Promise<string> {
  const args = ['config', '--null', '--list'];

  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    env: gitEnv(args, process.env),
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();
  const hash = createHash('sha256');

  try {
    for await (const chunk of read.output) hash.update(chunk as Buffer);

    await read.finished;
  } finally {
    await read.close();
  }

  return hash.digest('hex');
}

/**
 * whether the ref exists. `show-ref --verify` opens it by path, as the deletion's transaction will, so a loose ref that
 * differs in case on a case-insensitive filesystem still counts. `rev-parse` would also resolve a tag named like it.
 */
const refExists = (git: Git, ref: string) =>
  unlessExit1(
    git('show-ref', '--verify', '--quiet', ref).then(() => true),
    false,
  );

async function conflictingRef(git: Git, upstream: string) {
  for (
    let end = upstream.lastIndexOf('/');
    end > 'refs'.length;
    end = upstream.lastIndexOf('/', end - 1)
  ) {
    const parent = upstream.slice(0, end);

    if (await refExists(git, parent))
      return [
        parent,
        await git('show-ref', '--verify', '--hash', parent),
      ] as const;
  }

  const descendant = await git(
    'for-each-ref',
    '--count=1',
    '--format=%(refname)%09%(objectname)',
    upstream + '/',
  );

  if (descendant) {
    const [ref, oid] = descendant.split('\t');

    return [ref!, oid!] as const;
  }
}

/** packed refs can have distinct names but need the same loose lock on this volume. */
async function baseLockAliases(git: Git, base: string, refs: string[]) {
  const candidates = refs.filter(
    (ref) => ref !== base && ref.split('/').length === base.split('/').length,
  );

  if (
    !candidates.length ||
    (await git('rev-parse', '--show-ref-format')) === 'reftable'
  )
    return;

  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  const probe = await mkdtemp(join(common, 'witch-locks-'));

  try {
    await mkdir(join(probe, base + '.lock'), { recursive: true });

    const aliases = candidates.filter((ref) =>
      existsSync(join(probe, ref + '.lock')),
    );

    if (aliases.length) return { common, aliases };
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

/** undefined for a path that cannot reach the target reflog: missing, unsearchable, looping or too long. */
const reachable = <T>(read: Promise<T>) =>
  read.catch((error: unknown) => {
    const { code } = error as NodeJS.ErrnoException;

    if (gone(error) || ['EACCES', 'ELOOP', 'ENAMETOOLONG'].includes(code!))
      return undefined;

    throw error;
  });

/**
 * the branch whose loose reflog is the directory entry Git unlinks for `ref`, through a case-insensitive name or a
 * symlinked parent. macOS `realpath` returns the stored spelling, so a case alias resolves to the same path while
 * separate hard links keep their own.
 */
async function sharedReflog(git: Git, ref: string) {
  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  const logs = join(common, 'logs');
  const path = join(logs, ref);
  const entry = await reachable(lstat(path, { bigint: true }));

  if (!entry) return;

  const parent = await realpath(dirname(path));
  // hard links share an inode, and a symlink's own name can't be resolved without following it
  const linked = entry.nlink > 1 && !entry.isSymbolicLink();
  const parents = new Map<string, Promise<string | undefined>>();
  const args = ['for-each-ref', '--format=%(refname)', 'refs/heads/'];

  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    env: gitEnv(args, git.env ?? process.env),
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();

  try {
    for await (const head of createInterface({ input: read.output })) {
      if (head === ref) continue;

      const directory = dirname(join(logs, head));

      if (!parents.has(directory))
        parents.set(directory, reachable(realpath(directory)));

      if ((await parents.get(directory)) !== parent) continue;

      const other = join(parent, basename(head));
      const found = await reachable(lstat(other, { bigint: true }));

      if (
        found?.dev === entry.dev &&
        found.ino === entry.ino &&
        (!linked || (await realpath(path)) === (await realpath(other)))
      )
        return head;
    }

    await read.finished;
  } finally {
    await read.close();
  }
}

/**
 * deletes `branch` at `commit`, or returns why it stays. the transaction leaves config and other worktrees' HEADs
 * unlocked, so the config checks run between two reads of the whole config and the worktree check runs last.
 * `config` is the digest a caller's own checks read, so a change since then keeps the branch too.
 */
export async function deleteDirectBranch(
  git: Git,
  branch: string,
  commit: string,
  {
    upstream,
    tip,
    base,
    approve,
    config,
  }: {
    upstream?: string;
    tip?: string;
    base?: { head: string; branch: string; detached?: boolean };
    approve?: () => Promise<string | undefined>;
    config?: string;
  } = {},
  prepared?: () => void,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  await git('check-ref-format', ref);
  checkObjectId(commit);
  let guard: readonly [string, string] | undefined;

  if (upstream) {
    await git('check-ref-format', upstream);

    // a locked parent or descendant prevents Git from creating the missing ref
    guard = (tip ? undefined : await conflictingRef(git, upstream)) ?? [
      upstream,
      tip ?? '0'.repeat(commit.length),
    ];

    checkObjectId(guard[1]);
  }

  const baseRef = base && `refs/heads/${base.branch}`;
  const attached = base?.detached ? undefined : baseRef;

  if (baseRef) await git('check-ref-format', baseRef);

  const shared = baseRef
    ? await baseLockAliases(
        git,
        baseRef,
        attached && guard ? [ref, guard[0]] : [ref],
      )
    : undefined;

  // deleting a packed alias would also remove the base's reflog
  if (shared?.aliases.includes(ref)) return 'it shares the base branch lock';

  // reftable commits stacks in order. publish the deletion before releasing a linked worktree's HEAD.
  const commands = ['option no-deref', `delete ${ref} ${commit}`];

  if (base) {
    checkObjectId(base.head);
    // a dereferenced verify writes an all-zero destination to the HEAD reflog
    commands.push(`update HEAD ${base.head} ${base.head}`);
  }

  if (guard) {
    const [target, oid] = guard;

    if (target === attached) {
      if (oid !== base!.head) return 'its upstream changed';
    } else if (!shared?.aliases.includes(target))
      commands.push('option no-deref', `verify ${target} ${oid}`);
  }

  const problem = async () => {
    if (base) {
      const target = await unlessExit1<string | undefined>(
        git('symbolic-ref', '--quiet', '--no-recurse', 'HEAD'),
        undefined,
      );

      if (
        target !== attached ||
        (attached && (await symbolicTarget(git, base.branch)))
      )
        return 'the checkout changed';
    }

    if (shared) {
      const { common, aliases } = shared;
      const lock = await realpath(join(common, attached + '.lock'));

      for (const alias of aliases)
        if ((await realpath(join(common, alias + '.lock'))) !== lock)
          return 'the base lock changed';

      if (
        guard &&
        (guard[0] !== upstream || tip) &&
        (await git('show-ref', '--verify', '--hash', guard[0])) !== guard[1]
      )
        return 'its upstream changed';
    }

    if (await symbolicTarget(git, branch)) return `${branch} is a symbolic ref`;

    const owner = await sharedReflog(git, ref);

    if (owner) return `it shares a reflog with ${owner}`;

    const before =
      upstream || approve || config ? await configDigest(git) : undefined;

    if (config && before !== config)
      return 'Git config changed while its deletion was checked';

    const rejected = await approve?.();

    if (rejected) return rejected;

    if (
      upstream &&
      ((await git('for-each-ref', '--format=%(upstream)', ref)) !== upstream ||
        (await unlessExit1(git('symbolic-ref', '--quiet', upstream), '')) ||
        (!tip && (await refExists(git, upstream))))
    )
      return 'its upstream changed';

    if (before !== undefined && (await configDigest(git)) !== before)
      return 'Git config changed while its deletion was checked';

    if (await branchHeld(git, branch))
      throw new Error(`branch ${branch} is held by a worktree`);

    return undefined;
  };

  let kept: string | undefined;

  try {
    await transactRefs(
      git,
      commands,
      async () => {
        kept = await problem();

        if (kept) return false;

        git.signal?.throwIfAborted();
        prepared?.();

        return true;
      },
      base ? { message: `witch: prune merged ${branch}` } : undefined,
    );
  } finally {
    // a failed update-ref can return while the checks are still running
    prepared = undefined;
  }

  return kept;
}
