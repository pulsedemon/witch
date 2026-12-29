import { detachedRun, readerGone } from './familiar-detach.js';
import type { ChildProcess } from 'node:child_process';
import { fstatSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { familiarMarker } from '../agents/familiar-report.js';
import type {
  FamiliarAction,
  FamiliarProgress,
} from '../agents/familiar-report.js';
import type { TaskStatus } from '../agents/types.js';
import {
  beforeDeadline,
  NativeStopTimeout,
  running,
  stopDeadline,
} from '../agents/shutdown.js';
import { startFindingsTool } from '../core/review/findings-tool.js';
import { findingsCheck } from '../core/review/review.js';
import { interruptibleRead } from '../core/review/review-files.js';
import { errorMessage } from '../errors.js';
import {
  callControl,
  ControlTimeoutError,
  ControlWithdrawn,
} from '../persistence/control.js';
import { controlWindow } from '../persistence/control-window.js';
import type { ControlBinding, ControlResult } from '../persistence/control.js';
import { elapsed } from '../ui/status/elapsed.js';
import type { PlanReview } from './plan-review.js';

/** the findings tool a registered reviewer reports through, checked as its resend is, or none for an ordinary familiar or when loopback can't bind, which leaves the fenced report. */
export async function startReviewTool(
  review: PlanReview | undefined,
  {
    reviewTargets,
    reviewCitationDirectory,
    verificationBlockers,
  }: {
    reviewTargets?: readonly string[];
    reviewCitationDirectory?: string;
    verificationBlockers?: number;
  },
) {
  const check =
    review?.check ??
    (reviewTargets &&
      findingsCheck(
        reviewTargets,
        reviewCitationDirectory ?? process.cwd(),
        verificationBlockers,
      ));

  if (!check) return;

  try {
    return await startFindingsTool(
      review?.verification ?? verificationBlockers !== undefined,
      check,
    );
  } catch {
    return;
  }
}

let hostGone = false;

/** whether a reporter saw its Witch host exit, leaving an abandoned exchange that can hold the event loop until its deadline and output a dead host's reader may never drain. */
export function hostExited(): boolean {
  return hostGone;
}

/** one in-flight snapshot preserves ordering while tool bursts replace only unsent progress. */
export class FamiliarReports {
  private sequence = 0;
  private pending?: FamiliarProgress;
  private reviewDigests?: FamiliarProgress['reviewDigests'];
  private sending?: Promise<void>;
  /** progress waits while Witch has yet to accept the wrapper's process report; the terminal report releases it. */
  private held = false;
  /** aborted with the host-lost error once the Witch hosting the mailbox has exited. */
  private readonly host = new AbortController();
  /** Witch validated its reply to the terminal report, so losing the host afterwards fails nothing. */
  private acknowledged = false;
  error?: Error;

  constructor(
    private readonly binding: ControlBinding,
    private readonly run: string,
    private readonly failed: (error: Error) => void,
  ) {}

  async prepareReview(attempt: Awaited<ReturnType<PlanReview['openReport']>>) {
    const prepared = await attempt.prepare();
    this.reviewDigests = prepared.reviewDigests;
    // a runtime switch waits for these digests, so they go at once instead of with the first progress after launch
    this.push({ status: 'running' });

    return prepared;
  }

  /** fails reporting once the `host` pid is gone, so the wrapper stops its native child instead of reporting to nobody. */
  watch(host: number | undefined): void {
    if (host === undefined) return;

    // a dead host's readers close too, and an unhandled write error would end the wrapper before it stops its child
    for (const stream of [process.stdout, process.stderr])
      stream.on('error', (error: NodeJS.ErrnoException) => {
        if (!readerGone(error)) throw error;
      });

    const check = () => {
      try {
        process.kill(host, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;

        clearInterval(timer);
        this.lose();
      }
    };

    const timer = setInterval(check, hostPollMs);
    timer.unref();
  }

  /**
   * settles as `call` does unless the host is lost before `call` reports through `validated` that Witch's reply passed
   * validation, which rejects at once; no signal reaches the mailbox, so a live host's replies are read as before.
   */
  whileHostRuns<T>(call: (validated: () => void) => Promise<T>): Promise<T> {
    const { signal } = this.host;

    if (signal.aborted) return Promise.reject(signal.reason as Error);

    let answered = false;
    const exchange = call(() => (answered = true));

    return new Promise<T>((resolve, reject) => {
      const lost = () => {
        if (!answered) reject(signal.reason as Error);
      };

      signal.addEventListener('abort', lost, { once: true });

      exchange.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', lost);
      });
    });
  }

  private lose(): void {
    hostGone = true;
    const error = new Error('Witch exited, so reporting to it ended.');
    this.host.abort(error);

    if (this.error || this.acknowledged) return;

    this.error = error;
    this.failed(error);
  }

  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;

    if (this.pending) this.push(this.pending);
  }

  push(progress: FamiliarProgress): void {
    if (this.error) return;

    this.pending = this.reviewDigests
      ? { ...progress, reviewDigests: this.reviewDigests }
      : progress;

    if (this.held) return;

    this.sending ??= this.send()
      .catch((error: unknown) => {
        if (this.error) return;

        this.error = new Error(
          `Familiar reporting failed: ${errorMessage(error)}`,
        );

        this.failed(this.error);
      })
      .finally(() => {
        this.sending = undefined;

        if (this.pending && !this.error) this.push(this.pending);
      });
  }

  async finish(progress: FamiliarProgress): Promise<void> {
    this.held = false;
    this.push(progress);

    while (this.sending) await this.sending;

    if (this.error) throw this.error;
  }

  private async send(): Promise<void> {
    while (this.pending) {
      const progress = this.pending;
      this.pending = undefined;
      let outcome: ControlResult;

      try {
        const sequence = this.sequence++;

        outcome = await this.whileHostRuns((validated) =>
          callFamiliar(
            this.binding,
            { kind: 'familiar-update', run: this.run, sequence, progress },
            {
              ...(progress.status === 'completed' && {
                deadline: Date.now() + completedReportWindows * controlWindow,
              }),
              validated: () => {
                validated();

                if (progress.status !== 'running') this.acknowledged = true;
              },
            },
          ),
        );
      } catch (error) {
        if (
          progress.status === 'running' &&
          error instanceof ControlTimeoutError
        )
          continue;

        throw error;
      }

      if (outcome.kind !== 'familiar-updated')
        throw new Error(`Unexpected familiar reply: ${outcome.kind}`);
    }
  }
}

