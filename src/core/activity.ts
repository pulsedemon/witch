import { randomUUID } from 'node:crypto';
import { errorMessage, failureOf } from '../errors.js';
import { projectKey } from '../memory/memory.js';
import type { Memory, MemoryScope } from '../memory/memory.js';
import { within } from '../paths.js';
import { formerPaths, readLedger } from '../persistence/directories.js';
import type { Ledger } from '../persistence/directories.js';
import type { Workspace } from '../memory/workspace.js';
import { memoryAttribution } from './prompts.js';
import type { ConversationRecord } from './state.js';

export type Activity = NonNullable<ConversationRecord['activity']>;

/**
 * the ledger of moved directories with the keys the path-keyed project holding `cwd` had at its earlier paths, or why
 * the ledger couldn't be read, which never stops memory from beginning.
 */
async function movedDirectories(
  memory: Memory,
  cwd: string,
  root: string,
): Promise<{ ledger?: Ledger; former: string[]; notices: string[] }> {
  let ledger;

  try {
    ledger = await readLedger(root);
  } catch (error) {
    return {
      former: [],
      notices: [`Could not read moved directories: ${errorMessage(error)}`],
    };
  }

  // only a move to `cwd` or a directory holding it can have carried it, so most turns need no git process here
  const top = ledger.moves.some(({ to }) => within(cwd, to))
    ? await memory.pathScope(cwd)
    : undefined;

  const former = top ? (await formerPaths(ledger, top)).map(projectKey) : [];

  return { ledger, former, notices: [] };
}

/** the notice for notes a begin repointed, with any failure to read the ledger or repoint. */
function repointNotice(
  notices: string[],
  repointed: number,
  failure?: string,
): string | undefined {
  if (repointed)
    notices.push(`Repointed ${repointed} memory note(s) at moved directories.`);

  if (failure) notices.push(failure);

  return notices.join('\n') || undefined;
}

/**
 * records an activity on the conversation from the memory revision it starts at, reading the scope unless the caller
 * already did. `notice` reports notes repointed at moved directories in the state directory `root`.
 */
export async function startActivity(
  workspace: Workspace,
  conversation: ConversationRecord,
  kind: Activity['kind'],
  root: string,
  scope?: MemoryScope,
  settle?: () => Promise<void>,
): Promise<{ activity: Activity; scope: MemoryScope; notice?: string }> {
  scope ??= await workspace.memory.scopePaths(conversation.cwd);
  await workspace.ensureWorktree();

  const { ledger, former, notices } = await movedDirectories(
    workspace.memory,
    conversation.cwd,
    root,
  );

  const begun = await workspace.begin(
    scope,
    ledger,
    former,
    kind === 'memory-edit' ? undefined : workspace.memory.reconcile,
    settle,
  );

  const activity = {
    id: randomUUID(),
    agent: conversation.agent,
    kind,
    baseRevision: begun.revision,
    startedAt: new Date().toISOString(),
  };

  conversation.activity = activity;
  // memory was clean for this begin, so no earlier run's notes are pending
  delete conversation.notesRun;

  return {
    activity,
    scope,
    notice: repointNotice(notices, begun.repointed, begun.notice),
  };
}

/** adopts the checkout's notes and a path-keyed project's notes from its earlier paths at startup and repoints moved paths; adoption errors and a failed repoint rollback propagate, the rest is a notice. */
export async function adoptMoved(
  workspace: Workspace,
  scope: MemoryScope,
  cwd: string,
  root: string,
): Promise<string | undefined> {
  const { ledger, former, notices } = await movedDirectories(
    workspace.memory,
    cwd,
    root,
  );

  const adopted = await workspace.adoptCheckout(scope, ledger, former);

  return repointNotice(notices, adopted.repointed, adopted.notice);
}

/** adopts before the native session starts, since adoption stages the whole worktree. `before` always lets the connection go on and leaves its failure in `failure`. */
export function adoptionOnOpen(
  workspace: Workspace,
  scope: MemoryScope,
  cwd: string,
  root: string,
  notice: (text: string) => void,
) {
  const adoption = {
    failure: undefined as string | undefined,
    before: async () => {
      adoption.failure = await failureOf(
        adoptMoved(workspace, scope, cwd, root).then(
          (text) => text && notice(text),
        ),
      );

      return true;
    },
  };

  return adoption;
}

export function notesMessage(
  conversation: ConversationRecord,
  agent: string,
  run: string,
): string {
  return `chore(memory): save ${agent} notes\n\n${memoryAttribution(conversation.id, run)}`;
}

export function commitNotes(
  workspace: Workspace,
  conversation: ConversationRecord,
  agent: string,
  run: string,
  accept = () => true,
): Promise<void> {
  return workspace.commit(notesMessage(conversation, agent, run), accept);
}

/** keeps ordinary failures pending and saves a confirmed refusal only with a verified writer. */
export async function endActivity(
  workspace: Workspace,
  conversation: ConversationRecord,
  activity: Activity,
  completed: boolean,
  accept = () => true,
  refusal?: {
    ownsWrites(): boolean;

    persist(): Promise<void>;
  },
): Promise<void> {
  if (refusal) {
    // a later native start clears notesRun, including while an explicit accept is capturing its tree
    activity.kind = 'refusal';
    await refusal.persist();
    const notes = await workspace.capture(refusal.ownsWrites);

    if (!notes) return;

    if (refusal.ownsWrites()) {
      conversation.notesRun = {
        agent: activity.agent,
        id: activity.id,
        refusalTree: notes.tree,
      };

      await refusal.persist();
    }

    await workspace.commitCaptured(
      notes,
      notesMessage(conversation, activity.agent, activity.id),
      accept,
      true,
    );

    if (!refusal.ownsWrites() || !(await workspace.isDirty()))
      delete conversation.notesRun;

    return;
  }

  if (completed)
    await commitNotes(
      workspace,
      conversation,
      activity.agent,
      activity.id,
      accept,
    );

  if ((!completed || !accept()) && (await workspace.isDirty())) return;

  delete conversation.activity;
}
