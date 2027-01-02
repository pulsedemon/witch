import { z } from 'zod';
import { isAbsolute } from 'node:path';
import type { ControlBinding } from '../persistence/control.js';
import type {
  FamiliarAction,
  FamiliarOutcome,
  FamiliarProgress,
  PlanReviewInputs,
  ReviewScope,
} from './familiar-report.js';
import type { FamiliarCleanup } from './familiar-process.js';
import type { FamiliarRun } from './familiar-requests.js';
import type { CommandPrefixes, ToolTitle } from './tool-title.js';
import type { ProcessIdentity } from '../core/state.js';

export const contextWindowChoiceSchema = z.enum(['default', 'maximum']);

export type ContextWindowChoice = z.infer<typeof contextWindowChoiceSchema>;

export interface Model {
  id: string;
  label: string;
  efforts: string[];
  /** the concrete model the row runs. */
  resolved?: string;
  contextWindows?: { default: number; maximum: number };
}

/** a discovered skill or command; the composer offers it after `/` unless it is `builtin` and not `bundled`. */
export interface Skill {
  name: string;
  description: string;
  argumentHint?: string;
  /** Claude Code's own command. */
  builtin?: true;
  /** a built-in Claude Code lists as a skill. */
  bundled?: true;
  /** other names Claude Code runs a built-in under, such as `cost` for `usage`. */
  aliases?: string[];
  /** keeps a native command and its aliases as text to preserve Witch's state ownership. */
  sendAsText?: true;
}

/** a `/name args` prompt the coordinator matched to a listed skill or native command. */
export interface SkillCall {
  name: string;
  args: string;
  builtin?: true;
}

/** one spell cast; the id is native and names it across replays and reconnects. */
export interface Cast {
  id: string;
  name: string;
}

/** what the runtime reports for a session Witch asked to run under automatic review. */
export interface PermissionState {
  /** whether the runtime's latest report has its automatic reviewer in force. */
  inForce: boolean;
  /** what runs without asking, a line for each kind of work. */
  access: string[];
  /** who answers a request that would ask. */
  reviewer?: string;
  /** Codex only: the directories it reports as writable without review. */
  roots?: string[];
  /** why automatic review is not in force, and what Witch could not verify. */
  restrictions: string[];
}

export interface SessionInfo {
  id: string;
  agent: string;
  model: string;
  /** the resolved model before the session's active refusal fallback. */
  modelBeforeFallback?: string;
  permissionMode: string;
  permissionProfile?: string;
  /** set only on a session opened with `autoReview`. */
  permissions?: PermissionState;
  hasHistory: boolean;
  /** the requested effort in force; undefined when none was requested. */
  effort?: string;
  contextWindow?: ContextWindowChoice;
  /** configured model whose current Codex thread grew after a compaction loop. */
  grownFor?: string;
  /** the reported effort, including a native default. null means the agent explicitly reported no effort. */
  nativeEffort?: string | null;
  /** the model `nativeEffort` was reported for, set by an adapter whose shown model can move without a new effort report, as a Codex reroute does. */
  effortModel?: string;
}

/** a native default can be reused only for the model it belongs to. */
export function sessionEffort(
  info: SessionInfo | undefined,
  model: string,
): string | undefined {
  return (
    info?.effort ??
    (info?.effortModel === undefined || info.effortModel === model
      ? (info?.nativeEffort ?? undefined)
      : undefined)
  );
}

/** a session's usage as its agent reports it; each part is absent until reported. */
export interface Usage {
  /** percent of the context window in use. */
  context?: number;
  /** the native agent's context capacity in tokens. */
  contextWindow?: number;
  /** the same model's 1M-context id while `contextWindow` is below 1M. */
  longContext?: string;
  account?: AccountReading;
  /** lines the session's edits added and removed. */
  lines?: { added: number; removed: number };
}

export interface Limit extends AccountObservation {
  slot?: 'primary' | 'secondary';
  /** the window's length, such as `5H` or `7D`. */
  window: string;
  /** null when the provider names a window without reporting its utilization. */
  percent: number | null;
  /** in epoch seconds. */
  resetsAt?: number;
}

/**
 * pairs each `incoming` window with at most one `previous` window, by native slot before label, so replacing a
 * slot never consumes a slot-less sibling that shares the new label.
 */
