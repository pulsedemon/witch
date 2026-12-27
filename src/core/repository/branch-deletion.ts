import { createHash } from 'node:crypto';
import { branchInOperation, worktreeNames } from './branch-operations.js';
import { configStamps } from './config-stamps.js';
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

  if (descendant) return descendant.split('\t');
}

/**
 * deletes `branch` at `commit`, or returns why it stays. `config` is the digest from the caller's own checks.
 * config and worktree HEADs can still change after their final reads, since the transaction locks only its refs.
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

    const before = await configDigest(git);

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

    const configChanged = () => configDigest(git).then((now) => now !== before);
    const changed = 'Git config changed while its deletion was checked';

    if (await configChanged()) return changed;

    if (await branchHeld(git, branch))
      throw new Error(`branch ${branch} is held by a worktree`);

    // the scan can return an old worktree path after config or HEAD changes.
    const stamps = await configStamps(git);
    const stamp = await stamps();

    if (await configChanged()) return changed;

    if (await worktreeNames(git, ref))
      throw new Error(`branch ${branch} is held by a worktree`);

    if ((await stamps()) !== stamp) return changed;

    // a rebase or bisect can start while the scan runs, and its detached HEAD is not listed.
    const common = await git(
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );

    if (await branchInOperation(common, branch))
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
