import { z } from 'zod';
import { brews, runningCommand } from '../background-activity.js';
import { previewDocumentSchema } from '../preview.js';
import { gitHubCommit } from '../review/github-reviews.js';
import { tier, work } from '../runtime/routing.js';
import type { Snapshot } from '../snapshot.js';
import {
  agentWorking,
  conversationSchema,
  phaseSchema,
  processIdentity,
  type Phase,
} from '../state.js';

export const claimInputSchema = z.object({
  reference: z.string(),
  aliases: z.array(z.string()).optional(),
  summary: z.string().trim().min(1),
});

const claimOwnerSchema = z.object({
  conversation: z.string(),
  project: z.string(),
});

const selectionScopeSchema = z.object({
  owner: claimOwnerSchema,
  activation: z.string().uuid(),
  turn: z.string().uuid(),
});

export const selectionTicketSchema = selectionScopeSchema.extend({
  id: z.string().uuid(),
});

export const selectionStateSchema = z.object({
  ticket: selectionTicketSchema,
  position: z.number().int().positive(),
});

const transferRequestSchema = z.object({
  to: claimOwnerSchema,
  activation: z.string().uuid(),
  process: processIdentity,
  expires: z.number(),
  refusal: z.string().optional(),
});

export const taskClaimSchema = z.object({
  id: z.string().uuid(),
  owner: claimOwnerSchema,
  references: z.array(z.string()).min(1),
  assigned: z.array(z.string()).optional(),
  summary: z.string(),
  createdAt: z.number(),
  process: processIdentity.optional(),
  suggestion: z
    .object({
      selection: z.string().uuid(),
    })
    .optional(),
  transfer: transferRequestSchema.optional(),
  // older owners must ignore automatic requests rather than treat them as a user's transfer.
  automaticTransfer: transferRequestSchema.optional(),
  movedFrom: claimOwnerSchema.optional(),
});

const choiceSchema = z.object({
  runtime: z.string().min(1),
  model: z.string().min(1),
});

export const reviewDeclinesBytes = 64 * 1024;
export const outgoingPatchBytes = 512 * 1024;
/** how long a chooser's ranking is offered to later choosers, from its save. */
export const rankingLifetime = 30 * 60_000;
export const runnersUpLimit = 30;

const outgoingPatch = z
  .string()
  .refine(
    (text) => Buffer.byteLength(text) <= outgoingPatchBytes,
    `The outgoing patch must fit within ${outgoingPatchBytes / 1024} KiB.`,
  )
  .refine(
    (text) => text.isWellFormed() && !text.includes('\0'),
    'The outgoing patch must use UTF-8 without NUL bytes.',
  )
  .refine((text) => text.trim() !== '', 'The outgoing patch is blank.')
  .optional();

const declined = z
  .string()
  .refine(
    (text) => Buffer.byteLength(text) <= reviewDeclinesBytes,
    `Declines must fit within ${reviewDeclinesBytes / 1024} KiB.`,
  )
  .refine((text) => text.trim() !== '', 'Declines are blank.');

export const repairDigest = z
  .string()
  .regex(
    /^[a-f0-9]{64}$/,
    '--repair-digest requires a lowercase SHA-256 digest.',
  );

export const repairHead = z
  .string()
  .regex(
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/,
    '--repair-head requires a full commit ID.',
  );

