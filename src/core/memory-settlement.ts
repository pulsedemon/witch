import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { previewIndex } from '../memory/index-files.js';
import { printable } from '../memory/names.js';
import { errorMessage, Refusal } from '../errors.js';
import { openWithoutSymlinks } from '../persistence/open-file.js';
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
  /** refuses unowned tool calls during worktree changes and settlement. */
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

    const beside = host.running();

    return this.marked(() => work(beside, overlapped || beside));
  }

  /** unlike publication, a reset cannot run beside a writer even after an interrupt. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.host.running() || this.host.abandoned())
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

/** git lists a nested repository as one entry, but discard removes all its files. */
async function unreadable(workspace: Workspace, error: unknown, index: string) {
  const hash = createHash('sha256').update(index);
  const unchecked: string[] = [];
  const root = await realpath(workspace.root);

  async function visit(path: string) {
    const file = join(root, path);
    hash.update(JSON.stringify(path));

    try {
      const stat = await lstat(file, { bigint: true });
      hash.update(`${stat.ino}:${stat.mode}:${stat.size}:${stat.ctimeNs}\n`);

      if (stat.isDirectory()) {
        for (const name of (await readdir(file)).sort()) {
          if (!path && name === '.git') continue;

          await visit(join(path, name));
        }
      } else if (stat.isFile()) {
        // a FIFO or symlink swapped in after lstat must not block or redirect the read
        const handle = await openWithoutSymlinks(
          file,
          constants.O_RDONLY | constants.O_NONBLOCK,
        );

        try {
          const opened = await handle.stat({ bigint: true });

          if (
            !opened.isFile() ||
            opened.ino !== stat.ino ||
            opened.dev !== stat.dev
          )
            throw new Error(`Replaced while reading: ${path}`);

          const contents = createHash('sha256');

          for await (const chunk of handle.createReadStream({
            autoClose: false,
          }))
            contents.update(chunk as Buffer);

          hash.update(contents.digest());
        } finally {
          await handle.close();
        }
      } else if (!stat.isSymbolicLink()) unchecked.push(path);
    } catch (cause) {
      hash.update(errorMessage(cause));
      unchecked.push(path);
    }
  }

  await visit('');
  const reason = printable(errorMessage(error));

  const diff = await workspace
    .diff()
    .catch((cause: unknown) => printable(errorMessage(cause)));

  return {
    identity: hash.digest('hex'),
    discardOnly: true,
    confirmDiscard: true,
    diff: [
      `Cannot read pending notes: ${reason}`,
      ...unchecked.map((path) => 'Unchecked: ' + printable(path || '.')),
      diff,
    ].join('\n'),
  };
}

export async function capturePending(workspace: Workspace) {
  const { staged, notes } = await previewIndex(workspace);
  const previous = notes?.previous ?? (await workspace.revision());

  return {
    notes,
    staged,
    previous,
    identity: [previous, staged, notes?.tree].join(':'),
  };
}

export async function pendingNotes(workspace: Workspace) {
  const { root, memory } = workspace;

  try {
    const { notes, staged, previous, identity } =
      await capturePending(workspace);

    if (!notes) {
      const stagedDiff = await workspace.diff({ previous, tree: staged });

      if (!stagedDiff && !(await workspace.isDirty())) return;

      return {
        identity,
        discardOnly: true,
        diff: `Only staged changes remain. Discard to clear them.\n\n${stagedDiff}`,
      };
    }

    const stagedPaths = (
      await memory.git(root, [
        'diff',
        '--name-only',
        '--no-renames',
        '-z',
        previous,
        staged,
      ])
    )
      .split('\0')
      .filter(Boolean);

    // staged versions the worktree still matches commit unchanged
    const replaced = stagedPaths.length
      ? await workspace.patch([staged, notes.tree], stagedPaths)
      : '';

    const diff = await workspace.diff(notes);

    return {
      identity,
      diff: replaced
        ? `${diff}\n\nStaged versions that Accept replaces with the worktree's:\n${replaced}`
        : diff,
    };
  } catch (error) {
    const index = await memory.git(root, ['ls-files', '--stage', '-z']);
    const fallback = await unreadable(workspace, error, index);

    const stagedDiff = await workspace
      .patch(['--cached'])
      .catch((cause: unknown) => printable(errorMessage(cause)));

    return {
      ...fallback,
      diff: stagedDiff
        ? fallback.diff +
          '\n\nStaged changes that will be discarded:\n' +
          stagedDiff
        : fallback.diff,
    };
  }
}

/** each workspace's recovery as last settled, so the next preview of one that still waits takes over its key. */
const waiting = new WeakMap<Workspace, Recovery>();
const keys = new WeakMap<Recovery, object>();

/**
 * the same object for every preview settlement returns of one recovery, until the preview's content changes or the
 * recovery is settled. the previews themselves are new objects each time, which the recovery view's key guard needs.
 */
export const recoveryKey = (recovery: Recovery): object =>
  keys.get(recovery) ?? recovery;

/**
 * publish eligible commits and offer recovery for conflicts or remaining edits. a captured refusal can publish while
 * later edits are pending. `beside` an active run, ordinary publication waits for a later settlement, since it
 * rebases the worktree that run may be writing.
 */
export async function settleMemory(
  workspace: Workspace,
  beside = false,
  editing = false,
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
        const result = await workspace.publish(
          base ?? null,
          editing ? undefined : workspace.memory.reconcile,
        );

        if (result !== 'published') conflict = result;
      } catch (error) {
        failure = errorMessage(error);
      }

      if (!conflict) dirty = await workspace.isDirty();
    }

    // accept or keep mine would publish the markers a stuck rebase leaves
    if (await workspace.rebaseStopped())
      throw new Error('memory is stuck in a rebase that could not be aborted.');
  }

  // a preview beside a writer still binds decisions, which wait for the writer at admission
  const pending =
    dirty && !conflict ? await pendingNotes(workspace) : undefined;

  const recovery: Recovery | undefined = pending
    ? {
        kind: 'pending',
        paths: [],
        ...pending,
        root: workspace.root,
      }
    : conflict
      ? {
          kind: 'conflict',
          ...conflict,
          root: workspace.root,
        }
      : undefined;

  const previous = waiting.get(workspace);

  if (recovery) {
    keys.set(
      recovery,
      previous && isDeepStrictEqual(previous, recovery)
        ? recoveryKey(previous)
        : {},
    );

    waiting.set(workspace, recovery);
  } else waiting.delete(workspace);

  return { recovery, failure };
}

/** what the agent is told while a recovery waits for the user's decision, since Witch runs it no turn that could say so. */
export function recoveryNotice({ kind, paths, root }: Recovery): string {
  // a name can hold a comma or a line break, which JSON keeps apart from the next name and from the instructions
  const where = paths.length
    ? ` Conflicting paths, as a JSON array: ${JSON.stringify(paths.map((path) => join(root, path)))}.`
    : '';

  const cause =
    kind === 'conflict'
      ? `Witch couldn't publish your memory notes: they conflict with another conversation's.${where}`
      : 'Memory notes in this conversation were left unsaved.';

  return `${cause} Your user settles this in Witch's memory recovery, and until then Witch runs no turn and takes no /review request in this conversation. Write no memory notes meanwhile, leave commits that need a /review unpushed without requesting one again, finish the work that needs neither, and say in your reply that memory recovery blocks the rest.`;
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