/**
 * retries failed exchanges until the deadline. a timeout is final even if the wall clock moved back.
 * shutdown waits for progress and request resolution, so their mailbox file operations share that deadline.
 * a `signal` abandons further mailbox work besides cleanup.
 */
export async function callFamiliar(
  binding: ControlBinding,
  action: FamiliarAction,
  options: {
    deadline?: number;
    signal?: AbortSignal;
    validated?: () => void;
  } = {},
): Promise<Exclude<ControlResult, { kind: 'error' }>> {
  const { deadline = Date.now() + controlWindow, signal, validated } = options;

  for (;;) {
    let outcome: ControlResult;

    try {
      outcome = await callControl(
        binding,
        action,
        deadline,
        signal,
        false,
        validated,
        action.kind === 'familiar-request-resolved' ||
          action.kind === 'familiar-update',
      );
    } catch (error) {
      signal?.throwIfAborted();

      if (error instanceof ControlTimeoutError) throw error;

      if (Date.now() < deadline)
        await delay(100, undefined, signal && { signal });

      if (Date.now() >= deadline) throw error;

      continue;
    }

    if (outcome.kind === 'error') throw new Error(outcome.message);

    return outcome;
  }
}

/** a timed-out write can still land. never interleave another write on that handle. */
const stalledWrites = new WeakSet<FileHandle>();

async function finishWrite(file: FileHandle, writing: Promise<void>) {
  try {
    await beforeDeadline(writing, stopDeadline());
  } catch (error) {
    if (error instanceof NativeStopTimeout) stalledWrites.add(file);

    throw error;
  }
}

