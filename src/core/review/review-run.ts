import { randomBytes, randomUUID } from 'node:crypto';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  joinStops,
  NativeStop,
  NativeStopTimeout,
  stopDeadline,
} from '../../agents/shutdown.js';
import type { AgentStopOptions, ReviewHold } from '../../agents/types.js';
import type { RequestedReview, ReviewHost, Unsettled } from './review-host.js';
import { ReviewLifetime } from './review-lifetime.js';
import { errorMessage } from '../../errors.js';
import type { ReviewCarried } from '../coordination/coordination-state.js';
import {
  checkCommittedTexts,
  checkRepairComparisons,
  checkRepairTree,
  checkoutTexts,
  expandedTargets,
  reviewTip,
} from './expanded-review.js';
import {
  checkCorrectionInputs,
  checkedReferences,
  checkoutChanges,
  checkoutListing,
  checkScreen,
  CheckoutChanged,
  gitDirectories,
  reviewContext,
} from './review-context.js';
import { recordDirectory, ReviewLog } from './review-records.js';
import { contextBudget, ExpandedReviewRefusal } from './review-staging.js';
import { stagedTargets } from './staged-targets.js';
import type { ReviewExpansion } from './expanded-review.js';
import {
  interruptibleDirectory,
  interruptibleRead,
  reviewDirectory,
  ReviewInputError,
  reviewTargets,
  snapshotTargets,
  targetDigests,
  type ReviewedTargets,
  type TargetDigests,
} from './review-files.js';
import {
  carriedCount,
  correctionPrompt,
  describeCarried,
  describeCheckFailure,
  describeDiscoveryBlockers,
  describeFinding,
  discoveryCarry,
  lineCount,
  repeatsDecline,
  reviewerFindings,
  reviewerProblem,
  reviewNames,
  repairCorrections,
  reviewDiff,
  type Correction,
  type FileReview,
  type Texts,
} from './review.js';
import {
  checkScreenedCorrection,
  parseDeclines,
  parseExpansion,
  parseRepairCorrection,
} from './correction-replies.js';
import { checkTargets, reviewRoot } from './review-checks.js';
import type { CheckFailure } from './review-checks.js';
import {
  retainedTargetCheck,
  verifyReviewDirectories,
  type RetainedReview,
} from './retained-review.js';
import {
  outstandingVerdicts,
  recordRound,
  retainDiscovery,
  retainVerification,
} from './stopped-round.js';
import type { Reviewer } from './reviewers.js';
import {
  collectReviewerBatch,
  isReviewAbort,
  runReviewers,
} from './reviewer-batch.js';
import * as parts from './brief-parts.js';
import type { ReviewRetry } from '../runtime/routing.js';
import { familiarOnlyModels } from '../runtime/familiar-only.js';
import { modelName } from '../runtime/models.js';
import { agentLabel } from '../snapshot.js';
import { untitled } from '../state.js';

export class FileReviews {
  private current?: ReviewLifetime;
  private retained = new Set<ReviewLifetime>();
  private pending?: RequestedReview & { argument: string };

  constructor(
    private readonly failed: (error: unknown) => void,
    private readonly retainReviewers: (deadline: number) => boolean,
  ) {}

  get active(): boolean {
    return !!this.current;
  }

  /** the files the running review reads. reviewers retained past a stop have no outcome left to protect. */
  get hold(): ReviewHold | undefined {
    return this.current?.retained ? undefined : this.current?.held;
  }

