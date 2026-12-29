import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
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

/**
 * whether a worktree's HEAD names `ref`, which Git still lists for an unborn HEAD once the ref is gone. with `common`, also
 * a spelling that the volume resolves to the same loose ref file, which for-each-ref doesn't attribute to that worktree.
 */
export async function worktreeNames(
  git: Git,
  ref: string,
  common?: string,
): Promise<boolean> {
  const path = common === undefined ? undefined : join(common, ref);

  const found =
    path === undefined ? undefined : await unlessGone(stat(path, big));

  // a directory there holds descendants, not this branch
  const loose = found?.isFile() ? found : undefined;
  const wanted = Buffer.from(ref);

  const names = async (name: Buffer) => {
    if (name.equals(wanted)) return true;

    if (!path || !loose) return false;

    const other = Buffer.concat([Buffer.from(common + sep), name]);
    const alias = await unlessGone(stat(other, big));

    if (alias?.dev !== loose.dev || alias.ino !== loose.ino) return false;

    if (loose.nlink === 1n) return true;

    // a separate hard link keeps its own entry. macOS `realpath` returns the stored spelling, so a case alias matches
    const [mine, theirs] = await Promise.all(
      [path, other].map((link) =>
        unlessGone(realpath(link, { encoding: 'buffer' })),
      ),
    );

    return !mine || !theirs || mine.equals(theirs);
  };

  try {
    return await scanWorktrees(git, names);
  } catch (error) {
    // Git aborts the listing when another worktree's lock file goes between its existence check and its read
    if (!/failed to read '.*\/locked': No such file/.test(errorMessage(error)))
      throw error;

    return scanWorktrees(git, names);
  }
}

const big = { bigint: true } as const;

/** streamed, since lock reasons can exceed the command buffer, and matched as bytes, which Git keeps in refnames. */
async function scanWorktrees(
  git: Git,
  names: (ref: Buffer) => Promise<boolean>,
): Promise<boolean> {
  const args = ['worktree', 'list', '--porcelain', '-z'];

  const read = streamCommand('git', args, {
    cwd: git.cwd,
    timeout: 60_000,
    // the C locale keeps Git's lock-file message matchable
    env: { ...gitEnv(args, git.env ?? process.env), LC_ALL: 'C' },
    signal: git.signal ?? new AbortController().signal,
  });

  read.input.end();
  const prefix = Buffer.from('branch ');
  // only a field that can still start with the prefix is kept, so a long lock reason isn't copied
  let field: Buffer | undefined = Buffer.alloc(0);

  const extend = (piece: Buffer) => {
    if (!field) return;

    field = Buffer.concat([field, piece]);
    const head = field.subarray(0, prefix.length);

    if (!prefix.subarray(0, head.length).equals(head)) field = undefined;
  };

  try {
    for await (const chunk of read.output as AsyncIterable<Buffer>) {
      let start = 0;

      for (let end; (end = chunk.indexOf(0, start)) >= 0; start = end + 1) {
        extend(chunk.subarray(start, end));

        if (field && (await names(field.subarray(prefix.length)))) return true;

        field = Buffer.alloc(0);
      }

      extend(chunk.subarray(start));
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
