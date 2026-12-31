import { setTimeout as delay } from 'node:timers/promises';
import { inspectRunner } from '../agents/familiar-process.js';
import type {
  FamiliarAction,
  FamiliarOutcome,
} from '../agents/familiar-report.js';
import { familiarRunVariable } from '../agents/familiar-runtime.js';
import type { FamiliarRun } from '../agents/familiar-requests.js';
import {
  beforeDeadline,
  graceDeadline,
  joinStops,
  NativeStopTimeout,
  signalGroup,
  stopDeadline,
  terminateGraceMs,
} from '../agents/shutdown.js';
import type {
  AgentEvent,
  FamiliarOwner,
  UserResponse,
} from '../agents/types.js';
import { errorMessage } from '../errors.js';
import type { ControlBinding, ControlOutcome } from '../persistence/control.js';
import { checkDeadline } from '../persistence/coordination.js';
import {
  processesWithEnvironment,
  processTable,
  runsBefore,
} from '../persistence/process.js';
import type { ProcessRow } from '../persistence/process.js';
import type { ConversationRecord, ProcessIdentity } from './state.js';

type Origin = Pick<ControlBinding, 'conversation' | 'activation'>;

export type OwnedFamiliarEvent = Extract<
  AgentEvent,
  { type: 'request' | 'request-resolved' | 'requests-changed' | 'subagent' }
>;

interface Owned {
  run: FamiliarRun;
  runner: ProcessIdentity;
  origin: Origin;
  /** the conversation the run was admitted in, which takes its report. */
  record: ConversationRecord;
  delivery: AbortController;
  /** the runner and every other process in its group have exited. */
  gone: Promise<void>;
  exited?: true;
  stopping: AbortController;
  /** group members identified by report, marker or a shared group with a known process. */
  known: Set<string>;
  /** a runtime switch holds the run: `pending` while its source session is still connected, `taken` once Witch left it. */
  released?: 'pending' | 'taken';
  /** the carrying command ended, so its source session has the command's output. */
  ended?: true;
  /** the conversation closed, cleared or changed. */
  closed?: true;
  sent?: { signal: NodeJS.Signals; killAt: number };
  deadline?: number;
  runnerGone?: true;
  stopError?: unknown;
  delivered?: true;
  /** the transcript row of the run's end, which marks its report as one Witch delivers. */
  endRow?: string;
  /** the native tool call of the command that did nothing but launch the run, whose output is the wrapper's alone. */
  tool?: string;
  /** eligibility before the receipt, or the wake's sequence after it. */
  carrierWake?: boolean | number;
  awaitingFailedExit?: true;
  receiptAccepted?: boolean;
}

interface Inspection {
  result?: { runner: ProcessIdentity } | { error: string };
}

const watchMs = 1000;
const stoppingMs = 50;
/** between reads of the whole process table while a group the runner left is stopped. */
const membersMs = 250;
const running = ({ run }: Owned) => run.subagent.status === 'running';

function signaled(owned: Owned, signal: NodeJS.Signals) {
  delete owned.stopError;

  owned.sent = {
    signal,
    killAt: owned.sent?.killAt ?? graceDeadline(owned.deadline ?? Infinity),
  };
}

/** a stop Witch could not confirm, which leaves a process that can still write. */
class FamiliarStopTimeout extends NativeStopTimeout {
  constructor(name: string, group: number, cause?: unknown) {
    super();

    this.message =
      cause === undefined || cause instanceof NativeStopTimeout
        ? `The familiar ${name} has not stopped: processes of its group ${group} still run.`
        : `Witch could not confirm that the familiar ${name} stopped, so processes of its group ${group} may still run: ${errorMessage(cause)}`;
  }
}

const identityKey = ({ pid, started }: ProcessIdentity) => `${pid} ${started}`;

/**
 * what one read of the process table shows of the group `runner` leads: whether the runner is `alive`, the group's other
 * live `members`, and whether they are `verified` as the run's. a group's id goes to no new group while one of its
 * processes lives, so the runner's own row or a member in `known` vouches for every row beside it. another process with the
 * runner's pid means the group emptied, so nothing of it is left.
 */