  /** closes reviewer admission before preserving the batch, under the caller's stop deadline. */
  prepareStop(options: AgentStopOptions, switching = false): AgentStopOptions {
    const stop = { ...options, deadline: stopDeadline(options.deadline) };
    const review = this.current;

    if (!review) return stop;

    review.stoppedBy(switching ? 'a runtime switch' : 'an interruption');

    if (!this.retainReviewers(stop.deadline) && !switching) return stop;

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

  request(
    argument: string,
    expanding: boolean,
    { declined, outgoingPatch, expandedBase }: ReviewCarried,
    agent: string,
  ): void {
    if (this.active)
      throw new Error(
        'A /review is already running. Request another once it ends.',
      );

    if (this.pending !== undefined)
      throw new Error(
        `A /review of ${this.pending.argument} is already waiting to run. That request stands.`,
      );

    if (expanding && !expandedBase)
      throw new Error(
        'Expanded verification requires --expanded-base with the screened base commit ID.',
      );

    if (!expanding && expandedBase !== undefined)
      throw new Error(
        'Only expanded feedback verification can supply --expanded-base.',
      );

    if (!(expanding && argument === '') && !reviewNames(argument).some(Boolean))
      throw new Error('Name the files to review.');

    this.pending = { argument, agent, declined, outgoingPatch, expandedBase };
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
    host: Omit<ReviewHost, 'lifetime' | 'failed' | 'summary' | 'deferred'>,
  ): Promise<boolean> {
    const lifetime = new ReviewLifetime();
    this.current ??= lifetime;
    const reasons: string[] = [];
    let summarized = false;
    let settled = false;

    const review: ReviewHost = {
      ...host,
      lifetime,
      failed: this.failed,
      notice: (text) => {
        reasons.push(text);
        host.notice(text);
      },
      summary: (text) => {
        summarized = true;
        host.retain(text);
      },
    };

    try {
      settled = await runReviewCommand(argument, review);

      return settled;
    } catch (error) {
      if (!host.requested) throw error;

      reasons.push(errorMessage(error));
      this.failed(error);

      return false;
    } finally {
      if (this.current === lifetime) this.current = undefined;

      const interrupted = lifetime.interruptedRound?.summary;

      // this can follow reviewers or a correction turn, so it doesn't say the review never ran
      if (!summarized && (host.requested || interrupted))
        host.retain(
          `Witch could not complete /review ${argument}: ${interrupted ?? (lifetime.signal.aborted ? 'it was stopped' : (reasons.at(-1) ?? 'it did not start'))}`,
        );

      if (!settled && review.deferred) {
        host.deferredStop?.();
        const { suggestions, discovery, verified } = review.deferred;
        const carry = verified ?? discoveryCarry(suggestions, discovery);

        if (!review.deferred.listed) {
          if (!review.deferred.reportedBlockers && discovery.declined.length)
            host.retain(describeDiscoveryBlockers(discovery));

          if (carriedCount(carry)) host.retain(describeCarried(carry));
        }
      }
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
  reviewed?: ReviewedTargets;
  correctionDigests?: TargetDigests;
  expansion?: ReviewExpansion;
}

const counted = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? '' : 's'}`;

/** `/review`'s rounds as one operation; true once they settle and the operation settles cleanly. */
async function runReviewCommand(
  argument: string,
  host: ReviewHost,
): Promise<boolean> {
  let outcome: ReviewOutcome | undefined;
  const log = new ReviewLog(host);

  await host.operate(async () => {
    outcome = await runReview(argument, host, log).catch((error: unknown) => {
      if (isReviewAbort(error, host.lifetime.signal)) return undefined;

      if (!(error instanceof ExpandedReviewRefusal)) throw error;

      host.notice(`Review stopped: ${errorMessage(error)}`);
      log.add(`Review stopped: ${errorMessage(error)}`);

      return undefined;
    });

    log.report();
  });

  if (host.lifetime.signal.aborted || !host.idle()) return false;

  if (outcome?.expansion) host.feedback?.handOff(outcome.expansion);

  if (!outcome?.ok) return false;

  const { stop, declined, nonBlocking, remaining, directory } = outcome;

  host.notice(
    `Review finished: ${stop}${declined ? ` · ${counted(declined, 'blocker')} declined` : ''} · ${counted(nonBlocking, 'non-blocking finding')} sent · ${counted(remaining, 'mechanical failure')} remain${remaining === 1 ? 's' : ''} · reports in ${directory}`,
  );

  if (outcome.reviewed) host.reviewed?.(outcome.reviewed);

  if (outcome.correctionDigests)
    host.finalCorrection?.(outcome.correctionDigests);

  return true;
}

/** runs review rounds until they settle or stop. undefined when routing is unavailable or no targets are accepted. */
async function runReview(
  argument: string,
  host: ReviewHost,
  log: ReviewLog,
): Promise<ReviewOutcome | undefined> {
  const { conversation, coordination, feedback, conflict, lifetime } = host;
  const { signal, workerSignal } = lifetime;
  const { cwd: requestedDirectory } = conversation;
  const expansion = feedback?.expansion;
  const outgoingPatch = expansion ? undefined : host.outgoingPatch;
  const defers = host.requested && !conflict && !feedback;
  const addable = defers && outgoingPatch !== undefined && !host.repair;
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
  const git = await gitDirectories(root, signal);

  const control = dirname(
    await bounded(() => realpath(coordination.familiarBinding().directory)),
  );

  const source = { root, git, control };

  const files = await bounded(() =>
    reviewTargets(named, cwd, roots, signal, control, git, !!expansion),
  );

  if ('refused' in files) {
    if (host.screen) throw new CheckoutChanged();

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
      expansion,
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
    ...(host.requester && { title: host.requester }),
    cwd,
  });

  const producer = () => {
    const runtime = conversation.agent;
    const model = conversation.sessions[runtime]?.model;

    return model ? { runtime, model } : undefined;
  };

  let author = producer();
  const { staged, recorded } = await recordDirectory(host, signal);
  const directory = await bounded(() => realpath(staged));
  log.open(directory, recorded);

  // checkout copies stay in staging, which a later start sweeps if this process dies mid-pass
  const copying = recorded
    ? await interruptibleDirectory(join(host.staging, 'review-'), signal)
    : staged;

  const copies = await bounded(() => realpath(copying));
  const run = randomBytes(4).toString('hex');

  const verifyDirectories = async () => {
    await bounded(() => verifyReviewDirectories(directoryAtStart, checkout));
    signal.throwIfAborted();
  };

  const read = async (beforeCorrection?: Texts) => {
    await verifyDirectories();

    const budget =
      host.screen || (git.length && !feedback && !conflict)
        ? contextBudget()
        : undefined;

    const snapshot = await bounded(() =>
      lifetime.reading(cwd, files, () =>
        snapshotTargets(cwd, files, roots, signal, control, git, budget),
      ),
    );

    await verifyDirectories();

    if (beforeCorrection && !same(beforeCorrection, snapshot.texts))
      author = producer();

    return snapshot;
  };

  type Snapshot = Awaited<ReturnType<typeof read>>;

  /** compares a correction's result with the snapshot its turn started from. */
  const modesChanged = (before: Snapshot, after: Snapshot) =>
    [...after.resolved].some(
      ([name, path]) =>
        after.metadata.get(path)!.mode !==
        before.metadata.get(before.resolved.get(name)!)!.mode,
    );

  let repairReferences: Awaited<ReturnType<typeof checkRepairTree>> | undefined;

  const check = async (
    snapshot: Snapshot,
    commit?: string,
    staging?: () => void,
  ) => {
    await verifyDirectories();

    const failures = await checkTargets(cwd, snapshot, {
      root,
      signal,
      control,
      commit,
      repair: repairReferences?.(staging),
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
  let screenedCorrection: Snapshot | undefined;
  /** the last correction result whose modes were compared, which the next round's read must still match. */
  let checkedCorrection: Snapshot | undefined;

  /** taken before a feedback discovery correction, which screens the checkout after it. a failure counts only if unexpanded verification follows. */
  let correctionListing:
    { listing: Map<string, string> } | { error: unknown } | undefined;

  /** the targets a feedback correction's digests bound, which its verification pass must still read. */
  let correctionTargets: Texts | undefined;
  let mechanicalDiff = '';
  let rounds = 0;
  let blockers = 0;
  let nonBlocking = 0;

  const outcome = (stop: string, ok: boolean): ReviewOutcome => {
    const summary = `Witch ran /review ${argument}: ${stop} · ${counted(rounds, 'round')} · ${counted(blockers, 'blocker')} sent for correction · ${verification?.declined.length ?? 0} declined · ${counted(nonBlocking, 'non-blocking finding')} sent · ${counted(known.length, 'mechanical failure')} ${ok ? (known.length === 1 ? 'remains' : 'remain') : 'at the last completed check'} · reports in ${directory}`;
    host.summary(summary);
    log.add(summary);

    // a stopped review can still report which commit supplied its context
    if (pushed && rounds)
      host.retain(
        `Reviewers read repository context outside the targets from commit ${pushed}.`,
      );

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
      remaining: known.length,
      directory,
    };
  };

  const stopped = (reason: string, notice = reason): ReviewOutcome => {
    if (!signal.aborted) host.notice(`Review stopped: ${notice}`);

    return outcome(reason, false);
  };

  /** keeps any pending verification's numbered blockers, which deferred cleanup would list only beside a decline. */
  const withBlockers = (outcome: ReviewOutcome): ReviewOutcome => {
    if (host.requested && verification?.blockers.length) {
      host.retain(describeDiscoveryBlockers(verification));

      if (host.deferred) host.deferred.reportedBlockers = true;
    }

    return outcome;
  };

  const modeStop = (reason = 'a correction changed a target’s file mode') =>
    withBlockers(stopped(reason));

  /** the report prepared for a correction turn that was refused for usage. */
  let refused: string | undefined;

  /** a correction that returned no reply, with `why` when its turn completed; a usage refusal is the stop reason and keeps its report for the runtime that continues. */
  const unanswered = (incomplete: string, why?: Unsettled): ReviewOutcome => {
    if (refused === undefined)
      return stopped(why ? `${incomplete}: ${why.unsettled}` : incomplete);

    const outcome = stopped('the correction turn ran out of usage');

    host.retain(
      `Correction report prepared for the refused turn, which the previous model may not have read:\n${refused}`,
    );

    return outcome;
  };

  /** both passes use the same screened commit for context. */
  let pushed: string | undefined;

  if (!feedback && (outgoingPatch !== undefined || conflict)) {
    try {
      pushed = await reviewTip(root, signal);
    } catch (error) {
      // a stop that could not confirm Git's exit stays a failure
      if (signal.aborted) throw error;

      return stopped(
        `the commit being pushed could not be read: ${errorMessage(error)}`,
      );
    }

    // queued prompts ran since admission, and the requester screened only the commit checked out then
    if (pushed !== host.admittedHead)
      return stopped(
        `the checked-out commit ${pushed} is not the commit the review was requested for`,
      );

    if (conflict)
      await checkRepairComparisons(root, conflict, outgoingPatch, signal);
  }

  const inputs = {
    root,
    cwd,
    control,
    signal,
    references: host.screen?.references,
  };

  for (const number of prepared ? [2] : [1, 2]) {
    /** the feedback pass that reads a working-tree copy after discovery completed. */
    let copyPass = false;

    try {
      const verificationBlockers = verification?.blockers.length || undefined;
      const incomplete = `round ${number} did not complete`;

      const committed =
        feedback && (!verification || prepared) ? feedback.tip : undefined;

      const tip = committed ?? pushed;
      copyPass = !!feedback && !tip;

      if (correctionListing && 'error' in correctionListing)
        throw new ExpandedReviewRefusal(
          `The working-tree copy could not be staged: ${errorMessage(correctionListing.error)}`,
        );

      const context = reviewContext({
        root,
        git,
        control,
        directory: copies,
        number,
        tip,
        feedback: !!feedback,
        signal,
        listing: host.screen?.listing ?? correctionListing?.listing,
        refused: host.stagingFailed,
      });

      const reviewerCwd = context?.directory ?? cwd;

      const citationCwd = context
        ? resolve(context.directory, relative(root, cwd))
        : cwd;

      let snapshot =
        screenedCorrection ??
        (await read().catch((error: unknown) => {
          if (host.screen && number === 1 && error instanceof ReviewInputError)
            throw new CheckoutChanged();

          throw error;
        }));

      if (number === 1 && host.screen)
        checkScreen(host.screen, root, cwd, git, snapshot);

      if (checkedCorrection && modesChanged(checkedCorrection, snapshot))
        return modeStop('a target’s file mode changed after the correction');

      if (correctionTargets && !same(snapshot.texts, correctionTargets))
        throw new CheckoutChanged();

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

      if (conflict && number === 1)
        repairReferences = await checkRepairTree(
          root,
          conflict.head,
          checkoutTexts(root, cwd, snapshot.texts),
          signal,
          host.stagingFailed,
        );

      const beforeChecks =
        number === 1 && outgoingPatch !== undefined && !conflict
          ? snapshot.texts
          : undefined;

      // reviewers judge these checks' findings from a copy that can omit what they read
      if (feedback && !tip && context)
        context.watchReferences(
          await checkedReferences(cwd, root, control, snapshot, signal),
        );

      let failures = await check(snapshot, committed, host.stagingFailed);
      // before each correction, so one that doesn't settle still reports what the check found
      known = failures;

      if (committed) committedFailures = failures;

      const beforeCorrection = async () => {
        await context?.checkSources(snapshot.metadata, signal);

        return checkCorrectionInputs(snapshot, read, inputs);
      };

      const send = async (correction: Correction, delivered?: () => void) => {
        correction.continues = !!host.correctionExhausted;
        const answer = await host.turn(correction, delivered);

        if (typeof answer !== 'object' || 'unsettled' in answer) return answer;

        refused = correction.report;
        host.correctionExhausted?.(answer, correction);
      };

      const correct: typeof send = async (correction, delivered) => {
        if (!context || (tip && !host.screen))
          return send(correction, delivered);

        let refusal: { error: unknown } | undefined;

        // a native veto leaves input unsent. propagate its reason through the review's own stop handling.
        correction.check = async () => {
          if (refusal) return false;

          try {
            await beforeCorrection();

            return true;
          } catch (error) {
            refusal = { error };

            return false;
          }
        };

        const answer = await send(correction, delivered);

        if (refusal) throw refusal.error;

        return answer;
      };

      // a second pass sends failures the first correction introduced
      // no reply digest would cover a mechanical fix, so feedback passes take none
      for (let pass = 0; !feedback && !conflict && pass < 2; pass++) {
        const { counts, failures: fresh } = unsent(failures, snapshot.texts);

        if (!fresh.length) break;

        await beforeCorrection();
        sent = counts;

        const answer = await correct(
          correctionPrompt({ targets: files, failures: fresh }),
        );

        if (typeof answer !== 'string') return unanswered(incomplete, answer);

        const before = snapshot;
        snapshot = await read(snapshot.texts);

        if (modesChanged(before, snapshot)) return modeStop();

        failures = await check(snapshot);
        known = failures;
      }

      const { texts, metadata } = snapshot;

      const reviewed = (): ReviewedTargets => ({
        source: committed ? 'commit' : 'checkout',
        digests: targetDigests(root, cwd, texts),
        stagedCommit: pushed,
      });

      if (beforeChecks)
        mechanicalDiff = await reviewDiff(beforeChecks, texts, signal);

      const staged =
        outgoingPatch !== undefined && tip && !conflict
          ? await stagedTargets(root, cwd, tip, texts, outgoingPatch, signal)
          : [];

      const checkedOut = committedCheckout ?? texts;
      const unreported = new Set(unsent(failures, texts).failures);

      const reported =
        feedback || conflict
          ? failures
          : failures.filter((failure) => !unreported.has(failure));

      const scope = verification ? 'verification' : 'full';

      if (signal.aborted) return stopped(incomplete);

      const routeReview = (retry?: ReviewRetry) =>
        bounded(() =>
          router(
            {
              kind: 'route',
              work: 'review',
              ...(author && { of: author }),
              ...(retry && { retry }),
            },
            signal,
            context ? copies : cwd,
            context?.denied,
          ),
        );

      const reply = await routeReview().catch((error: unknown) => {
        if (isReviewAbort(error, signal)) return undefined;

        throw error;
      });

      if (!reply || signal.aborted) return stopped(incomplete);

      if (reply.kind === 'error') return stopped(reply.message);

      if (reply.kind !== 'route') return stopped('unexpected route reply');

      const { routes } = reply;

      if (!routes.length) return stopped('no reviewer was routed');

      // read before any notice, whose listeners can close Witch and make the lookup throw; a correction that reconnects gets a new prefix
      const prefix = coordination.commandPrefixes().familiar;
      // a later probe can't change the identity of an already routed reviewer.
      const catalog = { models: [...host.models(), ...familiarOnlyModels] };

      const briefInput = async () => ({
        texts,
        known: reported,
        defers,
        conflict,
        declined: host.declined,
        earlier: host.earlier?.section(),
        outgoingPatch,
        mechanicalDiff,
        expandable: allowExpansion || addable,
        staged,
        ...(context && {
          citationDirectory: relative(root, cwd),
          workingTree: !tip,
          outsideGit: !git.length,
        }),
        uncorrected: !!feedback && !committed,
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

      const listing = host.screen?.listing;
      let planned: string[] | undefined;

      try {
        if (conflict?.push && outgoingPatch === undefined) {
          planned = [brief(await briefInput())];

          if (Buffer.byteLength(planned[0]!) > parts.reviewerInputLimit) {
            host.oversizedPushBrief?.();

            return withBlockers(stopped('base-merge brief too large'));
          }
        } else if (!feedback && !conflict && !tip && listing)
          planned = parts.briefParts(
            await briefInput(),
            parts.copiedTargets(root, cwd, listing, snapshot.resolved),
          );
      } catch (error) {
        if (!isReviewAbort(error, signal)) throw error;

        return stopped(incomplete);
      }

      const briefCount = planned?.length ?? 1;
      const split = briefCount > 1 ? ` · ${briefCount} briefs` : '';

      const label = ({ runtime, model }: (typeof routes)[number]) =>
        `${agentLabel(host.agents, runtime)} · ${modelName(catalog, runtime, model)}`;

      host.notice(
        `Review round ${number} · ${scope}: ${routes.map(label).join(', ')}${split}`,
      );

      log.add(
        `Review round ${number} · ${scope}: ${routes.map((route) => `${route.runtime}:${route.model} ${route.effort ?? ''}`.trim()).join(', ')}${split}`,
      );

      const launchOptions = {
        label,
        logged: (line: string) => log.add(line),
        directory,
        round: number,
        run,
        prefix,
        denied: context?.denied,
      };

      const launches = parts.briefReviewers(briefCount, routes, launchOptions);
      const reviewers = launches.flatMap((launch) => launch.reviewers);
      let checkRetained: Promise<RetainedReview['checkTargets']> | undefined;

      const targets = () =>
        (checkRetained ??= retainedTargetCheck(
          expansion ? checkout : directoryAtStart,
          checkout,
          control,
          checkedOut,
          workerSignal,
        ).then((check) => context?.retained(metadata, check) ?? check));

      const results = await collectReviewerBatch(
        host,
        citationCwd,
        citations,
        reviewers,
        targets,
        verification,
        async (settled) => {
          const input = planned ? undefined : await briefInput();
          await verifyDirectories();
          const processes: Promise<void>[] = [];
          const finishCleanup = context && host.contextCleanup();

          const staging = context?.stage(snapshot, (finished) =>
            processes.push(finished),
          );

          try {
            if (staging) await bounded(() => staging);

            if (tip) log.add(`Review round ${number} · staged commit ${tip}`);

            // a target or checked reference replaced, removed or edited before or during staging would otherwise go unseen
            if (feedback && !tip) await beforeCorrection();

            const briefs =
              planned ??
              briefParts({
                ...input!,
                uncopied: await context?.uncopiedReferences(signal),
              });

            // exclusive, so a link already at the path is never followed
            for (const [part, text] of briefs.entries())
              await bounded(() =>
                writeFile(launches[part]!.briefFile, text, {
                  flag: 'wx',
                  signal,
                }),
              );

            return await runReviewers(
              host,
              reviewers,
              launches.length,
              launchOptions,
              routeReview,
              verifyDirectories,
              settled,
              {
                cwd: reviewerCwd,
                targets: citations,
                ...(citationCwd !== reviewerCwd && {
                  citationDirectory: citationCwd,
                }),
                ...(verificationBlockers !== undefined && {
                  verificationBlockers,
                }),
              },
            );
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
            if (staging) {
              // the directory may appear after Escape releases a stalled staging operation
              const remove = () =>
                rm(reviewerCwd, { force: true, recursive: true });

              const removal = staging.then(remove, remove);
              const cleanup = finishCleanup!(removal, reviewerCwd);
              await bounded(() => cleanup).catch(() => {});
            }
          }
        },
      );

      if (!results || signal.aborted)
        return stopped(lifetime.interruptedRound?.reason ?? incomplete);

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
          citationCwd,
          citations,
          {
            lines,
            allowInherited: !!conflict?.context,
            verificationBlockers,
          },
        );

        if ('failure' in review)
          failed.push({ reviewer, failure: review.failure });
        else reviews.push(review);
      }

      let findings = reviews.flatMap((review) => review.findings);
      const sentBlockers = findings.filter(({ blocking }) => blocking);

      const outstanding = verification
        ? outstandingVerdicts(verification, reviews)
        : [];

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

        if (!verification && !findings.length)
          return stopped(reason, diagnostics);

        const stale = same((await read()).texts, checkedOut)
          ? undefined
          : `the targets changed during ${verification ? 'verification' : 'discovery'}`;

        if (!stale && committed) await preparedHead(signal);

        const details = stale ? `${diagnostics} · ${stale}` : diagnostics;

        const outcome = stopped(
          stale ? `${reason} · ${stale}` : reason,
          `${details} · reports in ${directory}`,
        );

        if (!stale && !signal.aborted) {
          recordRound(host, number, sentBlockers, verification, outstanding);

          if (verification)
            retainVerification(host, verification, findings, reviews, true);
          else retainDiscovery(host, findings);
        }

        return outcome;
      }

      // verification can send a deferred suggestion even when the reviewers have no new findings, and a feedback copy can omit the references its checks read
      const afterReviewers =
        context && !tip && (findings.length || host.deferred || feedback)
          ? await beforeCorrection()
          : await read();

      if (!same(afterReviewers.texts, checkedOut))
        return stopped('the targets changed while reviewers read them');

      if (committed) await preparedHead(signal);

      lifetime.acceptReports();
      rounds++;
      recordRound(host, number, sentBlockers, verification, outstanding);

      if (conflict)
        findings = repairCorrections(findings, !!verification, host.retain);

      const deferred = host.deferred;

      if (deferred)
        deferred.verified = discoveryCarry(
          deferred.suggestions,
          deferred.discovery,
          reviews,
        );

      if (verification && (sentBlockers.length || outstanding.length)) {
        const reason = 'verification found unresolved or new blockers';
        const outcome = stopped(reason, `${reason} · reports in ${directory}`);
        // each reviewer gives its own verdict on a numbered blocker
        const unresolved = new Set(outstanding.map(({ blocker }) => blocker));
        host.blockerStop?.(sentBlockers.length + unresolved.size, reviewed());
        retainVerification(host, verification, findings, reviews, false);

        return outcome;
      }

      // fixing untouched text before verification can turn a suggestion into a blocker.
      const withholds = defers && !verification && sentBlockers.length > 0;
      const adds = withholds && addable;
      const carried = deferred?.verified;

      if (deferred)
        findings = findings.filter(
          (finding) => !repeatsDecline(finding, deferred.discovery.declined),
        );

      const correcting = withholds ? sentBlockers : findings;
      const count = carried ? carriedCount(carried) : 0;
      const corrects = correcting.length + count > 0;
      let received = false;

      if (withholds)
        host.deferred = {
          suggestions: findings.filter(({ blocking }) => !blocking),
          discovery: { blockers: sentBlockers, declined: [] },
        };

      // a correction result is compared with the post-review read, which must still match what reviewers read
      if (corrects && modesChanged(snapshot, afterReviewers))
        return modeStop('a target’s file mode changed while reviewers read it');

      if (allowExpansion && !verification && sentBlockers.length)
        correctionListing = await checkoutListing(source, signal).then(
          (listing) => ({ listing }),
          (error: unknown) => {
            if (signal.aborted || error instanceof NativeStopTimeout)
              throw error;

            return { error };
          },
        );

      const listed = adds ? await checkoutListing(source, signal) : undefined;

      const answer = corrects
        ? await correct(
            correctionPrompt({
              targets: files,
              conflict,
              findings: correcting,
              declined: host.declined,
              outgoingPatch,
              mechanicalDiff,
              allowExpansion: allowExpansion && !verification,
              allowOutside: adds,
              checkoutRoot: !!prepared,
              defers,
              carried,
            }),
            () => (received = true),
          )
        : '';

      // findings the agent received count as sent even when its turn then doesn't settle
      if (received) {
        blockers += sentBlockers.length;
        nonBlocking += correcting.length - sentBlockers.length + count;
      }

      if (typeof answer !== 'string') {
        if (refused !== undefined && carried) deferred!.listed = true;

        return unanswered(incomplete, answer);
      }

      let declined =
        !conflict && sentBlockers.length
          ? parseDeclines(
              answer,
              sentBlockers,
              withholds && outgoingPatch !== undefined,
            )
          : [];

      if (withholds) host.deferred!.discovery.declined = declined;

      const outside = listed
        ? await checkoutChanges(source, signal, listed, snapshot.metadata)
        : [];

      // before the reread, which a renamed target fails. edits outside the targets can't be verified here, and a blocker count could push them unreviewed at the loop limit
      if (outside.length) {
        verification = { texts: checkedOut, blockers: sentBlockers, declined };

        const outcome = stopped(
          'the correction edited files outside the review targets',
        );

        host.retain(
          `Files the correction edited outside the review targets: ${JSON.stringify(outside)}`,
        );

        return withBlockers(outcome);
      }

      // without a correction, settle only the bytes just compared so a later edit can't pass unreviewed.
      const corrected = corrects ? await read(checkedOut) : afterReviewers;
      checkedCorrection = corrected;
      const unchanged = same(corrected.texts, checkedOut);

      if (conflict && corrects) {
        const repair = parseRepairCorrection(
          answer,
          sentBlockers,
          checkedOut,
          corrected.texts,
        );

        if ('invalid' in repair) return stopped(repair.invalid);

        declined = repair;
        screenedCorrection = corrected;

        // with blockers, the check below keeps them on the stop
        if (!sentBlockers.length && modesChanged(afterReviewers, corrected))
          return modeStop();

        if (!sentBlockers.length && !unchanged) {
          verification = { texts: checkedOut, blockers: [], declined: [] };

          continue;
        }
      }

      if (!sentBlockers.length) {
        const settled = `settled: round ${number} found no blockers in a ${scope} pass`;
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
        await context?.checkSources(metadata, signal);
        const before = known;
        known = final;

        // a changed final snapshot holds corrections the prepared commit lacks
        if (committed && unchanged) committedFailures = final;

        const finish = (reason: string): ReviewOutcome => ({
          ...outcome(reason, true),
          ...(host.reviewed && files.length > 0 && { reviewed: reviewed() }),
        });

        if (unchanged) return finish(settled);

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

        if (conflict || !host.finalCorrection || introduced !== -1)
          return finish(stop);

        return {
          ...finish(stop),
          correctionDigests: targetDigests(root, cwd, corrected.texts),
        };
      }

      if (conflict)
        for (const { finding, reason } of declined)
          host.retain(
            `Declined in repair: ${describeFinding(finding)}\n  Reason: ${reason}`,
          );

      const expanded = allowExpansion
        ? parseExpansion(answer, sentBlockers)
        : [];

      if ('invalid' in expanded) return stopped(expanded.invalid);

      // without an expansion, an unapplied blocker stops below, counting toward the blocker loop limit
      const proceeds =
        expanded.length > 0 ||
        !unchanged ||
        declined.length === sentBlockers.length;

      if (proceeds && modesChanged(afterReviewers, corrected)) {
        verification = { texts: checkedOut, blockers: sentBlockers, declined };

        return modeStop();
      }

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
          ...outcome(stop, false),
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

      if (declined.length < sentBlockers.length && unchanged) {
        const outcome = stopped('the blockers were not applied');
        host.blockerStop?.(sentBlockers.length - declined.length, reviewed());

        if (host.requested && !host.deferred?.discovery.declined.length)
          host.retain(describeDiscoveryBlockers(verification));

        return outcome;
      }

      if (allowExpansion) {
        const invalid = checkScreenedCorrection(
          answer,
          checkedOut,
          corrected.texts,
        );

        if (invalid) return stopped(invalid);

        correctionTargets = corrected.texts;
      }
    } catch (error) {
      // discovery has completed, so its reports and committed failures stay in the outcome of a refused or changed copy
      if (copyPass && !signal.aborted && error instanceof ExpandedReviewRefusal)
        return stopped(error.message);

      throw error;
    }
  }
}
