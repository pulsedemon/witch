import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { confirmClaudeWarning } from '../../src/agents/claude/memory-warnings.js';
import { scratch } from '../fixtures/scratch.js';

const entry = fileURLToPath(
  new URL('../../src/cli/warning-hook.ts', import.meta.url),
);

function hook(
  state: string,
  cwd: string,
  notes: string,
  {
    toolCwd = cwd,
    runtime = 'codex',
    transcript,
  }: {
    toolCwd?: string;
    runtime?: string;
    transcript?: string;
  } = {},
) {
  return (
    name: string,
    input: object,
    toolUseId: string,
    turnId = 'current-turn',
  ) =>
    execFileSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        entry,
        runtime,
        state,
        cwd,
        notes,
      ],
      {
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: name,
          tool_input: input,
          cwd: toolCwd,
          tool_use_id: toolUseId,
          turn_id: turnId,
          transcript_path: transcript,
        }),
        cwd,
        encoding: 'utf8',
      },
    );
}

test('a native patch warns on a move destination before allowing the identical retry', async () => {
  const cwd = await scratch('warning-project-');
  const notes = await scratch('warning-notes-');
  const toolCwd = join(cwd, 'nested');
  await mkdir(toolCwd);

  await writeFile(
    join(notes, 'note.md'),
    '---\nwarn-path: nested/moved.txt\n---\nkeep the original name\n',
  );

  const transcript = join(cwd, 'rollout.jsonl');
  await writeFile(transcript, '');

  const run = hook(await scratch('warning-state-'), cwd, notes, {
    toolCwd,
    transcript,
  });

  const patch = {
    command: [
      '*** Begin Patch',
      '*** Add File: other.txt',
      '+other',
      '*** Update File: original.txt',
      '*** Move to: moved.txt',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n'),
  };

  const refusal = JSON.parse(
    run('apply_patch', patch, 'first'),
  ).hookSpecificOutput;

  assert.equal(refusal.permissionDecision, 'deny');
  assert.match(refusal.permissionDecisionReason, /keep the original name/);
  assert.match(refusal.additionalContext, /keep the original name/);

  const interrupted = JSON.parse(
    run('apply_patch', patch, 'interrupted'),
  ).hookSpecificOutput;

  assert.equal(interrupted.permissionDecision, 'deny');

  const record = (role: string) =>
    JSON.stringify({
      type: 'response_item',
      payload: {
        role,
        content: [{ type: 'input_text', text: refusal.additionalContext }],
      },
    }) + '\n';

  await appendFile(transcript, record('assistant'));

  assert.equal(
    JSON.parse(run('apply_patch', patch, 'assistant-echo')).hookSpecificOutput
      .permissionDecision,
    'deny',
  );

  await appendFile(transcript, record('developer'));
  assert.equal(run('apply_patch', patch, 'retry'), '');
  assert.equal(run('apply_patch', patch, 'new-call', 'new-turn'), '');

  const nextSession = hook(await scratch('warning-state-'), cwd, notes, {
    toolCwd,
    transcript,
  });

  assert.equal(
    JSON.parse(nextSession('apply_patch', patch, 'first')).hookSpecificOutput
      .permissionDecision,
    'deny',
  );
});

test('an invalid command trigger returns context without a permission decision', async () => {
  const cwd = await scratch('warning-project-');
  const notes = await scratch('warning-notes-');
  await writeFile(join(notes, 'note.md'), '---\nwarn-command: [\n---\n');
  const run = hook(await scratch('warning-state-'), cwd, notes);

  const { hookSpecificOutput } = JSON.parse(
    run('Bash', { command: 'ls' }, 'first'),
  );

  assert.match(hookSpecificOutput.additionalContext, /invalid warn-command/);
  assert.equal(hookSpecificOutput.permissionDecision, undefined);
});

test('an indented add header warns while an update context line with that spelling does not', async () => {
  const cwd = await scratch('warning-project-');
  const notes = await scratch('warning-notes-');

  await writeFile(
    join(notes, 'note.md'),
    '---\nwarn-path: generated.txt\n---\nuse the generator\n',
  );

  const transcript = join(cwd, 'rollout.jsonl');
  await writeFile(transcript, '');
  const run = hook(await scratch('warning-state-'), cwd, notes, { transcript });

  assert.equal(
    run(
      'apply_patch',
      {
        command: [
          '*** Begin Patch',
          '*** Update File: source.txt',
          '@@',
          ' *** Add File: generated.txt',
          '-old',
          '+new',
          '*** End Patch',
        ].join('\n'),
      },
      'context',
    ),
    '',
  );

  const { hookSpecificOutput } = JSON.parse(
    run(
      'apply_patch',
      {
        command: [
          '*** Begin Patch',
          '  *** Add File: generated.txt',
          '+new',
          '*** End Patch',
        ].join('\n'),
      },
      'add',
    ),
  );

  assert.equal(hookSpecificOutput.permissionDecision, 'deny');

  assert.match(
    hookSpecificOutput.permissionDecisionReason,
    /use the generator/,
  );
});

test('a Claude familiar retries only after the runtime delivers the hook denial', async () => {
  const cwd = await scratch('warning-project-');
  const notes = await scratch('warning-notes-');
  const state = await scratch('warning-state-');

  await writeFile(
    join(notes, 'note.md'),
    '---\nwarn-path: updated.txt\n---\ncheck the generated file\n',
  );

  const run = hook(state, cwd, notes, { runtime: 'claude' });
  const args = { file_path: join(cwd, 'updated.txt'), content: 'new' };
  const first = JSON.parse(run('Write', args, 'first')).hookSpecificOutput;
  const retry = JSON.parse(run('Write', args, 'retry')).hookSpecificOutput;
  assert.equal(first.permissionDecision, 'deny');
  assert.equal(retry.permissionDecision, 'deny');
  assert.match(retry.permissionDecisionReason, /check the generated file/);

  assert.match(
    retry.permissionDecisionReason,
    /Report stale or invalid notes to the owning session/,
  );

  assert.doesNotMatch(retry.permissionDecisionReason, /update or delete/);

  const frame = (refusedBy: string) => ({
    type: 'user',
    tool_result_meta: [{ id: 'retry', refused_by: refusedBy }],
    message: {
      content: [
        {
          type: 'tool_result',
          is_error: true,
          tool_use_id: 'retry',
          content: `PreToolUse:Write hook error: ${retry.permissionDecisionReason}`,
        },
      ],
    },
  });

  confirmClaudeWarning(state, frame('user'));

  assert.equal(
    JSON.parse(run('Write', args, 'unconfirmed')).hookSpecificOutput
      .permissionDecision,
    'deny',
  );

  confirmClaudeWarning(state, frame('hook'));
  assert.equal(run('Write', args, 'confirmed'), '');
});

test('a matching Codex call returns advisory context when a receipt cannot be tracked', async () => {
  const cwd = await scratch('warning-project-');
  const notes = await scratch('warning-notes-');

  await writeFile(
    join(notes, 'note.md'),
    '---\nwarn-command: ^ls$\n---\ncheck the working directory\n',
  );

  for (const transcript of [undefined, join(cwd, 'missing.jsonl'), cwd]) {
    const run = hook(await scratch('warning-state-'), cwd, notes, {
      transcript,
    });

    for (const id of ['first', 'retry']) {
      const { hookSpecificOutput } = JSON.parse(
        run('Bash', { command: 'ls' }, id),
      );

      assert.equal(hookSpecificOutput.permissionDecision, undefined);

      assert.match(
        hookSpecificOutput.additionalContext,
        /check the working directory/,
      );

      assert.doesNotMatch(
        hookSpecificOutput.additionalContext,
        /Witch refused this call/,
      );
    }
  }
});

test('an indented move header warns on its destination', async () => {
  const cwd = await scratch('warning-project-');
  const notes = await scratch('warning-notes-');

  await writeFile(
    join(notes, 'note.md'),
    '---\nwarn-path: moved.txt\n---\nkeep the original name\n',
  );

  const transcript = join(cwd, 'rollout.jsonl');
  await writeFile(transcript, '');
  const run = hook(await scratch('warning-state-'), cwd, notes, { transcript });

  const command = [
    '*** Begin Patch',
    '*** Update File: original.txt',
    '  *** Move to: moved.txt',
    '@@',
    '-old',
    '+new',
    '*** End Patch',
  ].join('\n');

  assert.equal(
    JSON.parse(run('apply_patch', { command }, 'move')).hookSpecificOutput
      .permissionDecision,
    'deny',
  );
});