export function groupOf(
  rows: readonly ProcessRow[],
  runner: ProcessIdentity,
  known: ReadonlySet<string>,
): { alive: boolean; members: ProcessRow[]; verified: boolean } {
  const leader = rows.find(({ pid }) => pid === runner.pid);

  if (leader && leader.started !== runner.started)
    return { alive: false, members: [], verified: true };

  const alive = !!leader && !leader.zombie;

  const members = rows.filter(
    ({ pid, pgid, zombie }) =>
      pgid === runner.pid && pid !== runner.pid && !zombie,
  );

  return {
    alive,
    members,
    // an exited runner its parent has yet to reap still holds the id
    verified:
      !!leader || members.some((member) => known.has(identityKey(member))),
  };
}

/**
 * the familiars whose wrappers left their commands' process trees, which the session that launched them cannot stop.
 * Witch tracks each wrapper's process group as a job, answers its mailbox whatever session is live, stops it when its
 * command ends first or the conversation does, and delivers its report once a runtime switch took it from its session.
 */
export class OwnedFamiliars implements FamiliarOwner {
  /** each registering run's inspection, so its repeated polls start only one. */
  private readonly inspections = new Map<string, Inspection>();
  private readonly owned = new Map<string, Owned>();
  private readonly registrations = new Map<
    string,
    NodeJS.Timeout | undefined
  >();
  /** the runtime switch attempts holding the released runs, since a replaced attempt ends after its replacement began. */
  private holds = 0;
  unblockedCarriers = 0;
  publishingAdmission = false;

  constructor(
    /** undefined while no connected session can launch a familiar. */
    private readonly record: () => ConversationRecord | undefined,
    /** `record` is the conversation the event belongs to. returns the transcript row of a run's end. */
    private readonly publish: (
      event: OwnedFamiliarEvent,
      record: ConversationRecord,
    ) => string | undefined,
    /** marks a run's end `row`, and the row of the `tool` call that only launched it, as a report Witch delivers itself, so the agent reads it through that delivery alone. */
    private readonly mark: (
      row: string | undefined,
      run: string,
      tool: string | undefined,
      record: ConversationRecord,
    ) => void,
    private readonly track: (
      group: number,
      stopped: (signal: NodeJS.Signals) => void,
      exit: Promise<unknown>,
    ) => void | (() => void),
    private readonly deliver: (
      record: ConversationRecord,
      name: string,
      report: string,
      signal: AbortSignal,
    ) => Promise<void>,
    private readonly failed: (error: unknown) => void,
    private readonly canInterrupt?: () => boolean,
    private readonly registrationSettled?: () => void,
  ) {}

  get admitting(): boolean {
    return this.registrations.size > 0;
  }

  /** a detached wrapper retries pending replies with the same deadline. keep admission open between polls. */
  registration(run: string, deadline: number) {
    clearTimeout(this.registrations.get(run));
    this.registrations.set(run, undefined);

    return (outcome: ControlOutcome | undefined) => {
      if (outcome?.kind === 'familiar-pending') {
        const timer = setTimeout(
          () => this.registered(run, false),
          deadline - Date.now(),
        );

        this.registrations.set(run, timer.unref());

        return;
      }

      this.registered(
        run,
        outcome?.kind === 'familiar-registered' && !!outcome.owned,
      );
    };
  }

  get registering(): boolean {
    return [...this.owned.values()].some(
      (item) =>
        typeof item.carrierWake === 'boolean' && !item.closed && running(item),
    );
  }

  get awaitingCarrierExit(): boolean {
    return [...this.owned.values()].some(
      (item) =>
        item.awaitingFailedExit &&
        item.receiptAccepted !== false &&
        !item.closed &&
        item.released !== 'taken',
    );
  }

  get switchWaiting(): boolean {
    return this.registering || this.awaitingCarrierExit;
  }

