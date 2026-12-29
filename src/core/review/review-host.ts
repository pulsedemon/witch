import type { TurnResult } from '../../agents/types.js';
import type { ReviewCarried } from '../coordination/coordination-state.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import type { ConflictReview } from '../repository/pr-repair.js';
import type { ModelChoice } from '../runtime/models.js';
import type { Snapshot } from '../snapshot.js';
import type { ConversationRecord, DisplayUpdate } from '../state.js';
import type { EarlierRequest } from './earlier-requests.js';
import type { ReviewExpansion } from './expanded-review.js';
import type { ReviewBatch } from './feedback-receipts.js';
import type { RetainedReview } from './retained-review.js';
import type { ScreenedReview } from './review-context.js';
import type { ReviewedTargets, TargetDigests } from './review-files.js';
import type { ReviewLifetime } from './review-lifetime.js';
import type { StagingKind } from './review-staging.js';
import type {
  Correction,
  DiscoveryBlockers,
  DiscoveryCarry,
  Finding,
} from './review.js';
import type { Reviewers } from './reviewers.js';

export type RequestedReview = Pick<
  ReviewCarried,
  'declined' | 'outgoingPatch' | 'expandedBase'
> & { agent: string };

export interface ReviewRequest {
  /** the agent that asked, which a usage handoff before the run doesn't change. */
  requester?: string;
  declined?: string;
  /** an ordinary request's view of its branch's earlier unsettled requests. */
  earlier?: EarlierRequest;
  outgoingPatch?: string;
  conflict?: ConflictReview;
  /** the checked-out commit a review outside a feedback batch stages. */
  admittedHead?: string;
  /** an automatic repair's turn asked. its continuation, not this review, says what a stop that isn't on blockers lets the repair push. */
  repair?: true;

  /** keeps context for the agent's next turn. */
  retain(text: string): void;

  reviewed?(targets: ReviewedTargets): void;

  finalCorrection(digests: TargetDigests): void;

  /** the review ended unsettled with `blockers` open. a stop after verification counts each new blocker a reviewer reported there, so a defect two reviewers report counts twice, and each numbered discovery blocker left unresolved, once however many verdicts leave it so; the stop before verification for blockers a correction neither applied nor declined counts each one, and a stop for files it edited outside the targets or targets that went missing counts none. `reviewed` identifies the targets as that stop's last round read them, and `verified` says the stop followed verification. */
  blockerStop?(
    blockers: number,
    reviewed: ReviewedTargets,
    verified: boolean,
  ): void;

  /** a review that defers non-blocking fixes to its final correction ended unsettled. */
  deferredStop?(): void;

  /** a correction turn was refused for usage. supplying it lets the review's continuation move to another runtime. */
  correctionExhausted?(result: TurnResult, correction: Correction): void;

  screen?: ScreenedReview;
  stagingFailed?: (kind?: StagingKind) => void;
  oversizedRepairBrief?(): void;

  feedback?: {
    batch: ReviewBatch;
    tip: string;
    expansion?: ReviewExpansion & { base: string };
    handOff(expansion: ReviewExpansion): void;
  };
}

export type ReviewDirectories = Pick<ReviewHost, 'staging' | 'records'>;

/** what kept a completed turn from settling. */
export interface Unsettled {
  unsettled: string;
}

export interface ReviewHost extends Omit<ReviewRequest, 'finalCorrection'> {
  conversation: ConversationRecord;

  /** the agent asked for it, so a run that never started tells the agent why. */
  requested: boolean;
  /** present from the blockers-only correction until this request settles. */
  deferred?: {
    suggestions: readonly Finding[];
    discovery: DiscoveryBlockers;
    verified?: DiscoveryCarry;
    reportedBlockers?: boolean;
    /** a refused final correction's retained report already lists them. */
    listed?: boolean;
  };
  coordination:
    | Pick<
        SessionCoordination,
        'router' | 'commandPrefixes' | 'familiarBinding'
      >
    | undefined;
  reviewers: Pick<Reviewers, 'run'>;

  /** where reviews keep per-pass checkout copies, and their briefs and reports when no `records` is set; app startup passes one outside agent scratch. */
  staging: string;

  /** where each review stages its briefs and reports and appends its summary, kept across exits; without one, reviews stage in `staging`. */
  records?: string;

  agents: Snapshot['agents'];

  /** read at each notice, since a refresh can replace the catalog mid-review. */
  models(): readonly ModelChoice[];

  lifetime: ReviewLifetime;
  notice(text: string): void;

  contextCleanup(): (removal: Promise<void>, path: string) => Promise<void>;

  failed(error: unknown): void;

  summary(text: string): void;

  display(update: DisplayUpdate): void;

  finalCorrection?: ReviewRequest['finalCorrection'];

  retainedReport(
    name: string,
    report: string,
    signal: AbortSignal,
    review: RetainedReview,
  ): Promise<void>;

  /** runs a silent correction turn and returns its reply, its usage refusal when `correction.continues`, what kept a completed turn from settling, or undefined when the turn didn't complete. `delivered` runs once the agent has the prompt. */
  turn(
    correction: Correction,
    delivered?: () => void,
  ): Promise<string | TurnResult | Unsettled | undefined>;

  /** runs the rounds as one operation in the running phase. */
  operate(rounds: () => Promise<void>): Promise<void>;

  /** whether the operation settled without an error and left Witch idle. */
  idle(): boolean;
}

export interface ReviewOutcome {
  stop: string;
  /** true for a settled review. */
  ok: boolean;
  /** the recorded declines of discovery blockers, including those carried into expanded verification. */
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
