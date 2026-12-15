import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { opencodeConnected } from '../../agents/opencode/connection.js';
import { joinStops, NativeStop, stopDeadline } from '../../agents/shutdown.js';
import type { AgentStopOptions } from '../../agents/types.js';
import { ReviewLifetime } from './review-lifetime.js';
import { errorMessage } from '../../errors.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import {
  checkCommittedTexts,
  checkoutTexts,
  committedReviewContext,
  stagingStopped,
  expandedTargets,
  ExpandedReviewRefusal,
  reviewTip,
} from './expanded-review.js';
import type { ReviewExpansion, ReviewVerification } from './expanded-review.js';
import type { ReviewBatch } from './feedback-receipts.js';
import {
  interruptibleDirectory,
  interruptibleRead,
  openReviewFile,
  reviewDirectory,
  reviewTargets,
  snapshotTargets,
} from './review-files.js';
import {
  brief,
  correctionPrompt,
  describeCheckFailure,
  describeDiscoveryBlockers,
  describeFinding,
  lineCount,
  parseDeclines,
  parseExpansion,
  parseFileReview,
  reviewDiff,
  reviewerCommand,
} from './review.js';
import type {
  Correction,
  DiscoveryBlockers,
  FileReview,
  Texts,
} from './review.js';
import { checkTargets, reviewRoot } from './review-checks.js';
import type { CheckFailure } from './review-checks.js';
import type { Reviewer, ReviewerResult, Reviewers } from './reviewers.js';
import { routingView } from '../runtime/familiar-only.js';
import { modelName, type ModelChoice } from '../runtime/models.js';
import type { Routed } from '../runtime/routing.js';
import { agentLabel, type Snapshot } from '../snapshot.js';
import { untitled } from '../state.js';
import type { ConversationRecord, DisplayUpdate } from '../state.js';

export type ReviewCorrectionDigests = Readonly<Record<string, string>>;

export interface ReviewRequest {
  declined?: string;
  outgoingPatch?: string;

  retain(text: string): void;

  finalCorrection(digests: ReviewCorrectionDigests): void;

  feedback?: {
    batch: ReviewBatch;
    tip: string;
    expansion?: ReviewExpansion;
    handOff(expansion: ReviewExpansion): void;

    verifiedBase(base: string): void;
  };
}

/** a finished review whose continuation waits for delivery to reopen. it holds the outcome, which goes with that turn. */
export interface ReviewContinuation {
  argument: string;
  outcome: string[];
  correctionDigests?: ReviewCorrectionDigests;
  expansion?: ReviewExpansion;
  verification?: ReviewVerification;
}

/** the outcome quotes reviewer output, so it reaches the agent only as an untrusted report. */
export const reviewReport = ({ argument, outcome }: ReviewContinuation) =>
  [`Outcome of /review ${argument}:`, ...outcome].join('\n');

/** what a review needs from the coordinator. */
interface ReviewHost {
  conversation: ConversationRecord;

  /** the agent asked for it, so a run that never started tells the agent why. */
  requested: boolean;
  coordination:
    | Pick<
        SessionCoordination,
        'router' | 'commandPrefixes' | 'familiarBinding'
      >
    | undefined;
  reviewers: Pick<Reviewers, 'run'>;

  /** where the brief and reports go; app startup passes one outside agent scratch. */
  staging: string;

  agents: Snapshot['agents'];

  /** read at each notice, since a refresh can replace the catalog mid-review. */
  models(): readonly ModelChoice[];

  lifetime: ReviewLifetime;
  notice(text: string): void;

  contextCleanup(): (removing: Promise<void>) => Promise<void>;

  failed(error: unknown): void;

  display(update: DisplayUpdate): void;

  /** keeps context for the agent's next turn. */
  retain(text: string): void;

  finalCorrection?: ReviewRequest['finalCorrection'];
  feedback?: ReviewRequest['feedback'];
  declined?: ReviewRequest['declined'];
  outgoingPatch?: ReviewRequest['outgoingPatch'];

  retainedReport(
    name: string,
    report: string,
    signal: AbortSignal,
    review: RetainedReview,
  ): Promise<void>;

  /** runs a silent correction turn and returns its reply; undefined when it or its memory publication didn't settle. `delivered` runs once the agent has the prompt. */
  turn(
    correction: Correction,
    delivered?: () => void,
  ): Promise<string | undefined>;

  /** runs the rounds as one operation in the running phase. */
  operate(rounds: () => Promise<void>): Promise<void>;

  /** whether the operation settled without an error and left Witch idle. */
  idle(): boolean;
}

const reviewName = /(?:[^\s"'\\]|\\[^]|"[^"]*"|'[^']*')+/g;

/** `/review`'s file names: quotes or a backslash keep a space inside one name. none when a quote or a final backslash is left open. */
function reviewNames(argument: string): string[] {
  if (argument.replace(reviewName, '').trim()) return [];

  return [...argument.matchAll(reviewName)].map(([name]) =>
    name.replace(
      /\\([^])|"([^"]*)"|'([^']*)'/g,
      (_, escaped?: string, double?: string, single?: string) =>
        escaped ?? double ?? single!,
    ),
  );
}

