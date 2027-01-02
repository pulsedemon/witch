import type {
  FamiliarAction,
  FamiliarOutcome,
  FamiliarProgress,
  ReviewScope,
} from './familiar-report.js';
import { readCompletedReceipt } from '../core/review/review.js';
import {
  reviewDirectory,
  verifyReviewReceipt,
} from '../core/review/review-files.js';
import type { ReviewReceiptFile } from '../core/review/review-files.js';
import { errorMessage } from '../errors.js';
import { inspectFamiliarProcesses } from './familiar-process.js';
import {
  familiarRuntimeSchema,
  reportsNativeChild,
} from './familiar-runtime.js';
import type { FamiliarCleanup, FamiliarProcesses } from './familiar-process.js';
import {
  beforeDeadline,
  NativeStopTimeout,
  stopDeadline,
  terminateGraceMs,
} from './shutdown.js';
import type {
  AgentEvent,
  Subagent,
  UserRequest,
  UserResponse,
} from './types.js';

/** how long a wrapper stopping with its command may still send progress; past it a refusal makes a survivor stop itself. */
const lateProgressMs = 5 * terminateGraceMs;

interface Request {
  shown: UserRequest;
  response?: UserResponse;
  resolved: boolean;
}

/** a familiar's forwarded questions and approvals, shown in Witch until answered, resolved or the familiar ends. */
class FamiliarRequests {
  /** keyed by the familiar's own request ID. */
  private readonly requests = new Map<string, Request>();
  /** no Witch turn owns the familiar, so none of its requests stops one. */
  private independent = false;

  constructor(
    private readonly run: string,
    private readonly emit: (event: AgentEvent) => void,
  ) {}

  report(
    action: Extract<
      FamiliarAction,
      {
        kind:
          | 'familiar-request'
          | 'familiar-request-poll'
          | 'familiar-request-resolved';
      }
    >,
  ): FamiliarOutcome {
    const id =
      action.kind === 'familiar-request' ? action.request.id : action.id;

    let request = this.requests.get(id);

    if (action.kind === 'familiar-request-resolved') {
      if (request) this.resolve(request);

      return { kind: 'familiar-updated' };
    }

    if (!request && action.kind === 'familiar-request') {
      const forwardedId = `familiar/${this.run}/${id}`;

      request = {
        shown: {
          ...action.request,
          id: forwardedId,
          // the UI matches requests by instance alone, so a familiar's own value could collide with another request's
          instance: forwardedId,
          replyAsPrompt: false,
          survivesTurn: true,
          ...(this.independent && { replayed: true }),
        },
        resolved: false,
      };

      this.requests.set(id, request);
      this.emit({ type: 'request', request: request.shown });
    }

    if (!request || request.resolved)
      throw new Error('The familiar request is not pending.');

    // a managed approval left open past its native turn is sent again as replayed
    if (action.kind === 'familiar-request')
      this.update([request], !!action.request.replayed || this.independent);

    return request.response
      ? { kind: 'familiar-response', response: request.response }
      : { kind: 'familiar-request-pending' };
  }

  /** true when `id` names one of this familiar's pending requests. */
  respond(id: string, response: UserResponse): boolean {
    for (const request of this.requests.values())
      if (request.shown.id === id && !request.resolved) {
        request.response ??= response;

        return true;
      }

    return false;
  }

  /** a runtime switch took the familiar from the turn that launched it. */
  detach(): void {
    this.independent = true;
    this.update([...this.requests.values()], true);
  }

  private update(requests: Request[], replayed: boolean): void {
    const updated: UserRequest[] = [];

    for (const request of requests)
      if (!request.resolved && replayed !== !!request.shown.replayed) {
        request.shown = { ...request.shown, replayed: replayed || undefined };
        updated.push(request.shown);
      }

    if (updated.length)
      this.emit({ type: 'requests-changed', resolved: [], updated });
  }

  resolveAll(): void {
    for (const request of this.requests.values()) this.resolve(request);
  }

  private resolve(request: Request): void {
    if (request.resolved) return;

    request.resolved = true;
    this.emit({ type: 'request-resolved', id: request.shown.id });
  }
}

