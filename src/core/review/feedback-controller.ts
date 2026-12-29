import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../../errors.js';
import type { TurnResult } from '../../agents/types.js';
import { gone, readJson } from '../../persistence/json.js';
import { interruptibleRead } from './review-files.js';
import {
  admit,
  blockReviewBatch,
  observeReviews,
  open,
  reconcileReviews,
  retireResolved,
  retryable,
  reviewResultSchema,
} from './feedback-receipts.js';
import type { FeedbackState, ReviewBatch } from './feedback-receipts.js';
import {
  copilotChecks,
  copilotRequested,
  isCopilot,
  readGitHubReviews,
  readReplyHtml,
  reviewCommitPushed,
} from './github-reviews.js';
import type { GitHubReviews } from './github-reviews.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import { taskReference } from '../coordination/coordination-state.js';
import { confirmed } from '../repository/repository.js';
import type { Repository } from '../repository/repository.js';
import { bindingChanged, revoke } from '../repository/review-ownership.js';
import { FollowedReview } from './followed-review.js';
import type { ConversationRecord } from '../state.js';

export interface ReviewWatch {
  state: FeedbackState;
  /** GitHub hasn't asked Copilot to review the open head a minute after Witch first saw it. */
  unrequested: boolean;
}

interface ReviewHost {
  record(): ConversationRecord | undefined;

  coordination(): SessionCoordination | undefined;

  ready(): boolean;

  save(): Promise<void>;

  notice(text: string): void;

  changed(): void;

  run(batch: ReviewBatch): Promise<TurnResult | undefined>;

  /** keeps context for conversation `id`'s next user-started turn. */
  retain(id: string, context: readonly string[]): void;

  interrupt(): Promise<void>;

  /** drops the session agent's waiting /review request, telling it why. */
  dropReview(why: string): void;
}

export class FeedbackController {
  private repository?: Repository;
  private source?: GitHubReviews;
  private sourceOwner?: string;
  private updating: Promise<unknown> = Promise.resolve();
  private executing?: ReviewBatch;
  /** a batch whose turn requested its pre-push /review and wrote no result reconciles after that review's continuation turn. */
  private awaiting?: ReviewBatch;
  /** an awaiting batch whose reconciliation is running, which a new batch waits for. */
  private settling?: ReviewBatch;
  private readonly review = new FollowedReview<ReviewBatch>();
  private revoked?: string;
  private retry?: string;
  private unmatched?: string;
  private noticeState?: string;
  private head?: {
    url: string;
    commit: string;
    seen: number;
    unrequested: boolean;
  };
  private abort = new AbortController();
  /** reports the claim's open pull requests whose branch isn't checked out, which this controller doesn't handle. */
  claimed?: { context(): string[] };

  constructor(private readonly host: ReviewHost) {}

  /** the saved feedback state of the pull request at `url`, an exact match first, read without changing it. */
  saved(url: string): FeedbackState | undefined {
    const history = this.host.record()?.copilotReviews;

    return (
      history?.find(({ pullRequest }) => pullRequest.url === url) ??
      history?.find(
        ({ pullRequest }) =>
          pullRequest.url.toLowerCase() === url.toLowerCase(),
      )
    );
  }

  activate(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.source = undefined;
    this.sourceOwner = undefined;
    this.retry = undefined;
    this.unmatched = undefined;
    this.noticeState = undefined;
    this.revoked = undefined;
    this.head = undefined;
    this.awaiting = undefined;
    this.settling = undefined;
    this.review.clear();
  }

  updateRepository(repository: Repository | undefined): void {
    this.repository = repository;
    this.checkBinding();
  }

