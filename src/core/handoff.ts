import type { AgentSession, Subagent } from '../agents/types.js';
import { errorMessage } from '../errors.js';
import { familiarIdentity } from './familiars.js';
import type { ModelSelection } from './runtime/models.js';
import type { SwitchHost } from './runtime-switch.js';
import { contextStart, stagedSession } from './state.js';
import type { ConversationRecord, DisplayItem } from './state.js';

/**
 * a quarter of the room a 200k-window Claude model, the smallest destination, leaves under compaction at 80% after a
 * Witch first turn (38,455 tokens), at 3.5 characters per token for source code; Codex's windows and ratio are larger.
 */
export const transcriptLimit = 100_000;

type HandoffHost = Pick<
  SwitchHost,
  | 'conversation'
  | 'snapshot'
  | 'memory'
  | 'coordination'
  | 'cancelled'
  | 'closed'
  | 'session'
  | 'send'
  | 'disconnect'
  | 'save'
  | 'publish'
  | 'notice'
> & {
  connect(
    selection: ModelSelection,
    ready: (() => boolean) | undefined,
    prepared: () => PreparedSummary,
  ): Promise<AgentSession | undefined>;

  select(
    session: AgentSession,
    selection: ModelSelection,
  ): Promise<ConversationRecord['sessions'][string]>;

  /** runs once the destination's activation is saved, before any continuation is sent. */
  activated?(): void;
};

export interface WorkerContinuation {
  resume(): boolean;
  continuation: 'review' | 'task' | 'idle';
}

export interface PreparedSummary {
  summary: string;
  fallback: boolean;
  summaryRows?: string[];
}

interface HandoffOptions {
  prepared?: PreparedSummary;
  /** false skips asking the source, which usage exhaustion leaves unable to answer. */
  summarize?: boolean;
  continueTask?: true;
  workers?: WorkerContinuation;
  /** rechecks background idleness immediately before the source disconnects. */
  ready?(): boolean;
}

