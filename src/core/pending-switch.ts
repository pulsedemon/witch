import type { AgentSession, ExhaustedLimit } from '../agents/types.js';
import type { ConversationRecord } from './state.js';
import type { PhaseResume } from './turn-options.js';

export interface PendingSwitch {
  phaseResume?: PhaseResume;
  conversation: ConversationRecord;
  sourceAgent: string;
  source: AgentSession | undefined;
  stopWatchingBackground?: () => void;
  background: boolean;
  review?: {
    phase: 'initial' | 'resumed';
    current(): boolean;

    /** binds the review again before retrying a deferred switch. */
    recheck?(): Promise<boolean>;
  };
  moving: boolean;
  destinationRefusal?: { limit?: ExhaustedLimit };
  /** the refused runtime continued on another model, so its queue keeps draining. */
  fellBack?: true;
  waiting: boolean;
  revision: number;
  finished: PromiseWithResolvers<void>;
  /** the limit the source ran into, when its adapter named one. */
  limit?: ExhaustedLimit;
}
