import { familiarReportPrompt } from '../familiar-report.js';
import { randomUUID } from 'node:crypto';
import { errorMessage } from '../../errors.js';
import { readTurnStart } from './items.js';
import {
  recordReviewStart,
  reviewDispatchDeadline,
  type ReviewTurn,
} from './review-turn.js';
import type {
  AgentEvent,
  ReportDelivery,
  SendOptions,
  SessionInfo,
  SessionOptions,
  TurnResult,
} from '../types.js';
import { RpcResponseError, type JsonRpc } from './json-rpc.js';

export interface SteeringInput {
  text: string;
  images?: readonly string[];
  report?: true;
  onWrite?: () => void;
}

const reportDeadline = {
  milliseconds: 10_000,
  message: 'Codex did not acknowledge the report steer.',
};

/** context injection persists even when a later check cancels turn/start. */
export async function prepareInput(
  rpc: JsonRpc,
  threadId: string,
  { context, familiarReports, canStart, onWrite }: SendOptions,
  receipt: Pick<TurnResult, 'contextUnread'>,
  active: () => boolean,
  recordHistory: () => void,
): Promise<readonly string[] | false> {
  if (context !== undefined) {
    if ((canStart && !(await canStart())) || !active()) return false;

    await rpc
      .request(
        'thread/inject_items',
        {
          threadId,
          items: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: context }],
            },
          ],
        },
        { onWrite: () => onWrite?.('context') },
      )
      .catch((error: unknown) => {
        if (onWrite && error instanceof RpcResponseError && error.refused)
          receipt.contextUnread = true;

        throw error;
      });

    recordHistory();
  }

  return typeof familiarReports === 'function'
    ? familiarReports()
    : (familiarReports ?? []);
}

/** Codex bounds each context value at 4000 UTF-8 bytes. A Unicode scalar takes at most four. */
function reportContext(reports: readonly string[]) {
  if (!reports.length) return undefined;

  const batch = randomUUID();
  const entries: Record<string, { kind: 'untrusted'; value: string }> = {};
  let part = 0;

  for (const report of reports) {
    for (const [value] of report.matchAll(/.{1,1000}/gsu)) {
      // Codex sorts opaque keys and deduplicates unchanged entries across turns.
      const index = String(++part).padStart(10, '0');

      entries[`familiar_report_${batch}_${index}`] = {
        kind: 'untrusted',
        value,
      };
    }
  }

  return entries;
}

export function reportErrorDelivery(error: unknown): ReportDelivery {
  return error instanceof RpcResponseError && error.refused
    ? 'unread'
    : 'unconfirmed';
}

function turnInput(
  text: string,
  images: readonly string[],
  skill?: { name: string; path: string },
) {
  return [
    { type: 'text', text, text_elements: [] },
    ...(skill ? [{ type: 'skill', ...skill }] : []),
    ...images.map((path) => ({ type: 'localImage', path })),
  ];
}

export function startInput(
  rpc: JsonRpc,
  turn: ReviewTurn & { started: PromiseWithResolvers<string> },
  {
    thread,
    prompt,
    input,
    path,
    reports,
    receipt,
    info,
    review,
    answer,
    onWrite,
  }: {
    thread: string;
    prompt: string;
    input: SendOptions;
    path?: string;
    reports: readonly string[];
    receipt: Pick<TurnResult, 'familiarReportDelivery'>;
    info: SessionInfo;
    review?: string;
    answer: SessionOptions['answer'];
    onWrite(): void;
  },
) {
  return rpc.request(
    'turn/start',
    {
      threadId: thread,
      additionalContext: reportContext(reports),
      input: turnInput(
        prompt,
        input.images ?? [],
        input.skill && path ? { name: input.skill.name, path } : undefined,
      ),
      effort: info.effort,
      ...(answer && { outputSchema: answer.outputSchema }),
    },
    {
      onWrite() {
        onWrite();

        if (reports.length) receipt.familiarReportDelivery = 'unconfirmed';
        else delete receipt.familiarReportDelivery;
      },
      // a notification in the reply's chunk must already see the turn id.
      accept(reply) {
        const id = readTurnStart(reply, review && info.id);

        if (review) recordReviewStart(turn, 'repliedId', id);

        turn.id = id;
        turn.started.resolve(id);

        if (reports.length) receipt.familiarReportDelivery = 'consumed';
      },
      ...(review && { deadline: reviewDispatchDeadline }),
    },
  );
}

export async function steerTurn(
  rpc: JsonRpc,
  threadId: string,
  expectedTurnId: string,
  { text, images = [], report, onWrite }: SteeringInput,
  onEvent: (event: AgentEvent) => void,
): Promise<ReportDelivery> {
  // Codex expands tool and plugin mentions in steers. defer these reports to the next turn.
  if (report && /[$@]/u.test(text)) return 'unread';

  let attempted = false;

  try {
    await rpc.request(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        ...(report && { additionalContext: reportContext([text]) }),
        input: turnInput(report ? familiarReportPrompt : text, images),
      },
      {
        deadline: report ? reportDeadline : undefined,
        onWrite: () => {
          onWrite?.();
          attempted = true;
        },
      },
    );

    return 'consumed';
  } catch (error) {
    const outcome = reportErrorDelivery(error);

    if (onWrite && !attempted) throw error;

    if ((report || onWrite) && outcome === 'unconfirmed')
      onEvent({
        type: 'notice',
        text: `Codex did not confirm the ${report ? 'report ' : ''}steer: ${errorMessage(error)}`,
        transient: true,
      });

    return outcome;
  }
}
