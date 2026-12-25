import type { AgentSession, TurnResult } from '../agents/types.js';
import type { Memory } from '../memory/memory.js';
import type { Workspace } from '../memory/workspace.js';
import type { SessionCoordination } from './coordination/coordination.js';
import type { WorkPhase } from './runtime/balancing.js';
import type { ModelSelection } from './runtime/models.js';
import type { AccountUsage } from './runtime/usage.js';
import type { Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';

export interface SwitchHost {
  conversation(): ConversationRecord;

  workspace(): Workspace;

  snapshot(): Snapshot;

  subscribe(listener: () => void): () => void;

  memory(): Memory;

  coordination(): SessionCoordination | undefined;

  usage(): AccountUsage;

  cancelled(): boolean;

  closed(): boolean;

  /** the conversation is in error or its last turn failed. */
  halted(): boolean;

  session(): AgentSession | undefined;

  reviewPending(): boolean;

  retainReviewers(): void;

  send(
    prompt: string,
    kind: 'turn' | 'handoff',
    options?: {
      images?: readonly string[];
      canDispatch?: () => boolean;
      workPhase?: WorkPhase;
      silent?: 'phase';
    },
  ): Promise<TurnResult>;

  connect(
    selection: ModelSelection | undefined,
    ready?: () => boolean,
    pendingMemory?: () => void,
  ): Promise<AgentSession | undefined>;

  disconnect(quiesced?: boolean): Promise<void>;

  save(): Promise<void>;

  publish(update: Partial<Snapshot>): void;

  notice(text: string): void;

  /** runs the operation in the `switching` phase, reporting what it throws. */
  operate(operation: () => Promise<void>): Promise<void>;

  /** sets whether a failed turn holds the queue for the composer. */
  failed(failed: boolean): void;

  resumeSelection(selection: ModelSelection): Promise<void>;

  changeModel(
    selection: ModelSelection,
    apply: (
      session: AgentSession,
    ) => Promise<ConversationRecord['sessions'][string]>,
  ): Promise<void>;

  prepareBackground(): Promise<void>;

  changed(): void;

  compactionOnly(): boolean;
}
