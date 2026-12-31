import type { Workspace } from '../memory/workspace.js';
import type { ComposerHost } from './queue.js';
import type { ReviewRequest } from './review/review-host.js';
import type { FileReviews } from './review/file-reviews.js';

export interface DeliveryHost extends ComposerHost {
  task(): Promise<unknown> | undefined;

  opening(): boolean;

  closed(): boolean;

  cancelled(): boolean;

  stopAsked(): boolean;

  replied(): boolean;

  halted(): boolean;

  /** sets whether a failed turn holds the queue for the composer. */
  failed(failed: boolean): void;

  userRow(text: string, images?: string[], id?: string): () => void;

  report(error: unknown): void;

  operate(operation: () => Promise<void>): Promise<void>;

  workspace(): Workspace;

  reviews: Pick<
    FileReviews,
    'request' | 'requested' | 'takeRequest' | 'active' | 'hold'
  >;

  /** the requested review reports its outcome even when it never ran. */
  review(argument: string, request: ReviewRequest): Promise<boolean>;
}