export function pairWindows(
  previous: readonly Limit[],
  incoming: readonly Limit[],
): { matches: (Limit | undefined)[]; unmatched: Limit[] } {
  const matches = incoming.map((next) =>
    next.slot ? previous.find((entry) => entry.slot === next.slot) : undefined,
  );

  incoming.forEach((next, index) => {
    matches[index] ??= previous.find(
      (entry) =>
        !(entry.slot && next.slot) &&
        entry.window === next.window &&
        !matches.includes(entry),
    );
  });

  return {
    matches,
    unmatched: previous.filter((entry) => !matches.includes(entry)),
  };
}

/** a slot-less window is superseded once both native slots have been observed since it. */
export function currentSlots(limits: readonly Limit[]): readonly Limit[] {
  const since = Math.min(
    ...(['primary', 'secondary'] as const).map(
      (slot) =>
        limits.find((entry) => entry.slot === slot)?.observedAt ?? -Infinity,
    ),
  );

  const current = (entry: Limit) => entry.slot || entry.observedAt > since;

  return limits.every(current) ? limits : limits.filter(current);
}

/** a weekly window that blocks only the models its native label names. */
export interface ModelLimit extends Limit {
  /** the runtime's label for those models, such as `Fable`. */
  model: string;
}

/** the native limit behind a confirmed exhaustion; a field the runtime didn't report is absent. */
export const exhaustedLimitSchema = z
  .object({
    /** the window's length, such as `5H` or `7D`. */
    window: z.string(),
    /** the runtime's label for the only models it blocks. */
    model: z.string(),
    /** in epoch seconds. */
    resetsAt: z.number(),
    /** why account credits could not cover the request, in the runtime's words. */
    credits: z.string(),
  })
  .partial();

export type ExhaustedLimit = z.infer<typeof exhaustedLimitSchema>;

export interface AccountObservation {
  /** source observation time, conservatively bounded when native caching hides its exact age. */
  observedAt: number;
  /** when the request behind this observation began, if it can predate a refusal. */
  requestStartedAt?: number;
}

export type Funding = (
  | {
      kind: 'credits';
      unlimited: boolean;
      available: boolean;
    }
  | {
      kind: 'extra-usage';
      enabled: boolean;
      used: number | null;
      limit: number | null;
      currency: string | null;
      /** native currency exponent; absence retains the reported minor units. */
      decimalPlaces?: number | null;
    }
  | { kind: 'unavailable' }
) &
  AccountObservation;

export interface AccountReading {
  limits: readonly Limit[];
  /** an explicit native clear of the account-wide quota windows; sparse reports omit it. */
  limitsClearedAt?: number;
  /** kept apart from `limits`, which block every model. */
  modelLimits?: readonly ModelLimit[];
  /** when the runtime reported which model windows belong to the list, including an empty list. */
  modelLimitsObservedAt?: number;
  funding?: Funding;
  creditBalance?: AccountObservation & {
    /** placement and refusal recovery need the balance before display rounding. */
    amount: string;
    displayDecimals?: number;
  };
  /** permission to spend account credits, independent of model access. */
  creditAccess?: AccountObservation & {
    state: 'available' | 'unavailable' | 'unknown';
  };
  /** the runtime's permission for included usage. `null` when native permission is unavailable. */
  ordinaryUsage?: AccountObservation & { allowed: boolean | null };
  /** native account and quota identity, when reported. */
  identity?: string;
  /** the native observation that identified the account, independent of its quota windows. */
  identityObservation?: AccountObservation;
  /** usage refusals from AccountUsage, newest first. adapters carry them over with the previous reading. */
  exhausted?: readonly Exhaustion[];
}

export interface Exhaustion {
  readonly at: number;
  readonly limit?: Readonly<ExhaustedLimit>;
  /** `false` when the runtime's window resets and headroom can't clear the refusal, as Codex's can't. */
  readonly windowRecovery?: false;
  /** the lowest credit balance requested after `at`, or the first read after a clock rollback; `null` until one is. */
  readonly balance: string | null;
  /** when `balance` was last read; recovery needs a balance requested after it. */
  readonly balanceAt?: number;
}

export const taskStatuses = [
  'running',
  'completed',
  'failed',
  'stopped',
] as const;

export type TaskStatus = (typeof taskStatuses)[number];

