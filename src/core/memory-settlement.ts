import { errorMessage } from '../errors.js';
import type { MemoryConflict, Workspace } from '../memory/workspace.js';
import type { Recovery } from './snapshot.js';

/** publish clean memory while `publish` allows it, and retain unfinished writes or conflicting accepted history for recovery. */
export async function settleMemory(
  workspace: Workspace,
  publish = () => true,
): Promise<{ recovery?: Recovery; failure?: string }> {
  let dirty = false;
  let conflict: MemoryConflict | undefined;
  let failure: string | undefined;

  if (await workspace.exists()) {
    const status = await workspace.status();
    dirty = status.dirty;
    const base = status.ahead !== 0 ? await workspace.refusalBase() : undefined;

    if ((base || !dirty) && status.ahead !== 0 && publish())
      try {
        const result = base
          ? await workspace.publishRefusal(base)
          : await workspace.publish();

        if (base) dirty = await workspace.isDirty();

        if (result !== 'published') conflict = result;
      } catch (error) {
        failure = errorMessage(error);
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

/** closing skips operation settlement, so publish any accepted recovery after the native writer stops. */
export async function publishOnClose(workspace?: Workspace): Promise<void> {
  if (!workspace || !(await workspace.exists())) return;

  const status = await workspace.status();

  if (!status.dirty && status.ahead !== 0) await workspace.publish();
}
