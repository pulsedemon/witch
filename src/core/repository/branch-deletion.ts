import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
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

  if (descendant) return descendant.split('\t');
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
 * deletes `branch` at `commit`, or returns why it stays. the transaction locks its refs but not config or worktree
 * HEADs, so the config checks run between two reads of the whole config and the worktree check runs last. `config` is
 * the digest a caller's own checks read, so a change since then keeps the branch too.
 */
export async function deleteDirectBranch(
  git: Git,
  branch: string,
  commit: string,
  {
    upstream,
    tip,
    approve,
    config,
  }: {
    upstream?: string;
    tip?: string;
    approve?: () => Promise<string | undefined>;
    config?: string;
  } = {},
  prepared?: () => void,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  await git('check-ref-format', ref);
  checkObjectId(commit);
  const commands = [];

  if (upstream) {
    await git('check-ref-format', upstream);
    const expected = tip ?? '0'.repeat(commit.length);
    const conflict = tip ? undefined : await conflictingRef(git, upstream);
    const [ref, oid] = conflict ?? [upstream, expected];
    checkObjectId(oid!);
    // an existing ancestor or descendant prevents Git from creating the missing ref while it remains locked
    commands.push('option no-deref', `verify ${ref} ${oid}`);
  }

  commands.push('option no-deref', `delete ${ref} ${commit}`);

  const problem = async () => {
    if (await symbolicTarget(git, branch)) return `${branch} is a symbolic ref`;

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
    await transactRefs(git, commands, async () => {
      kept = await problem();

      if (kept) return false;

      git.signal?.throwIfAborted();
      prepared?.();

      return true;
    });
  } finally {
    // a failed update-ref can return while the checks are still running
    prepared = undefined;
  }

  return kept;
}
