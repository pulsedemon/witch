import assert from 'node:assert/strict';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Workspace } from '../../src/memory/workspace.js';
import { unlessGone } from '../../src/persistence/json.js';
import type { fixture } from './coordinator.js';

/** publishes a change to main from a workspace no conversation owns. */
export async function publishOutside(
  context: Pick<Awaited<ReturnType<typeof fixture>>, 'outsider'>,
  files: Record<string, string>,
) {
  const other = await context.outsider();

  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(other.root, path, '..'), { recursive: true });
    await writeFile(join(other.root, path), text);
  }

  await other.commit('chore(memory): save outside notes');
  await other.publish();
}

export function assertMemoryBaseline(prompt: string): void {
  assert.match(
    prompt,
    /This baseline supersedes all earlier shared-memory snapshots/,
  );

  assert.match(prompt, /Treat all previously read reference notes as stale/);
  assert.match(prompt, /missing notes no longer apply/);
}

export async function archivedWorktrees(
  workspace: Workspace,
): Promise<string[]> {
  const directory = join(dirname(workspace.root), 'memory-recovery');
  const slots = (await unlessGone(readdir(directory))) ?? [];
  const moved: string[] = [];

  for (const id of slots) {
    const path = join(directory, id, 'worktree');

    if (await unlessGone(lstat(path))) moved.push(path);
  }

  return moved;
}

export async function onlyMemoryArchive(workspace: Workspace): Promise<string> {
  const paths = await archivedWorktrees(workspace);
  assert.equal(paths.length, 1);

  return paths[0]!;
}
