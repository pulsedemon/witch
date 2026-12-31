import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentEvent, SessionInfo, TurnResult } from '../agents/types.js';
import {
  contextWindowChoiceSchema,
  fileDiffShape,
  sessionEffort,
} from '../agents/types.js';
import { longContext } from './runtime/models.js';
import { feedbackStateSchema } from './review/feedback-receipts.js';
import { pullRequestSchema } from './repository/pull-requests.js';

const session = z.object({
  id: z.string(),
  model: z.string(),
  modelBeforeFallback: z.string().optional(),
  requestedModel: z.string().optional(),
  automatic: z
    .object({
      priorModel: z.string(),
      /** the phase's effort, which a reconnect applies in place of the saved one, even when absent. */
      effort: z.string().optional(),
      /** the model Witch applied, which a turn's reroute can hide behind the displayed one. */
      model: z.string().optional(),
    })
    .optional(),
  /** a newer /model can apply while the previous choice's turn is settling. */
  nextTurnChoice: z.string().optional(),
  hasHistory: z.boolean(),
  effort: z.string().optional(),
  contextWindow: contextWindowChoiceSchema.optional(),
  grownFor: z.string().optional(),
  deliveredRevision: z.string().optional(),
  deliveredInstructionsRevision: z.string().optional(),
  deliveredProject: z.string().optional(),
  deliveredMerges: z.array(z.string()).optional(),
  deliveredAnswers: z.array(z.string()).optional(),
});

const handoffState = z.object({
  balanced: z.literal(true).optional(),
  /** context and compaction can commit the session before it receives the request. */
  awaitingInput: z.literal(true).optional(),
  questionIncluded: z.literal(true).optional(),
  contextSession: z.string().optional(),
  from: z.string(),
  to: z.string(),
  summary: z.string().optional(),
  activated: z.boolean(),
  summaryRows: z
    .array(
      z.union([
        z.string(),
        z.object({
          id: z.string(),
          start: z.number().int().nonnegative(),
          length: z.number().int().nonnegative().optional(),
        }),
      ]),
    )
    .optional(),
  /** length of the carried context before the regenerated transcript. */
  carriedContextLength: z.number().int().nonnegative().optional(),
});