/** a subagent the native agent started; a later event with the same id replaces it. */
export interface Subagent {
  id: string;
  /** the subagent that started this one; absent when the main agent did. */
  parent?: string;
  name: string;
  /** its native type or role, empty when the agent reports none. */
  kind: string;
  runtime?: string;
  model?: string;
  /** the latest reasoning effort its runtime reported that is eligible for display; absent when it reports none or the shown model isn't the one it was reported for. a Claude task subagent's comes from its hooks in the current run. */
  effort?: string;
  status: TaskStatus;
  /** the run this state belongs to; a running start under another run is a restart. */
  run?: string;
  planReview?: true;
  reviewInputs?: PlanReviewInputs & { scope: ReviewScope };
  reviewDigests?: FamiliarProgress['reviewDigests'];
  /** its latest tool call, titled as the transcript titles one. */
  activity?: string;
  /** the tool calls it has made. */
  tools?: number;
  /** its latest message, which is its report once it ends. */
  report?: string;
  /** the transient notices its native session posted, oldest first. */
  notices?: string[];
  /** the spells it has cast, oldest first. */
  spells?: Cast[];
  /** set on a familiar's end when its runtime confirmed a usage refusal. */
  exhausted?: ExhaustedLimit;
}

/** a command an ended turn left that its runtime has yet to list. this object names the run, before and after listing. */
export interface UnlistedCommand {
  description: string;
}

/** a running event starts a background command or updates its familiars or exit wait. any other status ends it. */
export interface BackgroundCommand {
  runtimeSwitch?: true;
  id: string;
  unlisted?: UnlistedCommand;
  error?: string;
  /** Claude still owes this command's exit report, after dropping it from its list or reporting a failure without detail. */
  awaitingExit?: boolean;
  /** a failure Claude already reported while the exit report is pending; a session close ends the command with it. */
  failure?: string;
  /** the familiars the command launched. */
  familiars?: string[];
  /** the command does nothing but launch its familiars, so a familiar Witch owns can outlive it. */
  carrier?: true;
  /** what the agent said it's for, or the command when it said nothing. */
  description: string;
  status: TaskStatus;
  /** when the adapter first saw the native command, in epoch milliseconds, even when it began in the foreground or Codex lists it only after its turn. */
  startedAt: number;
}

/** a run of lines from a unified diff, each starting with ' ', '+' or '-', numbered on each side from its start. */
const hunkSchema = z.object({
  oldStart: z.number(),
  newStart: z.number(),
  lines: z.array(z.string()),
});

export type Hunk = z.infer<typeof hunkSchema>;

/** a file a tool changed. */
export const fileDiffShape = z.object({
  path: z.string(),
  kind: z.enum(['add', 'delete', 'update']),
  /** where an update moved the file. */
  movePath: z.string().optional(),
  hunks: z.array(hunkSchema),
  /** set when the lines were left out, with Git's counts, or `'binary'`. */
  unshown: z
    .union([
      z.object({ added: z.number(), removed: z.number() }),
      z.literal('binary'),
    ])
    .optional(),
});

const fileDiffSchema = fileDiffShape.extend({
  path: z.string().refine(isAbsolute, 'File paths must be absolute.'),
});

export type FileDiff = z.infer<typeof fileDiffSchema>;

const questionSchema = z.object({
  id: z.string(),
  title: z.string(),
  options: z.array(z.string()),
  multiple: z.boolean().optional(),
  secret: z.boolean().optional(),
});

export type Question = z.infer<typeof questionSchema>;

export const userRequestSchema = z.object({
  id: z.string(),
  kind: z.enum(['approval', 'question', 'elicitation']),
  title: z.string(),
  detail: z.string(),
  diff: z.array(fileDiffSchema).optional(),
  questions: z.array(questionSchema).optional(),
  /** the native question already returned; its answer continues through normal prompt delivery. */
  replyAsPrompt: z.boolean().optional(),
  /** the adapter resolves this request explicitly; settling a Witch turn keeps it. */
  survivesTurn: z.boolean().optional(),
  /** the request opens on its offered refusal and takes no one-key approval. */
  declineFirst: z.boolean().optional(),
  /** an approval's warning, shown on the rows the view has above the choices; Allow once needs all of it on screen. */
  warning: z.string().optional(),
  /** the decisions an approval offers when its runtime narrows them; the view shows only these, and any other is dropped before it stops a turn. */
  decisions: z.array(z.enum(['accept', 'decline', 'cancel'])).optional(),
  /** the title is the command an approval would run, so Allow once needs a row of it on screen. */
  commandTitle: z.boolean().optional(),
  /** stable across ownership updates, distinct when Codex reuses an RPC id. */
  instance: z.string().optional(),
  /** asked for a turn its session has not dispatched, or left open past that turn, so Ctrl+C answers the request itself and its cancel stops nothing in Witch. */
  replayed: z.boolean().optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  url: z.string().optional(),
});

