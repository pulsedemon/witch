import { errorMessage } from '../../errors.js';
import { replyMargin } from '../../persistence/control.js';
import { controlWindow } from '../../persistence/control-window.js';
import type { ReviewCarried } from '../coordination/coordination-state.js';
import type { ConversationPauses } from '../coordination/conversation-pauses.js';
import type { DeliveryHost } from '../delivery-host.js';
import { recoveryNotice } from '../memory-settlement.js';
import type { PromptDelivery, TypedReviewResult } from '../prompt-delivery.js';
import type { PullRequestRepair } from '../repository/pr-repair.js';
import type { SessionLink } from '../session-link.js';
import type { TurnRunner } from '../turn-runner.js';
import { captureRead } from './expanded-review.js';
import type { FeedbackController } from './feedback-controller.js';
import {
  captureRequest,
  readRequestBinding,
  type BoundReview,
  type PendingCapture,
  type RequestBinding,
  type ReviewOrigin,
} from './request-binding.js';
import type { ReviewContinuation } from './review-continuation.js';
import { interruptibleRead } from './review-files.js';
import type { ReviewHost } from './review-host.js';
import { ReviewCaptures } from './review-lifetime.js';
import { reviewNames } from './review.js';

/** a typed review's overrides of the coordinator's review host, which must follow its defaults. */
export type TypedOptions = Partial<
  Pick<ReviewHost, 'operate' | 'turn' | 'retain' | 'correctionExhausted'>
>;

export class ReviewAdmission {
  pending?: PendingCapture & { resumed?: true };
  readonly captures = new ReviewCaptures();
  private typedStop?: AbortController;
  private correcting = false;

  constructor(
    private readonly host: DeliveryHost,
    private readonly turns: TurnRunner,
    private readonly link: SessionLink,
    private readonly feedback: FeedbackController,
    private readonly repair: PullRequestRepair,
    private readonly pauses: ConversationPauses,
    private readonly delivery: Pick<
      PromptDelivery,
      | 'reviewTurns'
      | 'parkReview'
      | 'dropHeldSwitch'
      | 'automaticHeld'
      | 'dropReviewRequest'
      | 'holdPromptDelivery'
      | 'drainAfter'
      | 'foreground'
    >,
    private readonly reviewControl: () => string | undefined,
    private readonly origin: () => ReviewOrigin | undefined,
    private readonly continuing: () => ReviewContinuation | undefined,
  ) {}

  get readingTyped(): boolean {
    return !!this.typedStop;
  }

  get typedCorrecting(): boolean {
    return this.correcting && !this.host.cancelled();
  }

  stopTyped(reason: Error): void {
    this.typedStop?.abort(reason);
  }

  readonly typed = async (
    argument: string,
    run: (options: TypedOptions) => Promise<boolean>,
  ): Promise<TypedReviewResult> => {
    // an argument naming no file only shows usage, so it reads no checkout
    if (
      !reviewNames(argument).some(Boolean) ||
      this.continuing() ||
      this.host.reviews.requested ||
      this.feedback.reviewBinding() ||
      this.repair.reviewBinding()
    )
      return run({});

    const { id, cwd } = this.host.current();
    const { reviewTurns } = this.delivery;
    let binding: RequestBinding | undefined;
    let parked: BoundReview | undefined;
    let settled: boolean;

    try {
      settled = await run({
        operate: (rounds) =>
          reviewTurns.operation(async () => {
            if (this.host.cancelled()) return;

            const stop = (this.typedStop = new AbortController());

            try {
              binding = await this.typedBinding(id, cwd, stop.signal);
            } finally {
              this.typedStop = undefined;
            }

            if (!stop.signal.aborted) await rounds();
          }),
        turn: async (correction, delivered) => {
          // a failed binding leaves the review local, including any usage refusal.
          correction.continues = this.correcting = !!binding;

          try {
            return await reviewTurns.correction(correction, delivered);
          } finally {
            this.correcting = false;
          }
        },
        retain: (text) => {
          if (parked) parked.outcome.push(text);
          else this.turns.retain(id, [text]);
        },
        correctionExhausted: (refusal, { instruction }) => {
          parked = {
            argument,
            binding,
            typed: true,
            outcome: [],
            handoff: { kind: 'correction', instruction },
            refusal,
          };

          this.delivery.parkReview(parked);
        },
      });
    } finally {
      if (
        parked &&
        this.continuing() === parked &&
        (this.host.cancelled() || this.host.halted())
      ) {
        this.delivery.dropReviewRequest('the work was stopped');
        this.host.failed(true);
      }

      // a background refusal taken through an earlier Escape's hold serves only a parked correction
      if (!parked && this.delivery.automaticHeld)
        this.delivery.dropHeldSwitch();
    }

    return parked && this.continuing() === parked ? 'parked' : settled;
  };

