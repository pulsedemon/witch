import { errorMessage, Refusal } from '../errors.js';
import { main } from '../memory/names.js';
import {
  archiveMemory,
  markMemoryArchiveShown,
  pendingMemoryArchives,
} from '../memory/recovery-archive.js';
import type { Workspace } from '../memory/workspace.js';
import type { Reconcile } from '../memory/reconcile.js';
import type { MemoryScope } from '../memory/memory.js';
import { LockedElsewhere, type StateStore } from '../persistence/store.js';
import { stagedSession, type ConversationRecord } from './state.js';

interface SettlementHost {
  /** whether a native run is active. */
  running(): boolean;

  /** whether no Witch turn's input started the active run, so no stop ends it. */
  independent(): boolean;

  /** whether settlement is off: the coordinator is closing or the native session's shutdown is unconfirmed. */
  abandoned(): boolean;

  subscribe(listener: () => void): () => void;
}

/** keeps a run Claude Code started on its own from writing notes under the Git work that settles them. */
export class MemorySettlement {
  /** refuses unowned tool calls during worktree changes and settlement. */
  active = false;
  /** the user interrupted under the active run, so nothing waits on that run again. */
  private released = false;
  private wake?: () => void;
  /** a settlement is waiting for a native run to end. */
  private waiting = false;
  private readonly reaches = new Set<() => void>();
  private exiting?: Promise<unknown>;

  constructor(private readonly host: SettlementHost) {}

  get hasWriter(): boolean {
    return !!this.exiting || this.host.running();
  }

  trackExit(
    exit: Promise<unknown>,
    stopped: () => void,
    failed: (error: unknown) => void,
  ): void {
    this.exiting = exit;

    void exit.then(() => {
      if (this.exiting !== exit) return;

      this.exiting = undefined;
      stopped();
    }, failed);
  }

  /** the user's interrupt can't stop a run the agent started, so it stops the wait on it instead. true when such a run is active. */
  release(): boolean {
    if (!this.hasWriter || !this.host.independent()) return false;

    if (this.released) return true;

    this.released = true;

    const unsubscribe = this.host.subscribe(() => {
      if (this.hasWriter) return;

      this.released = false;
      unsubscribe();
    });

    this.wake?.();

    return true;
  }

  /** settles with `work`, or sooner once a settlement waits for a native run, since a stop is over by then and the run can outlast it. */
  async reached(work?: Promise<unknown>): Promise<void> {
    if (this.waiting) return;

    const reach = Promise.withResolvers<void>();
    this.reaches.add(reach.resolve);

    try {
      await Promise.race([work, reach.promise]);
    } finally {
      this.reaches.delete(reach.resolve);
    }
  }

  /**
   * runs `work` once no native run is active, or `beside` the run the user's interrupt released the wait on; undefined
   * when settlement is off by then. `overlapped` when a run no turn started was active meanwhile, which may have
   * written among the notes left unsaved.
   */
  async run<T>(
    work: (beside: boolean, overlapped: boolean) => Promise<T>,
  ): Promise<T | undefined> {
    const { host } = this;
    let overlapped = false;

    // no await between the last check and the mark, so a run starting now meets the refusal
    while (this.hasWriter && !this.released && !host.abandoned()) {
      this.waiting = true;
      overlapped ||= host.independent();

      for (const reach of this.reaches) reach();

      await new Promise<void>((resolve) => {
        const woken = () => {
          unsubscribe();
          resolve();
        };

        const unsubscribe = host.subscribe(woken);
        this.wake = woken;
      });
    }

    this.waiting = false;

    if (host.abandoned()) return;

    const beside = this.hasWriter;

    return this.marked(() => work(beside, overlapped || beside));
  }

