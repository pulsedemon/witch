import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { AgentEvent, Subagent } from '../../../src/agents/types.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import { until } from '../../fixtures/within.js';

interface Registration {
  matcher?: string;
  hookCallbackIds: string[];
}

/** a background-mode session whose test sends native frames and hook callbacks as Claude Code would. */
async function session(options: { automaticCompaction?: true } = {}) {
  const events: AgentEvent[] = [];
  const { cwd, children, connect } = await launcher('background');

  const agent = await connect({
    onEvent: (event) => events.push(event),
    ...options,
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

  const hooks = (
    JSON.parse(await readFile(join(cwd, 'initialize.json'), 'utf8')) as {
      hooks?: Record<string, Registration[]>;
    }
  ).hooks;

  let requests = 0;

  /** sends a hook callback and returns the response the adapter wrote back. */
  const hook = async (event: string, input: object) => {
    const id = `hook-request-${++requests}`;

    await emit({
      type: 'control_request',
      request_id: id,
      request: {
        subtype: 'hook_callback',
        callback_id: hooks![event]![0]!.hookCallbackIds[0],
        input: {
          hook_event_name: event,
          session_id: 'session',
          transcript_path: '',
          cwd,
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

  const start = (id: string, run: string) =>
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: id,
      run_id: run,
      task_type: 'local_agent',
      description: `Task ${id}`,
    });

  const rows = (id: string): Subagent[] =>
    events.flatMap((event) =>
      event.type === 'subagent' && event.subagent.id === id
        ? [event.subagent]
        : [],
    );

  const current = (id: string) => rows(id).at(-1)!;

  return { agent, emit, hooks, hook, start, rows, current };
}

const tool = { tool_name: 'Read', tool_input: {}, tool_use_id: 'tool' };

test("a Claude task subagent's row shows the effort its own pre-tool and stop hooks report, without touching another row or deciding anything", async () => {
  const s = await session();

  try {
    assert.deepEqual(Object.keys(s.hooks!).sort(), [
      'PreToolUse',
      'SubagentStop',
    ]);

    await s.start('first', 'one');
    await s.start('second', 'one');

    assert.deepEqual(
      await s.hook('PreToolUse', {
        ...tool,
        agent_id: 'first',
        effort: { level: 'high' },
      }),
      {},
    );

    assert.equal(s.current('first').effort, 'high');
    assert.equal(s.current('second').effort, undefined);

    await s.emit({
      type: 'assistant',
      parent_tool_use_id: 'spawn-tool',
      agent_id: 'first',
      message: {
        id: 'first-message',
        type: 'message',
        role: 'assistant',
        model: 'child-model',
        content: [{ type: 'text', text: 'Reading.' }],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });

    assert.equal(s.current('first').report, 'Reading.');
    assert.equal(s.current('first').effort, 'high');
    const before = s.rows('first').length;

    await s.hook('PreToolUse', {
      ...tool,
      agent_id: 'first',
      effort: { level: 'high' },
    });

    assert.equal(s.rows('first').length, before);

    await s.hook('PreToolUse', {
      ...tool,
      agent_id: 'first',
      effort: { level: 'max' },
    });

    assert.equal(s.current('first').effort, 'max');

    assert.deepEqual(
      await s.hook('SubagentStop', {
        stop_hook_active: false,
        agent_id: 'second',
        agent_transcript_path: '',
        agent_type: 'general-purpose',
        effort: { level: 'low' },
      }),
      {},
    );

    assert.equal(s.current('second').effort, 'low');
    assert.equal(s.current('first').effort, 'max');
  } finally {
    await s.agent.close();
  }
});

test("a hook report from the main thread, without an effort, for no task or for an ended task changes no Claude subagent's row", async () => {
  const s = await session();

  try {
    await s.start('reader', 'one');
    const before = s.rows('reader').length;
    await s.hook('PreToolUse', { ...tool, effort: { level: 'max' } });
    await s.hook('PreToolUse', { ...tool, agent_id: 'reader' });

    await s.hook('PreToolUse', {
      ...tool,
      agent_id: 'unstarted',
      effort: { level: 'max' },
    });

    assert.equal(s.rows('reader').length, before);
    assert.equal(s.current('reader').effort, undefined);
    assert.deepEqual(s.rows('unstarted'), []);

    await s.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'reader',
      run_id: 'one',
      status: 'completed',
    });

    await s.hook('PreToolUse', {
      ...tool,
      agent_id: 'reader',
      effort: { level: 'max' },
    });

    assert.equal(s.current('reader').status, 'completed');
    assert.equal(s.current('reader').effort, undefined);
  } finally {
    await s.agent.close();
  }
});

test('a restarted Claude task subagent shows no effort until its new run reports one', async () => {
  const s = await session();

  try {
    await s.start('reader', 'one');

    await s.hook('PreToolUse', {
      ...tool,
      agent_id: 'reader',
      effort: { level: 'high' },
    });

    await s.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'reader',
      run_id: 'one',
      status: 'completed',
    });

    await s.start('reader', 'two');
    assert.equal(s.current('reader').status, 'running');
    assert.equal(s.current('reader').effort, undefined);
  } finally {
    await s.agent.close();
  }
});

test('a Claude session with automatic compaction keeps its compact session-start hook beside the effort hooks', async () => {
  const s = await session({ automaticCompaction: true });

  try {
    assert.deepEqual(Object.keys(s.hooks!).sort(), [
      'PreToolUse',
      'SessionStart',
      'SubagentStop',
    ]);

    assert.equal(s.hooks!.SessionStart![0]!.matcher, 'compact');
    await s.start('reader', 'one');

    await s.hook('PreToolUse', {
      ...tool,
      agent_id: 'reader',
      effort: { level: 'high' },
    });

    assert.equal(s.current('reader').effort, 'high');
  } finally {
    await s.agent.close();
  }
});
