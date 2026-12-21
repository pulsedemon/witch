import { errorMessage } from '../errors.js';
import type { MemoryConflict, Workspace } from '../memory/workspace.js';
import type { Recovery } from './snapshot.js';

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
  /** set while memory settles, when the session refuses the tool calls of a run that starts meanwhile. */
  active = false;
  /** the user interrupted under the active run, so nothing waits on that run again. */
  private released = false;
  private wake?: () => void;
  /** a settlement is waiting for a native run to end. */
  private waiting = false;
  private readonly reaches = new Set<() => void>();

  constructor(private readonly host: SettlementHost) {}

  /** the user's interrupt can't stop a run the agent started, so it stops the wait on it instead. true when such a run is active. */
  release(): boolean {
    if (!this.host.running() || !this.host.independent()) return false;

    if (this.released) return true;

    this.released = true;

    const unsubscribe = this.host.subscribe(() => {
      if (this.host.running()) return;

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
    while (host.running() && !this.released && !host.abandoned()) {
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

    this.active = true;

    try {
      const beside = host.running();

      return await work(beside, overlapped || beside);
    } finally {
      this.active = false;
    }
  }
}

/**
 * publish eligible commits and offer recovery for conflicts or remaining edits. a captured refusal can publish while
 * later edits are pending. `beside` an active run, ordinary publication waits for a later settlement, since it
 * rebases the worktree that run may be writing.
 */
export async function settleMemory(
  workspace: Workspace,
  beside = false,
): Promise<{ recovery?: Recovery; failure?: string }> {
  let dirty = false;
  let conflict: MemoryConflict | undefined;
  let failure: string | undefined;

  if (await workspace.exists()) {
    const status = await workspace.status();
    dirty = status.dirty;
    const base = status.ahead !== 0 ? await workspace.refusalBase() : undefined;

    if ((base || !(dirty || beside)) && status.ahead !== 0) {
      try {
        const result = await workspace.publish(base ?? null);

        if (result !== 'published') conflict = result;
      } catch (error) {
        failure = errorMessage(error);
      }

      if (base && !conflict) dirty = await workspace.isDirty();
    }

    // accept or keep mine would publish the markers a stuck rebase leaves
    if (await workspace.rebaseStopped())
      throw new Error('memory is stuck in a rebase that could not be aborted.');
  }

  const recovery: Recovery | undefined =
    dirty && !conflict
      ? {
          kind: 'pending',
          paths: [],
          diff: await workspace.diff(),
          root: workspace.root,
        }
      : conflict
        ? {
            kind: 'conflict',
            ...conflict,
            root: workspace.root,
          }
        : undefined;

  return { recovery, failure };
}

/** closing skips operation settlement, so publish any accepted recovery after the native writer stops. a conflict leaves the commit on its branch for the next open to settle. */
export async function publishOnClose(
  workspace?: Workspace,
): Promise<MemoryConflict | undefined> {
  if (!workspace || !(await workspace.exists())) return;

  const status = await workspace.status();

  if (status.ahead === 0) return;

  const base = await workspace.refusalBase();

  // a captured refusal publishes from its tree, whatever a later run left unsaved
  if (!base && status.dirty) return;

  const result = await workspace.publish(base ?? null);

  if (result !== 'published') return result;
}