export type UserRequest = z.infer<typeof userRequestSchema>;

export const userResponseSchema = z.object({
  decision: z.enum(['accept', 'decline', 'cancel']),
  answers: z.record(z.string(), z.array(z.string())).optional(),
  content: z.record(z.string(), z.unknown()).optional(),
});

export type UserResponse = z.infer<typeof userResponseSchema>;

export type AgentEvent =
  | {
      type: 'text';
      id: string;
      text: string;
      replace?: boolean;
    }
  /** the runtime withdrew the output of these earlier text and tool events; an id it never sent is ignored. */
  | { type: 'retracted'; ids: string[] }
  | (ToolTitle & {
      type: 'tool';
      id: string;
      text: string;
      done: boolean;
      cwd?: string;
      append?: boolean;
      /** image paths or `data:` URLs the tool returned, kept out of `text`. */
      images?: string[];
      /** the files the tool changed, drawn below its text. */
      diff?: FileDiff[];
      /** the user's `!` command, which shows expanded. */
      shell?: boolean;
      /** the call failed or was declined; set with `done`. */
      failed?: true;
    })
  | { type: 'request'; request: UserRequest }
  | { type: 'request-resolved'; id: string }
  /** requests retired together, with the surviving ones whose owner changed. */
  | { type: 'requests-changed'; resolved: string[]; updated: UserRequest[] }
  | { type: 'closed' }
  | { type: 'compacting'; compacting: boolean }
  | { type: 'compacted' }
  | { type: 'info'; info: SessionInfo }
  | { type: 'usage'; usage: Usage }
  /** the native skill list changed; it replaces the one `skills()` gave. */
  | { type: 'skills'; skills: Skill[] }
  | { type: 'spell'; cast: Cast }
  | { type: 'subagent'; subagent: Subagent }
  | { type: 'command'; command: BackgroundCommand }
  /** replaces the commands the session has yet to list. */
  | { type: 'unlisted-commands'; commands: readonly UnlistedCommand[] }
  | { type: 'workflow-started' }
  /**
   * the native agent reports whether it runs, which Claude Code also does on its own between turns. `run` ends a run
   * that started with no turn open: `completed` when it gave a result and every result succeeded. `background` marks
   * a run that ended while any native background command, workflow or task subagent in the session still ran; its
   * report usually starts another run, but a stopped one can end without one.
   */
  | {
      type: 'running';
      running: boolean;
      /** a Witch input received its start acknowledgement before the native run. */
      turnOwned?: true;
      /** checks whether this start's first native init established ownership. */
      pendingTurnOwnership?: () => boolean;
      run?: 'completed' | 'unfinished';
      background?: true;
    }
  /** the agent itself, not a familiar, reported reasoning just now; its content never travels. */
  | { type: 'reasoned' }
  /** confirmed exhaustion in a native continuation outside the dispatched turn. */
  | { type: 'exhausted'; limit?: ExhaustedLimit }
  /** a transient notice is a diagnostic of this connection, shown but not saved. */
  | {
      type: 'notice';
      text: string;
      transient?: boolean;
      protocolError?: true;
    };

export type ReportDelivery = 'consumed' | 'unread' | 'unconfirmed';

export interface TurnResult {
  status: 'completed' | 'interrupted' | 'failed';
  text: string;
  /** Codex's last non-empty message, or only the completed answer when `requireFinalAnswer` is set. */
  final?: string;
  /** Codex only: a completed answer and its observed model from the dispatched review turn. */
  reviewAnswer?: { text: string; model?: string };
  /** Codex only: the findings tool calls of the dispatched review turn that Witch's tool answered with a receipt, each with the model it started on. */
  reviewReports?: { receipt: string; model: string }[];
  error?: string;
  nativeErrorCode?: string;
  /** steered prompts the agent will never read, reported on interruption or a failed turn. */
  unread?: string[];
  /** already executed command records to include as context with the next prompt, never to enqueue. */
  unreadContext?: string[];
  /** the input passed to send() is proven unwritten; absent when delivery is uncertain. */
  inputUnsent?: boolean;
  /** the input passed to send() was written, but the agent reports it never read it. */
  inputUnread?: true;
  /** the runtime confirmed it never read the message carrying context. */
  contextUnread?: true;
  /** required when send() carries familiar reports, including on interruption or failure. */
  familiarReportDelivery?: ReportDelivery;
  /** the adapter confirmed native usage exhaustion. */
  exhausted?: true;
  /** the runtime could not establish sole ownership of this input's notes. */
  mixedMemory?: true;
  /** set with `exhausted` when the adapter knows which limit ran out. */
  limit?: ExhaustedLimit;
}