  carrierWakeSince(sequence: number): boolean {
    return [...this.owned.values()].some(
      (item) =>
        typeof item.carrierWake === 'number' &&
        item.carrierWake > sequence &&
        !item.closed,
    );
  }

  /** a worker can start and finish before the host sees the wrapper's acknowledgement. */
  cancelCarrierWakes(): void {
    for (const item of this.owned.values()) {
      if (item.carrierWake === true) item.carrierWake = false;
      else if (typeof item.carrierWake === 'number') delete item.carrierWake;
    }
  }

  armCarrierWakes(): void {
    if (!this.registering || !this.canInterrupt?.()) return;

    for (const item of this.owned.values())
      if (item.carrierWake === false) item.carrierWake = true;
  }

  private registered(run: string, accepted: boolean): void {
    this.registrations.delete(run);
    const item = this.owned.get(run);

    if (item) {
      item.receiptAccepted = accepted;

      if (
        accepted &&
        item.carrierWake === true &&
        !item.closed &&
        running(item)
      )
        item.carrierWake = ++this.unblockedCarriers;
      else if (typeof item.carrierWake === 'boolean') delete item.carrierWake;
    }

    this.registrationSettled?.();
  }

  get running(): boolean {
    return [...this.owned.values()].some(
      (owned) =>
        !owned.closed &&
        (owned.tool === undefined || owned.receiptAccepted !== false) &&
        running(owned),
    );
  }

  private find(id: string): Owned | undefined {
    const owned = this.owned.get(id.slice(id.indexOf('/') + 1));

    return owned?.run.subagent.id === id ? owned : undefined;
  }

  owns(id: string): boolean {
    return !!this.find(id);
  }

  /** whether a runtime switch holds the familiar, so its source session's close leaves its row alone. */
  released(id: string): boolean {
    return !!this.find(id)?.released;
  }

  /** whether `id` is a request of a released familiar, which its source session's close must not clear. */
  requested(id: string): boolean {
    return !!this.asker(id)?.released;
  }