export async function handoff(
  host: HandoffHost,
  selection: ModelSelection,
  {
    summarize = true,
    continueTask,
    ready,
    workers,
    prepared,
  }: HandoffOptions = {},
): Promise<void> {
  const { agent } = selection;
  const conversation = host.conversation();
  const from = conversation.agent;
  const outcome = conversation.lastTurn?.status;

  const unfinished =
    continueTask ||
    (!conversation.lastTurn?.continued &&
      (outcome === 'interrupted' || outcome === 'failed'));

  const previous = conversation.sessions[agent];
  let activated = false;
  // the handoff this one replaced, which the source may already have consumed while summarizing
  let replaced: ConversationRecord['handoff'];
  let overwritten = false;

  try {
    let summary = prepared?.summary ?? '';
    let fallback = prepared?.fallback ?? false;
    let summaryRows = prepared?.summaryRows;
    const { items } = host.snapshot();
    const context = items.slice(contextStart(items));

    if (
      !prepared &&
      context.some((item) => item.kind === 'user' && !item.unread)
    ) {
      const start = items.length;

      const result = summarize
        ? await host.send(
            'Produce a concise handoff summary: objective, constraints, verified decisions, changed files, completed checks, and remaining work. Only summarize. Do not run tools or change files.',
            'handoff',
          )
        : undefined;

      if (result?.status === 'completed') {
        summary = result.final ?? result.text;
        fallback = !summary.trim();

        if (fallback) summary = '';
        else {
          const original = host
            .snapshot()
            .items.slice(start)
            .findLast(
              (item) => item.kind === 'assistant' && item.text === summary,
            );

          if (original) summaryRows = [original.id];
        }
      }
      // a remaining activity means memory is waiting on the user, which must settle before the source is left
      else if (
        !result ||
        (result.status === 'failed' && !conversation.activity)
      )
        fallback = true;
      else throw new Error(result.error ?? 'Handoff was interrupted');
    }

    replaced = conversation.handoff;
    overwritten = true;

    const pending = {
      from,
      to: agent,
      summary,
      ...(summaryRows && { summaryRows }),
      activated: false,
      ...(replaced?.activated && { previous: replaced }),
    };

    conversation.handoff = pending;
    await host.save();

    if (host.cancelled()) throw new Error('Handoff was interrupted');

    const session = await host.connect(selection, ready, () => ({
      summary: pending.summary,
      fallback,
      ...(summaryRows && { summaryRows }),
    }));

    if (!session) {
      if (replaced) conversation.handoff = replaced;
      else delete conversation.handoff;

      overwritten = false;
      await host.save();

      return;
    }

    if (fallback) {
      const { items } = host.snapshot();

      const prior = replaced?.activated
        ? replaced.summary?.slice(0, replaced.carriedContextLength)
        : undefined;

      const budget = transcriptLimit / 2;
      const marker = ' [truncated]';

      const current =
        pending.summary.length > budget
          ? pending.summary.slice(0, budget - marker.length) + marker
          : pending.summary;

      const room = budget - current.length - (current ? 2 : 0);

      const older =
        prior && prior !== pending.summary
          ? prior.length <= room
            ? prior
            : prior.slice(0, Math.max(0, room - marker.length)) + marker
          : '';

      const carried = [current, older].filter(Boolean).join('\n\n');
      conversation.handoff.carriedContextLength = carried.length;

      const carriedRows = new Set([
        ...(current === pending.summary ? (summaryRows ?? []) : []),
        ...(prior && (older === prior || current === prior)
          ? (replaced?.summaryRows ?? [])
          : []),
      ]);

      if (carriedRows.size) conversation.handoff.summaryRows = [...carriedRows];
      else delete conversation.handoff.summaryRows;

      conversation.handoff.summary = [
        carried,
        transcriptContext(
          items
            .slice(contextStart(items))
            .filter((item) => !carriedRows.has(item.id)),
          transcriptLimit - carried.length,
        ),
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const selected = await host.select(session, selection);

    if (host.cancelled()) throw new Error('Handoff was interrupted');

    conversation.agent = agent;
    const staged = stagedSession(conversation);

    conversation.sessions[agent] = staged
      ? {
          ...staged,
          model: selected.model,
          requestedModel: selected.requestedModel,
          effort: selected.effort,
          contextWindow: selected.contextWindow ?? staged.contextWindow,
        }
      : selected;

    delete conversation.handoff.previous;
    conversation.handoff.activated = true;
    await host.save();
    activated = true;
    host.publish({ conversation, native: host.session()?.info });
    host.activated?.();
    const finalSummary = conversation.handoff.summary;

    if (
      finalSummary &&
      (workers
        ? workers.continuation !== 'idle' && workers.resume()
        : unfinished)
    ) {
      const review = workers?.continuation === 'review';

      await host.send(
        review
          ? 'The file review loop stopped at the runtime switch. Handle any verified reviewer reports supplied with this handoff. Pending reviewers will report separately. Do not restart the review loop or apply corrections automatically.'
          : 'Continue the task described by the handoff context. Check the working files before relying on statements about their state.',
        'turn',
        // only the interrupted task owns the last ordinary turn's images.
        review ? undefined : conversation.lastTurn?.images,
      );
    } else if (!finalSummary) delete conversation.handoff;

    await host.save();
  } catch (error) {
    if (!activated) {
      conversation.agent = from;

      if (overwritten) {
        if (replaced) conversation.handoff = replaced;
        else delete conversation.handoff;
      }

      await host
        .disconnect()
        .catch((disconnectError: unknown) =>
          host.notice(
            `Closing the session after the failed runtime switch also failed: ${errorMessage(disconnectError)}`,
          ),
        );

      if (previous) conversation.sessions[agent] = previous;
      else delete conversation.sessions[agent];
    }

    await host.save();

    host.publish({
      conversation,
      native: host.session()?.info,
      usage: host.session()?.usage ?? {},
    });

    const coordination = host.coordination();

    if (!activated && coordination) {
      const { project } = await host.memory().scopePaths(conversation.cwd);

      if (!host.closed()) await coordination.activate(conversation, project);
    }

    throw error;
  }
}

export function interruptedFamiliarContext(
  familiars: readonly Subagent[],
): string | undefined {
  if (!familiars.length) return;

  return [
    'These familiars were interrupted when Witch switched runtimes. Their results are incomplete. Recover or rerun their work before relying on it.',
    ...familiars.map((familiar) =>
      [
        familiar.name,
        familiarIdentity(familiar),
        `id: ${familiar.id}`,
        familiar.run && `run: ${familiar.run}`,
      ]
        .filter(Boolean)
        .join(' | '),
    ),
  ].join('\n');
}

/**
 * handoff context rebuilt from the transcript when the source can't summarize. unread prompts are left out, since the queue sends them again.
 * earlier user messages and the agent message each replies to outrank older output, since rerunning a tool can't recover them.
 */
export function transcriptContext(
  items: readonly DisplayItem[],
  budget = transcriptLimit,
): string {
  const rows = items
    .toReversed()
    .filter(
      (item) =>
        (item.kind === 'user' && !item.unread) ||
        item.kind === 'assistant' ||
        item.kind === 'tool',
    );

  const texts = rows.map((item) => {
    const body = item.reportRun === undefined ? item.text : '';

    if (item.kind === 'user') return `User: ${body}`;

    if (item.kind === 'assistant')
      return `${item.title ?? 'Assistant'}: ${body}`;

    return [
      'Tool',
      item.failed ? ' (failed)' : item.done === false ? ' (unfinished)' : '',
      ': ',
      [item.title, item.path].filter(Boolean).join(' '),
      ...(item.done && body ? ['\n', body] : []),
    ].join('');
  });

  const kept = new Map<number, string>();
  let size = 0;
  const room = () => budget - size - 2;

  const keep = (index: number, text = texts[index]!) => {
    kept.set(index, text);
    size += text.length + 2;
  };

  /** keeps rows while each fits whole and returns the position of the first that doesn't. */
  const fill = (indices: readonly number[]) => {
    for (const [position, index] of indices.entries()) {
      if (texts[index]!.length > room()) return position;

      keep(index);
    }

    return indices.length;
  };

  /** keeps rows while each fits whole, then the start of the first that doesn't. */
  const fillTruncating = (indices: readonly number[]) => {
    const index = indices[fill(indices)];
    const available = room();
    const marker = ' [truncated]';

    if (index !== undefined && available > marker.length)
      keep(index, texts[index]!.slice(0, available - marker.length) + marker);
  };

  const request = rows.findIndex((row) => row.kind === 'user');

  if (request !== -1) fillTruncating([request]);

  /** the agent's last message before the user row at `index`. */
  const asked = (index: number) => {
    for (let earlier = index + 1; earlier < rows.length; earlier++) {
      const { kind } = rows[earlier]!;

      if (kind === 'user') return;

      if (kind === 'assistant') return earlier;
    }
  };

  const latestQuestion = request === -1 ? undefined : asked(request);

  if (
    latestQuestion !== undefined &&
    texts[latestQuestion]!.length <= room() / 2
  )
    fill([latestQuestion]);

  let reserved = 0;

  for (let index = 0; index < request; index++) {
    const length = texts[index]!.length + 2;
    const available = room() + 2 - reserved;

    if (length > available) {
      // split the remaining room between the oversized result and earlier instructions.
      reserved += Math.ceil(available / 2);

      break;
    }

    reserved += length;
  }

  const skippedReplies = new Set<number>();

  for (const [index, row] of rows.entries()) {
    if (row.kind !== 'user' || index === request) continue;

    const question = asked(index);
    const pair = question === undefined ? [index] : [index, question];
    const length = pair.reduce((total, i) => total + texts[i]!.length + 2, 0);

    if (length <= room() + 2 - reserved) fill(pair);
    else if (question !== undefined) skippedReplies.add(index);
  }

  fillTruncating(
    [...rows.keys()].filter(
      (index) => !kept.has(index) && !skippedReplies.has(index),
    ),
  );

  const omitted =
    kept.size < rows.length ? ' Some transcript rows are omitted.' : '';

  return [
    `The previous runtime could not summarize, so Witch rebuilt this from the conversation transcript.${omitted}`,
    ...[...kept]
      .sort(([left], [right]) => right - left)
      .map(([, text]) => text),
  ].join('\n\n');
}