  checkBinding(): void {
    // the pending owner covers the handoff, after its turn ends and before it awaits its review
    const batch = this.executing ?? this.awaiting ?? this.review.pending;

    if (!batch || this.revoked === batch.id || this.abort.signal.aborted)
      return;

    if (
      bindingChanged(
        batch,
        this.host.record()?.id,
        this.repository,
        this.host.coordination(),
        this.reviewBinding() === batch,
      )
    ) {
      this.revoked = batch.id;
      this.dropRequest(batch, 'its review handling lost its branch or task');

      if (this.running(batch))
        revoke(
          this.host,
          batch,
          'Review handling stopped because its branch or task ownership changed.',
        );
    }
  }

  /** its turn, its review or that review's continuation turn is running. */
  private running(batch: ReviewBatch): boolean {
    return this.executing === batch || this.review.active === batch;
  }

  /** drops only the batch's own waiting request, so an unrelated turn running meanwhile carries on. */
  private dropRequest(batch: ReviewBatch, why: string): void {
    if (this.waitingForReview(batch)) this.host.dropReview(why);
  }

  /** delivery admitted a /review request, which belongs to a batch whose turn or review continuation is running. */
  reviewRequested(): void {
    this.review.request(this.executing);
  }

  private waitingForReview(batch: ReviewBatch): boolean {
    return this.review.pending === batch;
  }

  reviewRequester(): ReviewBatch | undefined {
    return this.executing ?? this.review.active;
  }

  prepareVerification(batch: ReviewBatch, signal: AbortSignal): Promise<void> {
    return this.serial(async () => {
      signal.throwIfAborted();
      const record = this.host.record();
      const active = record && this.state(record, batch.pullRequest.url)?.batch;

      if (!active || active.id !== batch.id || this.awaiting !== batch)
        throw new Error('The expanded review lost its feedback batch.');

      const previous = active.result;

      const result = join(
        tmpdir(),
        `review-feedback-${randomUUID()}-result.json`,
      );

      // a receipt from the expansion turn cannot settle the review it requested
      active.result = result;

      try {
        await this.host.save();
        signal.throwIfAborted();
      } catch (error) {
        active.result = previous;
        await this.host.save();

        throw error;
      }

      batch.result = result;
    });
  }

  reviewTaken(): void {
    this.review.take();
  }

  reviewParked(): void {
    this.review.park();
  }

  reviewResumed(): void {
    this.review.resume();
  }

  /** the batch whose review waits, runs or awaits its continuation. */
  reviewBinding(): ReviewBatch | undefined {
    return this.review.followed ?? this.review.pending;
  }

  /** the followed batch was revoked, as by its pull request closing, so its continuation must not run. */
  reviewRevoked(): boolean {
    const batch = this.reviewBinding();

    return !!batch && this.revoked === batch.id;
  }

  private receiptSignal(stop?: AbortSignal) {
    const signals = [this.abort.signal, AbortSignal.timeout(30_000)];

    if (stop) signals.push(stop);

    return AbortSignal.any(signals);
  }

  /** only a missing receipt allows another turn. reconciliation owns the contents and read errors. */
  hasResult(batch: ReviewBatch, stop?: AbortSignal): Promise<boolean> {
    const signal = this.receiptSignal(stop);

    return interruptibleRead(
      () => readFile(batch.result, { signal }),
      signal,
    ).then(
      () => true,
      (error: unknown) => signal.aborted || !gone(error),
    );
  }

  /** settles an awaiting batch once its review's continuation turn returns, unless that turn wrote no result and requested another review. */
  async reviewEnded(
    result: TurnResult | undefined,
    verificationWaiting = false,
  ): Promise<void> {
    const batch = this.review.end();

    if (!batch || this.awaiting !== batch) return;

    const waiting =
      this.waitingForReview(batch) &&
      (verificationWaiting || !(await this.hasResult(batch)));

    if (waiting && this.waitingForReview(batch) && this.revoked !== batch.id)
      return;

    if (this.revoked === batch.id)
      this.dropRequest(batch, 'its review handling stopped');

    await this.settleAwaiting(batch, result);
  }

  /** a dropped request settles its awaiting batch at once, unless the continuation that made it hasn't ended. */
  async reviewDropped(): Promise<void> {
    const batch = this.review.drop();

    if (batch && this.awaiting === batch && this.review.followed !== batch)
      await this.settleAwaiting(batch, undefined);
  }