export class FileReviews {
  private current?: ReviewLifetime;
  private retained = new Set<ReviewLifetime>();
  private pending?: {
    argument: string;
    declined?: string;
    outgoingPatch?: string;
  };

  constructor(
    private readonly failed: (error: unknown) => void,
    private readonly retainReviewers: (deadline: number) => boolean,
  ) {}

  get active(): boolean {
    return !!this.current;
  }

  /** closes reviewer admission before preserving the batch, under the caller's stop deadline. */
  prepareStop(options: AgentStopOptions, switching = false): AgentStopOptions {
    const stop = { ...options, deadline: stopDeadline(options.deadline) };
    const review = this.current;

    if (!review || (!this.retainReviewers(stop.deadline) && !switching))
      return stop;

    const batch = review.preserve(new NativeStop(stop));

    if (!batch) return stop;

    this.retained.add(review);
    const forget = () => this.retained.delete(review);
    void batch.then(forget, forget);

    return stop;
  }

  get carrying(): boolean {
    return this.retained.size > 0;
  }

  get busy(): boolean {
    return this.active || this.carrying;
  }

  /** the agent's request that hasn't started. */
  get requested() {
    return this.pending;
  }

  /** records the agent's request, or refuses with the reason. */
  request(
    argument: string,
    allowEmpty = false,
    declined?: string,
    outgoingPatch?: string,
  ): void {
    if (this.busy)
      throw new Error(
        'A /review is already running. Request another once it ends.',
      );

    if (this.pending !== undefined)
      throw new Error(
        `A /review of ${this.pending.argument} is already waiting to run. That request stands.`,
      );

    if (
      !(allowEmpty && argument === '') &&
      !reviewNames(argument).some(Boolean)
    )
      throw new Error('Name the files to review.');

    this.pending = { argument, declined, outgoingPatch };
  }

  takeRequest() {
    const request = this.pending;
    this.pending = undefined;

    return request;
  }

  stop(reason: Error): Promise<void> | undefined {
    if (!this.current?.retained) return this.current?.stop(reason);
  }

  async close(reason: Error): Promise<void> {
    await joinStops([...this.retained].map((review) => review.stop(reason)));
  }

  async run(
    argument: string,
    host: Omit<ReviewHost, 'lifetime' | 'failed'>,
  ): Promise<boolean> {
    const lifetime = new ReviewLifetime();
    this.current ??= lifetime;
    const reasons: string[] = [];
    let retained = false;

    try {
      return await runReviewCommand(argument, {
        ...host,
        lifetime,
        failed: this.failed,
        notice: (text) => {
          reasons.push(text);
          host.notice(text);
        },
        retain: (text) => {
          retained = true;
          host.retain(text);
        },
      });
    } catch (error) {
      if (!host.requested) throw error;

      reasons.push(errorMessage(error));
      this.failed(error);

      return false;
    } finally {
      if (this.current === lifetime) this.current = undefined;

      // this can follow reviewers or a correction turn, so it doesn't say the review never ran
      if (host.requested && !retained)
        host.retain(
          `Witch could not complete /review ${argument}: ${lifetime.signal.aborted ? 'it was stopped' : (reasons.at(-1) ?? 'it did not start')}`,
        );
    }
  }
}

interface ReviewOutcome {
  stop: string;
  /** true for a settled review. */
  ok: boolean;
  /** the blockers correction turns declined over the whole review. */
  declined: number;
  /** the non-blocking findings correction turns received over the whole review. */
  nonBlocking: number;
  /** the mechanical failures at the last check. */
  remaining: number;
  directory: string;
  correctionDigests?: ReviewCorrectionDigests;
  expansion?: ReviewExpansion;
  verifiedBase?: string;
}

function isReviewAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (error === signal.reason ||
      (error instanceof Error && error.cause === signal.reason))
  );
}

const counted = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? '' : 's'}`;

/** `/review`'s rounds as one operation; true once they settle and the operation settles cleanly. */
async function runReviewCommand(
  argument: string,
  host: ReviewHost,
): Promise<boolean> {
  let outcome: ReviewOutcome | undefined;

  await host.operate(async () => {
    outcome = await runReview(argument, host).catch((error: unknown) => {
      if (isReviewAbort(error, host.lifetime.signal)) return undefined;

      if (!(error instanceof ExpandedReviewRefusal)) throw error;

      host.notice(`Review stopped: ${errorMessage(error)}`);

      return undefined;
    });
  });

  if (host.lifetime.signal.aborted || !host.idle()) return false;

  if (outcome?.expansion) host.feedback?.handOff(outcome.expansion);

  if (!outcome?.ok) return false;

  if (outcome.verifiedBase) host.feedback?.verifiedBase(outcome.verifiedBase);

  const { stop, declined, nonBlocking, remaining, directory } = outcome;

  host.notice(
    `Review finished: ${stop}${declined ? ` · ${counted(declined, 'blocker')} declined` : ''} · ${counted(nonBlocking, 'non-blocking finding')} sent · ${counted(remaining, 'mechanical failure')} remain${remaining === 1 ? 's' : ''} · reports in ${directory}`,
  );

  if (outcome.correctionDigests)
    host.finalCorrection?.(outcome.correctionDigests);

  return true;
}

/** retained reports use the same verdict contract but keep their raw citations. */
function reviewerFindings(
  result: ReviewerResult,
  route: Routed,
  cwd: string,
  files: readonly string[],
  options?: Parameters<typeof parseFileReview>[3],
): FileReview | { failure: string } {
  let reason: string;

  if (result.status !== 'completed') {
    const lastLine = result.report.trim().split('\n').at(-1);

    reason = [
      result.status ? `ended ${result.status}` : 'ended without registering',
      !lastLine?.startsWith('```') && lastLine?.slice(0, 500),
    ]
      .filter(Boolean)
      .join(' · ');
  } else if (result.code !== 0) reason = `exited with code ${result.code}`;
  else if (result.model !== route.model)
    reason = `ran on ${result.model ?? 'an unreported model'}, not ${route.model}`;
  else {
    const report = parseFileReview(result.report, cwd, files, options);

    if (!('invalid' in report)) return report;

    reason = `did not report ${options?.verificationBlockers === undefined ? 'findings' : 'verification'}: ${report.invalid}`;
  }

  return {
    failure: result.diagnostics ? `${reason}: ${result.diagnostics}` : reason,
  };
}