/** ordinary checkpoints have no deadline until the wrapper starts shutting down. */
export async function saveCheckpoint(
  file: FileHandle,
  report: string,
  signal: AbortSignal,
) {
  if (signal.aborted) return;

  const writing = saveReport(file, report);

  try {
    await interruptibleRead(() => writing, signal);
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;

    await finishWrite(file, writing).catch((error: unknown) => {
      if (!(error instanceof NativeStopTimeout)) throw error;

      throw new Error('The report checkpoint did not finish before shutdown.', {
        cause: error,
      });
    });
  }
}

/** overwrites the report file in place, so the path stays the one the caller was told. */
async function saveReport(file: FileHandle, report: string): Promise<void> {
  const bytes = Buffer.from(report);
  let offset = 0;

  while (offset < bytes.length) {
    const { bytesWritten } = await file.write(
      bytes,
      offset,
      bytes.length - offset,
      offset,
    );

    offset += bytesWritten;
  }

  await file.truncate(bytes.length);
  await file.sync();
}

/** a close waits for any stalled operation on its handle, which must not hold the wrapper open after stop. */
export async function closeReport(file: FileHandle | undefined): Promise<void> {
  if (!file) return;

  await beforeDeadline(file.close(), stopDeadline()).catch((error: unknown) => {
    if (!(error instanceof NativeStopTimeout)) throw error;
  });
}

export function reportAvailable(file: FileHandle | undefined): boolean {
  return !!file && !stalledWrites.has(file);
}

export async function saveFinalReport(
  file: FileHandle,
  progress: FamiliarProgress,
  answer: string,
): Promise<FamiliarProgress> {
  if (stalledWrites.has(file)) return progress;

  const text =
    progress.status === 'completed' ? answer : (progress.report ?? '');

  try {
    await finishWrite(file, saveReport(file, text));

    return progress;
  } catch (error) {
    if (!(error instanceof NativeStopTimeout)) throw error;

    return {
      ...progress,
      status: progress.status === 'stopped' ? 'stopped' : 'failed',
      report: [progress.report, 'Saving the final report timed out.']
        .filter(Boolean)
        .join('\n\n'),
    };
  }
}

const hostPollMs = 1000;
/** a completed report carries finished work, and a loaded familiar mailbox has answered past one window while still answering; a host that is gone still fails it. */
const completedReportWindows = 3;
/** how long a Claude familiar has to read its stdin prompt and then deliver it to Claude, an admitted Claude plan review to prepare its inputs, and an admitted Codex familiar to reach turn dispatch; each phase gets the full allowance. */
export const startupDeadlineMs = 180_000;

export async function settlePlanReview(
  file: FileHandle | undefined,
  review: PlanReview,
  progress: FamiliarProgress,
  answer: string,
  stopped: () => boolean,
  reports?: FamiliarReports,
) {
  let terminal = review.finish(progress, answer);
  let saved: string | undefined;
  let receiptAvailable = !!file;

  const failure = (error: unknown) =>
    review.finish(
      {
        ...progress,
        status: 'failed',
        report: [terminal.reason ?? progress.report, errorMessage(error)]
          .filter(Boolean)
          .join('\n\n'),
      },
      answer,
    );

  const checkStop = () => {
    if (!stopped() || terminal.status === 'stopped') return;

    terminal = review.finish(
      { ...progress, status: 'stopped', report: 'Plan review stopped.' },
      answer,
    );
  };

  const checkDraft = async () => {
    if (terminal.status !== 'completed') return;

    const reason = await beforeDeadline(
      review.draftError(),
      stopDeadline(),
    ).catch((error: unknown) => {
      if (!(error instanceof NativeStopTimeout)) throw error;

      return 'Checking the plan review draft timed out.';
    });

    if (reason)
      terminal = review.finish(
        { ...progress, status: 'failed', report: reason },
        answer,
      );
  };

  const receiptError = async () => {
    if (!file) return;

    const expected = terminal.report;

    try {
      await beforeDeadline(review.verifyReceipt(expected), stopDeadline());
    } catch (error) {
      if (error instanceof NativeStopTimeout)
        return 'Verifying the plan review receipt timed out.';

      return `Could not verify the plan review receipt: ${errorMessage(error)}`;
    }
  };

  const checkReceipt = async () => {
    if (terminal.status !== 'completed') return;

    const reason = await receiptError();

    if (reason) {
      receiptAvailable = false;

      terminal = review.finish(
        { ...progress, status: 'failed', report: reason },
        answer,
      );
    }
  };

  const save = async () => {
    if (!file) return;

    if (stalledWrites.has(file))
      throw new Error('An earlier receipt write is still pending.');

    const report = terminal.report;
    await finishWrite(file, saveReport(file, report));
    saved = report;
  };

  try {
    if (terminal.status === 'completed') {
      await reports?.finish({
        ...progress,
        status: 'running',
        activity: 'Checking plan review receipt',
        report: undefined,
      });

      await checkDraft();
    }

    checkStop();
    await save();
    await checkDraft();
    await checkReceipt();
    checkStop();

    if (saved !== terminal.report) await save();
  } catch (error) {
    terminal = failure(error);
  }

  try {
    const completed = terminal.status === 'completed';

    await reports?.finish(
      completed ? { ...terminal, receiptFile: review.receipt } : terminal,
    );

    if (completed) {
      await checkDraft();
      await checkReceipt();
      checkStop();

      if (terminal.status !== 'completed') await reports?.finish(terminal);
    }
  } catch (error) {
    terminal = failure(error);
    checkStop();
  }

  if (saved !== terminal.report) {
    try {
      await save();
    } catch (error) {
      const detail = [
        terminal.reason,
        `Could not save the plan review receipt: ${errorMessage(error)}`,
      ]
        .filter(Boolean)
        .join('\n');

      throw new Error(detail, { cause: error });
    }
  }

  if (receiptAvailable && terminal.status !== 'completed') {
    const reason = await receiptError();

    if (reason) {
      receiptAvailable = false;

      terminal = review.finish(
        {
          ...terminal,
          report: [terminal.reason, reason].filter(Boolean).join('\n'),
        },
        answer,
      );
    }
  }

  return { ...terminal, receiptAvailable };
}