  private async settleAwaiting(
    batch: ReviewBatch,
    result: TurnResult | undefined,
  ): Promise<void> {
    // a drop landing while the result was read, or the successor drop that settling makes, settles it first
    if (this.awaiting !== batch) return;

    this.awaiting = undefined;
    this.review.clear();
    this.settling = batch;
    const record = this.host.record();

    try {
      // another conversation, or a close, leaves the saved batch to recover
      if (record?.id === batch.owner && !this.abort.signal.aborted)
        await this.reconcile(record, batch, result).catch((error: unknown) =>
          this.failed(record, batch, error),
        );
    } finally {
      // a retry held while the batch settled runs once delivery looks again
      if (this.settling === batch) {
        this.settling = undefined;
        this.host.changed();
      }
    }
  }

  resume(): void {
    this.retry = this.repository?.pullRequest?.url;
  }

  close(): void {
    this.abort.abort();
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.updating.then(work);
    this.updating = result.catch(() => {});

    return result;
  }

  private matches(record: ConversationRecord, source: GitHubReviews): boolean {
    return (
      !this.abort.signal.aborted &&
      this.host.record() === record &&
      this.repository?.branch === source.pullRequest.branch &&
      this.repository.pullRequest?.url === source.pullRequest.url
    );
  }

  private state(
    record: ConversationRecord,
    url = this.repository?.pullRequest?.url,
  ) {
    return record.copilotReviews?.find(
      ({ pullRequest }) => pullRequest.url === url,
    );
  }

  private setState(record: ConversationRecord, state: FeedbackState): void {
    const history = (record.copilotReviews ??= []);

    const index = history.findIndex(
      ({ pullRequest }) => pullRequest.url === state.pullRequest.url,
    );

    if (index < 0) history.push(state);
    else history[index] = state;
  }

  private async recover(
    state: FeedbackState,
    source: GitHubReviews,
    cwd: string,
  ): Promise<FeedbackState> {
    const batch = state.batch;

    if (
      !batch ||
      this.executing?.id === batch.id ||
      this.awaiting?.id === batch.id
    )
      return state;

    try {
      const result = await interruptibleRead(
        () => readJson(batch.result, reviewResultSchema),
        this.receiptSignal(),
      );

      if (result)
        return await reconcileReviews(
          state,
          batch,
          result,
          source,
          (commit) =>
            reviewCommitPushed(
              source.pullRequest,
              commit,
              cwd,
              this.abort.signal,
            ),
          (reply) =>
            readReplyHtml(source.pullRequest, cwd, this.abort.signal, reply),
        );

      return blockReviewBatch(
        state,
        'The previous review outcome is uncertain. Send a prompt to reconcile and resume it.',
      );
    } catch (error) {
      return blockReviewBatch(
        state,
        `Review result could not be verified: ${errorMessage(error)}`,
      );
    }
  }