/** a snapshot without an effort clears an earlier one, since JSON drops an absent effort rather than sending a clear. */
export function withEffort<T extends { effort?: string }>(
  value: T,
  effort: string | undefined,
): T {
  const next = { ...value };

  if (effort) next.effort = effort;
  else delete next.effort;

  return next;
}

/** the effort to show beside `shown`: only a nonempty model equal to the one it was reported for. */
export function matchingEffort(
  shown: string | undefined,
  effort: string | undefined,
  reported: string | undefined,
): string | undefined {
  return shown && shown === reported ? effort : undefined;
}

/** other omitted progress fields keep their last value. */
function merged(subagent: Subagent, progress: FamiliarProgress): Subagent {
  const { effort, ...rest } = progress;

  return withEffort({ ...subagent, ...rest }, effort);
}

/** a registered familiar's subagent row, update sequence and forwarded requests. */
export class FamiliarRun {
  subagent: Subagent;
  readonly requests: FamiliarRequests;
  private sequence = -1;
  /** when the carrying command ended. */
  private endedAt?: number;
  /** the carrying command's failure, which a later wrapper report keeps. */
  private exitFailure?: string;
  private progressClosed = false;
  private verification?: Promise<void>;
  private cancelVerification?: (report: string) => void;
  readonly planReview: boolean;
  /** a plan review can be acknowledged before the carrying command's exit confirms it. */
  private completion?: {
    progress: FamiliarProgress & { report: string };
    receipt: ReviewReceiptFile;
  };
  /** the reported pair being checked, kept so a repeat waits on the same inspection. */
  private inspection?: {
    wrapper: number;
    child: number;
    result?: { processes: FamiliarProcesses } | { error: string };
  };
  private accepted = false;
  /**
   * the Witch registry that owns a wrapper outside its command's process tree. `released` is whether a runtime switch
   * holds the run, whose command's end then no longer ends it; `commandEnded` tells the registry of that end either way,
   * and `native` of the child Witch accepted before the prompt went out.
   */
  owner?: {
    readonly released: boolean;
    carrierRegistered?(confirmedTool?: string): void;

    awaitingFailedExit?(): void;

    commandEnded(): void;

    native(child: FamiliarProcesses['child']): void;
  };

  /** `processes` lets a wrapper whose runtime reports its native child do so: the session's familiar prefix and the cleanup that watches it. */
  constructor(
    action: Extract<FamiliarAction, { kind: 'familiar-register' }>,
    private readonly emit: (event: AgentEvent) => void,
    parent?: string,
    readonly reviewScope?: ReviewScope,
    private readonly processes?: { prefix: string; cleanup: FamiliarCleanup },
  ) {
    this.planReview = action.planReview === true;

    if (this.planReview && !reviewScope)
      throw new Error('Witch did not authorize the plan review inputs.');

    this.subagent = {
      id: `${action.runtime}-familiar/${action.run}`,
      run: action.run,
      name: action.name,
      kind: '',
      runtime: action.runtime,
      status: 'running',
      tools: 0,
      ...(this.planReview && { planReview: true }),
      ...(this.planReview &&
        reviewScope &&
        action.reviewInputs && {
          reviewInputs: { ...action.reviewInputs, scope: reviewScope },
        }),
      ...(parent ? { parent } : {}),
    };

    this.requests = new FamiliarRequests(action.run, emit);
    emit({ type: 'subagent', subagent: this.subagent });
  }

  get takesProcessReport(): boolean {
    // a detached wrapper's group outlives it, so Witch needs every runtime's child there to tell the group's members
    return (
      !!this.processes &&
      (!!this.owner || reportsNativeChild.has(this.subagent.runtime ?? ''))
    );
  }

