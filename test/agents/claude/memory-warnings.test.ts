import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { AgentEvent } from '../../../src/agents/types.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import { scratch } from '../../fixtures/scratch.js';
import { until } from '../../fixtures/within.js';

interface Registration {
  hookCallbackIds: string[];
}

/** a session with the given memory directories, whose test sends `PreToolUse` callbacks as Claude Code would. */
async function session(memoryDirectories: string[]) {
  const events: AgentEvent[] = [];
  const { cwd, children, connect } = await launcher('background');

  const agent = await connect({
    memoryDirectories,
    onEvent: (event) => events.push(event),
  });

  const emit = frameWriter(
    cwd,
    (name) =>
      events.some(
        (event) =>
          event.type === 'skills' &&
          event.skills.some((skill) => skill.name === name),
      ),
    children[0]!,
  );

  const matchers = (
    JSON.parse(await readFile(join(cwd, 'initialize.json'), 'utf8')) as {
      hooks: Record<string, Registration[]>;
    }
  ).hooks.PreToolUse!;

  let requests = 0;

  const preToolUse = async (matcher: number, input: object) => {
    const id = `hook-request-${++requests}`;

    await emit({
      type: 'control_request',
      request_id: id,
      request: {
        subtype: 'hook_callback',
        callback_id: matchers[matcher]!.hookCallbackIds[0],
        input: {
          hook_event_name: 'PreToolUse',
          session_id: 'session',
          transcript_path: '',
          cwd,
          tool_use_id: `tool-${requests}`,
          ...input,
        },
      },
    });

    let response: unknown;

    await until('hook response', async () => {
      response = (
        (await jsonLines(join(cwd, 'wire.jsonl'))) as {
          type: string;
          response?: { request_id: string; response?: unknown };
        }[]
      ).find(
        (line) =>
          line.type === 'control_response' && line.response?.request_id === id,
      )?.response?.response;

      return response !== undefined;
    });

    return response;
  };

  return { agent, events, emit, matchers, preToolUse };
}

const lockfile = '---\nwarn-path: **/pnpm-lock.yaml\n---\nlet pnpm write it\n';

test('a matching call is refused once with the note, and its retry runs even with reordered input keys, while different content is refused again', async () => {
  const memory = await scratch('witch-claude-warnings-');
  await writeFile(join(memory, 'lock.md'), lockfile);
  const s = await session([memory]);

  try {
    const write = {
      tool_name: 'Write',
      tool_input: { file_path: '/repo/pnpm-lock.yaml', content: 'x' },
    };

    const refused = (await s.preToolUse(1, write)) as {
      hookSpecificOutput: Record<string, string>;
    };

    assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');

    assert.match(
      refused.hookSpecificOutput.permissionDecisionReason!,
      new RegExp(
        `^Memory warning from ${join(memory, 'lock.md')} .*\\nlet pnpm write it\\n[^]*repeat the identical call to run it\\.$`,
      ),
    );

    assert.deepEqual(
      await s.preToolUse(1, {
        tool_name: 'Write',
        tool_input: { content: 'x', file_path: '/repo/pnpm-lock.yaml' },
      }),
      {},
    );

    const rewrite = (await s.preToolUse(1, {
      tool_name: 'Write',
      tool_input: { file_path: '/repo/pnpm-lock.yaml', content: 'y' },
    })) as { hookSpecificOutput: Record<string, string> };

    assert.equal(rewrite.hookSpecificOutput.permissionDecision, 'deny');

    const other = (await s.preToolUse(1, {
      tool_name: 'Edit',
      tool_input: { file_path: '/repo/pnpm-lock.yaml' },
    })) as { hookSpecificOutput: Record<string, string> };

    assert.equal(other.hookSpecificOutput.permissionDecision, 'deny');

    assert.deepEqual(
      await s.preToolUse(1, {
        tool_name: 'Bash',
        tool_input: { command: 'cat pnpm-lock.yaml' },
      }),
      {},
    );
  } finally {
    await s.agent.close();
  }
});

test('an invalid trigger is reported as context without refusing the call', async () => {
  const memory = await scratch('witch-claude-warnings-');
  await writeFile(join(memory, 'bad.md'), '---\nwarn-command: ([bad\n---\nx\n');
  const s = await session([memory]);

  try {
    assert.deepEqual(
      await s.preToolUse(1, {
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }),
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: `Memory note ${join(memory, 'bad.md')} has an invalid warn-command ([bad: Invalid regular expression: /([bad/: Unterminated character class. Fix or remove it.`,
        },
      },
    );
  } finally {
    await s.agent.close();
  }
});

test("warnings keep the subagent effort report and stay off a session without memory, such as a familiar's", async () => {
  const memory = await scratch('witch-claude-warnings-');
  await writeFile(join(memory, 'lock.md'), lockfile);
  const s = await session([memory]);

  try {
    await s.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task',
      run_id: 'run',
      task_type: 'local_agent',
      description: 'Task task',
    });

    await s.preToolUse(0, {
      tool_name: 'Read',
      tool_input: {},
      agent_id: 'task',
      effort: { level: 'low' },
    });

    assert.ok(
      s.events.some(
        (event) =>
          event.type === 'subagent' &&
          event.subagent.id === 'task' &&
          event.subagent.effort === 'low',
      ),
    );
  } finally {
    await s.agent.close();
  }

  const bare = await session([]);

  try {
    assert.equal(bare.matchers.length, 1);
  } finally {
    await bare.agent.close();
  }
});