function reviewerProblem({ name, reportFile }: Reviewer, reason: string) {
  return `${name} ${reason} · report ${reportFile}`;
}

export interface RetainedReview {
  reportFile: string;
  checkTargets(
    signal: AbortSignal,
  ): Promise<string | undefined | (() => Promise<string | undefined>)>;
}

type ReviewDirectory = Awaited<ReturnType<typeof reviewDirectory>>;

async function verifyReviewDirectories(
  directory: ReviewDirectory,
  checkout: ReviewDirectory,
) {
  await directory.verify();

  if (directory.path !== checkout.path) await checkout.verify();
}

/** keep one digest per target for later delivery attempts. */
async function retainedTargetCheck(
  directory: ReviewDirectory,
  checkout: ReviewDirectory,
  control: string,
  texts: Texts,
  workers: AbortSignal,
): Promise<RetainedReview['checkTargets']> {
  const targets: { path: string; size: number; digest: string }[] = [];

  for (const [name, text] of Object.entries(texts)) {
    const hash = createHash('sha256');
    let size = 0;

    // keep the UI responsive when a completed report outlives a large review.
    for (const [chunk] of text.matchAll(/.{1,16384}/gsu)) {
      await yieldToEvents();
      workers.throwIfAborted();
      hash.update(chunk);
      size += Buffer.byteLength(chunk);
    }

    targets.push({
      path: resolve(directory.path, name),
      size,
      digest: hash.digest('hex'),
    });
  }

  return (signal) =>
    interruptibleRead(async () => {
      await verifyReviewDirectories(directory, checkout);
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const changed = 'has a report from before the targets changed';
      const verified: { path: string; before: BigIntStats }[] = [];

      for (const target of targets) {
        signal.throwIfAborted();

        const { file, size } = await openReviewFile(
          target.path,
          [checkout.path],
          control,
        );

        try {
          if (size !== target.size) return changed;

          const before = await file.stat({ bigint: true });
          const hash = createHash('sha256');
          let remaining = size;

          for (;;) {
            signal.throwIfAborted();

            const { bytesRead } = await file.read(
              buffer,
              0,
              Math.min(buffer.length, remaining + 1),
            );

            if (!bytesRead) break;

            if (bytesRead > remaining) return changed;

            hash.update(buffer.subarray(0, bytesRead));
            remaining -= bytesRead;
          }

          if (remaining || hash.digest('hex') !== target.digest) return changed;

          verified.push({ path: target.path, before });
        } finally {
          await file.close();
        }
      }

      // recheck names after every review in the outgoing batch has finished hashing.
      return () =>
        interruptibleRead(async () => {
          for (const { path, before } of verified) {
            signal.throwIfAborted();

            const { file } = await openReviewFile(
              path,
              [checkout.path],
              control,
            );

            try {
              const after = await file.stat({ bigint: true });

              if (
                after.dev !== before.dev ||
                after.ino !== before.ino ||
                after.ctimeNs !== before.ctimeNs
              )
                return changed;
            } finally {
              await file.close();
            }
          }

          await verifyReviewDirectories(directory, checkout);
        }, signal).catch((error: unknown) => {
          if (!signal.aborted)
            return `could not verify the targets: ${errorMessage(error)}`;
        });
    }, signal).catch((error: unknown) => {
      if (!signal.aborted)
        return `could not verify the targets: ${errorMessage(error)}`;
    });
}

