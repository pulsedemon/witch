import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'vitest';
import { result, state } from '../../fixtures/claude-background.js';
import { publishOutside } from '../../fixtures/coordinator-memory.js';
import { idleClaude } from '../../fixtures/idle-claude.js';

test('a self-started run whose save conflicts with another conversation tells the agent at its next tool call and at its --review request', async (context) => {
  const f = await idleClaude(context);
  const note = join(f.notes, 'brew.md');
  await f.run();
  await writeFile(note, 'mine\n');
  await publishOutside(f, { [relative(f.workspace.root, note)]: 'theirs\n' });
  await f.emit(result('Saved.'), state('idle'));

  await f.eventually(
    'recovery',
    () => f.coordinator.snapshot.phase === 'recovery',
  );

  assert.equal(f.coordinator.snapshot.recovery?.kind, 'conflict');
  const told = `Witch couldn't publish your memory notes: they conflict with another conversation's. Conflicting paths, as a JSON array: ${JSON.stringify([note])}. Your user settles this in Witch's memory recovery, and until then Witch runs no turn and takes no /review request in this conversation. Write no memory notes meanwhile, leave commits that need a /review unpushed without requesting one again, finish the work that needs neither, and say in your reply that memory recovery blocks the rest.`;
  const call = { tool_name: 'Bash', tool_input: { command: 'pwd' } };
  await f.emit(state('running'));

  assert.deepEqual(await f.preToolUse(call), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${told} Witch refused this call once to tell you. Repeat it if it still applies.`,
    },
  });

  assert.deepEqual(await f.preToolUse(call), {});

  assert.throws(() => f.coordinator['delivery'].requestReview('plan.md'), {
    message: told,
  });

  await f.emit(result('Waiting.'), state('idle'));

  await f.eventually(
    'the run to end',
    () => !f.coordinator.snapshot.nativeRunning,
  );

  await f.coordinator.recoverMemory('keep');
  assert.equal(f.coordinator.snapshot.recovery, undefined);
  await f.run();
  assert.deepEqual(await f.preToolUse(call), {});
});
