import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../errors.js';
import { unlessGone } from '../../persistence/json.js';
import type { Git } from './checkout-git.js';
import { streamCommand } from './command.js';
import { gitEnv } from './repository.js';

/** whether the Git directory `admin`, a checkout's own, holds a rebase or bisect of `name`. */
export async function operationIn(
  admin: string,
  name: string,
): Promise<boolean> {
  const [merge, apply, bisect, updates] = await Promise.all(
    [
      'rebase-merge/head-name',
      'rebase-apply/head-name',
      'BISECT_START',
      'rebase-merge/update-refs',
    ].map((file) => unlessGone(readFile(join(admin, file), 'utf8'))),
  );

  return (
    [merge, apply, bisect].some(
      (branch) =>
        branch?.replace(/\n+$/, '').replace(/^refs\/heads\//, '') === name,
    ) ||
    !!updates
      ?.split('\n')
      .some((ref, index) => index % 3 === 0 && ref === `refs/heads/${name}`)
  );
}

/** keep branches owned by rebase or bisect; their detached HEADs are absent from %(worktreepath). */
export async function branchInOperation(
  common: string,
  name: string,
): Promise<boolean> {
  const worktrees = join(common, 'worktrees');

  const admins = [
    common,
    ...((await unlessGone(readdir(worktrees))) ?? []).map((entry) =>
      join(worktrees, entry),
    ),
  ];

  for (const admin of admins) if (await operationIn(admin, name)) return true;

  return false;
}

/** whether a worktree's HEAD names `ref`, which Git still lists for an unborn HEAD once the ref is gone. */
export async function worktreeNames(git: Git, ref: string): Promise<boolean> {
  try {
    return await scanWorktrees(git, ref);
  } catch (error) {
    // Git aborts the listing when another worktree's lock file goes between its existence check and its read
    if (!/failed to read '.*\/locked': No such file/.test(errorMessage(error)))
      throw error;

    return scanWorktrees(git, ref);
  }
}

/** streamed, since lock reasons can exceed the command buffer, and matched as bytes, which Git keeps in refnames. */
async function scanWorktrees(git: Git, ref: string): Promise<boolean> {
  const args = ['worktree', 'list', '--porcelain', '-z'];

  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    // the C locale keeps Git's lock-file message matchable
    env: { ...gitEnv(args, git.env ?? process.env), LC_ALL: 'C' },
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();
  // every field ends in a NUL, so a leading one frames the first field like the rest
  const field = Buffer.from(`\0branch ${ref}\0`);
  let carry = Buffer.from('\0');

  try {
    for await (const chunk of read.output) {
      const seen = Buffer.concat([carry, chunk as Buffer]);

      if (seen.includes(field)) return true;

      carry = seen.subarray(Math.max(0, seen.length - field.length + 1));
    }

    await read.finished;

    return false;
  } finally {
    await read.close();
  }
}

/**
 * the `refs/heads/<branch>\t<worktree path>` row of the branch itself, or '' once it is gone. the pattern also matches
 * descendants, which only exist once the branch doesn't, and NUL keeps a path's newline whole.
 */
export async function ownerRow(git: Git, branch: string): Promise<string> {
  const prefix = `refs/heads/${branch}\t`;

  return (
    (
      await git(
        'for-each-ref',
        '--format=%(refname)%09%(worktreepath)%00',
        `refs/heads/${branch}`,
      )
    )
      .split('\0')
      .map((row) => row.replace(/^\n/, ''))
      .find((row) => row.startsWith(prefix)) ?? ''
  );
}
