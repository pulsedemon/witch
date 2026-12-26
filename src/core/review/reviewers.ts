import { trackRestartChild } from '../../restart-children.js';
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  FamiliarAction,
  FamiliarOutcome,
} from '../../agents/familiar-report.js';
import { FamiliarRun } from '../../agents/familiar-requests.js';
import {
  beforeDeadline,
  graceDeadline,
  NativeStop,
  NativeStopTimeout,
  running,
  signalGroup,
  stopDeadline,
} from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import type { ControlBinding } from '../../persistence/control.js';
import type { Routed } from '../runtime/routing.js';
import { interruptibleRead } from './review-files.js';
import type { AgentEvent, TaskStatus } from '../../agents/types.js';

type Origin = Pick<ControlBinding, 'conversation' | 'activation'>;

type ReviewerChild = ChildProcessByStdio<null, null, Readable>;

export interface Reviewer {
  name: string;
  /** the familiar wrapper's shell command, which reads its brief on stdin. */
  command: string;
  reportFile: string;
  route?: Pick<Routed, 'model'>;
}

export interface ReviewerResult {
  /** the command's exit code; null when it was signalled or never ran. */
  code: number | null;
  /** the end of the command's stderr, why it couldn't start, the signal that killed it, and why its report couldn't be read. */
  diagnostics?: string;
  /** the familiar's last status, absent when it never registered. */
  status?: TaskStatus;
  exhausted?: true;
  model?: string;
  report: string;
}

/**
 * familiars Witch launches itself, outside any native session. the familiar mailbox asks `report` before the live
 * session, so a registration whose name Witch expects is admitted here instead of needing a native command's marker.
 */
export class Reviewers {
  /** reviewer names awaiting or holding a registration, with the run that registered. */
  private readonly expected = new Map<
    string,
    {
      run?: string;
      retireDeadline?: number;
      stop?: (deadline: number) => void;
      targets?: readonly string[];
      citationDirectory?: string;
      model?: string | undefined;
      verificationBlockers?: number | undefined;
    }
  >();
  private readonly runs = new Map<
    string,
    { run: FamiliarRun; origin: Origin; retained?: boolean }
  >();

  constructor(
    private readonly publish: (
      event: Extract<AgentEvent, { type: 'subagent' }>,
    ) => void,
    private readonly track?: (group: number) => void,
  ) {}

  /** whether a familiar entry belongs to a Witch-launched reviewer, so native session shutdown leaves it alone. */
  owns(id: string): boolean {
    return this.runs.get(id.slice(id.indexOf('/') + 1))?.run.subagent.id === id;
  }

  /** the reply to a familiar action this registry owns, or undefined for one the live session should handle. */
  report(action: FamiliarAction, origin: Origin): FamiliarOutcome | undefined {
    if (action.kind === 'familiar-register') {
      const expected = this.expected.get(action.name);

      if (!expected) return;

      if (expected.retireDeadline !== undefined)
        throw new Error('This review is no longer admitting workers.');

      if (action.planReview)
        throw new Error(
          'A Witch-launched file reviewer cannot register as a plan reviewer.',
        );

      const admitted: FamiliarOutcome = {
        kind: 'familiar-registered',
        readOnlyReview: true,
        ...(expected.targets && {
          reviewTargets: [...expected.targets],
          ...(expected.citationDirectory && {
            reviewCitationDirectory: expected.citationDirectory,
          }),
          ...(expected.model !== undefined && { reviewModel: expected.model }),
          ...(expected.verificationBlockers !== undefined && {
            verificationBlockers: expected.verificationBlockers,
          }),
        }),
      };

      const registered = this.runs.get(action.run);

      if (
        expected.run === action.run &&
        registered?.origin.conversation === origin.conversation &&
        registered.origin.activation === origin.activation
      )
        return admitted;

      if (expected.run || registered)
        throw new Error('This reviewer has already registered.');

      expected.run = action.run;

      this.runs.set(action.run, {
        origin: {
          conversation: origin.conversation,
          activation: origin.activation,
        },
        run: new FamiliarRun(action, (event) => {
          if (event.type === 'subagent') this.publish(event);
        }),
      });

      return admitted;
    }

    const run = this.runs.get(action.run);

    if (!run) return;

    if (action.kind !== 'familiar-update')
      throw new Error(
        'A reviewer Witch launched runs read-only and cannot ask for anything.',
      );

    if (
      origin.conversation !== run.origin.conversation ||
      origin.activation !== run.origin.activation
    )
      throw new Error('This reviewer belongs to another activation.');

    return run.run.report(action);
  }

