import { createHash } from 'node:crypto';
import type { ReportDelivery, SendOptions, TurnResult } from '../types.js';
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

const fingerprint = (text: string) =>
  createHash('sha256').update(text).digest('base64');

function takeInserted(inserted: string[], text: string): boolean {
  const index = inserted.indexOf(fingerprint(text));

  if (index < 0) return false;

  inserted.splice(index, 1);

  return true;
}

/** keep receipts for unread reports across reconnects without retaining their bodies. */
export class ReportHistory {
  private readonly threads = new Map<string, string[]>();

  async inject(
    rpc: JsonRpc,
    thread: string,
    { context, familiarReports = [] }: SendOptions,
    receipt: Pick<TurnResult, 'familiarReportDelivery'>,
  ): Promise<boolean> {
    const remaining = [...(this.threads.get(thread) ?? [])];

    const missing = remaining.length
      ? familiarReports.filter((text) => !takeInserted(remaining, text))
      : familiarReports;

    const items = [...(context === undefined ? [] : [context]), ...missing];

    if (!items.length) return false;

    if (missing.length) receipt.familiarReportDelivery = 'unconfirmed';

    await rpc.request('thread/inject_items', {
      threadId: thread,
      items: [
        {
          type: 'message',
          role: 'user',
          content: items.map((text) => ({ type: 'input_text', text })),
        },
      ],
    });

    if (missing.length) {
      this.threads.set(thread, [
        ...(this.threads.get(thread) ?? []),
        ...missing.map(fingerprint),
      ]);

      receipt.familiarReportDelivery = 'unread';
    }

    return true;
  }

  consumed(
    thread: string,
    reports: readonly string[],
    receipt: Pick<TurnResult, 'familiarReportDelivery'>,
  ): void {
    if (!reports.length) return;

    receipt.familiarReportDelivery = 'consumed';
    const inserted = this.threads.get(thread);

    if (!inserted) return;

    for (const text of reports) takeInserted(inserted, text);

    if (!inserted.length) this.threads.delete(thread);
  }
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
): Promise<ReportDelivery> {
  // Codex expands tool and plugin mentions in steers. deliver these reports as literal history on the next turn.
  if (report && /[$@]/u.test(text)) return 'unread';

  try {
    await rpc.request(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        input: turnInput(text, images),
      },
      { deadline: report ? reportDeadline : undefined },
    );

    return 'consumed';
  } catch (error) {
    return reportErrorDelivery(error);
  }
}
