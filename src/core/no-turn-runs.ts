import { randomUUID } from 'node:crypto';
import type { Workspace } from '../memory/workspace.js';
import type { ConversationRecord } from './state.js';

/** a native run that started with no turn open while idle: whether the worktree was clean at its start, that read once it settles, and whether a stop was asked since. */
export interface NoTurnRun {
  clean: Promise<boolean>;
  read?: boolean;
  stopped: boolean;
  record: ConversationRecord;
  agent: string;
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
}

/** tracks runs Claude Code starts on its own, and which one alone wrote the pending notes recovery may accept. */
export class NoTurnRuns {
  current?: NoTurnRun;

  constructor(private readonly host: Host) {}

  /** reads whether the worktree is clean as a native run starts with no turn open, so its end can own every change. */
  started(): void {
    this.current = undefined;
    const record = this.host.record();
    const workspace = this.host.workspace();

    if (record) this.forget(record);

    if (!this.host.idle() || !record || record.activity || !workspace) return;

    const run: NoTurnRun = {
      clean: (async () =>
        (await workspace.exists()) && !(await workspace.isDirty()))().catch(
        () => false,
      ),
      stopped: false,
      record,
      agent: record.agent,
    };

    void run.clean.then((clean) => (run.read = clean));
    this.current = run;
  }

  /** takes the run that ended, naming it as the notes' owner when it started from memory read as clean and nothing else holds the conversation. */
  ended(): NoTurnRun | undefined {
    const run = this.current;
    this.current = undefined;

    if (
      run?.read === true &&
      run.record === this.host.record() &&
      !run.record.activity &&
      !this.host.busy()
    ) {
      run.record.notesRun = { id: randomUUID(), agent: run.agent };
      this.host.save();
    }

    return run;
  }

  /** a native start means pending notes may no longer be one run's alone, so recovery stops naming that run. */
  forget(record: ConversationRecord): void {
    if (!record.notesRun) return;

    delete record.notesRun;

    if (record === this.host.record()) this.host.save();
  }
}
