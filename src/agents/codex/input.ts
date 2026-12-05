import { familiarReportPrompt } from '../familiar-report.js';
import { randomUUID } from 'node:crypto';
import { errorMessage } from '../../errors.js';
import type { AgentEvent, ReportDelivery } from '../types.js';
import { RpcResponseError, type JsonRpc } from './json-rpc.js';

export interface SteeringInput {
  text: string;
  images?: readonly string[];
  report?: true;
}

const reportDeadline = {
  milliseconds: 10_000,
  message: 'Codex did not acknowledge the report steer.',
};

export async function injectContext(
  rpc: JsonRpc,
  threadId: string,
  context: string,
): Promise<void> {
  await rpc.request('thread/inject_items', {
    threadId,
    items: [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: context }],
      },
    ],
  });
}

/** Codex bounds each context value at 4000 UTF-8 bytes. A Unicode scalar takes at most four. */
export function reportContext(reports: readonly string[]) {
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

export function turnInput(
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

export async function steerTurn(
  rpc: JsonRpc,
  threadId: string,
  expectedTurnId: string,
  { text, images = [], report }: SteeringInput,
  onEvent: (event: AgentEvent) => void,
): Promise<ReportDelivery> {
  // Codex expands tool and plugin mentions in steers. defer these reports to the next turn.
  if (report && /[$@]/u.test(text)) return 'unread';

  try {
    await rpc.request(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        ...(report && { additionalContext: reportContext([text]) }),
        input: turnInput(report ? familiarReportPrompt : text, images),
      },
      { deadline: report ? reportDeadline : undefined },
    );

    return 'consumed';
  } catch (error) {
    const outcome = reportErrorDelivery(error);

    if (report && outcome === 'unconfirmed')
      onEvent({
        type: 'notice',
        text: `Codex did not confirm the report steer: ${errorMessage(error)}`,
        transient: true,
      });

    return outcome;
  }
}