  /** only newly retained registrations belong to the active review, including terminal reviewers awaiting exit. */
  retain(conversation: string, deadline = stopDeadline()): boolean {
    for (const expected of this.expected.values())
      if (!expected.run && expected.retireDeadline === undefined) {
        expected.retireDeadline = deadline;
        expected.stop?.(deadline);
      }

    let admitted = false;

    for (const owned of this.runs.values()) {
      if (owned.origin.conversation !== conversation || owned.retained)
        continue;

      owned.retained = true;
      admitted = true;
    }

    return admitted;
  }

  forget(): void {
    for (const owned of this.runs.values()) owned.retained = false;
  }

  /** only the original binding may finish an already admitted review after a runtime switch. */
  update(
    action: Extract<FamiliarAction, { kind: 'familiar-update' }>,
    origin: Origin,
  ): FamiliarOutcome | undefined {
    const owned = this.runs.get(action.run);

    if (
      owned?.retained &&
      owned.origin.conversation === origin.conversation &&
      owned.origin.activation === origin.activation
    )
      return owned.run.report(action);
  }

  /** collects each reviewer's exit or missed retirement deadline from its own process group. */
  async run({
    cwd,
    reviewers,
    targets,
    citationDirectory,
    verificationBlockers,
    signal,
    settled,
  }: {
    cwd: string;
    reviewers: readonly Reviewer[];
    /** the files whose findings each registered reviewer reports. */
    targets?: readonly string[];
    citationDirectory?: string;
    verificationBlockers?: number;
    signal: AbortSignal;
    settled?(index: number, result: ReviewerResult): void;
  }): Promise<ReviewerResult[]> {
    if (signal.aborted)
      return reviewers.map(() => ({ code: null, report: '' }));

    for (const { name, route } of reviewers)
      this.expected.set(name, {
        targets,
        citationDirectory,
        verificationBlockers,
        model: route?.model,
      });

    const live = new Set<number>();
    const retirements = new Set<number>();

    const failures = new Map<
      number,
      { error: unknown; source: 'cleanup' | 'retirement' }
    >();

    const diagnostics = reviewers.map(() => '');
    const children: { child: ReviewerChild; drained: Promise<void> }[] = [];
    // a signal name, kept apart from the stream's text
    const killed: (NodeJS.Signals | null)[] = reviewers.map(() => null);
    let stopping: Promise<void> | undefined;

    const release = (child: ReviewerChild) => {
      child.stderr.destroy();

      if (running(child)) child.unref();
    };

    /** kills what an exited wrapper left in its group, such as a native CLI whose wrapper was killed outright. */
    const cleanUp = async (
      group: number,
      index: number,
      retiring: AbortSignal,
    ) => {
      // after an abort the stop owns escalation, since a shell that forked its command exits on SIGTERM while the
      // command still has its grace period
      if (stopping || retiring.aborted) return;

      try {
        signalLive(live, group, 'SIGKILL');
        const deadline = stopDeadline();

        await beforeDeadline(
          gone(live, [group], deadline, AbortSignal.any([signal, retiring])),
          deadline,
        );
      } catch (error) {
        // this deadline can fire before the wait wakes to an abort, and the stop watches the group from then on
        if (stopping || retiring.aborted) return;

        live.delete(group);
        failures.set(index, { error, source: 'cleanup' });
      }
    };

    const exits = reviewers.map(
      ({ command, name }, index) =>
        new Promise<number | null>((resolve) => {
          const child = spawn('/bin/sh', ['-c', command], {
            cwd,
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
          });

          trackRestartChild(child, 'review wrapper');
          let retiring: Promise<void> | undefined;
          const retirement = new AbortController();
          const group = child.pid;

          if (group) {
            live.add(group);
            const expected = this.expected.get(name)!;

            expected.stop = (deadline) => {
              if (stopping) return;

              retirement.abort();
              retirements.add(group);

              retiring = stopGroups(live, deadline, [group])
                .catch((error: unknown) => {
                  failures.set(index, { error, source: 'retirement' });
                  resolve(null);

                  if (stopping) missed.reject(error);
                })
                .finally(() => {
                  retirements.delete(group);
                });
            };

            if (expected.retireDeadline !== undefined)
              expected.stop(expected.retireDeadline);

            this.track?.(group);
          }

          child.stderr.setEncoding('utf8');

          children.push({
            child,
            drained: new Promise((drain) => child.stderr.once('close', drain)),
          });

          child.stderr.on('data', (chunk: string) => {
            diagnostics[index] = (diagnostics[index] + chunk).slice(-2000);
          });

          child.once('error', (error) => {
            diagnostics[index] = error.message;
            resolve(null);
          });

          child.once('exit', (code, ended) => {
            killed[index] = ended;

            void cleanUp(child.pid!, index, retirement.signal).then(
              async () => {
                await retiring;
                resolve(code);
              },
            );
          });
        }),
    );

    // a stop that misses its deadline ends the run even while a command still hasn't exited
    const missed = Promise.withResolvers<never>();
    const aborted = Promise.withResolvers<void>();

    const abort = () => {
      stopping ??= stopGroups(
        live,
        signal.reason instanceof NativeStop
          ? stopDeadline(signal.reason.options.deadline)
          : stopDeadline(),
        [...live].filter((group) => !retirements.has(group)),
      );

      stopping.catch(missed.reject);
      aborted.resolve();
    };

    signal.addEventListener('abort', abort, { once: true });

    /** ends a reviewer that never reported its own end, so a failed or stopped run leaves none running. */
    const finish = (name: string) => {
      const run = this.runs.get(this.expected.get(name)?.run ?? '')?.run;
      run?.end(signal.aborted ? 'stopped' : 'failed');

      return run;
    };

    try {
      const collecting = Promise.all(
        reviewers.map(async ({ name, reportFile }, index) => {
          const code = await exits[index]!;
          const failure = failures.get(index);
          const { child, drained } = children[index]!;

          if (!failure)
            await beforeDeadline(
              Promise.race([drained, aborted.promise]),
              stopDeadline(),
            ).catch(() => {});

          release(child);
          const reviewer = finish(name)?.subagent;

          const registration = reviewer && {
            status: reviewer.status,
            ...(reviewer.status === 'failed' &&
              reviewer.exhausted && { exhausted: true as const }),
            ...(reviewer.model ? { model: reviewer.model } : {}),
          };

          if (failure) {
            const result = {
              code,
              ...registration,
              diagnostics: errorMessage(failure.error),
              report: '',
            };

            settled?.(index, result);

            return result;
          }

          let unread: string | undefined;

          // a retained reviewer still needs this read after Escape stops the loop
          const report = await interruptibleRead(
            () => readFile(reportFile, 'utf8'),
            signal,
          ).catch((error: unknown) => {
            if (!signal.aborted) unread = errorMessage(error);

            return '';
          });

          const diagnosis = [
            diagnostics[index]!.trim(),
            killed[index] && `killed by ${killed[index]}`,
            unread,
          ]
            .filter(Boolean)
            .join('\n');

          const result: ReviewerResult = {
            code,
            ...(diagnosis ? { diagnostics: diagnosis } : {}),
            ...registration,
            report,
          };

          settled?.(index, result);

          return result;
        }),
      );

      const results = await Promise.race([collecting, missed.promise]);

      if (stopping) await stopping;

      for (const { error, source } of failures.values())
        if (source === 'cleanup') throw error;

      return results;
    } finally {
      signal.removeEventListener('abort', abort);

      for (const { child } of children) release(child);

      for (const { name } of reviewers) {
        finish(name);
        const run = this.expected.get(name)?.run;

        if (run) this.runs.delete(run);

        this.expected.delete(name);
      }
    }
  }
}

