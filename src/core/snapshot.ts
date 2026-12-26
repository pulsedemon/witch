import type {
  BackgroundCommand,
  AccountReading,
  SessionInfo,
  Skill,
  Subagent,
  Usage,
  UserRequest,
} from '../agents/types.js';
import { agentActive } from './coordination/coordination-state.js';
import type { Conversation, DisplayItem, Phase } from './state.js';
import type { ModelChoice, ModelSelection } from './runtime/models.js';

/** a listed subagent, when Witch saw its run start in epoch milliseconds, and the run's transcript rows. */
export interface TimedSubagent extends Subagent {
  startedAt: number;
  rows: { start: string; end?: string };
}

export interface Snapshot {
  phase: Phase;
  cleaningTitle?: 'rebuilding' | 'setting upstream';
  /** when the current or last uninterrupted working period began, in epoch milliseconds. */
  activityStartedAt: number;
  conversation?: Conversation;
  items: readonly DisplayItem[];
  /** prompts waiting for a turn, oldest first. */
  queue: readonly string[];
  /** the opened conversation's saved composer text. */
  draft?: string;
  /** a prompt Claude took back unread, which the composer takes ahead of the draft once merging it is safe, or at once on an error so it can be copied. */
  takenBack?: string;
  commandsPending: boolean;
  pendingCompaction: boolean;
  /** the queue waits for delivery to send it without the user acting, so the composer leaves it queued. */
  queueOwned: boolean;
  /** the queued reply whose original question could not reach the destination. */
  heldAnswer?: number;
  waitingForUsage?: boolean;
  /** a selection waiting for the operation or background work it would discard. */
  pendingModel?: ModelSelection;
  /** a memory edit or restore waiting for a native run the agent started on its own and its notes' save; `note` is unset when an edit names no path and so opens the project essentials. */
  pendingMemory?:
    | { readonly action: 'edit'; readonly note?: string }
    | { readonly action: 'restore'; readonly note: string };
  requests: readonly UserRequest[];
  models: readonly ModelChoice[];
  skills: readonly Skill[];
  /** the session's familiars and Witch's own reviewers in the order first listed; a turn drops the finished ones except plan reviews. */
  subagents: readonly TimedSubagent[];
  /** running background commands and those awaiting exit reports in start order. `brews` picks the ones Witch shows as brews. */
  backgroundCommands: readonly (BackgroundCommand & {
    firstListing?: BackgroundCommand;
    coveredUntilExit?: boolean;
  })[];
  /** familiar end rows whose carrying commands have time to exit. */
  exitingFamiliars?: ReadonlyMap<string, string>;
  agents: readonly { id: string; label: string; installed: boolean }[];
  native?: SessionInfo;
  usage: Usage;
  /** merged account readings outlast the native session that reported them. */
  accounts: Readonly<Record<string, AccountReading>>;
  /** each runtime's family aliases and the concrete model each names, read past native pins. */
  latest: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** when this instance opened the conversation, in epoch milliseconds. */
  openedAt?: number;
  /** a live completion signal; reopening never announces a stored result. */
  completedTurn?: string;
  /** a live completion signal for a run the native agent started on its own; `SessionLink` decides which runs earn one. */
  completedRun?: string;
  /** the native agent reports it runs, as Claude Code does on its own when a brew ends. */
  nativeRunning?: boolean;
  /** a self-started run still owns input or its memory worktree, even across native idle. */
  sourceReserved?: true;
  /** the live native session is compacting within its current turn. */
  nativeCompacting?: boolean;
  /** when an agent last reported reasoning from its live session, in epoch milliseconds; a switch of runtime keeps it. */
  reasonedAt?: number;
  /** a Witch-started turn answering peer requests holds the phase. */
  answering?: boolean;
  /** Witch is running work it started itself: a peer answer, a review, a repair, review feedback, a merge continuation or a usage switch. */
  automatic?: boolean;
  /** a Witch-started turn handling review feedback holds the phase. */
  reviewing?: boolean;
  recovery?: Recovery;
  error?: string;
}

export interface Recovery {
  /** identifies the pending edits or the main commit used for a conflict preview. */
  identity?: string;
  discardOnly?: boolean;
  confirmDiscard?: boolean;
  kind: 'pending' | 'conflict';
  /** the conflicting paths; empty when the conflict has no single path. */
  paths: string[];
  diff: string;
  root: string;
}

export function agentLabel(
  agents: readonly Pick<Snapshot['agents'][number], 'id' | 'label'>[],
  id: string,
): string {
  return agents.find((agent) => agent.id === id)?.label ?? id;
}

export function updatedSnapshot(
  previous: Snapshot,
  update: Partial<Snapshot>,
): Snapshot {
  const next = { ...previous, ...update };

  if (agentActive(next) && !agentActive(previous))
    next.activityStartedAt = Date.now();

  return next;
}

export function initialSnapshot(agents: Snapshot['agents']): Snapshot {
  return {
    phase: 'starting',
    activityStartedAt: Date.now(),
    items: [],
    queue: [],
    commandsPending: false,
    pendingCompaction: false,
    queueOwned: false,
    requests: [],
    models: [],
    skills: [],
    subagents: [],
    backgroundCommands: [],
    usage: {},
    accounts: {},
    latest: {},
    agents,
  };
}

/** waits until a coordinator update clears the hold, including cancellation. */
export function waitWhile(
  subscribe: (listener: () => void) => () => void,
  held: () => boolean,
): Promise<void> {
  if (!held()) return Promise.resolve();

  return new Promise((resolve) => {
    const unsubscribe = subscribe(() => {
      if (held()) return;

      unsubscribe();
      resolve();
    });
  });
}

export function holdsForNativeRun({
  phase,
  nativeRunning,
  sourceReserved,
}: Snapshot): boolean {
  return phase === 'idle' && (!!nativeRunning || !!sourceReserved);
}
