import { aborted } from '../errors.js';
import { main } from '../memory/names.js';
import type { Memory, MemoryScope } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import type { editInVSCode } from './editor.js';
import { memoryAttribution } from './prompts.js';
import type { Recovery } from './snapshot.js';
import type { ConversationRecord } from './state.js';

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

  // an idle worktree stays where its last turn left it, behind anything published since
  const linked =
    (await workspace.exists()) && (await workspace.revision()) === revision;

  return { revision, scope, ...(linked ? { root: workspace.root } : {}) };
}

/** applies the user's recovery decision; discarding makes every native session reread memory. */
export async function recoverMemory(
  workspace: Workspace,
  conversation: ConversationRecord,
  kind: Recovery['kind'] | undefined,
  decision: 'accept' | 'discard' | 'keep',
): Promise<void> {
  if (kind === 'conflict') {
    if (decision === 'keep') await workspace.keepMine();
    else if (decision === 'discard') await workspace.discardMine();
    else throw new Error('Keep your memory changes or discard them.');
  } else {
    if (decision === 'accept') {
      const activity =
        conversation.activity?.kind === 'refusal'
          ? undefined
          : conversation.activity;

      const run = activity ? undefined : conversation.notesRun;
      const owns = () => !run || conversation.notesRun === run;

      const message = (origin?: { agent: string; id: string }) => {
        const actor =
          conversation.activity?.kind === 'memory-edit'
            ? 'manual'
            : (origin?.agent ?? 'manual');

        return `chore(memory): recover ${actor} changes\n\n${memoryAttribution(origin ? conversation.id : 'manual', origin?.id ?? 'manual')}`;
      };

      if (run?.refusalTree !== undefined) {
        const notes = await workspace.capture(owns);

        if (notes) {
          // a stale record after a crash cannot claim another tree or a second commit for the same refusal
          const matches =
            notes.tree === run.refusalTree &&
            (!conversation.activity ||
              notes.previous === conversation.activity.baseRevision) &&
            !(await workspace.refusalBase());

          await workspace.commitCaptured(
            notes,
            message(matches ? run : undefined),
            undefined,
            matches,
          );
        }
      } else await workspace.commit(message(activity ?? run), owns);
    } else if (decision === 'discard') await workspace.discardPending();
    else throw new Error('Accept these memory changes or discard them.');

    delete conversation.activity;
    delete conversation.notesRun;
  }

  if (decision === 'discard')
    for (const reference of Object.values(conversation.sessions))
      delete reference.deliveredRevision;
}

/** false when an interrupt lands before the editor opens or closes it while open, either way leaving the edit uncommitted. */
export async function editNote(
  workspace: Workspace,
  note: string,
  editFile: typeof editInVSCode,
  signal: AbortSignal,
): Promise<boolean> {
  const file = await workspace.prepareNote(note);

  try {
    await editFile(file, signal);
  } catch (error) {
    if (!signal.aborted || !aborted(error)) throw error;
  }

  if (signal.aborted) return false;

  await workspace.commit('chore(memory): save edited notes');

  return true;
}
