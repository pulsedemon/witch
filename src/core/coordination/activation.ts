import type { Ledger } from '../../persistence/coordination.js';
import type { ControlBinding } from '../../persistence/control.js';
import type { ConversationRecord } from '../state.js';
import type { Discovery } from './discovery.js';
import type { TaskClaim } from './coordination-state.js';

export interface Activation {
  conversation: ConversationRecord;
  project: string;
  binding: ControlBinding;
  openedAt: number;
  accepting: boolean;
  publishing: boolean;
  release(): Promise<void>;
  /** the repository's Git config, shared by its linked worktrees, unset outside a repository. a global `insteadOf` rewrite of the origin and a local origin's own config are not stamped. */
  config?: string;
  /** the config's stamp when the tick last queued a project read. */
  configured?: string;
  /** that read is queued or running. */
  rescoping?: boolean;
  /** the coordination signature when the tick last refreshed. */
  observed?: string;
  /** when the tick last refreshed, from `performance.now()`. */
  rereadAt?: number;
}

export interface LedgerView {
  revision: number;
  ledger: Ledger;
}

export interface RequestState {
  deadline?: number;
  restoreOpened?: {
    verify(deadline: number, signal: AbortSignal): Promise<boolean>;
    claim?: TaskClaim;
  };
  /** a ledger call the control action made for itself resolved; housekeeping writes leave it unset. */
  applied?: boolean;
  ledger?: LedgerView;
  discovery?: { revision: number; promise: Promise<Discovery> };
}