/** Claude reported the background refusal separately before returning unread input. */
export function unreadAfterBackgroundExhaustion(
  result: Pick<TurnResult, 'exhausted' | 'inputUnread' | 'limit'>,
): boolean {
  return !!result.exhausted && !!result.inputUnread && !result.limit;
}

export interface AgentStopOptions {
  /** absolute performance.now() deadline, shared by interruption and closure. */
  deadline?: number;
  /** retains the runtime's restart teardown policy. */
  restart?: boolean;
}

export interface AnswerInput {
  outputSchema: Record<string, unknown>;
  requestFile: string;
}

/** one model's spend in `scripts/token-usage.ts` columns: uncached input, cache writes and cache reads are disjoint, and output includes thinking. */
export interface AnswerTokens {
  model: string;
  requests: number;
  uncached: number;
  write: number;
  read: number;
  output: number;
  thinking: number;
}

export type TurnPurpose =
  | 'user'
  | 'peer-answer'
  | 'pr-review'
  | 'pr-repair'
  | 'pr-merge'
  | 'review-continuation'
  | 'review-correction';

export const contextSeparator = '\n\n';

export interface HandoffRange {
  start: number;
  end: number;
}

export interface SendOptions {
  /** ends the old native turn's resends before building context for its replacement. */
  recoverCompaction?: () => {
    current(): boolean;

    /** a terminal failure would drop the review this turn requested. */
    waitingForReview?(): boolean;

    /** true completes the stalled turn as a yield to its pending phase, which only a completed source turn hands off to. */
    phasePending?(): boolean;

    /** a written feedback result leaves only reconciliation, even before a reload. */
    hasResult?(): Promise<boolean>;

    build(): Promise<{ text: string; written(): void } | undefined>;
  };
  skill?: SkillCall;
  context?: string;
  /**
   * read after refreshContext. context.slice(start, end) must contain exactly the handoff.
   * contextSeparator must separate it from any immediately preceding or following text.
   */
  handoffRange?: () => HandoffRange | undefined;
  /** recheck after setup when the adapter writes context to history separately from the prompt. */
  canInjectContext?: () => Promise<boolean>;
  /** undefined admits the first write synchronously. after compaction, await the rebuilt context or cancel on false. */
  refreshContext?: () => Promise<string | false> | undefined;
  /** recheck reports if compaction adds a context write after setup. false cancels dispatch. */
  familiarReports?:
    readonly string[] | (() => Promise<readonly string[] | false>);
  /** a working-tree check must still see changes made during the placement save. */
  reportsAfterPlacement?: boolean;
  /** wait for durable placement. Codex names the first write when it needs to inject context. */
  canStart?: (first?: 'context') => boolean | Promise<boolean>;
  /** checks the initial prompt after placement and any separate context write. */
  beforeInput?: () => Promise<boolean>;
  /** synchronous at the native write attempt, after all asynchronous setup and final admission checks. */
  onWrite?: (kind: 'context' | 'input' | 'compact') => void;
  /** runs after native setup, immediately before writing the turn's input. false leaves it unsent. */
  canDispatch?: () => boolean;
  purpose?: TurnPurpose;
  /** Codex must return an empty `final` if it received no completed final answer. */
  requireFinalAnswer?: true;
  answer?: AnswerInput;
  images?: readonly string[];
  /** the prompt is text the person typed; the runtime keeps Witch-composed content apart from it. */
  typed?: true;
}

export type RunInputOutcome = Readonly<
  | { outcome: 'answered'; status: 'completed' }
  | { outcome: 'answered'; status: 'failed'; exhausted?: true }
  | { outcome: 'unconfirmed' }
  | { outcome: 'taken-back' }
>;

