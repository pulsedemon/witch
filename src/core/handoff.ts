import type { AgentSession, Subagent } from '../agents/types.js';
import { errorMessage, Refusal } from '../errors.js';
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
  activated?(readyToContinue: boolean): void;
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
  /** a parked review supplies its own continuation, even if the last user turn was unfinished. */
  continueTask?: boolean;
  workers?: WorkerContinuation;
  /** rechecks background idleness immediately before the source disconnects. */
  ready?(): boolean;

  /** a usage switch can be canceled while the destination connects. */
  stillRequested?(): boolean;

  /** a review can lose its owner while the activation is being saved. */
  reviewCurrent?(): boolean;
}

export async function handoff(
  host: HandoffHost,
  selection: ModelSelection,
  {
    summarize = true,
    continueTask,
    ready,
    stillRequested,
    reviewCurrent,
    workers,
    prepared,
  }: HandoffOptions = {},
): Promise<void> {
  const { agent } = selection;
  const conversation = host.conversation();
  const from = conversation.agent;
  const lastTurn = conversation.lastTurn;

  const resumeTurn =
    !lastTurn?.continued &&
    (lastTurn?.status === 'interrupted' || lastTurn?.status === 'failed');

  const unfinished = continueTask ?? resumeTurn;
  const previous = conversation.sessions[agent];
  let activated = false;
  // the handoff this one replaced, which the source may already have consumed while summarizing
  let replaced: ConversationRecord['handoff'];
  let overwritten = false;

  try {
    let summary = prepared?.summary ?? '';
    let fallback = prepared?.fallback ?? continueTask === false;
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

    if (stillRequested?.() === false)
      throw new Refusal('Usage switch canceled', true);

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
            : room > marker.length
              ? prior.slice(0, room - marker.length) + marker
              : ''
          : '';

      const carried = [current, older].filter(Boolean).join('\n\n');
      conversation.handoff.carriedContextLength = carried.length;
      const positions = new Map<string, { start: number; length: number }>();

      const remember = (
        source: string,
        prefix: string,
        base: number,
        rows: NonNullable<ConversationRecord['handoff']>['summaryRows'],
      ) => {
        const end =
          prefix === source ? prefix.length : prefix.length - marker.length;

        for (const row of rows ?? []) {
          const id = typeof row === 'string' ? row : row.id;
          const original = items.find((item) => item.id === id);

          if (!original?.text) continue;

          const start =
            typeof row === 'string' ? source.indexOf(original.text) : row.start;

          if (start < 0 || start >= end) continue;

          let length =
            typeof row === 'string' ? original.text.length : row.length;

          if (length === undefined) {
            // older handoffs saved the position without the length of the surviving prefix.
            length = 0;

            while (
              length < original.text.length &&
              start + length < end &&
              original.text[length] === source[start + length]
            )
              length++;
          }

          length = Math.min(length, end - start);

          if (length) positions.set(id, { start: base + start, length });
        }
      };

      remember(pending.summary, current, 0, summaryRows);

      if (prior === pending.summary)
        remember(prior, current, 0, replaced?.summaryRows);
      else if (prior && older)
        remember(
          prior,
          older,
          current ? current.length + 2 : 0,
          replaced?.summaryRows,
        );

      if (positions.size)
        conversation.handoff.summaryRows = Array.from(
          positions,
          ([id, position]) => ({ id, ...position }),
        );
      else delete conversation.handoff.summaryRows;

      const omission =
        prior && prior !== pending.summary && !older
          ? 'The prior handoff summary was omitted.'
          : '';

      conversation.handoff.summary = [
        carried,
        omission,
        transcriptContext(
          items.slice(contextStart(items)),
          transcriptLimit - carried.length - omission.length,
          positions,
        ),
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const selected = await host.select(session, selection);

    if (stillRequested?.() === false)
      throw new Refusal('Usage switch canceled', true);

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

    if (reviewCurrent?.() === false)
      throw new Refusal('Usage switch canceled', true);

    activated = true;
    host.publish({ conversation, native: host.session()?.info });
    const readyToContinue = stillRequested?.() !== false;
    host.activated?.(readyToContinue);
    const finalSummary = conversation.handoff.summary;

    if (
      readyToContinue &&
      finalSummary &&
      !host.cancelled() &&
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
          images: !review && resumeTurn ? lastTurn.images : undefined,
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

      if (host.session()?.info.agent === agent)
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

    await host
      .save()
      .catch((saveError: unknown) =>
        host.notice(
          `Saving the conversation after the failed runtime switch also failed: ${errorMessage(saveError)}`,
        ),
      );

    host.publish({
      conversation,
      native: host.session()?.info,
      usage: host.session()?.usage ?? {},
    });

    const coordination = host.coordination();

    if (!activated && coordination) {
      try {
        const { project } = await host.memory().scopePaths(conversation.cwd);

        if (!host.closed()) await coordination.activate(conversation, project);
      } catch (recoveryError) {
        host.notice(
          `Restoring coordination after the failed runtime switch also failed: ${errorMessage(recoveryError)}`,
        );
      }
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
  carriedRows: ReadonlyMap<string, { length: number }> = new Map(),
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

    // a tool title usually already names its path
    const path =
      item.path && !item.title?.includes(item.path) ? item.path : undefined;

    return [
      'Tool',
      item.failed ? ' (failed)' : item.done === false ? ' (unfinished)' : '',
      ': ',
      [item.title, path].filter(Boolean).join(' '),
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
  const fill = (
    indices: readonly number[],
    rendered: readonly (string | undefined)[] = texts,
  ) => {
    for (const [position, index] of indices.entries()) {
      if (rendered[index]!.length > room()) return position;

      keep(index, rendered[index]!);
    }

    return indices.length;
  };

  /** keeps rows while each fits whole, then the start of the first that doesn't. */
  const fillTruncating = (
    indices: readonly number[],
    rendered: readonly (string | undefined)[] = texts,
  ) => {
    const index = indices[fill(indices, rendered)];
    const available = room();
    const marker = ' [truncated]';

    if (index !== undefined && available > marker.length)
      keep(
        index,
        rendered[index]!.slice(0, available - marker.length) + marker,
      );
  };

  const request = rows.findIndex((row) => row.kind === 'user');

  const asksForReply = (text: string) => {
    const prose = text.replace(
      /(?:\b[a-z][\w+.-]*:\/\/|(?:^|[\s<(`"'*[])(?:\/|\.\.?\/|www\.))[^\s<>)`"'*\]]*/giu,
      (url) => (/[?？]$/u.test(url) ? '?' : ' '),
    );

    return (
      // a `?` in code, such as `port ?? 3000`, asks nothing; a reply directive can quote its answer as code
      /[?？]/u.test(prose.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/gu, ' ')) ||
      /\breply\s+(?:with\s+)?["'“‘`*_~]*(?:yes|no)(?![\p{L}\p{N}])/iu.test(
        prose,
      )
    );
  };

  // the remainder is a separate user instruction when the opening answer loses its question.
  const replies = rows.map((row) =>
    row.kind === 'user'
      ? /^(?:yes|no|nope|ok(?:ay)?|sure|go ahead|proceed|do it)(?:[,.!]?\s+(?:please|go ahead(?: and)?|proceed|do it|do that|thanks|thank you|(?:that )?sounds good))*(?:[,.!]+(?:\s+|$)|$)/iu.exec(
          row.text.trim(),
        )
      : null,
  );

  let anchor: number | 'unavailable' | undefined;
  const questions = new Map<number, number | 'unavailable' | undefined>();

  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;

    if (row.kind === 'user') {
      questions.set(index, anchor);

      if (!replies[index]) anchor = undefined;
    } else if (
      row.kind === 'tool' &&
      row.reportRun !== undefined &&
      asksForReply(row.text)
    ) {
      anchor = 'unavailable';
    } else if (
      row.kind === 'assistant' &&
      (row.text.trim() || row.reportRun !== undefined)
    ) {
      if (row.reportRun !== undefined) anchor = 'unavailable';
      else if (asksForReply(row.text)) anchor = index;
    }
  }

  const latestQuestion = questions.get(request);
  const skippedReplies = new Set<number>();
  const carried = (index: number) => carriedRows.has(rows[index]!.id);

  const resultTexts = rows.map((row, index) => {
    const prefix = carriedRows.get(row.id);

    if (!prefix) return texts[index];

    if (prefix.length < row.text.length && row.reportRun === undefined)
      return `${row.title ?? 'Assistant'}: ${row.text.slice(prefix.length)}`;
  });

  const omitAnswer = (index: number, available: number) => {
    const rest = rows[index]!.text.trim()
      .slice(replies[index]![0].length)
      .trim();

    if (!rest) {
      skippedReplies.add(index);

      return;
    }

    const remaining = 'User: ' + rest;
    resultTexts[index] = remaining;

    if (index === request) fillTruncating([index], resultTexts);
    else if (remaining.length <= available) keep(index, remaining);
  };

  const reserveResults = () => {
    let reserved = 0;

    for (let index = 0; index < request; index++) {
      const result = resultTexts[index];

      if (result === undefined) continue;

      const length = result.length + 2;
      const available = room() + 2 - reserved;

      if (length > available) {
        // split the remaining room between the oversized result and earlier instructions.
        reserved += Math.ceil(available / 2);

        break;
      }

      reserved += length;
    }

    return reserved;
  };

  if (latestQuestion === 'unavailable' && replies[request]) {
    omitAnswer(request, room());
  } else if (typeof latestQuestion !== 'number') {
    if (request !== -1) fillTruncating([request]);
  } else if (
    texts[request]!.length + texts[latestQuestion]!.length + 2 <=
    room() - (carried(latestQuestion) ? reserveResults() : 0)
  ) {
    fill([request, latestQuestion]);
  } else if (replies[request]) {
    omitAnswer(request, room());
  } else {
    fillTruncating([request]);
  }

  const reserved = reserveResults();

  for (const [index, row] of rows.entries()) {
    if (row.kind !== 'user' || index === request) continue;

    const question = questions.get(index);

    if (question === 'unavailable' && replies[index]) {
      omitAnswer(index, room() - reserved);

      continue;
    }

    const pair =
      typeof question === 'number' && !kept.has(question)
        ? [index, question]
        : [index];

    const length = pair.reduce((total, i) => total + texts[i]!.length + 2, 0);

    if (length <= room() + 2 - reserved) fill(pair);
    else if (question !== undefined && replies[index])
      omitAnswer(index, room() - reserved);
    else if (texts[index]!.length + 2 <= room() + 2 - reserved) keep(index);
  }

  const remaining = [...rows.keys()].filter(
    (index) =>
      !kept.has(index) &&
      !skippedReplies.has(index) &&
      resultTexts[index] !== undefined,
  );

  fillTruncating(remaining, resultTexts);

  const omitted =
    remaining.some((index) => !kept.has(index)) || skippedReplies.size
      ? ' Some transcript rows are omitted.'
      : '';

  return [
    `The previous runtime could not summarize, so Witch rebuilt this from the conversation transcript.${omitted}`,
    ...[...kept]
      .sort(([left], [right]) => right - left)
      .map(([, text]) => text),
  ].join('\n\n');
}
