import type { AgentSession, Subagent } from '../agents/types.js';
import { errorMessage, Refusal } from '../errors.js';
import { familiarIdentity } from './familiars.js';
import type { ModelSelection } from './runtime/models.js';
import type { SwitchHost } from './runtime-switch.js';
import { contextStart } from './state.js';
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
  activated?(readyToContinue: boolean): void;
};

export interface WorkerContinuation {
  resume(): boolean;
  continuation: 'review' | 'task' | 'idle';
}

export interface PreparedSummary {
  summary: string;
  fallback: boolean;
}

interface HandoffOptions {
  prepared?: PreparedSummary;
  /** false skips asking the source, which usage exhaustion leaves unable to answer. */
  summarize?: boolean;
  continueTask?: true;
  workers?: WorkerContinuation;
  /** rechecks background idleness immediately before the source disconnects. */
  ready?(): boolean;

  /** a usage switch can be canceled while the destination connects. */
  stillRequested?(): boolean;
}

export async function handoff(
  host: HandoffHost,
  selection: ModelSelection,
  {
    summarize = true,
    continueTask,
    ready,
    stillRequested,
    workers,
    prepared,
  }: HandoffOptions = {},
): Promise<void> {
  const { agent } = selection;
  const conversation = host.conversation();
  const from = conversation.agent;
  const outcome = conversation.lastTurn?.status;

  const unfinished =
    continueTask || outcome === 'interrupted' || outcome === 'failed';

  const previous = conversation.sessions[agent];
  let activated = false;
  // the handoff this one replaced, which the source may already have consumed while summarizing
  let replaced: ConversationRecord['handoff'];
  let overwritten = false;

  try {
    let summary = prepared?.summary ?? '';
    let fallback = prepared?.fallback ?? false;
    const { items } = host.snapshot();
    const context = items.slice(contextStart(items));

    if (
      !prepared &&
      context.some((item) => item.kind === 'user' && !item.unread)
    ) {
      const result = summarize
        ? await host.send(
            'Produce a concise handoff summary: objective, constraints, verified decisions, changed files, completed checks, and remaining work. Only summarize. Do not run tools or change files.',
            'handoff',
          )
        : undefined;

      if (result?.status === 'completed') summary = result.text;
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
    const pending = { from, to: agent, summary, activated: false };
    conversation.handoff = pending;
    await host.save();

    if (host.cancelled()) throw new Error('Handoff was interrupted');

    const session = await host.connect(selection, ready, () => ({
      summary: pending.summary,
      fallback,
    }));

    if (!session) {
      if (replaced) conversation.handoff = replaced;
      else delete conversation.handoff;

      overwritten = false;
      await host.save();

      return;
    }

    if (stillRequested?.() === false)
      throw new Refusal('Usage switch canceled', true);

    if (fallback) {
      const { items } = host.snapshot();

      conversation.handoff.summary = [
        transcriptContext(items.slice(contextStart(items))),
        conversation.handoff.summary,
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const selected = await host.select(session, selection);

    if (stillRequested?.() === false)
      throw new Refusal('Usage switch canceled', true);

    if (host.cancelled()) throw new Error('Handoff was interrupted');

    conversation.agent = agent;
    conversation.sessions[agent] = selected;
    conversation.handoff.activated = true;
    await host.save();
    activated = true;
    host.publish({ conversation, native: host.session()?.info });
    const readyToContinue = stillRequested?.() !== false;
    host.activated?.(readyToContinue);
    const finalSummary = conversation.handoff.summary;

    if (
      readyToContinue &&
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
        {
          // only the interrupted task owns the last ordinary turn's images.
          images: review ? undefined : conversation.lastTurn?.images,
          continuation: true,
          canDispatch: stillRequested,
        },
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
export function transcriptContext(items: readonly DisplayItem[]): string {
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
      item.done === false ? ' (unfinished)' : '',
      ': ',
      [item.title, item.path].filter(Boolean).join(' '),
      ...(item.done && body ? ['\n', body] : []),
    ].join('');
  });

  const kept = new Map<number, string>();
  let size = 0;
  const room = () => transcriptLimit - size - 2;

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
  const others = [...rows.keys()].filter((index) => index !== request);

  // reports can fill the budget, but the destination still needs the request they answer.
  if (request !== -1) fillTruncating([request]);

  const older = others.slice(fill(others));

  /** the agent's last message before the user row at `index`. */
  const asked = (index: number) => {
    for (let earlier = index + 1; earlier < rows.length; earlier++) {
      const { kind } = rows[earlier]!;

      if (kind === 'user') return;

      if (kind === 'assistant') return earlier;
    }
  };

  // a row too large to fit whole is skipped, so it can't crowd out the shorter instructions before it
  for (const [index, row] of rows.entries()) {
    if (row.kind !== 'user') continue;

    if (!kept.has(index)) fill([index]);

    const question = asked(index);

    if (kept.has(index) && question !== undefined && !kept.has(question))
      fill([question]);
  }

  fillTruncating(older.filter((index) => !kept.has(index)));

  const omitted =
    kept.size < rows.length ? ' Some transcript rows are omitted.' : '';

  return [
    `The previous runtime could not summarize, so Witch rebuilt this from the conversation transcript.${omitted}`,
    ...[...kept]
      .sort(([left], [right]) => right - left)
      .map(([, text]) => text),
  ].join('\n\n');
}