export interface AgentSession {
  /** changes when a logical send continues on another native turn. */
  readonly steerGeneration?: number;
  familiar?: {
    warningScope?(): Pick<
      SessionOptions,
      'memoryDirectories' | 'warningStateRoot'
    >;

    report(
      action: FamiliarAction,
      deadline: number,
      scope?: ReviewScope,
    ): Promise<FamiliarOutcome>;
  };
  readonly info: SessionInfo;
  readonly usage: Usage;
  /** a peer answer session's own requests, as the native reported them so far; inherited history is never included. */
  answerUsage?: { tokens(): AnswerTokens[] };

  /** reads the account again, joining a read already in flight; the result arrives as a `usage` event. */
  readAccountUsage?(): Promise<void>;

  /** the read a bounded `readAccountUsage()` stopped waiting for, if it is still in flight; otherwise nothing. it starts no read and sets no bound. */
  joinAccountUsage?(): Promise<void> | undefined;
  /** the connection's own account read, independent of cached observations. */
  readonly initialUsage?: Promise<void>;

  readonly closed: boolean;
  /** resolves on actual native process and shell exit, even when close times out first. */
  readonly checkoutStopped: Promise<unknown>;
  /** the turn in flight has replied and stays open only while familiars or workflows run, as Claude Code's does. it then takes a command. */
  readonly replied: boolean;
  /** includes a user command steered into an open turn. */
  readonly shellRunning?: boolean;
  /** the turn in flight takes a model change before it ends. */
  readonly takesModel: boolean;
  /** native work that a disconnect would discard, including commands not yet shown as brews. */
  readonly backgroundActive: boolean;
  /** native work an explicit runtime switch must leave on its source. */
  readonly switchBlocked?: boolean;
  readonly commands?: {
    /** a command can still write notes after its exit report times out. */
    readonly unconfirmedExit?: boolean;
    switching?: (id: string, startedAt: number) => boolean;
    terminated?(id: string, startedAt: number): boolean;
  };

  /** native command with access to memory, including a shell whose familiar has already reported. */
  readonly commandActive?: boolean;
  /** an adapter may ignore `refresh`. */
  models(refresh?: boolean): Promise<Model[]>;

  skills(): Promise<Skill[]>;

  /** current native context percentage, or undefined when no usable sample is available. */
  contextUsage(): Promise<number | undefined>;

  /** supplies context through a native hook that runs before post-compaction inference; the newest binding not yet removed answers. */
  restoreCompactionContext?(
    read: () => Promise<string | undefined>,
  ): () => void;

  /** replaces native history in place; resolves after native completion, independently of replacement events. */
  compact(
    canStart?: SendOptions['canStart'],
    onWrite?: SendOptions['onWrite'],
  ): Promise<TurnResult>;

  /** queues native compaction within an ordinary turn without interrupting it; undefined refuses delivery. */
  compactDuringTurn?(): Promise<TurnResult> | undefined;

  /**
   * generated context never replaces the user's request in native authorization evidence; an automatic prompt is
   * Witch's instruction for a turn with no new user request. `images` are absolute paths of prepared PNG or JPEG files.
   */
  send(prompt: string, options?: SendOptions): Promise<TurnResult>;

  /**
   * runs a command the user typed after `!`, unsandboxed in the session's directory, and gives it and its output to
   * the agent without a reply. its output streams as tool events, the first marked `shell`.
   * after setup, a false `canDispatch` leaves the command unsent. `onWrite` commits the execution attempt.
   */
  shell(
    command: string,
    onWrite?: () => void,
    canDispatch?: SendOptions['canDispatch'],
  ): Promise<TurnResult>;

  /**
   * adds the prompt to the turn in flight, which the agent reads at its next
   * tool step or before the turn ends; false when no turn can take it, when
   * its images can't be read, and while a shell command runs. otherwise it
   * never refuses while `replied`, and `command` is passed only then: the
   * command runs first, as `shell` runs one, and holds the turn open, and
   * once it completes the prompt goes as its reply. with `skill`, the prompt
   * is that command, run natively: Claude runs it once the current native
   * turn ends, within this turn, and Codex, which expands a skill only at a
   * turn's start, refuses it.
   * `contextOnly` never returns as unread user input; its owner supplies fresh
   * context after interruption.
   */
  steer(
    prompt: string,
    options?: {
      /** a shell command is spent when admitted, before its output is sent. */
      onWrite?: () => void;
      command?: string;
      skill?: SkillCall;
      contextOnly?: true;
      images?: readonly string[];
      /** the prompt is text the person typed; the runtime keeps Witch-composed content apart from it. */
      typed?: true;
    },
  ): Promise<boolean>;