  observe(source: GitHubReviews): Promise<boolean> {
    return this.serial(async () => {
      const record = this.host.record();

      if (!record || !this.matches(record, source) || !this.host.coordination())
        return false;

      if (source.pullRequest.state !== 'OPEN') {
        const state = this.state(record, source.pullRequest.url);

        if (state) {
          state.pullRequest = source.pullRequest;
          const batch = this.executing ?? this.awaiting ?? this.review.pending;
          let interrupting: Promise<void> | undefined;

          // revoked and interrupted before the save, so a continuation checking ownership meanwhile can't reach input
          if (batch) {
            this.revoked = batch.id;
            this.dropRequest(batch, 'its pull request is no longer open');

            if (this.running(batch)) interrupting = this.host.interrupt();
          }

          // settles both before throwing, so a failed interrupt isn't left unhandled while the save runs
          const settled = await Promise.allSettled([
            this.host.save(),
            interrupting,
          ]);

          for (const result of settled)
            if (result.status === 'rejected') throw result.reason;

          this.show(record);
        }

        return false;
      }

      const bound = await this.host
        .coordination()!
        .reviews.bind(source.pullRequest, source.closingIssues);

      if (!this.matches(record, source)) return false;

      if (!bound) {
        if (this.unmatched !== source.pullRequest.url) {
          this.unmatched = source.pullRequest.url;

          this.host.notice(
            `Review watching for #${source.pullRequest.number} needs a matching task claim before it can handle feedback.`,
          );
        }

        return false;
      }

      this.unmatched = undefined;

      if (bound.warning) this.host.notice(bound.warning);

      this.track(source);

      let state = observeReviews(
        this.state(record, source.pullRequest.url),
        source,
      );

      state.claim = bound.claim.id;
      state = retireResolved(await this.recover(state, source, record.cwd));

      if (!this.matches(record, source)) return false;

      this.setState(record, state);
      this.source = source;
      this.sourceOwner = record.id;
      await this.host.save();
      this.show(record);
      this.host.changed();

      return state.items.some(
        (item) => open(item) && item.status !== 'handled',
      );
    });
  }

  /** allows time for Copilot activity to appear after a head enters the watch. */
  private track(source: GitHubReviews): void {
    const { url, commit } = source.pullRequest;

    if (this.head?.url !== url || this.head.commit !== commit)
      this.head = { url, commit, seen: Date.now(), unrequested: false };

    const rules = source.copilotRules.filter(
      ({ review_draft_pull_requests }) =>
        !source.draft || review_draft_pull_requests,
    );

    const onPush = rules.some(({ review_on_push }) => review_on_push);

    this.head.unrequested =
      !!rules.length &&
      Date.now() - this.head.seen >= 60_000 &&
      !copilotRequested(source) &&
      !copilotChecks(source).length &&
      !source.reviews.some(
        ({ author, commit: reviewed }) =>
          isCopilot(author) && (!onPush || reviewed?.oid === commit),
      );
  }

  private unrequested(state: FeedbackState): boolean {
    return (
      !!this.head?.unrequested &&
      this.head.url === state.pullRequest.url &&
      this.head.commit === this.repository?.pullRequest?.commit
    );
  }

  /** `bound` is whether the turn continues the batch's /review, which a read dropped for a moved commit still confirms. */
  context(bound = false): ReviewWatch | undefined {
    const state = this.current(bound);

    // a closed or merged pull request has no feedback left to watch
    if (state && confirmed(this.repository, bound)?.state === 'OPEN')
      return { state, unrequested: this.unrequested(state) };
  }

  /** the review watch and the claimed pull requests' lines for a turn's context. */
  prompt(bound = false): { reviewWatch?: ReviewWatch; claimed?: string[] } {
    return {
      reviewWatch: this.context(bound),
      claimed: this.claimed?.context(),
    };
  }

  private current(bound = false): FeedbackState | undefined {
    if (this.abort.signal.aborted) return;

    const record = this.host.record();
    const read = confirmed(this.repository, bound);
    const state = record && this.state(record, read?.url);
    const coordination = this.host.coordination();
    const claim = coordination?.snapshot.ownClaim;

    return state &&
      claim &&
      claim.id === state.claim &&
      claim.owner.project === coordination?.reviews.owner.project &&
      claim.references.includes(
        taskReference(state.pullRequest.url, claim.owner.project),
      ) &&
      this.repository?.branch === state.pullRequest.branch
      ? state
      : undefined;
  }

  ready(): boolean {
    const record = this.host.record();
    const state = this.current();
    const retry = this.retry === state?.pullRequest.url;

    return (
      !this.executing &&
      // a user prompt's retry would otherwise restart a batch that awaits its review
      !this.awaiting &&
      !this.settling &&
      this.sourceOwner === record?.id &&
      !!state &&
      state.pullRequest.state === 'OPEN' &&
      this.source?.pullRequest.url === state.pullRequest.url &&
      !!state.claim &&
      this.host.coordination()?.snapshot.ownClaim?.id === state.claim &&
      (!state.batch || (!state.batch.verifying && retry)) &&
      state.items.some(
        (item) =>
          open(item) &&
          (item.status === 'pending' ||
            (retry &&
              (retryable(item) ||
                state.batch?.items.some(
                  ({ id, version }) =>
                    item.id === id && item.version === version,
                )))),
      )
    );
  }

