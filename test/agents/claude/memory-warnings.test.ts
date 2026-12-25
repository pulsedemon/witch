import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { memoryWarnings } from '../../../src/agents/claude/memory-warnings.js';
import { hookSession } from '../../fixtures/claude-hooks.js';
import { scratch } from '../../fixtures/scratch.js';

const lockfile = '---\nwarn-path: **/pnpm-lock.yaml\n---\nlet pnpm write it\n';

test('a matching call is refused once with the note, and its retry runs even with reordered input keys, while different content is refused again', async () => {
  const memory = await scratch('witch-claude-warnings-');
  await writeFile(join(memory, 'lock.md'), lockfile);
  const s = await hookSession({ memoryDirectories: [memory] });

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

test.for(['Bash', 'PowerShell', 'Monitor'])(
  'a command warning refuses a matching %s command',
  async (tool_name) => {
    const memory = await scratch('witch-claude-warnings-');

    await writeFile(
      join(memory, 'push.md'),
      '---\nwarn-command: ^git push\n---\nreview first\n',
    );

    const s = await hookSession({ memoryDirectories: [memory] });

    try {
      const refused = (await s.preToolUse(1, {
        tool_name,
        tool_input: { command: 'git push' },
      })) as { hookSpecificOutput: Record<string, string> };

      assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      await s.agent.close();
    }
  },
);

test('an invalid trigger is reported as context without refusing the call', async () => {
  const memory = await scratch('witch-claude-warnings-');
  await writeFile(join(memory, 'bad.md'), '---\nwarn-command: ([bad\n---\nx\n');
  const s = await hookSession({ memoryDirectories: [memory] });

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
  const s = await hookSession({ memoryDirectories: [memory] });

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

  const bare = await hookSession({ memoryDirectories: [] });

  try {
    assert.equal(bare.matchers.length, 1);
  } finally {
    await bare.agent.close();
  }
});

test('a call cancelled while its warning loads spends none, so its live retry is refused with it', async () => {
  const memory = await scratch('witch-claude-warnings-');
  await writeFile(join(memory, 'lock.md'), lockfile);
  const warn = memoryWarnings({ memoryDirectories: [memory], cwd: '/repo' })!;

  const write = {
    hook_event_name: 'PreToolUse',
    cwd: '/repo',
    tool_name: 'Write',
    tool_input: { file_path: '/repo/pnpm-lock.yaml', content: 'x' },
  } as never;

  const cancelled = new AbortController();
  const answer = warn(write, undefined, { signal: cancelled.signal });
  cancelled.abort();
  assert.deepEqual(await answer, {});

  const retry = (await warn(write, undefined, {
    signal: new AbortController().signal,
  })) as { hookSpecificOutput?: { permissionDecision?: string } };

  assert.equal(retry.hookSpecificOutput?.permissionDecision, 'deny');
});