export function exitCode(status: TaskStatus): number {
  return status === 'completed' ? 0 : status === 'stopped' ? 130 : 1;
}

export async function registerFamiliar(
  binding: ControlBinding,
  run: string,
  name: string,
  runtime: Extract<FamiliarAction, { kind: 'familiar-register' }>['runtime'],
  stopped: () => boolean,
  reviewInputs?: PlanReview['inputs'],
  warningScope = false,
) {
  const marker = familiarMarker({
    version: 1,
    conversation: binding.conversation,
    activation: binding.activation,
    run,
  });

  const deadline = Date.now() + controlWindow;
  const detached = detachedRun();
  const discarded = stdoutDiscarded();
  const registration = new AbortController();

  const stop = () =>
    registration.abort(new Error('Familiar stopped before launch.'));

  const timeout = () =>
    registration.abort(new Error('Familiar registration timed out.'));

  let timer: ReturnType<typeof setTimeout> | undefined;
  // the wrapper's stop and the shared deadline must also release an in-flight mailbox operation.
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    return await interruptibleRead(poll, registration.signal);
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }

  async function poll() {
    const { signal } = registration;

    for (;;) {
      if (stopped()) stop();

      if (Date.now() >= deadline) timeout();

      signal.throwIfAborted();
      process.stdout.write(marker);
      timer = setTimeout(timeout, Math.max(0, deadline - Date.now()));

      const outcome = await callControl(
        binding,
        {
          kind: 'familiar-register',
          run,
          name,
          runtime,
          pid: process.pid,
          ...(detached && {
            detached: true as const,
            carrier: detached.carrier,
          }),
          ...(reviewInputs && { planReview: true as const, reviewInputs }),
          ...(warningScope && {
            warningScope: true as const,
            warningCwd: process.cwd(),
          }),
        },
        deadline,
        signal,
        false,
        // validation settles this poll even if removing the reply outlasts the deadline.
        () => clearTimeout(timer),
      );

      if (outcome.kind === 'error') throw new Error(outcome.message);

      if (outcome.kind === 'familiar-registered') {
        // nothing would stop this wrapper once its carrying command ended
        if (detached && !outcome.owned)
          throw new Error('This Witch cannot own a detached familiar.');

        if (stopped()) throw new Error('Familiar stopped before launch.');

        return outcome;
      }

      if (outcome.kind !== 'familiar-pending')
        throw new Error(
          `Unexpected familiar registration reply: ${outcome.kind}`,
        );

      // a marker on `/dev/null` never arrives, though Witch's own reviewers are admitted without one and never see pending
      if (discarded)
        throw new Error(
          "Witch registers a familiar from the marker it writes to stdout, but this familiar's stdout is discarded. Keep its stdout connected to the background command's output.",
        );

      const remaining = deadline - Date.now();

      if (remaining <= 0) timeout();

      signal.throwIfAborted();
      await delay(Math.min(100, remaining), undefined, { signal });
    }
  }
}

