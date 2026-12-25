import { randomUUID } from 'node:crypto';
import { copyFile, open, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Memory } from './memory.js';
import type { Workspace } from './workspace.js';

/** a path for a scratch index in the worktree's git directory, which the caller removes. */
export async function temporaryIndex(
  memory: Memory,
  root: string,
): Promise<string> {
  const name = `witch-index-${randomUUID()}`;

  return resolve(
    root,
    (await memory.git(root, ['rev-parse', '--git-path', name])).trim(),
  );
}

async function liveIndex({ memory, root }: Workspace): Promise<string> {
  return resolve(
    root,
    (await memory.git(root, ['rev-parse', '--git-path', 'index'])).trim(),
  );
}

/** works on a copy of the live index, since even write-tree takes its lock and rewrites it. */
export async function previewIndex(workspace: Workspace) {
  const { memory, root } = workspace;
  const index = await temporaryIndex(memory, root);

  try {
    await copyFile(await liveIndex(workspace), index);
    const env = { GIT_INDEX_FILE: index };
    const staged = (await memory.git(root, ['write-tree'], { env })).trim();

    return { staged, notes: await workspace.capture(undefined, env) };
  } finally {
    await rm(index, { force: true });
  }
}

/** swaps in `tree` only while the live index still holds `expected`, holding git's own lock so no stage lands between. */
export async function replaceIndex(
  workspace: Workspace,
  expected: string,
  tree: string,
): Promise<boolean> {
  const { memory, root } = workspace;
  const index = await liveIndex(workspace);
  const copy = await temporaryIndex(memory, root);

  const lock = await open(`${index}.lock`, 'wx').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;

    throw error;
  });

  if (!lock) return false;

  const env = { GIT_INDEX_FILE: copy };
  let replaced = false;

  try {
    await copyFile(index, copy);

    if ((await memory.git(root, ['write-tree'], { env })).trim() !== expected)
      return false;

    await memory.git(root, ['read-tree', tree], { env });
    await lock.writeFile(await readFile(copy));
    await rename(`${index}.lock`, index);
    replaced = true;

    return true;
  } finally {
    try {
      await lock.close();
    } finally {
      await Promise.all([
        rm(copy, { force: true }),
        // after the rename the lock path may already be another process's
        !replaced && rm(`${index}.lock`, { force: true }),
      ]);
    }
  }
}