  private resetBatch(state: FeedbackState): void {
    for (const item of state.items)
      if (
        state.batch?.items.some(
          ({ id, version }) => id === item.id && version === item.version,
        )
      ) {
        item.status = 'pending';
        delete item.reason;
      }

    delete state.batch;
  }

  async run(): Promise<boolean> {
    const record = this.host.record();
    const source = this.source;
    const coordination = this.host.coordination();

    if (
      !record ||
      !source ||
      !coordination ||
      !this.host.ready() ||
      !this.ready()
    )
      return false;

    let batch: ReviewBatch | undefined;

    try {
      const fresh = await readGitHubReviews(
        source.pullRequest,
        record.cwd,
        this.abort.signal,
      );

      await this.observe(fresh);

      if (!this.matches(record, fresh) || !this.host.ready() || !this.ready())
        return false;

      if (
        !(await coordination.reviews.owns(
          this.state(record, fresh.pullRequest.url)!.claim!,
          fresh.pullRequest,
        ))
      )
        return false;

      batch = await this.serial(async () => {
        if (
          !isDeepStrictEqual(this.source, fresh) ||
          !this.matches(record, fresh) ||
          !this.host.ready()
        )
          return;

        const state = this.state(record, fresh.pullRequest.url)!;

        if (this.retry === state.pullRequest.url) {
          this.resetBatch(state);

          for (const item of state.items)
            if (retryable(item)) {
              item.status = 'pending';
              delete item.reason;
            }
        }

        this.retry = undefined;

        if (state.batch) return;

        const items = state.items.filter(
          (item) => open(item) && item.status === 'pending',
        );

        if (!items.length) return;

        const id = randomUUID();

        const admitted: ReviewBatch = {
          id,
          claim: state.claim!,
          owner: record.id,
          pullRequest: fresh.pullRequest,
          items: admit(state, items, fresh),
          packet: join(tmpdir(), `review-feedback-${id}.json`),
          result: join(tmpdir(), `review-feedback-${id}-result.json`),
        };

        await writeFile(
          admitted.packet,
          JSON.stringify({ batch: admitted, source: fresh }),
          { flag: 'wx', mode: 0o600 },
        );

        if (!this.matches(record, fresh) || !this.host.ready()) return;

        state.batch = admitted;

        for (const item of items) item.status = 'attempted';

        await this.host.save();

        return admitted;
      });

      if (!batch) return false;

      if (!this.matches(record, fresh) || !this.host.ready()) {
        await this.serial(async () => {
          if (this.host.record() !== record) return;

          this.resetBatch(this.state(record, batch!.pullRequest.url)!);
          await this.host.save();
        });

        return false;
      }

      this.executing = batch;
      const result = await this.host.run(batch);
      this.executing = undefined;

      if (this.host.record() !== record) return true;

      if (result?.inputUnsent) {
        await this.serial(async () => {
          if (this.host.record() !== record) return;

          this.resetBatch(this.state(record, batch!.pullRequest.url)!);
          await this.host.save();
          this.show(record);
        });

        return false;
      }

      if (await this.awaitReview(batch)) return true;

      await this.reconcile(record, batch, result);

      return true;
    } catch (error) {
      await this.failed(record, batch, error);

      return !!batch;
    } finally {
      this.executing = undefined;
    }
  }