function stdoutDiscarded(): boolean {
  try {
    const stdout = fstatSync(1);
    const nul = statSync('/dev/null');

    return stdout.dev === nul.dev && stdout.ino === nul.ino;
  } catch {
    return false;
  }
}

const suspendedGapMs = 30_000;

/**
 * totals the wall-clock time this process didn't run, such as the Mac sleeping under a closed lid, which no
 * sleep assertion prevents. the returned function ends the watch and words the total for the report.
 */
export function watchSuspension(): () => string | undefined {
  const started = Date.now();
  let last = started;
  let suspended = 0;

  const measure = () => {
    const now = Date.now();

    if (now - last > suspendedGapMs) suspended += now - last;

    last = now;
  };

  const timer = setInterval(measure, 2000);
  timer.unref();

  return () => {
    clearInterval(timer);
    measure();

    return suspended
      ? `This run was suspended for ${elapsed(suspended)} of its ${elapsed(Date.now() - started)}, as when the Mac sleeps, so its elapsed time overstates its work.`
      : undefined;
  };
}

/** the prompt piped to a familiar on stdin; a terminal, an empty prompt or a pipe left open past the startup deadline is refused. a read the wrapper ends after a `failure` throws that failure. */
export async function stdinPrompt(
  label: string,
  stopped: () => boolean,
  failure?: () => Error | undefined,
): Promise<string> {
  const missing = `Supply the ${label} familiar prompt on stdin.`;

  if (process.stdin.isTTY) throw new Error(missing);

  let prompt = '';

  // a pipe left open, as a positional-prompt launch leaves it, would otherwise hold the admitted familiar
  const deadline = setTimeout(
    () =>
      process.stdin.destroy(
        new Error(
          `${missing} Its input did not end within ${elapsed(startupDeadlineMs)}.`,
        ),
      ),
    startupDeadlineMs,
  );

  try {
    process.stdin.setEncoding('utf8');

    for await (const chunk of process.stdin) prompt += chunk as string;
  } catch (error) {
    // a stop destroys stdin to end the read, which rejects it as a premature close
    if (stopped())
      throw new Error('Familiar stopped before launch.', { cause: error });

    throw failure?.() ?? error;
  } finally {
    clearTimeout(deadline);
  }

  if (!prompt.trim()) throw new Error(missing);

  return prompt;
}

/** the directory holding Witch's control directory, which a read-only familiar keeps out of its native reads. */
export async function controlRoot(
  binding: ControlBinding,
  signal: AbortSignal,
): Promise<string> {
  return dirname(
    await interruptibleRead(() => realpath(binding.directory), signal),
  );
}

async function reportOrdinaryResult(
  file: FileHandle,
  progress: FamiliarProgress,
  answer: string,
  stopped: () => boolean,
  failure: string | undefined,
  reports?: FamiliarReports,
) {
  const result = await saveFinalReport(file, progress, answer);

  try {
    await reports?.finish(result);

    return result;
  } catch (error) {
    const failed: FamiliarProgress = {
      ...result,
      status: stopped() ? 'stopped' : 'failed',
      report:
        errorMessage(error) === failure
          ? result.report
          : [result.report, errorMessage(error)].filter(Boolean).join('\n\n'),
    };

    return saveFinalReport(file, failed, answer);
  }
}