  /** unlike publication, a reset cannot run beside a writer even after an interrupt. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.hasWriter || this.host.abandoned())
      throw new Refusal(
        'Wait for the native run to finish before changing memory',
      );

    return this.marked(work);
  }

  private async marked<T>(work: () => Promise<T>): Promise<T> {
    this.active = true;

    try {
      return await work();
    } finally {
      this.active = false;
    }
  }
}

export class MemoryPublicationError extends Error {}

async function publishMemory(
  workspace: Workspace,
  receipt: string | null,
  reconcile?: Reconcile,
) {
  return workspace.publish(receipt, reconcile, true).catch((error: unknown) => {
    throw new MemoryPublicationError(errorMessage(error), { cause: error });
  });
}

/** settles committed saves and preserves drafts while the caller owns the memory writer gate. */
export async function settleMemory(
  workspace: Workspace,
  beside = false,
  deterministic = false,
  conversation?: ConversationRecord,
  sessionScope?: MemoryScope,
): Promise<boolean> {
  if (beside) {
    if (await workspace.exists()) {
      const base = await workspace.refusalBase();

      if (base)
        await publishMemory(
          workspace,
          base,
          deterministic ? undefined : workspace.memory.reconcile,
        );
    }

    return false;
  }

  const writer = {
    activity: conversation?.activity?.id,
    notesRun: conversation?.notesRun?.id,
  };

  const refusalTree = conversation?.notesRun?.refusalTree;

  // a refused capture may be durable in state before its commit reaches the ref.
  if (refusalTree) {
    await workspace.memory.git(workspace.memory.root, [
      'update-ref',
      `refs/witch/memory-captures/${workspace.id}/${refusalTree}`,
      refusalTree,
    ]);
  }

  if (!(await workspace.repairWorktree(writer))) {
    if (conversation) clearMemoryActivity(conversation, false);

    return false;
  }

  const reconciliation = deterministic ? undefined : workspace.memory.reconcile;

  for (let attempt = 0; attempt < 5; attempt++) {
    const { head, dirty, ahead } = await workspace.status();
    const receipt = await workspace.refusalBase();

    if (dirty) {
      await archiveMemory(workspace, { head, revision: head }, writer);

      continue;
    }

    if (receipt || ahead !== 0) {
      const result = await publishMemory(
        workspace,
        receipt ?? null,
        reconciliation,
      );

      if (result !== 'published') {
        const accepted = await workspace.memory.resolve(main);

        // accepted memory moved after the conflict, so publication may apply cleanly now
        if (result.identity !== accepted && attempt < 4) continue;

        await archiveMemory(
          workspace,
          { head: await workspace.revision(), revision: accepted },
          writer,
        );

        continue;
      }
    }

    await workspace.alignSettledRefusal();

    if (await workspace.isDirty()) continue;

    const archived = (await pendingMemoryArchives(workspace)).length > 0;

    if (archived) await workspace.refreshAccepted();

    // alignment can remove the last file under a directory granted to the live session.
    if (sessionScope) await workspace.prepare(sessionScope);

    if (conversation) clearMemoryActivity(conversation, archived);

    return archived;
  }

  throw new Error('Memory kept changing during settlement');
}

function clearMemoryActivity(
  conversation: ConversationRecord,
  archived: boolean,
) {
  delete conversation.pendingNotes;
  delete conversation.notesRun;
  delete conversation.activity;

  if (archived) {
    for (const reference of Object.values(conversation.sessions))
      delete reference.deliveredRevision;

    const staged = stagedSession(conversation);

    if (staged) delete staged.deliveredRevision;

    if (conversation.handoff?.previousSession)
      delete conversation.handoff.previousSession.deliveredRevision;
  }
}

/** displays one transient notice per archive and records it only after display. */
export function memoryArchiveNotices(
  notice: (text: string) => void,
  closed: () => boolean,
) {
  const shown = new Set<string>();

  const display = async (workspace: Workspace, opening?: () => boolean) => {
    for (const id of await pendingMemoryArchives(workspace)) {
      if (closed()) return;

      if (opening?.()) return 'retry' as const;

      const key = `${workspace.id}/${id}`;

      if (!shown.has(key)) {
        notice(`Memory archive ${key} kept locally. Using accepted memory.`);
        shown.add(key);
      }

      await markMemoryArchiveShown(workspace, id);
    }
  };

  return async (
    workspace: Workspace,
    inactive?: StateStore,
    opening?: () => boolean,
  ) => {
    if (closed()) return;

    try {
      // reclaim an inactive source so two launchers cannot announce the same archive.
      const files = await inactive?.claim(
        workspace.id,
        opening ? 'recovery' : undefined,
      );

      try {
        return await display(workspace, opening);
      } finally {
        await files?.close();
      }
    } catch (error) {
      if (error instanceof LockedElsewhere || closed()) return;

      if (opening) throw error;

      notice(`Could not record memory archive notice: ${errorMessage(error)}`);
    }
  };
}