  /**
   * steers a report as literal text. `consumed` means the runtime acknowledged it.
   * `unconfirmed` leaves delivery uncertain. only `unread` allows delivery on a later turn.
   */
  steerReport?(text: string): Promise<ReportDelivery>;

  /**
   * pushes input into a run the native agent started on its own, with no turn open; undefined refuses. the promise
   * resolves once: `answered` when a result names the input; `unconfirmed` when the agent started it and no result
   * named it by that cycle's idle, or the session's stream ended after the SDK took it from Witch's queue; and
   * `taken-back` when the agent cancelled, discarded or refused it before starting it and no result named it by the
   * idle, or Witch withdrew it before the SDK took it; a failing turn that took input in can also report it cancelled
   * without a start, so a failed result leaving it off makes it look the same. a stream ending before that idle leaves
   * such an input `unconfirmed`. an input the agent has only queued stays unresolved across an idle. while any input
   * without `contextOnly` is unresolved and no turn is open, a usage rejection in the run that a failed result or the
   * agent's exit then confirms counts as exhaustion whatever the previous turn was, and the confirmation withdraws
   * inputs the agent hasn't taken; the failed result that confirms the rejection answers each input it names with
   * `exhausted`.
   */
  steerRun?(
    prompt: string,
    options?: { contextOnly?: true },
  ): Promise<RunInputOutcome> | undefined;

  /**
   * calls `listener` whenever the native workflows and task subagents holding the session, those whose start the agent
   * reported, have all ended. a listener registered while one still held it hears that settlement; one registered by
   * the last one's ending event waits for the next. listeners run synchronously in the session's reader, so, as with `onEvent`, a throw
   * ends the session; the `undefined` return type keeps out async listeners, whose rejection nothing would handle.
   */
  onBackgroundSettled?(listener: () => undefined): () => void;

  /** whether the selection can apply without interrupting native execution or discarding background work. */
  canSelectModel(model: string, contextWindow?: ContextWindowChoice): boolean;

  /**
   * an omitted effort or window choice keeps the one in force; `null` resets effort where the native agent can.
   * a running turn or background work can delay a change; check `canSelectModel` before applying it.
   */
  selectModel(
    model: string,
    effort?: string | null,
    /** `null` restores the native window with no override. */
    contextWindow?: ContextWindowChoice | null,
    /** a superseded phase restores the thread's maximum separately from the manual choice. */
    restoreGrowth?: true,
  ): Promise<void>;

  /** refuses a new choice the runtime would accept now and fail at the next turn; restoring a model the session already ran skips it. */
  checkModel?(model: string): Promise<void>;

  respond(id: string, response: UserResponse): void;

  /**
   * stops the active turn or shell command and disables automatic continuation of native background work.
   * the session may close afterward; the coordinator then reconnects with resume.
   */
  interrupt(options?: AgentStopOptions): Promise<void>;

  /** transfers unsent command records to the conversation on disconnect; valid after close. */
  takeUnreadContext?(): string[];

  close(options?: AgentStopOptions): Promise<void>;
}

/** lets /jobs tell the processes an agent's commands leave under launchd from any other's. */
export interface CommandMark {
  /** entries for every command's environment. */
  environment: Record<string, string>;
  /** a script a shell runs ahead of each command, which reports the shell's pid and exports `environment`. */
  script?: string;
}

/** takes the familiars whose wrappers left their commands' process trees, which no native session can stop. */
export interface FamiliarOwner {
  /** where an owned run publishes, whatever session is live. */
  emit(event: AgentEvent): void;

  /** the wrapper's identity once Witch's own reads accept it as `prefix`'s familiar; throws the reason it is refused. */
  verify(
    action: Extract<FamiliarAction, { kind: 'familiar-register' }>,
    prefix: string,
  ): 'pending' | ProcessIdentity;

  /** `tool` is the native tool call of the command, when it did nothing but launch the run. */
  own(
    run: FamiliarRun,
    runner: ProcessIdentity,
    origin: Pick<ControlBinding, 'conversation' | 'activation'>,
    tool?: string,
  ): void;
}

