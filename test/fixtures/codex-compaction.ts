import { eventLog } from './within.js';
import assert from 'node:assert/strict';
import type { RpcMessage } from '../../src/agents/codex/json-rpc.js';
import { close, fixture } from './codex-adapter.js';
import { writeMarker } from './codex-markers.js';

export const turn = (
  method: string,
  id: string,
  status = 'completed',
  error: { message: string; codexErrorInfo: string } | null = null,
): RpcMessage => ({
  method,
  params: { threadId: 'native-thread', turn: { id, status, error } },
});

/** the stop deadline less the reserve kept for terminating the process. */
export const stopWait = 5100;

/** frames as one stdout chunk, which dispatches them without a microtask between. */
export const chunk = (...frames: RpcMessage[]) =>
  frames.map((frame) => `${JSON.stringify(frame)}\n`).join('');

/** records each interrupt Witch asks for, so a test can answer one the fixture holds. */
export function interrupts() {
  const { events: asked, record, received } = eventLog<RpcMessage>();

  return {
    asked,
    received,
    onClient: (message: RpcMessage) => {
      if (message.method === 'turn/interrupt') record(message);
    },
    refuse: (request: RpcMessage): RpcMessage => ({
      id: request.id,
      error: { code: -32600, message: 'no active turn to interrupt' },
    }),
  };
}

export const item = (
  method: string,
  id: string,
  turnId = 'compact-1',
  threadId = 'native-thread',
  type = 'contextCompaction',
  kind?: string,
): RpcMessage => ({
  method,
  params: { threadId, turnId, item: { id, type, ...(kind && { kind }) } },
});

export const automatic = (id: string) => [
  item('item/started', id, 'turn-1'),
  item('item/completed', id, 'turn-1'),
];

export function userInput(clientId: string | null, text: string): RpcMessage {
  return {
    method: 'item/completed',
    params: {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: {
        id: 'input',
        type: 'userMessage',
        clientId,
        content: [{ type: 'text', text, text_elements: [] }],
      },
    },
  };
}

export function output(turnId: string, text: string): RpcMessage {
  return {
    method: 'item/completed',
    params: {
      threadId: 'native-thread',
      turnId,
      item: { id: 'answer-' + turnId, type: 'agentMessage', text },
    },
  };
}

export async function growth({
  autoReview,
  hasResult,
  waitingForReview,
  hold = false,
  initial = 272_000,
  maximum = 872_000,
  onClient,
}: {
  hasResult?: () => Promise<boolean>;
  waitingForReview?: () => boolean;
  hold?: boolean;
  autoReview?: true;
  initial?: number;
  maximum?: number;
  onClient?: (message: RpcMessage) => void;
} = {}) {
  const calls: RpcMessage[] = [];

  const f = await fixture(undefined, {
    mode: 'brews',
    model: 'model-a',
    automaticCompaction: true,
    autoReview,
    contextCatalog: async () => ({
      models: [
        {
          slug: 'model-a',
          context_window: initial,
          max_context_window: maximum,
          effective_context_window_percent: 95,
        },
        {
          slug: 'model-b',
          context_window: initial,
          max_context_window: initial,
          effective_context_window_percent: 95,
        },
      ],
    }),
    onClient(message) {
      calls.push(message);
      onClient?.(message);
    },
  });

  const writes: string[] = [];
  const starts = () => calls.filter((c) => c.method === 'turn/start');
  const reloads = () => calls.filter((c) => c.method === 'thread/resume');

  const repeatCompaction = async (prompt: string) => {
    await f.written('turn-1.json');

    const { clientUserMessageId } = starts()[0]!.params as {
      clientUserMessageId: string;
    };

    assert.ok(clientUserMessageId);

    await f.emit(
      userInput(clientUserMessageId, prompt),
      output('turn-1', 'first answer'),
      ...automatic('one'),
      ...automatic('two'),
      ...automatic('three'),
    );

    await f.written('interrupt.json');
  };

  const stall = async (
    build = async () => ({
      text: 'restored rules',
      written: () => {
        writes.push('restored');
      },
    }),
  ) => {
    const running = f.session.send('original work', {
      familiarReports: ['original report'],
      images: ['original.png'],
      onWrite: (part) => writes.push(part),
      recoverCompaction: () => ({
        current: () => !waitingForReview?.(),
        waitingForReview,
        hasResult,
        build,
      }),
    });

    await repeatCompaction('original work');

    if (!hold) await writeMarker(f.cwd, 'allow-interrupt');

    return { running };
  };

  return {
    ...f,
    writes,
    calls,
    starts,
    reloads,
    unsubscribed: () =>
      calls.some(({ method }) => method === 'thread/unsubscribe'),
    stall,
    repeatCompaction,
    async shutdown() {
      f.child.stdout.resume();
      await writeMarker(f.cwd, 'exit');
      await close(f.session, f.cwd);
    },
  };
}

export function resumeUsage(id: RpcMessage['id']): RpcMessage[] {
  return [
    {
      id,
      result: {
        thread: { id: 'native-thread' },
        model: 'model-a',
        approvalPolicy: 'never',
      },
    },
    {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-1',
        tokenUsage: {
          last: { totalTokens: 414200 },
          modelContextWindow: 258400,
        },
      },
    },
  ];
}
