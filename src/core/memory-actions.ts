import { aborted } from '../errors.js';
import { main } from '../memory/names.js';
import type { Memory, MemoryScope } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import type { editInVSCode } from './editor.js';

/** the revision one memory UI action reads, resolved once so a publish mid-action can't move it. */
export interface MemoryView {
  revision: string;
  scope: MemoryScope;
  /** the conversation's worktree, for links, while it holds this revision. */
  root?: string;
}

export async function memoryView(
  memory: Memory,
  workspace: Workspace,
  cwd: string,
): Promise<MemoryView> {
  const revision = await memory.resolve(main);
  const scope = await memory.scopePaths(cwd);

  // an idle worktree stays where its last turn left it, behind anything published since, and a dirty one shows draft bytes
  const linked =
    (await workspace.isClean()) && (await workspace.revision()) === revision;

  return { revision, scope, ...(linked ? { root: workspace.root } : {}) };
}

/** leaves the edit for settlement if it is interrupted or another writer takes over. */
export async function editNote(
  workspace: Workspace,
  note: string,
  editFile: typeof editInVSCode,
  signal: AbortSignal,
  ownsWrites: () => boolean,
): Promise<boolean> {
  const accept = () => !signal.aborted && ownsWrites();
  const file = await workspace.prepareNote(note, accept);

  try {
    await editFile(file, signal);
  } catch (error) {
    if (!signal.aborted || !aborted(error)) throw error;
  }

  await workspace.commit('chore(memory): save edited notes', accept);

  return accept();
}
