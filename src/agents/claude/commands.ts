import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import type { ControlBinding } from '../../persistence/control.js';
import { beforeDeadline } from '../../persistence/coordination.js';
import {
  addFamiliar,
  admitFamiliar,
  admitted,
  blocksSwitch,
  boundMarker,
  carriesOnly,
  launchesPlanReview,
  planReviewPrefix,
  checkReporting,
  createFamiliar,
  findFamiliar,
  pendingFamiliarVerifications,
  respondFamiliar,
} from '../familiar-report.js';
import { FamiliarRun } from '../familiar-requests.js';
import { planReviewForm } from './review-hold.js';
import { terminateGraceMs } from '../shutdown.js';
import type {
  FamiliarAction,
  FamiliarOutcome,
  FamiliarSlot,
  ReviewScope,
} from '../familiar-report.js';
import type {
  AgentEvent,
  SessionOptions,
  TaskStatus,
  UserResponse,
} from '../types.js';

const exitNotificationMs = 5 * terminateGraceMs;

const missingExit =
  'Claude left the command out of its background list without reporting its exit.';

const reportedFailure = 'Claude reported that the command failed.';

const planReviewFailure =
  'Claude reported a failure for the plan review command.';

export interface ClaudeTaskControl {
  getTaskOutput(taskId: string): Promise<unknown>;

  backgroundTasks(toolUseId: string): Promise<boolean>;

  stopTask(taskId: string): Promise<void>;
}

interface Command {
  id: string;
  run?: string;
  parent?: string;
  toolUse?: string;
  description: string;
  background: boolean;
  listed: boolean;
  /** failed marks a failed update without detail, which waits for the notification's summary. */
  exitWait?: { timer: NodeJS.Timeout; failed: boolean };
  /** a list can precede the start it omits, so a never-listed command stays running until this deadline. */
  unlisted?: NodeJS.Timeout;
  exitUnconfirmed?: boolean;
  status: TaskStatus;
  startedAt: number;
  familiars: FamiliarSlot[];
}

function ended(entry: Command): boolean {
  return entry.status !== 'running' || entry.exitWait?.failed === true;
}

function running(entry: Command): boolean {
  return entry.status === 'running' && !entry.exitWait;
}

const taskOutput = z.object({ output: z.string() });

/** native task membership owns the brew, including while the familiars it reports run. */
export class ClaudeCommands {
  private readonly entries = new Map<string, Command>();
  /** the Bash calls whose command does nothing but launch a familiar, by tool use id. */
  private readonly launches = new Set<string>();
  /** the Bash calls whose command is a bare plan-review launch, which a review hold admits. */
  private readonly planReviews = new Set<string>();
  switching?: (id: string, startedAt: number) => boolean;

  /** a command that only launched familiars Witch owns leaves them running past the switch. */
  get blocksSwitch(): boolean {
    return [...this.entries.values()].some(
      (entry) =>
        entry.background &&
        entry.status === 'running' &&
        !(
          this.carries(entry) &&
          entry.familiars.every(({ familiar }) => familiar?.owner)
        ) &&
        entry.familiars.some(blocksSwitch),
    );
  }

  private stopped = false;
  private closing = false;
  private finalizing?: ReturnType<typeof pendingFamiliarVerifications>;

  constructor(
    private readonly query: ClaudeTaskControl,
    private readonly binding: ControlBinding | undefined,
    private readonly session: () => string,
    private readonly knownParent: (id: string) => boolean,
    private readonly emit: (event: AgentEvent) => void,
    /** the session's familiar prefix, the cleanup that watches its Claude familiars' native children, and its review hold. */
    private readonly processes?: {
      abort?: AbortController;
      prefix?: string;
    } & Pick<
      SessionOptions,
      'familiarCleanup' | 'familiarOwner' | 'reviewHold'
    > &
      Partial<Pick<SessionOptions, 'cwd'>>,
  ) {}