  private typedBinding(id: string, cwd: string, stopped: AbortSignal) {
    const { signal, value, cleanup } = captureRead(
      (git) => readRequestBinding(cwd, git),
      AbortSignal.timeout(controlWindow - replyMargin),
      stopped,
    );

    // the abort releases the command at once; a stop or shutdown joins the Git cleanup until its deadline
    const { failed, settled } = this.cleanupNotices(id);
    this.captures.track(id, cleanup, failed, settled);

    return interruptibleRead(() => value, signal).catch(() => undefined);
  }

  private cleanupNotices(id: string) {
    const { reports } = this.turns;
    const inbox = reports.begin(id);

    return {
      failed: (error: unknown) =>
        reports.notice(
          inbox,
          `Review HEAD cleanup failed: ${errorMessage(error)}`,
        ),
      settled: () => reports.end(inbox),
    };
  }

  /** records the session agent's `--review` request, from a turn or a native run outside one, which runs after that work and the queued prompts. */
  readonly request = (
    argument: string,
    deadline = Date.now() + controlWindow,
    evidence: ReviewCarried = {},
  ): Promise<void> => {
    const { phase, recovery } = this.host.snapshot();

    if (!this.host.opening() && phase === 'recovery' && recovery)
      throw new Error(recoveryNotice(recovery));

    if (this.host.opening() || (phase !== 'idle' && phase !== 'running'))
      throw new Error(
        `Witch can't take a /review request while ${this.host.opening() ? 'a conversation opens' : phase}.`,
      );

    // a source reservation alone holds delivery but runs no agent that could ask
    if (!this.turns.turnOpen && !this.host.snapshot().nativeRunning)
      throw new Error(
        'Request a /review during a turn or a native run. Witch drops requests that outlive one.',
      );

    if (this.pauses.held)
      throw new Error(
        "A peer paused this conversation, so Witch can't take a /review request until it resumes.",
      );

    // a request taken now would run only after the user's next, unrelated prompt. a native run outside a turn answers only for a stop aimed at it, not one a peer's resume already lifted
    const stopped = this.turns.turnOpen
      ? this.host.cancelled()
      : this.host.stopAsked();

    if (this.delivery.automaticHeld || stopped || this.host.halted())
      throw new Error(
        "Witch holds automatic work until your user's next prompt, so it can't take a /review request now.",
      );

    if (this.continuing()?.expansion)
      throw new Error(
        "A finished /review waits to continue with expanded targets, so Witch can't take another request until it has.",
      );

    const batch = this.feedback.reviewRequester();
    const conflict = this.repair.conflictReview(evidence, !!batch);
    const turn = this.origin();
    // a usage handoff connects its destination before the conversation names it
    const agent = this.link.session?.info.agent ?? this.host.current().agent;

    const origin: ReviewOrigin =
      batch && turn?.batch === batch ? turn : { batch, conflict };

    if (Date.now() + replyMargin >= deadline)
      throw new Error('The control request ran out of time to capture HEAD.');

    if (
      !batch &&
      (!origin.conflict || origin.conflict.push) &&
      this.link.session?.shellRunning
    )
      throw new Error(
        'Wait for the running ! command to finish, screen the inputs again and request a fresh review.',
      );

    this.host.reviews.request(argument, !!origin.expansion, evidence, agent);
    const admission = this.captureReview(origin, deadline);
    this.delivery.foreground.cancelPhase();

    // a stop during the hold's or the phase cancellation's publication dropped the request, and its aborted capture refuses admission
    if (!this.pending) return admission;

    this.feedback.reviewRequested();
    this.repair.reviewRequested();
    this.host.notice(`Pending: /review ${argument}`);
    this.delivery.drainAfter();

    return admission;
  };

  private captureReview(from: ReviewOrigin, deadline: number) {
    const { batch, expansion, conflict } = from;
    const { argument, outgoingPatch } = this.host.reviews.requested!;
    const tipped = !!batch || !!conflict || outgoingPatch !== undefined;
    const { cwd, id } = this.host.current();
    const stop = new AbortController();

    const { timeout, signal, value, cleanup, timedOut } = captureRequest(
      { cwd, tipped, deadline },
      stop.signal,
      batch || conflict
        ? undefined
        : { argument, control: this.reviewControl()! },
    );

    const { failed, settled } = this.cleanupNotices(id);
    this.captures.track(id, cleanup, failed, settled);

    const admitted = interruptibleRead(async () => {
      const bound = await (expansion ? value : value.catch(() => undefined));
      signal.throwIfAborted();

      if (expansion) await this.feedback.prepareVerification(batch!, signal);

      return bound;
    }, signal).catch((error: unknown) => {
      if (this.pending?.capture === stop) {
        if (!expansion && timeout.aborted && !stop.signal.aborted)
          return timedOut();

        this.delivery.dropReviewRequest(
          `its prepared commit could not be bound: ${errorMessage(error)}`,
        );
      }

      throw error;
    });

    const captured = admitted.catch(() => undefined);
    this.pending = { ...from, capture: stop, read: captured };
    // queued work must wait until the screen and HEAD are bound
    void captured.finally(this.delivery.holdPromptDelivery());

    return admitted.then(() => {});
  }
}