async function deliverRetainedReview(
  host: ReviewHost,
  reviewer: Reviewer & { route: Routed },
  result: ReviewerResult,
  cwd: string,
  files: readonly string[],
  targets: () => Promise<RetainedReview['checkTargets']>,
  discovery: DiscoveryBlockers | undefined,
): Promise<void> {
  const signal = host.lifetime.workerSignal;

  if (signal.aborted) return;

  try {
    const review = reviewerFindings(result, reviewer.route, cwd, files, {
      verificationBlockers: discovery?.blockers.length,
    });

    if ('failure' in review) {
      host.notice(
        `Review stopped: ${reviewerProblem(reviewer, review.failure)}`,
      );

      return;
    }

    const retained = {
      reportFile: reviewer.reportFile,
      checkTargets: await targets(),
    };

    const report = discovery
      ? `${describeDiscoveryBlockers(discovery)}\n\nVerification report:\n${result.report}`
      : result.report;

    await interruptibleRead(
      () => host.retainedReport(reviewer.name, report, signal, retained),
      signal,
    );
  } catch (error) {
    if (!signal.aborted) host.notice(errorMessage(error));
  }
}

async function collectReviewerBatch(
  host: ReviewHost,
  /** read once a reviewer finishes, since a refused staging moves the round to the checkout. */
  cwd: () => string,
  files: readonly string[],
  reviewers: readonly (Reviewer & { route: Routed })[],
  targets: () => Promise<RetainedReview['checkTargets']>,
  discovery: DiscoveryBlockers | undefined,
  launch: (
    settled: (index: number, result: ReviewerResult) => void,
  ) => Promise<ReviewerResult[]>,
) {
  const { lifetime } = host;
  const { signal, workerSignal } = lifetime;
  const finished = new Map<number, ReviewerResult>();
  const reporting: Promise<void>[] = [];

  const deliverFinished = () => {
    if (!lifetime.retained || workerSignal.aborted) return;

    for (const [index, result] of finished) {
      reporting.push(
        deliverRetainedReview(
          host,
          reviewers[index]!,
          result,
          cwd(),
          files,
          targets,
          discovery,
        ),
      );
    }

    finished.clear();
  };

  signal.addEventListener('abort', deliverFinished, { once: true });

  const batch = launch((index, result) => {
    finished.set(index, result);
    deliverFinished();
  });

  const delivered = lifetime.track(
    batch
      .catch((error: unknown) => {
        if (lifetime.retained) {
          if (isReviewAbort(error, signal)) return [];

          host.failed(error);
        }

        throw error;
      })
      .finally(async () => {
        signal.removeEventListener('abort', deliverFinished);
        deliverFinished();
        await Promise.all(reporting);
      }),
  );

  return interruptibleRead(() => delivered, signal).catch(
    async (error: unknown) => {
      if (!isReviewAbort(error, signal)) throw error;

      if (!lifetime.retained)
        await delivered.catch((failure: unknown) => {
          if (!isReviewAbort(failure, workerSignal)) throw failure;
        });

      return undefined;
    },
  );
}

