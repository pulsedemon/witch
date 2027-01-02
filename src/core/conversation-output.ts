import { randomUUID } from 'node:crypto';
import type { AgentEvent, ExhaustedLimit } from '../agents/types.js';
import {
  expireFamiliarExit,
  familiarExitGraceMs,
  updateBackgroundActivity,
} from './background-activity.js';
import type { Snapshot } from './snapshot.js';
import { StartupRequests } from './startup-requests.js';
import {
  applyDisplayUpdate,
  type ConversationRecord,
  type DisplayUpdate,
} from './state.js';
import {
  answerNotice,
  type PeerRequest,
} from './coordination/peer-requests.js';
import { checkLabel, type Repair } from './repository/pr-repair.js';
import type { MergeFollowup } from './repository/merge-continuation.js';
import type { ReviewBatch } from './review/feedback-receipts.js';

export interface TurnNotice {
  requests?: readonly PeerRequest[];
  review?: ReviewBatch;
  repair?: Repair;
  merge?: MergeFollowup;
}

export function turnNotice(
  prompt: string,
  { requests, review, repair, merge }: TurnNotice,
): string {
  if (requests) return answerNotice(requests);

  if (review)
    return `Handling ${review.items.length} review findings on #${review.pullRequest.number}.`;

  if (repair) {
    if (repair.failed)
      return `Repairing failed checks on #${repair.pullRequest.number}: ${repair.failed.map((check) => checkLabel(check)).join(', ')}.`;

    if (repair.blocked)
      return `Repairing the blocked merge on #${repair.pullRequest.number} into ${repair.pullRequest.base}.`;

    return `Repairing the conflict on #${repair.pullRequest.number} with ${repair.pullRequest.base}.`;
  }

  if (merge)
    return merge.release?.only
      ? `Releasing finished work for #${merge.pullRequest.number}.`
      : `Continuing after #${merge.pullRequest.number} merged.`;

  return prompt;
}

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

  readonly sessionEvent = (
    event: Extract<
      AgentEvent,
      { type: 'request' | 'request-resolved' | 'requests-changed' | 'subagent' }
    >,
  ): void => {
    if (event.type === 'subagent')
      this.background(event, this.cwd(), event.subagent.run);
    else {
      const { requests } = this.host.snapshot();

      this.host.publish({
        requests:
          event.type === 'request'
            ? [...requests, event.request]
            : event.type === 'requests-changed'
              ? StartupRequests.change(requests, event)
              : requests.filter(({ id }) => id !== event.id),
      });
    }
  };

  /** the last command leaving the list can free a task release that was waiting on it. */
  readonly unlisted = (commands: Snapshot['unlistedCommands']): void => {
    if (!commands.length && !this.host.snapshot().unlistedCommands.length)
      return;

    this.host.publish({ unlistedCommands: commands });

    if (!commands.length) this.host.backgroundChanged();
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

    const snapshot = this.host.snapshot();
    const update = updateBackgroundActivity(snapshot, event, cwd);

    if (event.type === 'subagent') {
      const { id } = event.subagent;
      const end = update?.state.exitingFamiliars?.get(id);

      if (end && end !== snapshot.exitingFamiliars?.get(id))
        setTimeout(() => {
          this.applyBackground(
            expireFamiliarExit(this.host.snapshot(), id, end, cwd),
          );
        }, familiarExitGraceMs).unref();
    }

    this.applyBackground(update, reportRun);
  };

  private applyBackground(
    update: ReturnType<typeof updateBackgroundActivity>,
    reportRun?: string,
  ): void {
    if (!update) return;

    this.host.publish(update.state);

    const reportRow =
      reportRun &&
      update.state.subagents?.find(({ run }) => run === reportRun)?.rows.end;

    for (const row of update.rows)
      this.display(row.id === reportRow ? { ...row, reportRun } : row);

    this.host.backgroundChanged();
  }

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
  readonly userRow = (
    text: string,
    images?: string[],
    id: string = randomUUID(),
  ): (() => void) => {
    const row = {
      id,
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