  report(
    action: Exclude<FamiliarAction, { kind: 'familiar-register' }>,
  ): FamiliarOutcome {
    if (action.kind === 'familiar-process') return this.reportProcesses(action);

    if (action.kind !== 'familiar-update') {
      // resolving is idempotent, so the wrapper's cleanup after its command ended isn't refused
      if (action.kind !== 'familiar-request-resolved') this.checkRunning();

      return this.requests.report(action);
    }

    // the wrapper retries an update under its sequence, so an older or repeated one changes nothing
    if (action.sequence <= this.sequence) return { kind: 'familiar-updated' };

    // progress sent before the wrapper saw its command end can't revive the row
    const late =
      this.endedAt !== undefined && action.progress.status === 'running';

    const stagesCompletion =
      this.planReview && action.progress.status === 'completed';

    if (
      this.progressClosed ||
      (stagesCompletion && this.endedAt !== undefined) ||
      (late && performance.now() - this.endedAt! > lateProgressMs)
    )
      throw new Error('The familiar run has already ended.');

    const { receiptFile, ...progress } = action.progress;

    if (stagesCompletion) {
      const report = progress.report;
      const receipt = readCompletedReceipt(report);

      if (
        !receipt ||
        !report ||
        !receiptFile ||
        receipt.runtime !== this.subagent.runtime ||
        receipt.model !== action.progress.model
      )
        throw new Error('The plan review did not supply a completed receipt.');

      this.completion = {
        progress: { ...progress, report },
        receipt: receiptFile,
      };
    }

    this.sequence = action.sequence;

    if (late) return { kind: 'familiar-updated' };

    if (stagesCompletion) {
      // a runtime switch waits for the digests, which can arrive first with the staged receipt
      if (progress.reviewDigests && !this.subagent.reviewDigests) {
        this.subagent = {
          ...this.subagent,
          reviewDigests: progress.reviewDigests,
        };

        this.emit({ type: 'subagent', subagent: this.subagent });
      }

      return { kind: 'familiar-updated' };
    }

    this.completion = undefined;
    // once its command's exit failed a plan review, the wrapper's terminal report adds to that failure
    const exited = this.planReview && this.subagent.status === 'failed';

    this.subagent = this.withExitFailure(
      {
        ...merged(this.subagent, progress),
        ...(exited && { status: 'failed' as const }),
      },
      exited ? this.subagent.report : undefined,
    );

    if (this.subagent.status !== 'running') {
      this.progressClosed = true;
      this.requests.resolveAll();
    }

    this.emit({ type: 'subagent', subagent: this.subagent });

    return { kind: 'familiar-updated' };
  }

  /** Claude can report failure before the exit summary. terminal reports can still arrive. */
  endInteraction(): void {
    if (this.owner?.released) return;

    this.endedAt ??= performance.now();
    this.requests.resolveAll();
  }

  /** a zero exit verifies a staged review receipt. ordinary terminal reports can arrive after command exit. */
  end(status: 'completed' | 'stopped' | 'failed', failure?: string): void {
    this.owner?.commandEnded();

    if (this.owner?.released) return;

    this.endInteraction();

    if (status === 'failed' && failure) {
      this.exitFailure ??= failure;

      // a failure after the zero exit contradicts the receipt being verified or already confirmed
      if (this.cancelVerification && this.subagent.status === 'running') {
        this.cancelVerification(failure);

        return;
      }

      if (this.planReview && this.subagent.status === 'completed') {
        this.subagent = { ...this.subagent, status: 'failed', report: failure };
        this.emit({ type: 'subagent', subagent: this.subagent });

        return;
      }
    }

    if (this.progressClosed || this.subagent.status !== 'running') {
      const noted =
        status === 'failed' && failure
          ? this.withExitFailure(this.subagent, failure)
          : this.subagent;

      if (noted !== this.subagent) {
        this.subagent = noted;
        this.emit({ type: 'subagent', subagent: noted });
      }

      return;
    }

    const completed = status === 'completed' && this.completion;
    this.completion = undefined;

    if (completed) {
      this.progressClosed = true;
      const cancelled = Promise.withResolvers<void>();

      this.cancelVerification = (report) => {
        this.subagent = {
          ...this.subagent,
          status: 'failed',
          report,
        };

        cancelled.resolve();
        this.emit({ type: 'subagent', subagent: this.subagent });
      };

      this.verification = beforeDeadline(
        Promise.race([
          this.confirm(completed.progress, completed.receipt),
          cancelled.promise,
        ]),
        stopDeadline(),
      )
        .catch((error: unknown) => {
          if (!(error instanceof NativeStopTimeout)) throw error;

          this.failPendingVerification(
            'The plan review receipt verification timed out.',
          );
        })
        .finally(() => {
          this.verification = undefined;
          this.cancelVerification = undefined;
        });

      return;
    }

    this.subagent = {
      ...this.subagent,
      status: status === 'stopped' ? 'stopped' : 'failed',
      ...(this.planReview &&
        status !== 'stopped' && {
          report:
            status === 'failed'
              ? (failure ??
                'The plan review command failed before its receipt was confirmed.')
              : 'The plan review command exited without a staged receipt.',
        }),
    };

    this.emit({ type: 'subagent', subagent: this.subagent });
  }

