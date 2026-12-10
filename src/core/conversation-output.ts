import { randomUUID } from 'node:crypto';
import type { AgentEvent, ExhaustedLimit } from '../agents/types.js';
import { updateBackgroundActivity } from './background-activity.js';
import type { Snapshot } from './snapshot.js';
import {
  applyDisplayUpdate,
  type ConversationRecord,
  type DisplayUpdate,
} from './state.js';

interface OutputHost {
  snapshot(): Snapshot;

  record(): ConversationRecord | undefined;

  publish(update: Partial<Snapshot>): void;

  persist(update: DisplayUpdate & { at: string }): void;

  exhausted(runtime: string, cwd: string, limit: ExhaustedLimit): void;

  backgroundChanged(): void;
}

export class ConversationOutput {
  constructor(private readonly host: OutputHost) {}

  readonly launchEvent = (
    event: Extract<
      AgentEvent,
      { type: 'request' | 'request-resolved' | 'subagent' }
    >,
  ): void => {
    if (event.type === 'subagent')
      this.background(event, this.cwd(), event.subagent.run);
    else
      this.host.publish({
        requests:
          event.type === 'request'
            ? [...this.host.snapshot().requests, event.request]
            : this.host.snapshot().requests.filter(({ id }) => id !== event.id),
      });
  };

  readonly background = (
    event: Extract<AgentEvent, { type: 'subagent' | 'command' }>,
    cwd = this.cwd(),
    reportRun?: string,
  ): void => {
    if (event.type === 'subagent') {
      const { status, exhausted, runtime } = event.subagent;

      if (status === 'failed' && exhausted && runtime)
        this.host.exhausted(runtime, cwd, exhausted);
    }

    const update = updateBackgroundActivity(this.host.snapshot(), event, cwd);

    if (!update) return;

    this.host.publish(update.state);

    const reportRow =
      reportRun &&
      update.state.subagents?.find(({ run }) => run === reportRun)?.rows.end;

    for (const row of update.rows)
      this.display(row.id === reportRow ? { ...row, reportRun } : row);

    this.host.backgroundChanged();
  };

  readonly display = (update: DisplayUpdate, save = true): void => {
    if (
      update.cast &&
      this.host.snapshot().items.some(({ id }) => id === update.id)
    )
      return;

    const stamped = { ...update, at: new Date().toISOString() };

    this.host.publish({
      items: applyDisplayUpdate(this.host.snapshot().items, stamped),
    });

    if (save) this.host.persist(stamped);
  };

  /** returns a function that takes the row back out of the transcript. */
  readonly userRow = (text: string, images?: string[]): (() => void) => {
    const row = {
      id: randomUUID(),
      kind: 'user' as const,
      text,
      cwd: this.cwd(),
    };

    this.display({ ...row, ...(images && { images }) });

    return () => this.display({ ...row, text: '', retracted: true });
  };

  /** transient notices must not make an unused conversation resumable. */
  readonly notice = (
    text: string,
    {
      cwd = this.host.record()?.cwd ?? process.cwd(),
      save = true,
      warning,
    }: { cwd?: string; save?: boolean; warning?: true } = {},
  ): void => {
    this.display(
      {
        id: randomUUID(),
        kind: 'notice',
        text,
        cwd,
        ...(warning && { warning }),
      },
      save,
    );
  };

  private cwd(): string {
    const record = this.host.record();

    if (!record) throw new Error('No active conversation');

    return record.cwd;
  }
}