export const coordinationActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preview'), document: previewDocumentSchema }),
  z.object({ kind: z.literal('preview-status') }),
  z.object({ kind: z.literal('preview-close'), preview: z.string().uuid() }),
  z.object({
    kind: z.literal('review'),
    files: z.string(),
    outgoingPatch,
  }),
  // older hosts must refuse these requests instead of silently dropping the evidence
  z.object({
    kind: z.literal('review-declined'),
    files: z.string(),
    outgoingPatch,
    declined,
  }),
  z.strictObject({
    kind: z.literal('review-remerge'),
    files: z.string(),
    declined: declined.optional(),
    repairHead,
    repairDigest,
  }),
  z.object({
    kind: z.literal('review-expanded'),
    files: z.string(),
    declined: declined.optional(),
    expandedBase: gitHubCommit,
  }),
  z.object({ kind: z.literal('peers') }),
  z.object({
    kind: z.literal('claim'),
    input: claimInputSchema,
    openedPr: z.boolean().optional(),
    prWork: z.string().optional(),
    withClaim: z.string().optional(),
  }),
  z.object({ kind: z.literal('release'), claim: z.string().uuid() }),
  z.object({
    kind: z.literal('release-references'),
    claim: z.string().uuid(),
    references: z.array(z.string().trim().min(1)).min(1),
  }),
  z.object({
    kind: z.literal('take'),
    input: claimInputSchema.pick({ reference: true }),
  }),
  z.object({ kind: z.literal('select-next'), turn: z.string().uuid() }),
  z.object({
    kind: z.literal('selection-status'),
    selection: z.string().uuid(),
  }),
  z.object({
    kind: z.literal('recommend'),
    selection: z.string().uuid(),
    input: claimInputSchema,
    runnersUp: z
      .array(z.string())
      .max(runnersUpLimit, `Rank at most ${runnersUpLimit} runners-up.`)
      .optional(),
  }),
  z.object({
    kind: z.literal('cancel-selection'),
    selection: z.string().uuid(),
  }),
  z.object({
    kind: z.literal('ask'),
    claim: z.string().uuid(),
    message: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal('answer'),
    request: z.string().uuid(),
    message: z.string().trim().min(1),
  }),
  z.object({ kind: z.literal('peer-request'), request: z.string().uuid() }),
  z.object({
    kind: z.literal('pause'),
    to: z.array(z.string().min(1)).min(1).optional(),
  }),
  z.object({ kind: z.literal('resume'), pause: z.string().uuid() }),
  z.object({ kind: z.literal('pause-status'), pause: z.string().uuid() }),
  z.strictObject({
    kind: z.literal('launch-familiar'),
    turn: z.string().uuid(),
    message: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal('phase'),
    phase: z.enum(['plan', 'execute']),
    turn: z.string().uuid(),
  }),
  z.object({
    kind: z.literal('route'),
    work,
    of: choiceSchema.optional(),
    named: choiceSchema.optional(),
    tier: tier.optional(),
    sitOut: z.array(z.string().min(1)).min(1).optional(),
  }),
  z.object({
    kind: z.literal('ownership'),
    repository: z
      .string()
      .regex(/^[\w-]+\/(?!\.\.?$)[\w.-]+$/, 'Use --ownership <owner>/<repo>.'),
  }),
]);

export const conversationSummarySchema = conversationSchema.pick({
  id: true,
  title: true,
  cwd: true,
  agent: true,
});

export const sessionPresenceSchema = conversationSummarySchema.extend({
  version: z.literal(1),
  selectionQueue: z.literal(1).optional(),
  peerRequests: z.literal(1).optional(),
  pauses: z.literal(1).optional(),
  claimSelection: z.literal(1).optional(),
  project: z.string(),
  activation: z.string().uuid(),
  process: processIdentity,
  phase: z.preprocess(
    (phase) => (phase === 'recovery' ? 'error' : phase),
    phaseSchema,
  ),
  nativeRunning: z.boolean().optional(),
  requests: z.number().int().nonnegative(),
  familiars: z.number().int().nonnegative(),
  familiarRuntimes: z
    .record(z.string(), z.number().int().nonnegative())
    .optional(),
  brews: z.number().int().nonnegative(),
  branch: z.string().optional(),
  openedAt: z.number(),
  updatedAt: z.number(),
});

export const coordinationSnapshotSchema = z.object({
  peers: z.array(
    z.object({
      presence: sessionPresenceSchema,
      claim: taskClaimSchema.optional(),
      suggestion: taskClaimSchema.optional(),
      selection: selectionStateSchema.optional(),
    }),
  ),
  ownClaim: taskClaimSchema.optional(),
  ownSuggestion: taskClaimSchema.optional(),
  ownSelection: selectionStateSchema.optional(),
  reservations: z.array(
    z.object({
      claim: taskClaimSchema,
      status: z.enum(['unattended', 'owner-outside-project', 'unknown']),
    }),
  ),
  unregistered: z.array(conversationSummarySchema),
  error: z.string().optional(),
});

export type ClaimInput = z.infer<typeof claimInputSchema>;

export type ClaimOwner = z.infer<typeof claimOwnerSchema>;

export type TaskClaim = z.infer<typeof taskClaimSchema>;

export type Transfer = NonNullable<TaskClaim['transfer']>;

export type TransferTarget =
  | { field: 'transfer'; reference: string }
  | { field: 'automaticTransfer'; claim: TaskClaim; input: ClaimInput };

export type TransferField = TransferTarget['field'];

export type SelectionScope = z.infer<typeof selectionScopeSchema>;

export type SelectionTicket = z.infer<typeof selectionTicketSchema>;

export type SelectionState = z.infer<typeof selectionStateSchema>;

export type CoordinationAction = z.infer<typeof coordinationActionSchema>;

export type RouteAction = Extract<CoordinationAction, { kind: 'route' }>;

export const isReviewAction = (action: CoordinationAction) =>
  action.kind === 'review' ||
  action.kind === 'review-declined' ||
  action.kind === 'review-remerge' ||
  action.kind === 'review-expanded';