/** runs review rounds until they settle or stop. undefined when routing is unavailable or no targets are accepted. */
async function runReview(
  argument: string,
  host: ReviewHost,
): Promise<ReviewOutcome | undefined> {
  const { conversation, coordination, feedback, lifetime } = host;
  const { signal, workerSignal } = lifetime;
  const { cwd: requestedDirectory } = conversation;
  const expansion = feedback?.expansion;
  const outgoingPatch = expansion ? undefined : host.outgoingPatch;
  const router = coordination?.router;

  if (!coordination || !router) {
    host.notice('This Witch cannot route work.');

    return;
  }

  const named = reviewNames(argument);

  if (!named.some(Boolean) && !(expansion && argument === '')) {
    host.notice('Use /review <files>.');

    return;
  }

  // Escape releases a stalled filesystem operation. Git stays outside, since it
  // stops on the signal and reports a process group that failed to stop
  const bounded = <T>(read: () => Promise<T>) =>
    interruptibleRead(read, signal);

  const directoryAtStart = await bounded(() =>
    reviewDirectory(requestedDirectory),
  );

  const top = await reviewRoot(directoryAtStart.path, signal);
  const checkout = await bounded(() => reviewDirectory(top));
  const root = checkout.path;
  const cwd = expansion ? root : directoryAtStart.path;
  const roots = [root];

  const control = dirname(
    await bounded(() => realpath(coordination.familiarBinding().directory)),
  );

  const files = await bounded(() =>
    reviewTargets(named, cwd, roots, signal, control, !!expansion),
  );

  if ('refused' in files) {
    host.notice(files.refused);

    return;
  }

  if (expansion && expansion.root !== root)
    throw new ExpandedReviewRefusal('The expanded review checkout changed.');

  const prepared =
    expansion &&
    (await expandedTargets(
      root,
      feedback.batch.pullRequest,
      expansion.tip,
      feedback.tip,
      files,
      signal,
    ));

  const citations = prepared ? [...files, ...prepared.deleted] : files;
  const allowExpansion = !!feedback && !expansion;

  const preparedHead = async (checkSignal: AbortSignal) => {
    if (feedback && (await reviewTip(root, checkSignal)) !== feedback.tip)
      throw new ExpandedReviewRefusal('The prepared review commit changed.');
  };

  if (!prepared && allowExpansion) await preparedHead(signal);

  if (conversation.title === untitled)
    conversation.title = `Review ${files.join(' ')}`.slice(0, 80);

  host.display({
    id: randomUUID(),
    kind: 'user',
    text: `/review ${argument}`,
    cwd,
  });

  const model = conversation.sessions[conversation.agent]?.model;

  const action = {
    kind: 'route' as const,
    work: 'review' as const,
    ...(model ? { of: { runtime: conversation.agent, model } } : {}),
  };

  const staged = await interruptibleDirectory(
    join(host.staging, 'review-'),
    signal,
  );

  const directory = await bounded(() => realpath(staged));
  const run = randomBytes(4).toString('hex');

  const verifyDirectories = async () => {
    await bounded(() => verifyReviewDirectories(directoryAtStart, checkout));
    signal.throwIfAborted();
  };

  const read = async () => {
    await verifyDirectories();

    const snapshot = await bounded(() =>
      snapshotTargets(cwd, files, roots, signal, control),
    );

    await verifyDirectories();

    return snapshot;
  };

  const check = async (
    snapshot: Awaited<ReturnType<typeof read>>,
    commit?: string,
  ) => {
    await verifyDirectories();

    const failures = await checkTargets(cwd, snapshot, {
      root,
      signal,
      control,
      commit,
    });

    await verifyDirectories();

    return failures;
  };

  const same = (a: Texts, b: Texts) =>
    files.every((file) => a[file] === b[file]);

  const identities = (failures: CheckFailure[], texts: Texts) => {
    const lines = new Map(
      files.map((file) => [file, texts[file]!.split(/\r?\n/)]),
    );

    return failures.map(
      (failure) =>
        `${failure.file}\0${failure.message}\0${lines.get(failure.file)?.[failure.line - 1] ?? ''}`,
    );
  };

  const countsFor = (seen: string[]) => {
    const counts = new Map<string, number>();

    for (const identity of seen)
      counts.set(identity, (counts.get(identity) ?? 0) + 1);

    return counts;
  };

  let known: CheckFailure[] = [];
  let committedFailures: CheckFailure[] = [];
  /** how many copies of each failure a correction turn received, so each gets one attempt. */
  let sent = new Map<string, number>();

  /**
   * the failures with more copies than a correction received, every copy, since which one is new can't be told apart.
   * copies that are gone are forgotten first, so one that comes back counts as new.
   */
  const unsent = (failures: CheckFailure[], texts: Texts) => {
    const seen = identities(failures, texts);
    const counts = countsFor(seen);

    sent = new Map(
      [...counts].map(([identity, count]) => [
        identity,
        Math.min(count, sent.get(identity) ?? 0),
      ]),
    );

    return {
      counts,
      failures: failures.filter(
        (_, index) => counts.get(seen[index]!)! > sent.get(seen[index]!)!,
      ),
    };
  };

  let verification = expansion?.discovery;
  let mechanicalDiff = '';
  let rounds = 0;
  let blockers = 0;
  let nonBlocking = 0;

  const outcome = (
    stop: string,
    ok: boolean,
    remaining = known.length,
    correctionDigests?: ReviewCorrectionDigests,
  ): ReviewOutcome => {
    host.retain(
      `Witch ran /review ${argument}: ${stop} · ${counted(rounds, 'round')} · ${counted(blockers, 'blocker')} sent for correction · ${verification?.declined.length ?? 0} declined · ${counted(nonBlocking, 'non-blocking finding')} sent · ${counted(remaining, 'mechanical failure')} ${ok ? (remaining === 1 ? 'remains' : 'remain') : 'at the last completed check'} · reports in ${directory}`,
    );

    for (const line of contextLines) host.retain(line);

    if (committedFailures.length)
      host.retain(
        [
          'Committed mechanical failures:',
          ...committedFailures.map(describeCheckFailure),
        ].join('\n'),
      );

    return {
      stop,
      ok,
      declined: verification?.declined.length ?? 0,
      nonBlocking,
      remaining,
      directory,
      ...(correctionDigests && { correctionDigests }),
      ...(prepared && { verifiedBase: prepared.base }),
    };
  };

  const stopped = (reason: string, notice = reason): ReviewOutcome => {
    if (!signal.aborted) host.notice(`Review stopped: ${notice}`);

    return outcome(reason, false);
  };

  /** where each launched round's reviewers read repository context, which the continuation compares with what it pushes. */
  const contextLines = new Set<string>();
  /** a patch review outside a feedback batch stages this commit for its reviewers in both passes. */
  let pushed: string | undefined;

  if (!feedback && outgoingPatch !== undefined)
    try {
      pushed = await reviewTip(root, signal);
    } catch (error) {
      // a stop that could not confirm Git's exit stays a failure
      if (signal.aborted) throw error;

      return stopped(
        `the commit being pushed could not be read: ${errorMessage(error)}`,
      );
    }

  for (const number of prepared ? [2] : [1, 2]) {
    const verificationBlockers = verification?.blockers.length;
    const incomplete = `round ${number} did not complete`;

    const committed =
      feedback && (!verification || prepared) ? feedback.tip : undefined;

    const tip = committed ?? pushed;

    // a directory per pass, so one that cleanup left behind can't refuse the next pass's staging
    let context = tip
      ? { directory: join(directory, `commit-${number}`), tip }
      : undefined;

    const citationCwd = () =>
      context ? resolve(context.directory, relative(root, cwd)) : cwd;

    let snapshot = await read();
    const committedCheckout = committed ? snapshot.texts : undefined;

    if (committed) {
      await preparedHead(signal);
      const rooted = checkoutTexts(root, cwd, snapshot.texts);

      const exact = prepared
        ? await prepared.checkTexts(rooted)
        : await checkCommittedTexts(root, committed, rooted, signal);

      snapshot = {
        ...snapshot,
        texts: Object.fromEntries(
          files.map((file) => [
            file,
            exact[relative(root, resolve(cwd, file))]!,
          ]),
        ),
      };
    }

    const beforeChecks =
      number === 1 && outgoingPatch !== undefined ? snapshot.texts : undefined;

    let failures = await check(snapshot, committed);
    // before each correction, so one that doesn't settle still reports what the check found
    known = failures;

    if (committed) committedFailures = failures;

    // a second pass sends failures the first correction introduced
    for (let pass = 0; !committed && pass < 2; pass++) {
      const { counts, failures: fresh } = unsent(failures, snapshot.texts);

      if (!fresh.length) break;

      sent = counts;

      if (
        (await host.turn(
          correctionPrompt({ targets: files, failures: fresh }),
        )) === undefined
      )
        return stopped(incomplete);

      snapshot = await read();
      failures = await check(snapshot);
      known = failures;
    }

    const { texts } = snapshot;

    if (beforeChecks)
      mechanicalDiff = await reviewDiff(beforeChecks, texts, signal);

    const checkedOut = committedCheckout ?? texts;
    const unreported = new Set(unsent(failures, texts).failures);

    const reported = committed
      ? failures
      : failures.filter((failure) => !unreported.has(failure));

    const scope = verification ? 'verification' : 'full';

    if (signal.aborted) return stopped(incomplete);

    const cancelled = Promise.withResolvers<undefined>();
    const cancel = () => cancelled.resolve(undefined);
    signal.addEventListener('abort', cancel, { once: true });

    const reply = await Promise.race([
      router(action, signal),
      cancelled.promise,
    ]).finally(() => signal.removeEventListener('abort', cancel));

    if (!reply || signal.aborted) return stopped(incomplete);

    if (reply.kind === 'error') return stopped(reply.message);

    if (reply.kind !== 'route') return stopped('unexpected route reply');

    const { routes } = reply;

    if (!routes.length) return stopped('no reviewer was routed');

    // read before any notice, whose listeners can close Witch and make the lookup throw; a correction that reconnects gets a new prefix
    const prefix = coordination.commandPrefixes().familiar;

    const { agents, catalog } = routingView(
      {
        agents: host.agents,
        models: host.models(),
        latest: {},
      },
      opencodeConnected(),
    );

    host.notice(
      `Review round ${number} · ${scope}: ${routes
        .map(
          ({ runtime, model }) =>
            `${agentLabel(agents, runtime)} · ${modelName(catalog, runtime, model)}`,
        )
        .join(', ')}`,
    );

    const briefFile = join(directory, `round-${number}-brief.md`);

    const reviewers: (Reviewer & { route: Routed })[] = routes.map((route) => {
      const name = `review-${run}-${number}-${route.runtime}`;
      const reportFile = join(directory, `${name}.md`);

      return {
        name,
        route,
        reportFile,
        command: reviewerCommand({
          prefix,
          route,
          name,
          reportFile,
          briefFile,
        }),
      };
    });

    let checkRetained: Promise<RetainedReview['checkTargets']> | undefined;

    const targets = () =>
      (checkRetained ??= retainedTargetCheck(
        expansion ? checkout : directoryAtStart,
        checkout,
        control,
        checkedOut,
        workerSignal,
      ).then((check) => async (checkSignal) => {
        const headProblem = async () => {
          // a pass that fell back to the checkout staged no commit
          if (!context) return;

          try {
            if (committed) await preparedHead(checkSignal);
            else if ((await reviewTip(root, checkSignal)) !== context.tip)
              return 'has a report whose staged commit is no longer checked out';
          } catch (error) {
            if (checkSignal.aborted) throw error;

            return `has a report whose prepared commit could not be verified: ${errorMessage(error)}`;
          }
        };

        const problem = await headProblem();

        if (problem) return problem;

        const freshness = await check(checkSignal);

        return (committed || context) && typeof freshness === 'function'
          ? async () => (await headProblem()) ?? freshness()
          : freshness;
      }));

    const results = await collectReviewerBatch(
      host,
      citationCwd,
      citations,
      reviewers,
      targets,
      verification,
      async (settled) => {
        const processes: Promise<void>[] = [];
        const staged = context?.directory;
        let finishCleanup: ReturnType<ReviewHost['contextCleanup']> | undefined;
        let staging: Promise<void> | undefined;
        let fallback: string | undefined;

        const stage = ({ directory, tip }: NonNullable<typeof context>) => {
          finishCleanup = host.contextCleanup();

          return committedReviewContext(
            root,
            tip,
            directory,
            signal,
            (finished) => processes.push(finished),
          );
        };

        // the directory may appear after Escape releases a stalled staging operation
        const removeContext = async (attempt: Promise<void>) => {
          const remove = () => rm(staged!, { force: true, recursive: true });
          const removing = finishCleanup!(attempt.then(remove, remove));
          await bounded(() => removing).catch(() => {});
        };

        try {
          // a patch review stages before its brief says where reviewers read, so a tree staging refuses falls back to the checkout
          if (context && !committed) {
            const attempt = stage(context);

            try {
              await bounded(() => attempt);
              staging = attempt;
            } catch (error) {
              await removeContext(attempt);

              // any tree staging can't produce, such as one with an unfetched subtree, leaves the checkout. only a stop is not a fallback
              if (stagingStopped(error, signal)) throw error;

              fallback = `Round ${number}'s reviewers read repository context from the checkout, not the commit: ${errorMessage(error)}`;
              context = undefined;
            }
          }

          const text = brief({
            texts,
            known: reported,
            declined: host.declined,
            outgoingPatch,
            mechanicalDiff,
            expandable: allowExpansion,
            ...(context && { citationDirectory: relative(root, cwd) }),
            ...(verification && {
              verification: {
                ...verification,
                diff: await reviewDiff(
                  verification.texts,
                  prepared
                    ? Object.fromEntries(
                        Object.entries(texts).filter(([file]) =>
                          Object.hasOwn(verification!.texts, file),
                        ),
                      )
                    : texts,
                  signal,
                ),
              },
            }),
            ...(prepared &&
              expansion && {
                expanded: {
                  added: files.filter(
                    (file) => !Object.hasOwn(expansion.discovery.texts, file),
                  ),
                  deleted: prepared.deleted,
                  history: prepared.history,
                  removals: prepared.removals,
                  omitted: Object.keys(expansion.discovery.texts).filter(
                    (file) => !citations.includes(file),
                  ),
                },
              }),
          });

          // exclusive, so a link already at the path is never followed
          await bounded(() =>
            writeFile(briefFile, text, { flag: 'wx', signal }),
          );

          await verifyDirectories();

          if (context && !staging) staging = stage(context);

          if (staging) await bounded(() => staging!);

          // a notice can switch runtimes, so it comes before the last stop check
          if (fallback) host.notice(fallback);

          signal.throwIfAborted();
          lifetime.beginReviewerLaunch();

          if (fallback) contextLines.add(fallback);
          else if (!committed && context)
            contextLines.add(
              `Reviewers read repository context outside the targets from commit ${context.tip}.`,
            );

          const reviewerCwd = context?.directory ?? cwd;

          return await host.reviewers.run({
            cwd: reviewerCwd,
            reviewers,
            targets: citations,
            ...(citationCwd() !== reviewerCwd && {
              citationDirectory: citationCwd(),
            }),
            ...(verificationBlockers !== undefined && { verificationBlockers }),
            signal: workerSignal,
            settled,
          });
        } catch (error) {
          if (isReviewAbort(error, signal))
            await joinStops(
              processes.map((finished) =>
                finished.catch((failure: unknown) => {
                  if (!isReviewAbort(failure, signal)) throw failure;
                }),
              ),
            );

          throw error;
        } finally {
          if (staging) await removeContext(staging);
        }
      },
    );

    if (!results || signal.aborted) return stopped(incomplete);

    const reviews: FileReview[] = [];
    const failed: { reviewer: Reviewer; failure: string }[] = [];

    const lines = new Map(
      citations.map((file) => [
        file,
        Object.hasOwn(texts, file) ? lineCount(texts[file]!) : 0,
      ]),
    );

    for (const [index, result] of results.entries()) {
      const reviewer = reviewers[index]!;

      const review = reviewerFindings(
        result,
        reviewer.route,
        citationCwd(),
        citations,
        {
          lines,
          verificationBlockers,
        },
      );

      if ('failure' in review)
        failed.push({ reviewer, failure: review.failure });
      else reviews.push(review);
    }

    const findings = reviews.flatMap((review) => review.findings);
    const sentBlockers = findings.filter(({ blocking }) => blocking);
    const discovery = verification;

    const outstanding = discovery
      ? reviews
          .flatMap((review) => review.verdicts)
          .filter(
            ({ blocker, verdict }) =>
              verdict === 'blocking' ||
              (verdict === 'declined' &&
                !discovery.declined.some(
                  ({ finding }) => finding === discovery.blockers[blocker - 1],
                )),
          )
      : [];

    const retainVerification = (
      discovery: DiscoveryBlockers,
      incomplete: boolean,
    ) => {
      if (!host.requested) return;

      for (const finding of findings) host.retain(describeFinding(finding));

      if (incomplete || outstanding.length)
        host.retain(describeDiscoveryBlockers(discovery));

      for (const { blocker, verdict, evidence } of outstanding) {
        const detail =
          verdict === 'declined' ? 'no decline was recorded' : evidence;

        host.retain(`Verification for blocker ${blocker}: ${detail}`);
      }
    };

    if (failed.length) {
      const diagnostics = failed
        .map(({ reviewer, failure }) => reviewerProblem(reviewer, failure))
        .join('; ');

      // only requested outcomes travel as reports. manual outcomes join the next turn's instruction context
      const reason = host.requested
        ? diagnostics
        : failed
            .map(({ reviewer }) =>
              reviewerProblem(reviewer, 'did not complete successfully'),
            )
            .join('; ');

      if (!verification) return stopped(reason, diagnostics);

      const stale = same((await read()).texts, checkedOut)
        ? undefined
        : 'the targets changed during verification';

      if (!stale && committed) await preparedHead(signal);

      const details = stale ? `${diagnostics} · ${stale}` : diagnostics;

      const outcome = stopped(
        stale ? `${reason} · ${stale}` : reason,
        `${details} · reports in ${directory}`,
      );

      if (!stale && !signal.aborted) retainVerification(verification, true);

      return outcome;
    }

    const afterReviewers = await read();

    if (!same(afterReviewers.texts, checkedOut))
      return stopped('the targets changed while reviewers read them');

    if (committed) await preparedHead(signal);

    rounds++;

    if (verification && (sentBlockers.length || outstanding.length)) {
      const reason = 'verification found unresolved or new blockers';
      const outcome = stopped(reason, `${reason} · reports in ${directory}`);
      retainVerification(verification, false);

      return outcome;
    }

    let received = false;

    const answer = findings.length
      ? await host.turn(
          correctionPrompt({
            targets: files,
            findings,
            declined: host.declined,
            outgoingPatch,
            mechanicalDiff,
            allowExpansion: allowExpansion && !verification,
            checkoutRoot: !!prepared,
          }),
          () => (received = true),
        )
      : '';

    // findings the agent received count as sent even when its turn then doesn't settle
    if (received) {
      blockers += sentBlockers.length;
      nonBlocking += findings.length - sentBlockers.length;
    }

    if (answer === undefined) return stopped(incomplete);

    // read before settling, so a correction that removed a target fails the review. with no correction, the text
    // just compared is what settles, so an edit landing after that compare can't pass unreviewed
    const corrected = findings.length ? await read() : afterReviewers;

    if (!sentBlockers.length) {
      const settled = `settled: round ${number} found no blockers in a ${scope} pass`;
      const unchanged = same(corrected.texts, checkedOut);
      let finalSnapshot = unchanged ? snapshot : corrected;

      if (committed && !unchanged)
        finalSnapshot = {
          ...corrected,
          texts: Object.fromEntries(
            Object.entries(corrected.texts).map(([file, text]) => [
              file,
              text === checkedOut[file] ? texts[file]! : text,
            ]),
          ),
        };

      const final = await check(finalSnapshot, committed);
      const before = known;
      known = final;

      // a changed final snapshot holds corrections the prepared commit lacks
      if (committed && unchanged) committedFailures = final;

      if (unchanged) return outcome(settled, true, final.length);

      const stop = `${settled} · final targets differ from the snapshot reviewers checked`;
      const previous = countsFor(identities(before, texts));

      const introduced = identities(final, finalSnapshot.texts).findIndex(
        (identity) => {
          const remaining = previous.get(identity) ?? 0;

          if (!remaining) return true;

          previous.set(identity, remaining - 1);

          return false;
        },
      );

      if (prepared && introduced !== -1) {
        const { file, line, message } = final[introduced]!;

        return stopped(
          `the final correction introduced a mechanical failure at ${file}:${line}: ${message}`,
        );
      }

      if (!host.finalCorrection || introduced !== -1)
        return outcome(stop, true, final.length);

      const digests = Object.fromEntries(
        Object.entries(corrected.texts).map(([name, text]) => [
          relative(root, resolve(cwd, name)),
          createHash('sha256').update(text).digest('hex'),
        ]),
      );

      return outcome(stop, true, final.length, digests);
    }

    const declined = parseDeclines(answer, sentBlockers);
    const expanded = allowExpansion ? parseExpansion(answer, sentBlockers) : [];

    if ('invalid' in expanded) return stopped(expanded.invalid);

    if (expanded.length) {
      await preparedHead(signal);

      const blockers = sentBlockers.map((finding) => ({
        ...finding,
        file: relative(root, resolve(cwd, finding.file)),
      }));

      const stop =
        'an authorized blocker needs a correction outside the review targets';

      host.notice(`Review needs expanded targets: ${stop}`);

      host.retain(
        describeDiscoveryBlockers({ blockers: sentBlockers, declined }),
      );

      for (const { finding, reason } of expanded)
        host.retain(
          `Expansion for blocker ${sentBlockers.indexOf(finding) + 1}: ${reason}`,
        );

      verification = {
        texts: checkoutTexts(root, cwd, texts),
        blockers,
        declined: declined.map(({ finding, reason }) => ({
          finding: blockers[sentBlockers.indexOf(finding)]!,
          reason,
        })),
      };

      return {
        ...outcome(stop, false, failures.length),
        expansion: {
          root,
          tip: feedback!.tip,
          corrected: checkoutTexts(root, cwd, corrected.texts),
          discovery: verification,
        },
      };
    }

    // the checkout as discovery found it, so a CRLF checkout of the committed text shows no edit
    verification = { texts: checkedOut, blockers: sentBlockers, declined };

    if (
      declined.length < sentBlockers.length &&
      same(corrected.texts, checkedOut)
    )
      return stopped('the blockers were not applied');
  }
}
