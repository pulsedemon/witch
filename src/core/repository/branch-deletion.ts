import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, relative } from 'node:path';
import { unlessGone } from '../../persistence/json.js';
import {
  branchHeld,
  checkObjectId,
  commonDirectory,
  gitPath,
  sharedRepositorySetting,
  symbolicTarget,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { holdRef, transactRefs } from './ref-transaction.js';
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

export async function siblingPresent(git: Git, name: string) {
  return (
    (await refExists(git, `refs/heads/${name}`)) ||
    !!(await symbolicTarget(git, name))
  );
}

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

  const common = await commonDirectory(git);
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

/** Git can name a blocker that for-each-ref omits, including a dangling symref in reftable. */
async function blockingBranch(git: Git, name: string, error: unknown) {
  const diagnostic = String((error as { stderr?: string })?.stderr ?? '');

  const hint = /'refs\/heads\/([^ ]+)' exists; cannot create '/.exec(
    diagnostic,
  )?.[1];

  if (hint && (hint.startsWith(name + '/') || name.startsWith(hint + '/'))) {
    await git('check-ref-format', `refs/heads/${hint}`);

    if (await siblingPresent(git, hint)) return hint;
  }

  // APFS can resolve a different spelling and Git reports only a nonempty directory.
  const directory = await gitPath(git, `refs/heads/${name}`);

  const entries = await unlessGone(
    readdir(directory, { recursive: true, withFileTypes: true }),
  );

  for (const entry of entries ?? []) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const suffix = relative(directory, join(entry.parentPath, entry.name));
    const child = `${name}/${suffix}`;

    if (
      (await unlessExit1(
        git('check-ref-format', `refs/heads/${child}`).then(() => true),
        false,
      )) &&
      (await siblingPresent(git, child))
    )
      return child;
  }
}

/** share the ref locks without loading hooks that can change between config discovery and Git startup. */
export async function holdMissingBranch(
  git: Git,
  name: string,
  work: (common: string) => Promise<void>,
  cleanupFailed: (directory: string, error: unknown) => void,
) {
  await git('check-ref-format', `refs/heads/${name}`);
  const common = await commonDirectory(git);

  const formats = await git(
    'rev-parse',
    '--show-ref-format',
    '--show-object-format',
  );

  const [refs, objects] = formats.split('\n');

  // older Git echoes the unknown option and supports only files.
  if (
    (refs !== 'files' && refs !== '--show-ref-format' && refs !== 'reftable') ||
    (objects !== 'sha1' && objects !== 'sha256')
  )
    throw new Error('unknown Git repository format');

  // Git can recreate shared parent directories when locking a missing loose ref.
  const sharing = await sharedRepositorySetting(git);
  const directory = await mkdtemp(join(common, 'witch-hold-'));

  try {
    await mkdir(join(directory, 'objects'));
    await writeFile(join(directory, 'HEAD'), 'ref: refs/heads/unused\n');

    await writeFile(
      join(directory, 'config'),
      `[core]\nrepositoryFormatVersion = 1\nbare = true\n${sharing}[extensions]\nobjectFormat = ${objects}\n` +
        (refs === 'reftable' ? 'refStorage = reftable\n' : ''),
    );

    // omit packed-refs so a case-folded conflict cannot prevent taking the exact loose lock.
    // the caller checks for a packed replacement in the real checkout under that lock.
    await symlink(join(common, 'refs'), join(directory, 'refs'));

    if (refs === 'reftable')
      await symlink(join(common, 'reftable'), join(directory, 'reftable'));

    await holdBranchName(git, directory, name, () => work(common));
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(
      (error: unknown) => cleanupFailed(directory, error),
    );
  }
}

async function holdBranchName(
  git: Git,
  directory: string,
  name: string,
  work: () => Promise<void>,
) {
  let started = false;

  try {
    await holdRef(git, directory, `verify refs/heads/${name}`, () => {
      started = true;

      return work();
    });
  } catch (error) {
    git.signal?.throwIfAborted();

    if (started) throw error;

    const blocker = await blockingBranch(git, name, error);

    if (!blocker) throw error;

    // preparing a no-deref delete locks even a dangling symref across Git versions. the hold always aborts.
    await holdRef(git, directory, `delete refs/heads/${blocker}`, async () => {
      if (!(await siblingPresent(git, blocker))) throw error;

      await work();
    });
  }
}

/**
 * deletes `branch` at `commit`, or returns why it stays. `config` is the digest from the caller's own checks.
 * the transaction leaves config and other worktrees' HEADs unlocked, so each is rechecked across the other's read.
 * config changes during the last `branchHeld` read go unseen. the promise rejects when a worktree check finds the branch held.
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

    const changed = 'Git config changed while its deletion was checked';

    const before =
      upstream || approve || config ? await configDigest(git) : undefined;

    if (config && before !== config) return changed;

    const rejected = await approve?.();

    if (rejected) return rejected;

    if (
      upstream &&
      ((await git('for-each-ref', '--format=%(upstream)', ref)) !== upstream ||
        (await unlessExit1(git('symbolic-ref', '--quiet', upstream), '')) ||
        (!tip && (await refExists(git, upstream))))
    )
      return 'its upstream changed';

    const configChanged = async () =>
      before !== undefined && (await configDigest(git)) !== before;

    if (await configChanged()) return changed;

    if (await branchHeld(git, branch))
      throw new Error(`branch ${branch} is held by a worktree`);

    // the digest after the first `branchHeld` covers config changes during it, and the last `branchHeld` covers worktree changes during that digest.
    if (await configChanged()) return changed;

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