  /** waits for the batch's own pre-push /review when its turn requested one and wrote no result; a revoked batch drops it instead. */
  private async awaitReview(batch: ReviewBatch): Promise<boolean> {
    if (this.waitingForReview(batch)) {
      // awaiting before the read keeps a poll from recovering the batch as abandoned meanwhile
      this.awaiting = batch;
      const unwritten = !(await this.hasResult(batch));

      // a drop or revocation during the read settled it already
      if (this.awaiting !== batch) return true;

      if (
        unwritten &&
        this.waitingForReview(batch) &&
        this.revoked !== batch.id
      )
        return true;

      this.awaiting = undefined;

      if (
        !unwritten &&
        this.waitingForReview(batch) &&
        this.revoked !== batch.id
      )
        this.dropRequest(
          batch,
          'its feedback turn wrote a result before verification',
        );
    }

    if (this.revoked === batch.id)
      this.dropRequest(batch, 'its review handling stopped');

    this.review.clear();

    return false;
  }

  /** reads GitHub after the batch's turn, or its review's continuation, and applies the result file. */
  private async reconcile(
    record: ConversationRecord,
    batch: ReviewBatch,
    result: TurnResult | undefined,
  ): Promise<void> {
    const after = await readGitHubReviews(
      batch.pullRequest,
      record.cwd,
      this.abort.signal,
    );

    await this.serial(async () => {
      if (this.host.record() !== record) return;

      let state = observeReviews(
        this.state(record, after.pullRequest.url),
        after,
      );

      state = retireResolved(await this.recover(state, after, record.cwd));

      // a batch admitted since this one ended isn't this turn's to block
      if (
        result?.status !== 'completed' &&
        state.batch?.id === batch.id &&
        !state.batch.reason
      )
        state = blockReviewBatch(
          state,
          result?.error ??
            'Review handling was interrupted; its result must be reconciled before retrying.',
        );

      if (this.host.record() !== record) return;

      this.setState(record, state);

      if (this.matches(record, after)) this.source = after;

      await this.host.save();
      this.show(record);
    });
  }

  private async failed(
    record: ConversationRecord,
    batch: ReviewBatch | undefined,
    error: unknown,
  ): Promise<void> {
    if (this.host.record() !== record) return;

    await this.serial(async () => {
      if (this.host.record() !== record) return;

      const state = batch && this.state(record, batch.pullRequest.url);

      if (state && state.batch?.id === batch?.id)
        this.setState(record, blockReviewBatch(state, errorMessage(error)));

      await this.host.save();

      this.host.notice(
        `Review handling could not continue: ${errorMessage(error)}`,
      );
    });
  }

  private show(record: ConversationRecord): void {
    const state = this.state(record);

    if (!state) return;

    const items = state.items.filter(open);
    const handled = items.filter(({ status }) => status === 'handled').length;
    const blocked = items.filter(({ status }) => status === 'blocked');
    const pending = items.length - handled - blocked.length;

    const reasons = [
      ...new Set(
        [
          this.unrequested(state) &&
            'Witch has not observed a Copilot review request for the current head.',
          state.batch?.verifying &&
            'Waiting for GitHub to verify the previous review replies. Send a prompt to reconcile the recorded result if that evidence stays missing.',
          state.batch?.reason,
          ...blocked.map(({ reason }) => reason),
          !state.batch?.verifying &&
            blocked.some(retryable) &&
            'Send a prompt to retry the findings a failed step blocked.',
        ].filter(Boolean),
      ),
    ];

    const signature = JSON.stringify([
      record.id,
      state.pullRequest.url,
      state.pullRequest.state,
      handled,
      pending,
      blocked.map(({ id }) => id),
      reasons,
    ]);

    if (signature === this.noticeState) return;

    this.noticeState = signature;

    this.host.notice(
      state.pullRequest.state !== 'OPEN'
        ? `Review watching stopped: #${state.pullRequest.number} is ${state.pullRequest.state.toLowerCase()}.`
        : `Watching reviews on #${state.pullRequest.number}: ${handled} handled, ${pending} pending, ${blocked.length} blocked.${
            reasons.length ? ` ${reasons.join(' ')}` : ''
          }`,
    );
  }
}