/** settles a familiar's terminal progress as a plan review or an ordinary report, prints it and returns the exit code. */
export async function finishFamiliar({
  file,
  review,
  reportFile,
  terminal,
  answer,
  stopped,
  failure,
  reports,
}: {
  file: FileHandle | undefined;
  review: PlanReview | undefined;
  reportFile: string;
  terminal: FamiliarProgress;
  answer: string;
  stopped: () => boolean;
  /** the failure the wrapper's terminal report names, so a reporting failure it already recorded isn't added twice. */
  failure: string | undefined;
  /** absent when the familiar never registered. */
  reports: FamiliarReports | undefined;
}): Promise<number> {
  const result = review
    ? await settlePlanReview(file, review, terminal, answer, stopped, reports)
    : await reportOrdinaryResult(
        file!,
        terminal,
        answer,
        stopped,
        failure,
        reports,
      );

  const savedPath =
    (!review && reportAvailable(file)) ||
    ('receiptAvailable' in result && result.receiptAvailable)
      ? `\n\nSaved report: ${reportFile}`
      : '';

  if (file) process.stdout.write(`${result.report ?? ''}${savedPath}\n`);
  else process.stderr.write(`${result.report ?? ''}\n`);

  return exitCode(result.status);
}

/**
 * reports this wrapper's and its native child's pids so Witch can stop the child if the wrapper dies, holding progress
 * until Witch answers. true once accepted in time for the prompt to go out, false when the child exits or `signal` aborts
 * first, and the reason when Witch refuses or answers late. each poll gets its own control window.
 */
export async function reportNativeChild({
  binding,
  run,
  pid,
  child,
  signal,
  reports,
  ended,
}: {
  binding: ControlBinding;
  run: string;
  pid: number;
  child: ChildProcess;
  signal: AbortSignal;
  reports: FamiliarReports;
  /** the wrapper stopped or began escalating its child's stop. */
  ended: () => boolean;
}): Promise<boolean | { refused: string }> {
  const exchange = new AbortController();
  const abandon = () => exchange.abort();
  child.once('exit', abandon);
  child.once('close', abandon);
  signal.addEventListener('abort', abandon, { once: true });

  const abandoned = new Promise<undefined>((resolve) =>
    exchange.signal.addEventListener('abort', () => resolve(undefined), {
      once: true,
    }),
  );

  const late = () =>
    new Error(`Witch did not accept it within ${elapsed(controlWindow)}.`);

  let timer: NodeJS.Timeout | undefined;
  let cutoff: number;
  // mailbox cleanup after a validated reply can run past the cutoff, so the reply's validation time decides
  let validatedAt: number;

  try {
    for (;;) {
      // the mailbox request carries a wall-clock deadline for the host; the wrapper's own cutoff is elapsed time
      const deadline = Date.now() + controlWindow;
      cutoff = performance.now() + controlWindow;
      validatedAt = Infinity;

      // a stalled mailbox operation never reaches callControl's own deadline checks
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(late()), controlWindow);
      });

      const call = callFamiliar(
        binding,
        { kind: 'familiar-process', run, wrapper: process.pid, child: pid },
        {
          deadline,
          signal: exchange.signal,
          validated: () => {
            validatedAt = performance.now();
            clearTimeout(timer);
          },
        },
      );

      const outcome = await Promise.race([call, abandoned, expired]);
      clearTimeout(timer);

      if (!outcome) return false;

      if (outcome.kind === 'familiar-updated') break;

      if (outcome.kind !== 'familiar-pending')
        throw new Error(`Unexpected familiar reply: ${outcome.kind}`);

      // a late pending reply must not open another window
      if (validatedAt >= cutoff) throw late();

      await Promise.race([delay(100), abandoned]);

      if (exchange.signal.aborted) return false;
    }
  } catch (error) {
    if (exchange.signal.aborted) return false;

    // under load the mailbox deadline can beat the window timer; both mean the window lapsed
    const lapsed =
      error instanceof ControlTimeoutError &&
      !(error instanceof ControlWithdrawn);

    return {
      refused: `Witch did not accept the familiar's process report: ${errorMessage(lapsed ? late() : error)}`,
    };
  } finally {
    clearTimeout(timer);
    exchange.abort();
    child.off('exit', abandon);
    child.off('close', abandon);
    signal.removeEventListener('abort', abandon);
  }

  if (ended() || !running(child)) return false;

  // a reply validated after the cutoff can cancel a timer that hasn't run yet
  if (validatedAt >= cutoff)
    return {
      refused:
        "Witch accepted the familiar's process report after its deadline.",
    };

  reports.release();

  return true;
}