export const conversationSchema = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string(),
  agent: z.string(),
  sessions: z.record(z.string(), session),
  createdAt: z.string(),
  interruptedPlans: z.array(z.string()).optional(),
  handoff: handoffState
    .extend({
      previous: handoffState.optional(),
      /** a balancing move can reopen before its first native write, even after the prompt has a row. */
      previousSession: session.optional(),
      unsubmitted: z
        .object({ row: z.string(), prompts: z.array(z.string()) })
        .optional(),
      submission: z
        .object({
          id: z.string(),
          session: z.string(),
          steer: z
            .object({ row: z.string(), index: z.number().int().nonnegative() })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

export const processIdentity = z.object({
  pid: z.number(),
  started: z.string(),
});

export const phaseSchema = z.enum([
  'starting',
  'idle',
  'running',
  'compacting',
  'switching',
  'recovery',
  'editing',
  'cleaning',
  'closing',
  'error',
]);

export type Phase = z.infer<typeof phaseSchema>;

export function agentWorking(phase: Phase): boolean {
  return ['starting', 'running', 'switching', 'compacting'].includes(phase);
}

export const conversationRecordSchema = conversationSchema.extend({
  taskWork: z
    .object({
      claim: z.string(),
      unassigned: z.array(z.string()).optional(),
      items: z.record(
        z.string(),
        z.object({
          references: z.array(z.string()),
          opened: z.string().optional(),
        }),
      ),
    })
    .optional(),
  releasedPullRequests: z.array(z.string()).optional(),
  previouslyOpenedPullRequests: z.array(z.string()).optional(),
  // the review watch's state for every author; the key predates that and renaming it would drop saved receipts
  copilotReviews: z
    .union([
      z.array(feedbackStateSchema),
      feedbackStateSchema.transform((state) => [state]),
    ])
    .optional(),
  // each pull request head and base an automatic conflict repair was started for. a base tip, null when it couldn't be
  // read, marks a turn that didn't complete: it covers that tip and reads that name none, so a new tip tries it again.
  // resumed marks the one attempt that continued a prepared merge. left is the commit checked out when the attempt's
  // repair turn ended, if that turn reached the agent.
  conflictRepairs: z
    .array(
      pullRequestSchema.pick({ url: true, commit: true, base: true }).extend({
        baseTip: z.string().nullable().optional(),
        resumed: z.literal(true).optional(),
        pendingResume: z.string().optional(),
        left: z.string().optional(),
      }),
    )
    .optional(),
  // each pull request and base an automatic blocked-merge repair was started for
  blockedRepairs: z
    .array(pullRequestSchema.pick({ url: true, base: true }))
    .optional(),
  // each pull request head and failed check an automatic check repair was started for. one saved without a source or
  // workflow predates that field and covers every check of its name the missing field would distinguish
  checkRepairs: z
    .array(
      pullRequestSchema.pick({ url: true, commit: true }).extend({
        check: z.string(),
        source: z.enum(['check', 'status']).optional(),
        workflow: z.string().optional(),
      }),
    )
    .optional(),
  // each merge event a continuation turn was started for
  mergeTurns: z.array(z.string()).optional(),
  lastTurn: z
    .object({
      id: z.string(),
      status: z.enum(['completed', 'interrupted', 'failed']),
      row: z.string().optional(),
      continued: z.literal(true).optional(),
      // the saved images its prompt and accepted steers sent, which a handoff's continuation sends again
      images: z.array(z.string()).optional(),
    })
    .optional(),
  // sent prompts the transcript doesn't show yet, oldest first, which come back queued after a restart or crash
  queue: z.array(z.string()).optional(),
  /** unanswered approvals queued behind a shell command outlive the handoff that detected them. */
  heldAnswers: z.number().int().positive().optional(),
  // the composer's text, which comes back with the conversation
  draft: z.string().optional(),
  // a prompt Claude took back unread, kept apart from the draft until the composer takes it
  takenBack: z.string().optional(),
  process: processIdentity.optional(),
  usageProcess: processIdentity.optional(),
  answerProcess: processIdentity.optional(),
  // the shell of a running `!` command Witch runs for Claude
  shell: processIdentity.optional(),
  // the newest ledger move's time when the conversation was created or a repair last set `cwd`; moves recorded up to it
  // belong to other directories
  cwdSince: z.string().optional(),
  // set by a move repair before it rewrites history: the directory the rows named, and `history.jsonl`'s inode, which
  // the rewrite replaces. a crash can stop the repair before its last write clears it
  historyMove: z.object({ from: z.string(), inode: z.number() }).optional(),
  activity: z
    .object({
      id: z.string(),
      agent: z.string(),
      kind: z.enum(['turn', 'handoff', 'memory-edit', 'refusal']),
      baseRevision: z.string(),
      startedAt: z.string(),
    })
    .optional(),
  pendingNotes: z.literal(true).optional(),
  // candidate attribution for pending notes; a refused turn must still match its staged tree after restart
  notesRun: z
    .object({
      id: z.string(),
      agent: z.string(),
      refusalTree: z.string().optional(),
    })
    .optional(),
});

export const displayUpdateSchema = z.object({
  id: z.string(),
  kind: z.enum(['user', 'assistant', 'tool', 'notice']),
  text: z.string(),
  cwd: z.string(),
  title: z.string().optional(),
  // the file path a tool's title shows, so its row links the path whole
  path: z.string().optional(),
  // the complete label, including the native name or original command, shown on expansion
  expandedTitle: z.string().optional(),
  singleLine: z.literal(true).optional(),
  done: z.boolean().optional(),
  replace: z.boolean().optional(),
  // the runtime withdrew the row, which leaves the transcript
  retracted: z.literal(true).optional(),
  images: z.array(z.string()).optional(),
  diff: z.array(fileDiffShape).optional(),
  // a command the user ran with `!`
  shell: z.boolean().optional(),
  // omit the report body when rebuilding handoff context from transcript rows
  reportRun: z.string().optional(),
  // a tool call that failed or was declined
  failed: z.literal(true).optional(),
  // a notice in the warning color, such as a route usage moved
  warning: z.literal(true).optional(),
  contextCleared: z.literal(true).optional(),
  // a spell cast, animated while new
  cast: z.literal(true).optional(),
  // the cast spell's name; rows cast before Witch recorded it have none
  spell: z.string().optional(),
  // a prompt the agent never read, which the queue sends again
  unread: z.literal(true).optional(),
  // when Witch received the update; history from before it was recorded has none
  at: z.string().optional(),
});

export type Conversation = z.infer<typeof conversationSchema>;

export type ConversationRecord = z.infer<typeof conversationRecordSchema>;

export type ProcessIdentity = z.infer<typeof processIdentity>;

export type DisplayUpdate = z.infer<typeof displayUpdateSchema>;

export type DisplayItem = Omit<DisplayUpdate, 'replace' | 'retracted'>;

/** the newest unmarked user row of each prompt the agent never read: those `result` left unread, and the turn's own `shown` prompt when its input went unwritten. */
export function unreadRows(
  items: readonly DisplayItem[],
  shown: readonly string[],
  { inputUnsent, unread = [] }: Pick<TurnResult, 'inputUnsent' | 'unread'>,
): DisplayItem[] {
  const rows: DisplayItem[] = [];

  for (const prompt of [...(inputUnsent ? shown : []), ...unread]) {
    const row = items.findLast(
      (item) =>
        item.kind === 'user' &&
        // a steered spell goes without the leading whitespace its row keeps
        (item.text === prompt || item.text.trimStart() === prompt) &&
        !item.unread &&
        !rows.includes(item),
    );

    if (row) rows.push(row);
  }

  return rows;
}

export function lastTurnDetails(
  items: readonly DisplayItem[],
  row: string,
): Pick<NonNullable<ConversationRecord['lastTurn']>, 'row' | 'images'> {
  const start = items.findIndex(({ id }) => id === row);

  if (start < 0) return {};

  const images = items
    .slice(start)
    .flatMap((item) => (item.kind === 'user' ? (item.images ?? []) : []));

  return { row, ...(images.length ? { images } : {}) };
}

export function contextStart(items: readonly DisplayItem[]): number {
  return items.findLastIndex((item) => item.contextCleared) + 1;
}

export function clearConversationContext(
  record: ConversationRecord,
  info?: SessionInfo,
): void {
  const previous = record.sessions[record.agent];

  const reported = previous?.automatic
    ? previous.automatic.priorModel
    : info?.modelBeforeFallback ||
      previous?.modelBeforeFallback ||
      info?.model ||
      previous?.model ||
      '';

  // Claude reports a `[1m]` pick bare after a mid-session switch, so a cleared conversation keeps the picked id
  const model =
    !previous?.automatic &&
    !info?.modelBeforeFallback &&
    !previous?.modelBeforeFallback &&
    previous?.requestedModel === longContext(reported)
      ? previous.requestedModel
      : reported;

  record.sessions = {
    [record.agent]: {
      id: '',
      model,
      requestedModel: previous?.requestedModel ?? (model || undefined),
      nextTurnChoice: previous?.nextTurnChoice,
      effort: previous?.automatic
        ? previous.effort
        : (previous?.effort ?? sessionEffort(info, model)),
      contextWindow: previous?.contextWindow ?? info?.contextWindow,
      hasHistory: false,
    },
  };

  delete record.handoff;
  delete record.interruptedPlans;
  delete record.lastTurn;
}

interface TextAppend {
  stream: object;
  sequence: number;
  text: string;
  previous?: TextAppend;
}

// retain deltas across batched renders without retaining earlier cumulative text snapshots.
const appends = new WeakMap<DisplayItem, TextAppend>();

export function appendedDisplayText(
  previous: DisplayItem,
  current: DisplayItem,
): string | undefined {
  const before = appends.get(previous);
  let after = appends.get(current);

  if (
    !before ||
    !after ||
    before.stream !== after.stream ||
    before.sequence > after.sequence
  )
    return undefined;

  const chunks: string[] = [];

  while (after.sequence > before.sequence) {
    chunks.push(after.text);
    after = after.previous!;
  }

  return after === before ? chunks.reverse().join('') : undefined;
}

const stagedSessions = new WeakMap<
  NonNullable<Conversation['handoff']>,
  NativeSession
>();

export function stagedSession(
  conversation: Conversation,
): NativeSession | undefined {
  return conversation.handoff && stagedSessions.get(conversation.handoff);
}

export function recordSession(
  conversation: Conversation,
  agent: string,
  info: SessionInfo,
): void {
  const pending = conversation.handoff;

  const staging =
    pending &&
    !pending.activated &&
    pending.to === agent &&
    conversation.agent !== agent;

  const previous =
    (staging && stagedSessions.get(pending)) || conversation.sessions[agent];

  const next = {
    ...previous,
    id: info.id,
    model: info.model,
    modelBeforeFallback: info.modelBeforeFallback,
    hasHistory:
      info.hasHistory ||
      !!(
        pending?.balanced &&
        pending.activated &&
        pending.to === agent &&
        previous?.id === info.id &&
        previous.hasHistory
      ),
    grownFor: info.grownFor,
    ...(info.contextWindow && { contextWindow: info.contextWindow }),
  };

  if (previous?.id !== info.id) clearDelivery(next);

  if (staging) stagedSessions.set(pending, next);
  else conversation.sessions[agent] = next;
}

type NativeSession = z.infer<typeof session>;

/** adds the events a completed turn's context delivered to the native session. */
export function recordDelivery(
  reference: NativeSession,
  delivered: { merges: readonly string[]; answers: readonly string[] },
): void {
  if (delivered.merges.length)
    reference.deliveredMerges = [
      ...new Set([...(reference.deliveredMerges ?? []), ...delivered.merges]),
    ];

  if (delivered.answers.length)
    reference.deliveredAnswers = [
      ...new Set([...(reference.deliveredAnswers ?? []), ...delivered.answers]),
    ];
}

export function recordCompaction(
  conversation: ConversationRecord,
  agent: string,
): void {
  const reference = conversation.sessions[agent];

  if (reference) clearDelivery(reference);

  if (conversation.handoff?.to === agent)
    delete conversation.handoff.contextSession;
}

export function clearDelivery(reference: NativeSession): void {
  delete reference.deliveredRevision;
  delete reference.deliveredInstructionsRevision;
  delete reference.deliveredMerges;
  delete reference.deliveredAnswers;
}

function merge(
  previous: DisplayItem | undefined,
  { replace, ...update }: DisplayUpdate,
): DisplayItem {
  const item = previous
    ? {
        ...previous,
        ...update,
        title: update.title || previous.title,
        cwd: replace ? update.cwd : previous.cwd,
        text: replace ? update.text : previous.text + update.text,
      }
    : update;

  // a replace restates the row's text and failure, so a failure it doesn't repeat is cleared
  if (replace && !update.failed) delete item.failed;

  if (item.kind === 'tool' || item.kind === 'assistant') {
    const before = previous && !replace ? appends.get(previous) : undefined;

    appends.set(
      item,
      before && !update.text
        ? before
        : {
            stream: before?.stream ?? {},
            sequence: before ? before.sequence + 1 : 0,
            text: before ? update.text : '',
            previous: before,
          },
    );
  }

  return item;
}

/** the row an agent's text or tool event updates. */
export function agentDisplay(
  event: Extract<AgentEvent, { type: 'text' | 'tool' }>,
  id: string,
  agent: string,
  cwd: string,
): DisplayUpdate {
  return event.type === 'text'
    ? {
        id,
        kind: 'assistant',
        title: agent,
        text: event.text,
        replace: event.replace,
        cwd,
      }
    : {
        id,
        kind: 'tool',
        title: event.title,
        ...(event.path ? { path: event.path } : {}),
        ...(event.expandedTitle ? { expandedTitle: event.expandedTitle } : {}),
        ...(event.singleLine ? { singleLine: event.singleLine } : {}),
        text: event.text,
        replace: !event.append,
        done: event.done,
        cwd: event.cwd ?? cwd,
        ...(event.images ? { images: event.images } : {}),
        ...(event.diff ? { diff: event.diff } : {}),
        // an append leaves it out, and keeps the one its row has
        ...(event.shell ? { shell: true } : {}),
        ...(event.failed ? { failed: true } : {}),
      };
}

export function applyDisplayUpdate(
  items: readonly DisplayItem[],
  update: DisplayUpdate,
): DisplayItem[] {
  const index = items.findLastIndex((item) => item.id === update.id);

  if (update.retracted) return items.filter((_, at) => at !== index);

  if (index < 0) return [...items, merge(undefined, update)];

  const next = [...items];
  next[index] = merge(items[index], update);

  return next;
}

export function foldDisplayUpdates(
  updates: readonly DisplayUpdate[],
): DisplayItem[] {
  const items: (DisplayItem | undefined)[] = [];
  const indexes = new Map<string, number>();

  for (const update of updates) {
    const index = indexes.get(update.id);

    if (update.retracted) {
      if (index !== undefined) items[index] = undefined;

      indexes.delete(update.id);
    } else if (index === undefined) {
      indexes.set(update.id, items.length);
      items.push(merge(undefined, update));
    } else items[index] = merge(items[index], update);
  }

  return items.filter((item) => item !== undefined);
}

export const untitled = 'New conversation';

/** a window choice survives even when the native runtime supplied the model. */
export function createConversation(
  cwd: string,
  agent: string,
  source?: Conversation,
): Conversation {
  const stored = source?.agent === agent ? source.sessions[agent] : undefined;

  return {
    id: randomUUID(),
    title: untitled,
    cwd,
    agent,
    sessions:
      stored && (stored.requestedModel || stored.contextWindow)
        ? {
            [agent]: {
              id: '',
              model: stored.automatic
                ? stored.automatic.priorModel
                : stored.model,
              requestedModel: stored.requestedModel,
              hasHistory: false,
              ...(stored.effort ? { effort: stored.effort } : {}),
              ...(stored.contextWindow && {
                contextWindow: stored.contextWindow,
              }),
            },
          }
        : {},
    createdAt: new Date().toISOString(),
  };
}