/** the evidence for a single review request. */
export interface ReviewCarried {
  declined?: string;
  outgoingPatch?: string;
  expandedBase?: string;
  repairHead?: string;
  repairDigest?: string;
}

/** records an agent's `--review` request, or throws the reason it can't run. */
export type RequestReview = (
  files: string,
  deadline?: number,
  carried?: ReviewCarried,
) => void | Promise<void>;

export type SessionPresence = z.infer<typeof sessionPresenceSchema>;

export type CoordinationSnapshot = z.infer<typeof coordinationSnapshotSchema>;

export const emptySnapshot: CoordinationSnapshot = {
  peers: [],
  reservations: [],
  unregistered: [],
};

export function selectionStates(tickets: SelectionTicket[]): SelectionState[] {
  const positions = new Map<string, number>();

  return tickets.map((ticket) => {
    const position = (positions.get(ticket.owner.project) ?? 0) + 1;
    positions.set(ticket.owner.project, position);

    return { ticket, position };
  });
}

export function taskActivity(
  snapshot?: Pick<
    Snapshot,
    'subagents' | 'backgroundCommands' | 'exitingFamiliars'
  >,
): Pick<SessionPresence, 'familiars' | 'brews'> {
  let familiars = 0;

  for (const { status } of snapshot?.subagents ?? [])
    if (status === 'running') familiars++;

  const commands = snapshot ? brews(snapshot).length : 0;

  return { familiars, brews: commands };
}

const unlistedRefusal =
  'Codex has not listed a command from an ended turn yet. Once it is listed or finishes, retry';

export function checkTaskTake(snapshot: Snapshot | undefined): void {
  if (snapshot?.phase !== 'idle' || snapshot.sourceReserved)
    throw new Error('Wait for idle before taking a task.');
}

export function checkTaskRelease(
  snapshot: Snapshot | undefined,
  human: boolean,
): void {
  if (
    human &&
    (snapshot?.phase !== 'idle' ||
      snapshot.nativeRunning ||
      snapshot.sourceReserved)
  )
    throw new Error('Wait for idle before releasing the task.');

  if (snapshot && liveBackground(snapshot))
    throw new Error(
      'Stop the running familiars and brews before releasing the task. Let other background commands finish or stop them. Wait for pending command exit reports, then retry.',
    );

  if (snapshot?.unlistedCommands.length)
    throw new Error(`${unlistedRefusal} before releasing the task.`);
}

export function checkTaskChoice(snapshot: Snapshot | undefined): void {
  if (snapshot && liveBackground(snapshot))
    throw new Error(
      'Stop the running familiars and brews before choosing or reserving a task. Let other background commands finish or stop them. Wait for pending command exit reports, then retry.',
    );

  if (snapshot?.unlistedCommands.length)
    throw new Error(`${unlistedRefusal} before choosing or reserving a task.`);
}

/** names unregistered sessions where a refusal asks the user to restart or close them. */
export function unregisteredList(
  entries: readonly z.infer<typeof conversationSummarySchema>[],
): string {
  return entries
    .map((entry) => `${entry.title} (${entry.id}, ${entry.cwd})`)
    .join('; ');
}

export function sessionList(presences: readonly SessionPresence[]): string {
  return presences
    .map((presence) => `${presence.title} (${presence.id})`)
    .join('; ');
}

export function presenceStatus(presence: SessionPresence): string {
  if (presence.requests) return 'waiting';

  return idleStatus(presence.phase, !!(presence.familiars || presence.brews));
}

/** a session's place in the task-selection queue, as the peer lists show it. */
export function selectionStatus({ position }: SelectionState): string {
  return position === 1 ? 'choosing' : `queued #${position}`;
}

/** the session's status for display; an idle session whose native agent works on its own is running. */
export function sessionStatus(
  snapshot: Pick<
    Snapshot,
    'phase' | 'nativeRunning' | 'subagents' | 'backgroundCommands'
  >,
): string {
  if (runningOnItsOwn(snapshot)) return 'running';

  return idleStatus(snapshot.phase, runningBackground(snapshot));
}

/** whether the native agent is in a run it started itself, such as Claude Code's after a familiar or brew reports. */
export function runningOnItsOwn(
  snapshot: Pick<Snapshot, 'phase' | 'nativeRunning'>,
): boolean {
  return snapshot.phase === 'idle' && !!snapshot.nativeRunning;
}

/** whether the working row shows: a Witch operation works or the native agent runs on its own. */
export function agentActive(
  snapshot: Pick<Snapshot, 'phase' | 'nativeRunning'>,
): boolean {
  return agentWorking(snapshot.phase) || runningOnItsOwn(snapshot);
}

export function runningBackground(
  snapshot: Pick<Snapshot, 'backgroundCommands' | 'subagents'>,
): boolean {
  return (
    snapshot.backgroundCommands.some(runningCommand) ||
    snapshot.subagents.some(({ status }) => status === 'running')
  );
}

