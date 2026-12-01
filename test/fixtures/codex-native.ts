import { readFileSync } from 'node:fs';
import type { RpcMessage } from '../../src/agents/codex/json-rpc.js';
import { CodexSchema } from './codex-schema.js';

const contract = new CodexSchema(
  JSON.parse(
    readFileSync(
      new URL('./native/codex/protocol.schema.json', import.meta.url),
      'utf8',
    ),
  ),
);

/** a model reroute notification, validated against the pinned protocol schema. */
export function reroute(
  threadId: string,
  turnId: string,
  fromModel: string,
  toModel: string,
): RpcMessage {
  const message = {
    method: 'model/rerouted',
    params: {
      threadId,
      turnId,
      fromModel,
      toModel,
      reason: 'highRiskCyberActivity',
    },
  };

  contract.notification(message);

  return message;
}

/** a thread settings notification, validated against the pinned protocol schema. */
export function settings(
  threadId: string,
  model: string,
  effort: string | null,
): RpcMessage {
  const message = {
    method: 'thread/settings/updated',
    params: {
      threadId,
      threadSettings: {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        collaborationMode: { mode: 'default', settings: { model } },
        cwd: '/native/project',
        effort,
        model,
        modelProvider: 'openai',
        sandboxPolicy: { type: 'dangerFullAccess' },
      },
    },
  };

  contract.notification(message);

  return message;
}

/** a `thread/read` result for a spawned child, validated against the pinned protocol schema. */
export function childRead(
  model: string | null,
  reasoningEffort: string | null,
): { result: unknown } {
  const result = {
    thread: {
      agentRole: 'explorer',
      cliVersion: '0.172.0',
      createdAt: 1,
      cwd: '/native/project',
      ephemeral: false,
      id: 'child',
      model,
      modelProvider: 'openai',
      parentThreadId: 'native-thread',
      preview: '',
      projectId: null,
      reasoningEffort,
      sessionId: 'native-thread',
      source: {
        subAgent: {
          thread_spawn: {
            agent_path: '/root/inspect_source',
            depth: 1,
            parent_thread_id: 'native-thread',
          },
        },
      },
      status: { type: 'idle' },
      turns: [],
      updatedAt: 1,
    },
  };

  contract.threadRead(result);

  return { result };
}

/** the parent's report that it spawned `child` with a resolved model and effort, validated against the pinned protocol schema. */
export function spawned(
  child: string,
  model: string,
  reasoningEffort: string,
): RpcMessage {
  const message = {
    method: 'item/completed',
    params: {
      threadId: 'native-thread',
      turnId: 'turn-1',
      completedAtMs: 1,
      item: {
        type: 'subAgentActivity',
        id: `spawn-${child}`,
        kind: 'started',
        agentThreadId: child,
        agentPath: '/root/inspect_source',
        model,
        reasoningEffort,
      },
    },
  };

  contract.notification(message);

  return message;
}

/** a turn start on `threadId`, validated against the pinned protocol schema. */
export function turnStarted(threadId: string, turnId: string): RpcMessage {
  const message = {
    method: 'turn/started',
    params: {
      threadId,
      turn: {
        id: turnId,
        items: [],
        itemsView: 'notLoaded',
        status: 'inProgress',
        error: null,
        startedAt: 1,
        completedAt: null,
        durationMs: null,
      },
    },
  };

  contract.notification(message);

  return message;
}