  /**
   * throws under a review hold: a familiar's command runs in the background, where it could change the held files after the
   * review reads them again. a bare plan-review launch can't, so it passes, and waits while its tool use is unknown.
   */
  private launchable(action: FamiliarAction, entry: Command): boolean {
    const hold = this.processes?.reviewHold?.();

    if (!hold?.names.length) return true;

    if (action.kind === 'familiar-register' && action.planReview) {
      if (entry.toolUse === undefined) return false;

      if (this.planReviews.has(entry.toolUse)) return true;

      if (planReviewPrefix(this.processes?.prefix, this.processes?.cwd))
        throw new Error(planReviewForm(hold));
    }

    throw new Error(
      `A /review is reading ${hold.names.join(', ')}. Launch this familiar once it ends, since its command could change those files after the review reads them again.`,
    );
  }

  receive(message: SDKMessage): void {
    if (message.session_id !== this.session()) return;

    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type !== 'tool_use' || block.name !== 'Bash') continue;

        const command = String(
          (block.input as { command?: unknown }).command ?? '',
        );

        const { prefix } = this.processes ?? {};

        if (carriesOnly(command, prefix)) this.launches.add(block.id);

        if (
          launchesPlanReview(
            command,
            planReviewPrefix(prefix, this.processes?.cwd),
          )
        )
          this.planReviews.add(block.id);
      }

      return;
    }

    if (message.type !== 'system') return;

    // buffered exits still settle switching brews and can overturn a plan review
    if (
      this.stopped &&
      message.subtype !== 'task_updated' &&
      message.subtype !== 'task_notification'
    )
      return;

    if (
      message.subtype === 'task_started' &&
      message.task_type === 'local_bash'
    ) {
      this.start({
        id: message.task_id,
        run: message.run_id,
        parent: message.parent_task_id,
        toolUse: message.tool_use_id,
        description: message.description,
        background: message.is_backgrounded === true,
      });
    } else if (message.subtype === 'background_tasks_changed') {
      const listed = new Set<string>();

      for (const task of message.tasks) {
        if (task.task_type !== 'local_bash') continue;

        const entry = this.start({
          id: task.task_id,
          run: task.run_id,
          parent: task.parent_task_id,
          description: task.description,
          background: true,
        });

        // a stale run's listing must not hide the current run's omission
        if (entry) listed.add(task.task_id);

        if (entry && !entry.exitWait?.failed) {
          entry.listed = true;
          clearTimeout(entry.unlisted);
          entry.unlisted = undefined;

          if (entry.exitWait) {
            clearTimeout(entry.exitWait.timer);
            entry.exitWait = undefined;
            this.publish(entry);
          }
        }
      }

      for (const entry of this.entries.values()) {
        if (!entry.background || listed.has(entry.id)) continue;

        const dropped = entry.listed;
        entry.listed = false;

        if (entry.status !== 'running' || entry.exitWait) continue;

        // Claude can report the exit after dropping the command from the list.
        if (dropped) this.awaitExit(entry, false);
        else entry.unlisted ??= this.exitDeadline(entry);
      }
    } else if (
      message.subtype === 'task_updated' ||
      message.subtype === 'task_notification'
    ) {
      const entry = this.entries.get(message.task_id);

      if (!entry || this.late(entry, message.run_id)) return;

      if (message.subtype === 'task_notification') {
        const zeroExit =
          !!message.run_id &&
          message.run_id === entry.run &&
          message.summary ===
            `Background command "${entry.description}" completed (exit code 0)`;

        this.end(
          entry,
          // a later notification that does not confirm the zero exit contradicts it
          entry.status !== 'running' &&
            !(message.status === 'completed' && zeroExit)
            ? 'failed'
            : message.status,
          zeroExit,
          message.summary,
        );
      } else {
        const { status, error, is_backgrounded: background } = message.patch;

        // the notification that follows carries the failure summary
        if (
          status === 'failed' &&
          !error?.trim() &&
          entry.background &&
          entry.status === 'running'
        ) {
          const familiars = admitted(entry.familiars);

          for (const familiar of familiars)
            if (!familiar.planReview) familiar.owner?.awaitingFailedExit?.();

          if (!entry.exitWait) this.awaitExit(entry, true);
          else {
            entry.exitWait.failed = true;
            this.publish(entry);
          }

          // a plan review fails now so a later wrapper report keeps the failure; other familiars stay listed until the exit
          for (const familiar of familiars)
            if (familiar.planReview) familiar.end('failed', reportedFailure);
            else familiar.endInteraction();

          return;
        }

        if (background && !entry.background) {
          entry.background = true;
          this.publish(entry);
        }

        if (
          (status === 'completed' &&
            !admitted(entry.familiars).some(
              (familiar) => familiar.planReview,
            )) ||
          status === 'failed' ||
          status === 'killed'
        )
          this.end(
            entry,
            // a kill reported after the command ended contradicts its exit
            status !== 'killed'
              ? status
              : entry.status === 'running'
                ? 'stopped'
                : 'failed',
            false,
            error,
          );
      }
    }
  }

  private awaitExit(entry: Command, failed: boolean): void {
    // a never-listed command keeps its omission deadline
    const timer = entry.unlisted ?? this.exitDeadline(entry);
    entry.unlisted = undefined;
    entry.exitWait = { timer, failed };
    this.publish(entry);
  }

  /** ends the command as failed if Claude reports no exit within the deadline. */
  private exitDeadline(entry: Command): NodeJS.Timeout {
    return this.deadline(() =>
      this.end(
        entry,
        'failed',
        false,
        entry.exitWait?.failed ? undefined : missingExit,
        !entry.exitWait?.failed,
      ),
    );
  }

  /** the timer runs outside the adapter's read loop, so a failure in it aborts the session. */
  private deadline(expire: () => void): NodeJS.Timeout {
    return setTimeout(() => {
      try {
        expire();
      } catch (cause) {
        if (!this.processes?.abort) throw cause;

        this.processes.abort.abort(new Error(errorMessage(cause), { cause }));
      }
    }, exitNotificationMs).unref();
  }

  private late(entry: Command, run: string | undefined): boolean {
    return Boolean(run && entry.run && run !== entry.run);
  }

  private start(
    input: Omit<Command, 'listed' | 'status' | 'startedAt' | 'familiars'>,
  ): Command | undefined {
    const previous = this.entries.get(input.id);

    if (previous?.run && input.run && input.run < previous.run) return;

    if (
      previous &&
      (!input.run || !previous.run || input.run === previous.run)
    ) {
      previous.run ??= input.run;
      previous.parent ??= input.parent;
      const carried = this.carries(previous);
      const shown = previous.background;
      previous.toolUse ??= input.toolUse;
      previous.background ||= input.background;
      // a listing can precede the start that names the command's tool call, which is what makes it a carrier
      const confirmed = !carried && this.carries(previous);

      if (!shown || confirmed) this.publish(previous);

      if (confirmed && !ended(previous))
        for (const familiar of admitted(previous.familiars))
          familiar.owner?.carrierRegistered?.(previous.toolUse);

      return previous;
    }

    if (previous) this.end(previous, 'stopped');

    const entry: Command = {
      ...input,
      listed: false,
      status: 'running',
      startedAt: Date.now(),
      familiars: [],
    };

    this.entries.set(entry.id, entry);
    this.publish(entry);

    return entry;
  }

  /** whether the command's Bash call does nothing but launch a familiar. */
  private carries(entry: Command): boolean {
    return entry.toolUse !== undefined && this.launches.has(entry.toolUse);
  }

  private publish(entry: Command, error?: string): void {
    if (!entry.background) return;

    const familiars = admitted(entry.familiars).map(
      ({ subagent }) => subagent.id,
    );

    this.emit({
      type: 'command',
      command: {
        id: entry.id,
        description: entry.description,
        status: entry.status,
        startedAt: entry.startedAt,
        ...(error && { error }),
        ...(entry.exitWait && { awaitingExit: true }),
        ...(entry.exitWait?.failed && { failure: reportedFailure }),
        ...(familiars.length ? { familiars } : {}),
        ...(familiars.length &&
          this.carries(entry) && { carrier: true as const }),
      },
    });
  }

  private end(
    entry: Command,
    status: Exclude<TaskStatus, 'running'>,
    zeroExit = false,
    detail?: string,
    /** a deadline ended it with no exit report from Claude. */
    timedOut = false,
  ): void {
    // a late exit clears the memory veto even though the brew already ended on screen.
    entry.exitUnconfirmed = timedOut;

    if (entry.status !== 'running') {
      if (status === 'failed')
        for (const familiar of admitted(entry.familiars))
          familiar.end('failed', detail || planReviewFailure);

      return;
    }

    // plan reviews already failed with the fallback when Claude reported the failure
    let settled = false;

    if (entry.exitWait?.failed) {
      if (status !== 'failed' || !detail?.trim()) {
        detail = reportedFailure;
        settled = true;
      }

      status = 'failed';
    }

    const error = status === 'failed' && detail?.trim() ? detail : undefined;
    clearTimeout(entry.exitWait?.timer);
    clearTimeout(entry.unlisted);
    entry.exitWait = undefined;
    entry.unlisted = undefined;
    entry.status = status;

    const failure = [
      'Claude did not confirm a successful zero exit for the plan review command.',
      detail,
    ]
      .filter(Boolean)
      .join('\n');

    for (const familiar of admitted(entry.familiars)) {
      if (familiar.planReview) {
        if (!settled)
          familiar.end(
            status === 'completed' && !zeroExit ? 'failed' : status,
            failure,
          );
      } else if (timedOut) familiar.end('stopped');
      else familiar.end(status, detail);
    }

    this.publish(entry, error);

    if (!entry.background) this.entries.delete(entry.id);
  }

  async report(
    action: FamiliarAction,
    deadline: number,
    scope?: ReviewScope,
  ): Promise<FamiliarOutcome> {
    checkReporting(deadline, !this.stopped && !this.closing && !!this.binding);

    if (
      action.kind === 'familiar-register' &&
      !findFamiliar(this.entries.values(), action)
    ) {
      for (const entry of this.entries.values()) {
        if (ended(entry) || !(entry.background || entry.toolUse)) continue;

        const { output } = taskOutput.parse(
          await beforeDeadline(this.query.getTaskOutput(entry.id), deadline),
        );

        checkReporting(
          deadline,
          !this.stopped && !this.closing && !!this.binding,
        );

        if (this.entries.get(entry.id) !== entry || ended(entry)) continue;

        const lines = output.split('\n').slice(0, -1);

        if (entry.background) {
          for (const line of lines) {
            const marker = boundMarker(line, this.binding!);

            if (marker) addFamiliar(entry.familiars, marker);
          }
        } else if (
          entry.toolUse &&
          lines.some(
            (line) => boundMarker(line, this.binding!)?.run === action.run,
          )
        ) {
          this.launchable(action, entry);

          // the move arrives as task_updated, and a later poll admits the familiar once its command no longer blocks
          await beforeDeadline(
            this.query.backgroundTasks(entry.toolUse),
            deadline,
          );

          checkReporting(
            deadline,
            !this.stopped && !this.closing && !!this.binding,
          );
        }
      }
    }

    const found = findFamiliar(this.entries.values(), action);

    if (!found) return { kind: 'familiar-pending' };

    const { entry, slot } = found;

    const {
      prefix,
      familiarCleanup: cleanup,
      familiarOwner: owner,
    } = this.processes ?? {};

    return admitFamiliar(
      slot,
      ended(entry),
      action,
      (action) => {
        if (!this.launchable(action, entry))
          return { kind: 'familiar-pending' };

        return createFamiliar(
          action,
          owner,
          prefix,
          this.binding,
          this.carries(entry) ? entry.toolUse : undefined,
          (emit = this.emit) =>
            new FamiliarRun(
              action,
              emit,
              entry.parent && this.knownParent(entry.parent)
                ? entry.parent
                : undefined,
              scope,
              prefix && cleanup ? { prefix, cleanup } : undefined,
            ),
        );
      },
      () => this.publish(entry),
    );
  }

  get unconfirmedExit(): boolean {
    for (const entry of this.entries.values())
      if (entry.exitUnconfirmed) return true;

    return false;
  }

  /** an exit wait still guards the checkout but must not suppress a native run's completion. */
  backgroundRunning(onlyBackground = true): boolean {
    for (const entry of this.entries.values())
      if (
        onlyBackground
          ? entry.background && running(entry)
          : entry.status === 'running'
      )
        return true;

    return false;
  }

  respond(id: string, response: UserResponse): boolean {
    return respondFamiliar(this.entries.values(), id, response);
  }

  /** `queryOpen` is false once an interrupt closed the query, which then rejects every stop request. */
  async close(queryOpen = true): Promise<void> {
    this.closing = true;
    const requested = new Set<Command>();
    const results: PromiseSettledResult<void>[] = [];

    // a brew first listed while the stop requests are pending needs its own
    while (queryOpen) {
      const next = [...this.entries.values()].filter(
        (entry) =>
          !requested.has(entry) &&
          running(entry) &&
          (admitted(entry.familiars).some(({ owner }) => !owner?.released) ||
            this.switching?.(entry.id, entry.startedAt)),
      );

      if (!next.length) break;

      for (const entry of next) requested.add(entry);

      results.push(
        ...(await Promise.allSettled(
          next.map(async (entry) => {
            // a brew that ends while its stop is pending leaves tracking, but its stop failure is still the switch's
            const switching = this.switching?.(entry.id, entry.startedAt);

            try {
              await this.query.stopTask(entry.id);
            } catch (error) {
              // switching brews without a native exit get an unconfirmed row
              if (!switching) throw error;
            }
          }),
        )),
      );
    }

    await this.stop();

    for (const result of results)
      if (result.status === 'rejected') throw result.reason;
  }

  stop(): Promise<void> | undefined {
    if (this.stopped) return this.finalizing?.done;

    this.stopped = true;
    this.finalizing = pendingFamiliarVerifications(this.entries.values());

    const reviews = new Set(
      [...this.entries.values()].filter(
        (entry) =>
          ended(entry) &&
          admitted(entry.familiars).some(({ planReview }) => planReview),
      ),
    );

    for (const entry of this.entries.values()) {
      // a switch keeps running reviewers for an exit record that can still verify a receipt
      const reviewing =
        !!this.switching &&
        entry.status === 'running' &&
        admitted(entry.familiars).some(({ planReview }) => planReview);

      if (reviewing || this.switching?.(entry.id, entry.startedAt)) {
        clearTimeout(entry.exitWait?.timer);
        clearTimeout(entry.unlisted);
        reviews.add(entry);
      } else this.end(entry, 'stopped');
    }

    // an ended plan review stays until the stream closes, since a buffered record can still contradict its exit
    for (const [id, entry] of this.entries)
      if (!reviews.has(entry)) this.entries.delete(id);

    return this.finalizing?.done;
  }

  /** once the native stream has closed, no exit record can arrive for the reviewers stop kept. */
  async streamClosed(): Promise<void> {
    for (const entry of this.entries.values())
      for (const familiar of admitted(entry.familiars))
        if (familiar.planReview) familiar.end('stopped');

    await pendingFamiliarVerifications(this.entries.values())?.done;
  }

  failPendingVerifications(): void {
    void this.stop();
    this.finalizing?.fail();
    // a buffered zero exit after stop starts a receipt read the earlier snapshot lacks
    pendingFamiliarVerifications(this.entries.values())?.fail();
  }
}