export function liveBackground(
  snapshot: Pick<Snapshot, 'backgroundCommands' | 'subagents'>,
): boolean {
  return (
    snapshot.backgroundCommands.length > 0 ||
    snapshot.subagents.some(({ status }) => status === 'running')
  );
}

/** whether a Witch operation, background work or the native agent on its own is running. */
export function sessionWorking(
  snapshot: Pick<
    Snapshot,
    'phase' | 'nativeRunning' | 'subagents' | 'backgroundCommands'
  >,
): boolean {
  return (
    agentWorking(snapshot.phase) ||
    runningBackground(snapshot) ||
    !!snapshot.nativeRunning
  );
}

/** whether Witch itself is at work: `sessionWorking`, or a cleaning operation or closing, which start no agent jobs. */
export function witchWorking(
  snapshot: Pick<
    Snapshot,
    'phase' | 'nativeRunning' | 'subagents' | 'backgroundCommands'
  >,
): boolean {
  return (
    sessionWorking(snapshot) ||
    snapshot.phase === 'cleaning' ||
    snapshot.phase === 'closing'
  );
}

function idleStatus(phase: Phase, background: boolean): string {
  return phase === 'idle' && background ? 'background' : phase;
}

export const referenceFormats =
  'a full GitHub issue or pr URL, github:owner/repo#n, or task:<name>';

/** named tasks belong to a project. GitHub issue and pr routes share one number. */
export function taskReference(reference: string, project: string): string {
  const found = claimReference(reference, project);

  if (found === undefined) throw new Error(`Use ${referenceFormats}.`);

  return found;
}

/** `taskReference`'s form of `reference`, or nothing for one a claim can't hold, such as a pull request on another GitHub host. */
export function claimReference(
  reference: string,
  project: string,
): string | undefined {
  const value = reference.trim();

  if (value.startsWith('task:')) {
    const typed = value.slice(5).trim().toLowerCase();
    // the stored form `--claim` and `--peers` print carries the exact key, which isn't qualified twice; matching the
    // key again after collapsing spaces keeps the reading earlier builds gave a typed name
    const qualified = `${project.toLowerCase()}:`;
    const exact = typed.startsWith(qualified);

    const name = (exact ? typed.slice(qualified.length) : typed).replace(
      /\s+/g,
      ' ',
    );

    const own =
      !exact && name.startsWith(qualified)
        ? name.slice(qualified.length)
        : name;

    if (own) return `task:${project}:${own}`;
  } else if (value.startsWith('github:')) {
    if (githubReference(value)) return value.toLowerCase();
  } else {
    try {
      const url = new URL(value);

      const match =
        /^\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/([1-9]\d*)\/*$/.exec(
          decodeURIComponent(url.pathname),
        );

      if (
        url.protocol === 'https:' &&
        url.hostname === 'github.com' &&
        !url.port &&
        !url.username &&
        !url.password &&
        match
      )
        return `github:${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}`;
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof URIError))
        throw error;
    }
  }

  return undefined;
}

export function referenceLabel(reference: string, project: string): string {
  return reference.replace(`task:${project}:`, 'task:');
}

/**
 * `reference` in a form every Witch accepts: a `github:` reference as its URL, anything else as given. Witches from
 * before compact references still read the same records and answer the same CLI.
 */
export function referenceInput(reference: string): string {
  const issue = githubReference(reference.trim());

  if (!issue) return reference;

  const segments = issue.repository.split('/');

  // URL parsing drops a `.` or `..` segment; `claimReference` decodes an escaped slash only after parsing
  const path = segments.some((segment) => /^\.\.?$/.test(segment))
    ? segments.join('%2F')
    : issue.repository;

  return `https://github.com/${path}/issues/${issue.number}`;
}

/**
 * the parts of a `github:owner/repo#n` reference, which `taskReference` writes. it accepts every key a URL can
 * produce, dot-named segments included, so each saved claim reference can be typed back.
 */
export function githubReference(
  reference: string,
): { repository: string; number: string } | undefined {
  const match = /^github:([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(reference);

  return match ? { repository: match[1]!, number: match[2]! } : undefined;
}

export type FailureSource =
  | 'presence'
  | 'selection'
  | 'control'
  | 'familiar-control'
  | 'project'
  | 'peer-admission'
  | 'peer-lock'
  | 'queued-writes'
  | 'ledger'
  | 'handover'
  | 'discovery'
  | 'merge-events'
  | 'peer-requests'
  | 'pauses'
  | 'merge-publish'
  | 'control-timing';

export interface Failure {
  message: string;
  /** the operation ran out of its own deadline: it is retried, and isn't shown as coordination being down. */
  expired: boolean;
}