  /** ends a run whose wrapper can no longer report. */
  settle(status: 'stopped' | 'failed', report?: string): void {
    if (this.subagent.status !== 'running') return;

    this.progressClosed = true;
    this.endedAt ??= performance.now();
    this.requests.resolveAll();
    this.subagent = { ...this.subagent, status, ...(report && { report }) };
    this.emit({ type: 'subagent', subagent: this.subagent });
  }

  private reportProcesses(
    action: Extract<FamiliarAction, { kind: 'familiar-process' }>,
  ): FamiliarOutcome {
    if (!this.takesProcessReport)
      throw new Error('This familiar run takes no process report.');

    this.checkRunning();
    const { wrapper, child } = action;
    const inspection = this.inspection;

    if (!inspection) {
      const started: NonNullable<typeof this.inspection> = { wrapper, child };
      this.inspection = started;

      inspectFamiliarProcesses(
        { wrapper, child },
        this.processes!.prefix,
        familiarRuntimeSchema.parse(this.subagent.runtime),
      ).then(
        (processes) => {
          started.result = { processes };
        },
        (error: unknown) => {
          started.result = { error: errorMessage(error) };
        },
      );

      return { kind: 'familiar-pending' };
    }

    if (inspection.wrapper !== wrapper || inspection.child !== child)
      throw new Error('The familiar run reported a different process pair.');

    if (!inspection.result) return { kind: 'familiar-pending' };

    if ('error' in inspection.result) throw new Error(inspection.result.error);

    if (!this.accepted) {
      this.accepted = true;
      this.owner?.native(inspection.result.processes.child);

      this.processes!.cleanup.watch(
        this.subagent.name,
        inspection.result.processes,
      );
    }

    return { kind: 'familiar-updated' };
  }

  get pendingVerification(): Promise<void> | undefined {
    return this.verification;
  }

  private withExitFailure(
    subagent: Subagent,
    detail = this.exitFailure,
  ): Subagent {
    if (
      !detail ||
      !this.planReview ||
      subagent.status !== 'failed' ||
      subagent.report?.includes(detail)
    )
      return subagent;

    return {
      ...subagent,
      report: [subagent.report, detail].filter(Boolean).join('\n'),
    };
  }

  failPendingVerification(
    report = 'The native session closed before the plan review receipt could be verified.',
  ): void {
    if (this.subagent.status === 'running') this.cancelVerification?.(report);
  }

  private async confirm(
    progress: FamiliarProgress & { report: string },
    receipt: ReviewReceiptFile,
  ): Promise<void> {
    try {
      const { cwd, identity, scratch } = this.reviewScope!;
      const directory = await reviewDirectory(cwd, identity);
      await verifyReviewReceipt(receipt, progress.report, scratch);
      await directory.verify();
    } catch (error) {
      progress = {
        ...progress,
        status: 'failed',
        report: `Could not verify the plan review receipt at command exit: ${errorMessage(error)}`,
      };
    }

    if (this.subagent.status !== 'running') return;

    this.subagent = merged(this.subagent, progress);
    this.emit({ type: 'subagent', subagent: this.subagent });
  }

  private checkRunning(): void {
    if (this.endedAt !== undefined || this.subagent.status !== 'running')
      throw new Error('The familiar run has already ended.');
  }
}
