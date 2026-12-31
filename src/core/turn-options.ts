import type { TurnResult } from '../agents/types.js';
import type { WorkPhase } from './runtime/balancing.js';
import type { TurnNotice } from './conversation-output.js';
import type { TurnPlacement } from './handoff.js';
import type { PhaseReports } from './report-inbox.js';
import type {
  ReviewRecovery,
  ReviewReport,
} from './review/review-continuation.js';

export interface TurnOptions extends TurnNotice {
  placement?: TurnPlacement;
  /** after setup, cancel dispatch for a superseding switch or review, or input a retry must yield to. */
  canDispatch?: () => boolean;
  delivered?: () => void;
  /** runs when the input was delivered, before the turn's cleanup, which can wait while another process commits. */
  afterDelivery?: () => Promise<void>;
  /** takes the batch out of the saved queue when publishing its row. */
  showing?: (row: string) => void;
  /** the agent never read the prompt, before the unread prompts go back to the queue. */
  unsent?: () => void;
  queued?: boolean;
  /** a turn Witch composed, such as a /review correction, adds no user row and doesn't title the conversation. */
  silent?: 'correction' | 'reports' | 'phase';
  workPhase?: WorkPhase;
  /** the prompt row the phase's task starts at, when Witch recorded one. */
  phaseOrigin?: string;
  phaseReports?: PhaseReports;
  reportTask?: string;
  /** the turn answers a prompt sent while a /review's reviewers run: it carries this line as context, stays on the review's runtime and takes no familiar report. */
  reviewPrompt?: string;
  continuation?: 'review' | 'task';
  /** the turn continues its repair's or feedback batch's /review, whose binding a read dropped for a moved commit still confirms. */
  bound?: true;
  /** the user's typed /review continues past an earlier Escape's hold, which still keeps familiar reports out of the turn. */
  throughHold?: true;
  /** a correction whose usage refusal leaves delivery free to switch runtimes. */
  continues?: boolean;
  /** a repair or /review continuation refused before native input, with the ownership check's error when it threw. `moved` marks a blocked repair whose pull request head changed, which spends no attempt. */
  refused?: (error: string, moved?: boolean) => void;
  checkTip?: (recovery?: ReviewRecovery) => Promise<string | undefined>;
  checkRepairCheckout?: () => Promise<string | undefined>;
  repairAttempt?: string;
  report?: ReviewReport;
  /** saved images the turn sends as they are, as a handoff's continuation resends its unfinished turn's. */
  images?: readonly string[];
}

export type CompactOptions = Pick<
  TurnOptions,
  | 'queued'
  | 'bound'
  | 'continues'
  | 'placement'
  | 'reviewPrompt'
  | 'workPhase'
  | 'canDispatch'
>;

export interface PhaseResume {
  result?: TurnResult;

  phase: WorkPhase;
  /** the prompt row the phase's task starts at, when Witch recorded one. */
  origin?: string;
  reports?: PhaseReports;
  prompt: string;
  current(): boolean;
  images?: readonly string[];
}

/** a /review continuation owner's dispatch checks, and the callback that runs once its input reached the agent. */
export type ContinuationCallbacks = Pick<
  TurnOptions,
  'checkTip' | 'checkRepairCheckout' | 'afterDelivery'
>;