  /** the run a forwarded request's id names. */
  private asker(id: string): Owned | undefined {
    return this.owned.get(/^familiar\/([^/]+)\//.exec(id)?.[1] ?? '');
  }

  verify(
    action: Extract<FamiliarAction, { kind: 'familiar-register' }>,
    prefix: string,
  ): 'pending' | ProcessIdentity {
    const { run, pid, carrier, runtime } = action;

    if (pid === undefined || carrier === undefined)
      throw new Error(
        'A detached familiar registers with its pid and the command it left.',
      );

    const inspection = this.inspections.get(run);

    if (!inspection) {
      const started: Inspection = {};
      this.inspections.set(run, started);

      inspectRunner(pid, carrier, run, prefix, runtime).then(
        (runner) => {
          // the process that started the runner still runs, so the next poll reads again
          if (runner) started.result = { runner };
          else this.inspections.delete(run);
        },
        (error: unknown) => {
          started.result = { error: errorMessage(error) };
        },
      );

      return 'pending';
    }

    if (!inspection.result) return 'pending';

    this.inspections.delete(run);

    if ('error' in inspection.result) throw new Error(inspection.result.error);

    return inspection.result.runner;
  }

  own(
    run: FamiliarRun,
    runner: ProcessIdentity,
    origin: Origin,
    tool?: string,
  ): void {
    const record = this.record();

    if (!record) throw new Error('No connected session can launch a familiar.');

    const gone = Promise.withResolvers<void>();

    const owned: Owned = {
      run,
      runner,
      origin,
      record,
      delivery: new AbortController(),
      gone: gone.promise,
      stopping: new AbortController(),
      known: new Set(),
      ...(tool !== undefined && { tool }),
    };

    run.owner = {
      carrierRegistered: (confirmedTool) => {
        if (confirmedTool !== undefined) owned.tool = confirmedTool;

        if (owned.tool === undefined || owned.closed || !running(owned)) return;

        const eligible = !!this.canInterrupt?.();

        if (owned.receiptAccepted === undefined) owned.carrierWake = eligible;
        else if (
          owned.receiptAccepted &&
          eligible &&
          confirmedTool !== undefined
        ) {
          owned.carrierWake = ++this.unblockedCarriers;
          this.registrationSettled?.();
        }
      },
      awaitingFailedExit: () => this.awaitingFailedExit(owned),
      get released() {
        return !!owned.released;
      },
      commandEnded: () => this.commandEnded(owned),
      native: (child) => owned.known.add(identityKey(child)),
    };

    this.owned.set(run.subagent.run!, owned);

    const forget = this.track(
      runner.pid,
      (signal) => {
        signaled(owned, signal);
        owned.stopping.abort();
      },
      gone.promise,
    );

    // the watch rejects only after it found the group gone
    void this.watch(owned)
      .catch(this.failed)
      .finally(() => {
        forget?.();
        gone.resolve();
      });
  }

  private awaitingFailedExit(owned: Owned): void {
    if (owned.ended || owned.released === 'taken') return;

    delete owned.carrierWake;
    owned.awaitingFailedExit = true;
  }

  private commandEnded(owned: Owned): void {
    delete owned.carrierWake;
    delete owned.awaitingFailedExit;

    // leaving the source session ends every command it ran
    if (owned.released === 'taken') return;

    owned.ended = true;

    // nothing else stops a wrapper outside the process tree of a command that ended before its report
    if (!owned.released && running(owned))
      void this.stop(owned).catch(this.failed);

    this.forget(owned);
  }

  /** drops a run whose processes are gone once nothing can still ask for its report. */
  private forget(owned: Owned): void {
    const id = owned.run.subagent.run!;

    // a switch attempt that still holds the run can yet take it and deliver its report
    if (
      owned.exited &&
      (owned.closed ||
        owned.released === 'taken' ||
        (owned.ended && !owned.released)) &&
      this.owned.get(id) === owned
    )
      this.owned.delete(id);
  }

  /** waits out the runner and the processes it left in its group, then settles a run that never sent its last report. */
  private async watch(owned: Owned): Promise<void> {
    const {
      runner,
      known,
      stopping: { signal: stopped },
    } = owned;

    const { name, run } = owned.run.subagent;

    const pause = () =>
      stopped.aborted
        ? delay(stoppingMs, undefined, { ref: false })
        : delay(watchMs, undefined, {
            ref: false,
            signal: stopped,
          }).catch(() => {});

    const look = () =>
      processTable({ timeout: watchMs * 5 }).then(
        (rows) => groupOf(rows, runner, known),
        () => undefined,
      );

    for (;;) {
      // a failed read says nothing about the runner
      const group = await look();

      // an exited runner its parent has yet to reap still vouches for the members beside it, and can be reaped by the next look
      if (group?.verified)
        for (const member of group.members) known.add(identityKey(member));

      if (group && !group.alive) break;

      await pause();
    }

    owned.runnerGone = true;
    delete owned.stopError;
    const terminated = new Set<string>();
    const refused = new Set<string>();
    const kill = performance.now() + terminateGraceMs;
    const late = stopDeadline();
    let reported = false;

    // the natives a runner started share its group, and a runner killed alone leaves them writing
    for (;;) {
      // a failed read says nothing about the group
      const left = await look();

      if (left?.members.length === 0) break;

      // after a requested stop, members the runner left get SIGKILL without a grace of their own
      const signal =
        stopped.aborted || performance.now() >= kill ? 'SIGKILL' : 'SIGTERM';

      // the runner may have died between spawning its child and reporting it. require a fresh group read
      // alongside the marked identity before signaling anyone.
      if (left && !left.verified) {
        const deadline = performance.now() + watchMs;

        const marked = await processesWithEnvironment(
          left.members.map(({ pid }) => pid),
          `${familiarRunVariable}=${run!}`,
          watchMs,
        ).catch(() => undefined);

        for (const member of left.members)
          if (
            marked?.has(member.pid) &&
            (await runsBefore(member, deadline).catch(() => false))
          ) {
            known.add(identityKey(member));

            break;
          }
      }

      for (const member of left?.verified ? left.members : []) {
        const key = identityKey(member);
        known.add(key);

        if (signal === 'SIGTERM' && terminated.has(key)) continue;

        try {
          // a lookup that stalls or fails leaves the member for the next read, and the others their turn in this one
          const alive = await runsBefore(
            member,
            performance.now() + watchMs,
          ).catch(() => undefined);

          if (alive === undefined) continue;

          terminated.add(key);

          if (alive) process.kill(member.pid, signal);
        } catch (error) {
          // the member stays in the group, which keeps the job until a later read finds it gone
          if (
            (error as NodeJS.ErrnoException).code !== 'ESRCH' &&
            !refused.has(key)
          ) {
            refused.add(key);
            this.failed(error);
          }
        }
      }

      if (!reported && !stopped.aborted && performance.now() >= late) {
        reported = true;
        this.failed(new FamiliarStopTimeout(name, runner.pid));
      }

      await delay(membersMs, undefined, { ref: false });
    }

    owned.run.settle(
      stopped.aborted ? 'stopped' : 'failed',
      stopped.aborted
        ? undefined
        : "The familiar's runner exited without reporting.",
    );

    owned.exited = true;
    this.forget(owned);
  }

  /** one sequence per runner, independent of how long each caller can wait for confirmation. */
  private async signalRunner(owned: Owned): Promise<void> {
    const { runner } = owned;

    while (!owned.runnerGone && owned.sent?.signal !== 'SIGKILL') {
      const sent = owned.sent;

      if (!sent || performance.now() >= sent.killAt) {
        try {
          const alive = await runsBefore(runner, performance.now() + watchMs);

          if (alive === false || owned.runnerGone) {
            delete owned.stopError;

            return;
          }

          // a job stop can signal the group during the lookup
          if (alive && owned.sent === sent) {
            delete owned.stopError;

            if (sent) {
              signalGroup(runner.pid, 'SIGKILL');

              return;
            }

            try {
              process.kill(runner.pid, 'SIGTERM');
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;

              throw error;
            }

            signaled(owned, 'SIGTERM');
          }
        } catch (error) {
          if (!owned.runnerGone && owned.sent === sent) owned.stopError = error;
        }
      }

      await delay(stoppingMs, undefined, { ref: false });
    }
  }

  private async stop(owned: Owned, deadline = stopDeadline()): Promise<void> {
    owned.stopping.abort();
    const first = owned.deadline === undefined;
    owned.deadline = Math.min(owned.deadline ?? Infinity, deadline);

    if (owned.sent)
      owned.sent.killAt = Math.min(owned.sent.killAt, graceDeadline(deadline));

    if (first) void this.signalRunner(owned).catch(this.failed);

    try {
      await beforeDeadline(owned.gone, deadline);
    } catch (error) {
      throw new FamiliarStopTimeout(
        owned.run.subagent.name,
        owned.runner.pid,
        owned.stopError ?? error,
      );
    }
  }

  emit(event: AgentEvent): void {
    if (
      event.type !== 'subagent' &&
      event.type !== 'request' &&
      event.type !== 'request-resolved' &&
      event.type !== 'requests-changed'
    )
      return;

    const owned =
      event.type === 'subagent'
        ? this.owned.get(event.subagent.run ?? '')
        : this.asker(
            event.type === 'request'
              ? event.request.id
              : event.type === 'requests-changed'
                ? (event.updated[0]?.id ?? '')
                : event.id,
          );

    // a run publishes its start before it is owned, in the conversation that is registering it
    const record = owned ? owned.record : this.record();

    if (!record) return;

    if (
      owned?.tool !== undefined &&
      !owned.run.planReview &&
      event.type === 'subagent' &&
      event.subagent.status === 'failed'
    )
      this.awaitingFailedExit(owned);

    const taken =
      event.type === 'subagent' &&
      event.subagent.status !== 'running' &&
      owned?.released === 'taken';

    // the constructor publishes before the run owns its row and fills its command slot
    const publishingAdmission = this.publishingAdmission;
    this.publishingAdmission = !owned && event.type === 'subagent';
    let row: string | undefined;

    try {
      row = this.publish(event, record);
    } finally {
      this.publishingAdmission = publishingAdmission;
    }

    if (
      owned &&
      event.type === 'subagent' &&
      event.subagent.status !== 'running'
    )
      owned.endRow = row ?? owned.endRow;

    if (taken) this.deliverReport(owned);
  }

  /** delivers a finished run's report once, marking the rows that hold it so the report reaches the agent through that delivery alone. */
  private deliverReport(owned: Owned): void {
    const { name, status, report, run } = owned.run.subagent;

    if (owned.delivered || status === 'running' || !report) return;

    this.mark(owned.endRow, run!, owned.tool, owned.record);
    owned.delivered = true;
    const { signal } = owned.delivery;

    void this.deliver(
      owned.record,
      name,
      status === 'completed' ? report : `The familiar ${status}.\n${report}`,
      signal,
    ).catch((error: unknown) => {
      if (!signal.aborted) this.failed(error);
    });
  }

  /** the reply to an owned run's action under the binding it registered with, or undefined for a run Witch does not own. */
  report(
    action: Exclude<FamiliarAction, { kind: 'familiar-register' }>,
    origin: Origin,
    deadline: number,
  ): FamiliarOutcome | undefined {
    const owned = this.owned.get(action.run);

    if (!owned) return;

    if (
      owned.origin.conversation !== origin.conversation ||
      owned.origin.activation !== origin.activation
    )
      throw new Error('This familiar belongs to another activation.');

    if (owned.closed)
      throw new Error(
        "This familiar's conversation closed, and Witch is stopping it.",
      );

    // an expired request gets an error, so its action must not apply first
    checkDeadline(deadline);

    return owned.run.report(action);
  }

  respond(id: string, response: UserResponse): boolean {
    return [...this.owned.values()].some(
      ({ run, closed }) => !closed && run.requests.respond(id, response),
    );
  }

  /**
   * holds, for one runtime switch attempt, every familiar whose command has yet to end: the command's end no longer ends
   * it. each `release` is followed by one `reclaim`.
   */
  release(): void {
    this.holds++;

    for (const owned of this.owned.values())
      if (!owned.closed && !owned.ended) owned.released ??= 'pending';
  }

  /**
   * a runtime switch is leaving the source session, so Witch delivers what its familiars report from here on: those held
   * for the switch, and any that finished without its command handing the output to the session.
   */
  take(): void {
    for (const owned of this.owned.values()) {
      if (owned.closed || owned.released === 'taken') continue;

      // a command that ended before the attempt gave its session the report in a turn the handoff carries
      if (!owned.released && (owned.ended || running(owned))) continue;

      owned.released = 'taken';
      owned.run.requests.detach();
      this.deliverReport(owned);
      this.forget(owned);
    }
  }

  /** ends a switch attempt. the runs its source session still carries go back to that session once no attempt holds them. */
  reclaim(): void {
    if (--this.holds > 0) return;

    for (const owned of this.owned.values())
      if (owned.released === 'pending') {
        delete owned.released;

        // its command ended while the attempt held it
        if (owned.ended && running(owned))
          void this.stop(owned).catch(this.failed);

        this.forget(owned);
      }
  }

  /** stops every owned runner and drops the reports not yet delivered, for a conversation that is closing, clearing or changing. */
  async close(deadline: number): Promise<void> {
    this.inspections.clear();

    for (const timer of this.registrations.values()) clearTimeout(timer);

    this.registrations.clear();
    const all = [...this.owned.values()];

    for (const owned of all) {
      owned.closed = true;
      owned.delivery.abort();
    }

    await joinStops(
      all.map(async (owned) => {
        await this.stop(owned, deadline);
        this.forget(owned);
      }),
    );
  }
}
