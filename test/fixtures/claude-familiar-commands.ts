import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import { familiarMarker } from '../../src/agents/familiar-report.js';
import { scratch } from './scratch.js';
import type { AgentEvent, TaskStatus } from '../../src/agents/types.js';
import {
  receiptFile,
  reviewDirectory,
} from '../../src/core/review/review-files.js';
import type { ReviewReceiptFile } from '../../src/core/review/review-files.js';

/** ClaudeCommands fed scripted native messages, with a familiar marker the test registers. */
export function commands(root?: string) {
  const binding = {
    directory: root ? join(root, 'control', 'familiars') : '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const events: AgentEvent[] = [];
  const outputs = new Map<string, string>();
  const stopped: string[] = [];
  const backgrounded: string[] = [];

  const control = {
    getTaskOutput: async (id: string): Promise<unknown> => ({
      output: outputs.get(id) ?? '',
    }),
    backgroundTasks: async (toolUse: string) => {
      backgrounded.push(toolUse);

      return true;
    },
    stopTask: async (id: string) => {
      stopped.push(id);
    },
  };

  const owner = new ClaudeCommands(
    control,
    binding,
    () => 'session',
    (id) => id === 'parent',
    (e) => events.push(e),
  );

  const emit = (fields: object) =>
    owner.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      ...fields,
    } as SDKMessage);

  const start = (
    id = 'review',
    runId: string | null = '2',
    background = true,
  ) =>
    emit({
      subtype: 'task_started',
      task_id: id,
      ...(runId && { run_id: runId }),
      task_type: 'local_bash',
      parent_task_id: 'parent',
      tool_use_id: `toolu_${id}`,
      description: id,
      is_backgrounded: background,
    });

  const marker = familiarMarker({
    version: 1,
    conversation: binding.conversation,
    activation: binding.activation,
    run,
  });

  const register = async (
    runtime: 'claude' | 'codex' = 'codex',
    planReview = false,
  ) => {
    const scope = planReview && root ? await reviewDirectory(root) : undefined;

    return owner.report(
      {
        kind: 'familiar-register',
        run,
        name: 'review',
        runtime,
        ...(planReview && { planReview: true }),
      },
      Date.now() + 5000,
      scope
        ? { cwd: scope.path, identity: scope.identity, scratch: scope.path }
        : undefined,
    );
  };

  const update = (
    sequence: number,
    status: TaskStatus = 'running',
    report = status === 'completed' ? 'Full report' : undefined,
    receipt?: ReviewReceiptFile,
    effort?: string,
  ) =>
    owner.report(
      {
        kind: 'familiar-update',
        run,
        sequence,
        progress: {
          status,
          tools: 3,
          model: 'observed',
          ...(effort && { effort }),
          report,
          receiptFile: receipt,
          notices: ['MCP down'],
        },
      },
      Date.now() + 5000,
    );

  const familiars = () =>
    events.flatMap((e) => (e.type === 'subagent' ? [e.subagent] : []));

  outputs.set('review', marker);

  return {
    binding,
    run,
    events,
    outputs,
    stopped,
    backgrounded,
    control,
    owner,
    emit,
    start,
    marker,
    register,
    update,
    familiars,
  };
}

export const completedReceipt = {
  status: 'completed',
  runtime: 'claude',
  model: 'observed',
  planSha256: 'a'.repeat(64),
  findings: [],
};

export const listedReview = {
  subtype: 'background_tasks_changed',
  tasks: [
    {
      task_id: 'review',
      run_id: '2',
      task_type: 'local_bash',
      description: 'review',
    },
  ],
};

/** a Claude plan review command whose wrapper staged a completed receipt. */
export async function stagedReview(listed = false) {
  const root = await scratch('witch-review-exit-');
  const f = commands(root);
  f.start('review', '2');

  if (listed) f.emit(listedReview);

  assert.equal((await f.register('claude', true)).kind, 'familiar-registered');
  const receipt = JSON.stringify(completedReceipt);
  const path = join(root, 'receipt.json');
  const file = await open(path, 'wx');

  try {
    await file.writeFile(receipt);
    await f.update(0, 'completed', receipt, await receiptFile(path, file));
  } finally {
    await file.close();
  }

  return f;
}
