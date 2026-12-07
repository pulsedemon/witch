import { randomUUID } from 'node:crypto';
import { errorMessage } from '../errors.js';
import type { Workspace } from '../memory/workspace.js';
import type { Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';

/** a native run that started with no turn open while idle: whether the worktree was clean at its start, undefined when that read failed, and the read once it settles. */
export interface NoTurnRun {
  clean: Promise<boolean | undefined>;
  read?: boolean;
  record: ConversationRecord;
  agent: string;
  /** the record's `notesRun` when the run's end named it as the notes' owner. */
  notes?: ConversationRecord['notesRun'];
}

interface Host {
  record(): ConversationRecord | undefined;

  workspace(): Workspace | undefined;

  /** whether a run starting now has the conversation to itself. */
  idle(): boolean;

  /** whether an operation holds the conversation. */
  busy(): boolean;

  /** saves the current record while its store is open. */
  save(): void;

  /** posts a warning while `workspace` is still the conversation's; `save` keeps it in the history. */
  warn(text: string, workspace: Workspace, save: boolean): void;

  label(agent: string): string;
}

/** what a finished run's save waits on, besides a turn or operation that settles the notes itself. */
export interface SaveHolders {
  outcome: 'completed' | 'unfinished';
  stopped: boolean;
  halted: boolean;
  paused: boolean;
  compacting: boolean;
  switching: boolean;
  snapshot: Pick<Snapshot, 'requests' | 'automatic' | 'pendingModel' | 'phase'>;
}

/** the first holder that keeps a finished run's notes from saving, worded as a notice gives it. */
export function saveHold(state: SaveHolders): string | undefined {
  const { snapshot } = state;

  if (state.outcome !== 'completed')
    return "the run didn't finish successfully";

  if (state.stopped) return 'a stop was asked during the run';

  if (state.halted) return 'an earlier failure or error is still unresolved';

  if (snapshot.requests.length) return 'a request is waiting for an answer';

  if (snapshot.automatic) return "Witch's automatic work is running";

  if (state.paused) return 'the conversation is paused';

  if (snapshot.pendingModel) return 'a model change is pending';

  if (state.compacting) return 'a compaction is pending';

  if (state.switching) return 'a usage-limit switch is pending';

  if (snapshot.phase !== 'idle')
    return `the conversation is in its ${snapshot.phase} phase`;
}

/** tracks runs Claude Code starts on its own, and which one alone wrote the pending notes recovery may accept. */
export class NoTurnRuns {
  current?: NoTurnRun;
  /** the record whose unsaved notes a notice already explained, until a run starts from clean memory. */
  private explained?: ConversationRecord;

  constructor(private readonly host: Host) {}

  /** reads whether the worktree is clean as a native run starts with no turn open, so its end can own every change. */
  started(): void {
    this.current = undefined;
    const record = this.host.record();
    const workspace = this.host.workspace();

    if (record) this.forget(record);

    if (!this.host.idle() || !record || record.activity || !workspace) return;

    const run: NoTurnRun = {
      // the notes wait for the next settlement, which recovers them
      clean: workspace.isClean().catch((error: unknown) => {
        this.host.warn(errorMessage(error), workspace, false);

        return undefined;
      }),
      record,
      agent: record.agent,
    };

    void run.clean.then((clean) => (run.read = clean));
    this.current = run;
  }

  /** takes the run that ended, naming it as the notes' owner when it started from memory read as clean; none while a turn or operation holds the conversation, since that settles the notes itself. */
  ended(): NoTurnRun | undefined {
    const run = this.current;
    this.current = undefined;

    if (run?.read) this.explained = undefined;

    if (
      !run ||
      run.record !== this.host.record() ||
      run.record.activity ||
      this.host.busy()
    )
      return;

    if (run.read) {
      run.record.notesRun = run.notes = { id: randomUUID(), agent: run.agent };
      this.host.save();
    }

    return run;
  }

  /** a held save leaves the run's notes in place; names why once they're there, unless a newer run took them. */
  held(run: NoTurnRun, reason: string): void {
    const workspace = this.host.workspace();

    if (!run.notes || !workspace) return;

    // a failed read leaves the notes to recovery like any other
    void workspace.isDirty().then(
      (dirty) => {
        if (!dirty || run.record.notesRun !== run.notes) return;

        this.explained = run.record;
        this.explain(run, reason, workspace);
      },
      () => {},
    );
  }

  /** a save that found memory unsaved at the run's start names that, unless a notice already explained those notes; a failed read reported itself. */
  dirtyStart(run: NoTurnRun): void {
    const workspace = this.host.workspace();

    if (run.read === false && workspace && this.explained !== run.record)
      this.explain(
        run,
        'memory already had unsaved changes when the run started',
        workspace,
      );
  }

  /** a refused save names why when it left notes behind. */
  async refused(run: NoTurnRun, reason: string): Promise<void> {
    const workspace = this.host.workspace();

    if (workspace && (await workspace.isDirty()))
      this.explain(run, reason, workspace);
  }

  private explain(run: NoTurnRun, reason: string, workspace: Workspace): void {
    if (run.record !== this.host.record()) return;

    this.host.warn(
      `${this.host.label(run.agent)}'s notes from its own run wait for recovery: ${reason}.`,
      workspace,
      true,
    );
  }

  /** a native start means pending notes may no longer be one run's alone, so recovery stops naming that run. */
  forget(record: ConversationRecord): void {
    if (!record.notesRun) return;

    delete record.notesRun;

    if (record === this.host.record()) this.host.save();
  }
}
