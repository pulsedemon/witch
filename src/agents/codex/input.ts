import type { ReportDelivery } from '../types.js';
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
    return error instanceof RpcResponseError && error.refused
      ? 'unread'
      : 'unconfirmed';
  }
}
