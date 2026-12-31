import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { previewIndex } from '../memory/index-files.js';
import type { Workspace } from '../memory/workspace.js';
import { notesMessage } from './activity.js';
import type { ConversationRecord } from './state.js';

interface Run {
  workspace: Workspace;
  record: ConversationRecord;
  agent: string;
  halt: number;
  start: number;
  owns: () => boolean;
  base: Promise<string | undefined>;
}

/** hands a successful independent run's save to the next writer admitted by the coordinator. save returns the saved run's start number. */
export class NoTurnRuns {
  private running?: Run;
  private completed?: Run;
  constructor(
    private readonly readFailed: (workspace: Workspace, error: unknown) => void,
  ) {}

  started(
    record: ConversationRecord,
    workspace: Workspace,
    halt: number,
    owns: () => boolean,
    start: number,
  ): void {
    this.clear();

    const base = workspace.status().then(
      ({ dirty, head }) => (dirty ? undefined : head),
      (error: unknown) => {
        this.readFailed(workspace, error);

        return undefined;
      },
    );

    workspace.baseline = base;

    this.running = {
      workspace,
      record,
      agent: record.agent,
      halt,
      start,
      owns,
      base,
    };
  }

  ended(outcome: 'completed' | 'unfinished', halt: number): void {
    const run = this.running;
    this.running = undefined;

    if (outcome === 'completed' && run?.halt === halt && run.owns())
      this.completed = run;
  }

  clear(): void {
    this.running = undefined;
    this.completed = undefined;
  }

  async save(
    record: ConversationRecord,
    workspace: Workspace,
    failed: (error: unknown) => void,
  ): Promise<number | undefined> {
    const run = this.completed;
    this.completed = undefined;

    if (
      !run ||
      run.record !== record ||
      run.workspace !== workspace ||
      !run.owns()
    )
      return;

    const base = await run.base;

    if (!base) return;

    const start = await workspace.status();

    if (start.head !== base || !run.owns()) return;

    if (!start.dirty) return run.start;

    const first = await previewIndex(workspace).catch(() => undefined);

    if (!first) return;

    if (!first.notes) {
      const current = await workspace.status();

      return current.head === base && !current.dirty && run.owns()
        ? run.start
        : undefined;
    }

    if (first.notes.previous !== base) return;

    const { notes, staged } = first;

    const baseTree = (
      await workspace.memory.git(workspace.root, [
        'rev-parse',
        base + '^{tree}',
      ])
    ).trim();

    if (staged !== baseTree && staged !== notes.tree) return;

    const current = await previewIndex(workspace).catch(() => undefined);

    if (
      current?.notes?.previous !== base ||
      current?.notes.tree !== notes.tree ||
      current.staged !== staged ||
      !run.owns()
    )
      return;

    // capture stages into a private index that replaces the live one only after HEAD moves
    const captured = await workspace.capture(run.owns).catch(() => undefined);

    if (captured?.previous !== base || captured.tree !== notes.tree) {
      if (captured?.index) await rm(captured.index.path, { force: true });

      return;
    }

    const written = await workspace
      .commitCaptured(
        captured,
        notesMessage(record, run.agent, randomUUID()),
        run.owns,
      )
      .then(
        () => true,
        (error: unknown) => {
          failed(error);

          return;
        },
      );

    return written && (await workspace.revision()) !== base
      ? run.start
      : undefined;
  }
}