/** signals a group Witch still watches and forgets it once it has no member, since an empty group's id can be reused. */
function signalLive(
  live: Set<number>,
  group: number,
  signal: NodeJS.Signals | 0,
): boolean {
  if (signalGroup(group, signal)) return true;

  live.delete(group);

  return false;
}

/** stops the groups the way `terminateChild` stops a native child, rejecting when one outlives the deadline. */
async function stopGroups(
  live: Set<number>,
  deadline: number,
  groups: Iterable<number> = live,
) {
  for (const group of groups)
    if (live.has(group)) signalLive(live, group, 'SIGTERM');

  try {
    await beforeDeadline(gone(live, groups, deadline), graceDeadline(deadline));

    return;
  } catch (error) {
    if (!(error instanceof NativeStopTimeout)) throw error;
  }

  for (const group of groups)
    if (live.has(group)) signalLive(live, group, 'SIGKILL');

  await beforeDeadline(gone(live, groups, deadline), deadline);
}

/** resolves once none of `groups` is left in `live` or an abort's stop takes over the wait, rejecting when one still has a member at the deadline. */
async function gone(
  live: Set<number>,
  groups: Iterable<number>,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  const watched = [...groups];

  // every group is probed on each pass, so one with members doesn't hide another that emptied
  while (
    !signal?.aborted &&
    watched.filter((group) => live.has(group) && signalLive(live, group, 0))
      .length
  ) {
    if (performance.now() >= deadline) throw new NativeStopTimeout();

    await delay(25);
  }
}