export interface SessionOptions {
  answer?: AnswerInput & {
    permissionProfile?: string;
    /** Codex only: the owner's control directory, which the answer's profile denies so saved command grants stay sandboxed. */
    controlDirectory?: string;
  };
  familiarBinding?: ControlBinding;
  commandPrefixes?: CommandPrefixes;
  /** watches accepted Claude familiars' native children past this session's close. */
  familiarCleanup?: FamiliarCleanup;
  familiarOwner?: FamiliarOwner;
  cwd: string;
  executable: string;
  resume?: string;
  grownFor?: string;
  /** a saved fallback and its origin, reconciled with native initialization. */
  resumedModel?: Pick<SessionInfo, 'model' | 'modelBeforeFallback'>;
  model?: string;
  contextWindow?: ContextWindowChoice;
  /** the effort to start with; omitted keeps the native default. */
  effort?: string;
  memoryDirectories: string[];
  /** private process directory for native warning state. */
  warningStateRoot?: string;
  /** warning notes available to an implementation familiar without adding workspace roots. */
  familiarWarnings?: {
    directories: readonly string[];
    cwd: string;
    stateRoot: string;
  };
  /** Claude only: the files a running /review reads, which a run outside a turn may not change. a prompt's turn may write only memory. */
  reviewHold?: () => ReviewHold | undefined;
  /** Claude only. a notification run must have checkout access before its first tool call. */
  checkoutReady?: () => boolean | Promise<boolean>;
  /** Claude only: whether Witch is settling memory, when a run outside a turn may not use tools. */
  memorySettling?: () => boolean;
  /** owned conversations use Witch's policy; isolated probes and answers retain native defaults. */
  automaticCompaction?: true;
  /**
   * asks the runtime for its automatic reviewer, where the user's own runtime settings and the runtime allow it.
   * `SessionLink.connect` is the only production caller that sets it; peer answers, reviewers and lean sessions never run under it.
   */
  autoReview?: true;
  /** Codex only. managed command approvals must reach a person. */
  requiredHumanApproval?: boolean;
  /** Codex only: starts the thread with no MCP server but `findingsTool` and every spell disabled, and fails if it can't list the spells or Codex still exposes another server. */
  lean?: boolean;
  /** Codex only: Witch's findings tool, the one MCP server a lean thread keeps. */
  findingsTool?: { url: string; authorization: string };
  /** Codex only: require isolated review permissions and keep the control mailbox private. */
  reviewControlDirectory?: string;
  reviewDenied?: readonly string[];
  signal?: AbortSignal;
  onEvent(event: AgentEvent): void;

  onProcess(pid: number | undefined): Promise<void>;

  onAnswerProcess?(pid: number | undefined): Promise<void>;

  /** a peer answer's spend once its session closes, whatever its outcome; never awaited by the answer. */
  onAnswerUsage?(tokens: AnswerTokens[]): Promise<void>;

  /** the end report follows successful registration and closure of the separate usage process. */
  onUsageProcess?(pid: number | undefined): Promise<void>;

  /**
   * an adapter that runs a `!` command itself reports its shell when it starts and `undefined` once it ends. the end
   * comes once the start's report resolves, and none comes when it rejects.
   */
  onShell?(pid: number | undefined): Promise<void>;
  mark?: CommandMark;
}

export type ModelDiscoveryOptions = Pick<
  SessionOptions,
  'cwd' | 'executable' | 'signal'
>;

export interface AgentAdapter {
  id: string;
  label: string;
  /** discovers the native catalog without a conversation; joins child shutdown before settling. */
  models(options: ModelDiscoveryOptions): Promise<Model[]>;

  /** reads native account usage without a conversation; omitted observations keep their previous timestamp. */
  accountUsage(
    options: ModelDiscoveryOptions,
    previous: AccountReading,
  ): Promise<AccountReading>;

  /** each family's current concrete model, read past native model pins. */
  latest?(options: ModelDiscoveryOptions): Promise<Record<string, string>>;

  /** cancellation rejects with an `Error` named `AbortError`. */
  connect(options: SessionOptions): Promise<AgentSession>;
}

/** a running /review's files: `names` as the review lists them, `paths` as the files they resolve to. */
export interface ReviewHold {
  names: readonly string[];
  paths: readonly string[];
  /** the open turn answers a prompt the user sent while the reviewers run, so it may read and edit memory but nothing else. */
  prompt?: true;
}
