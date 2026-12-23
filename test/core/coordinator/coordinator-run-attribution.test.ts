import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { Workspace } from '../../../src/memory/workspace.js';
import { result, state } from '../../fixtures/claude-background.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';

/** the commit message recovery writes for notes it attributes to the agent of conversation `id`. */
const agentRecovery = (id: string) =>
  new RegExp(
    `^chore\\(memory\\): recover claude changes\\n\\nconversation: ${id}\\nturn: [0-9a-f-]{36}$`,
  );

const manualRecovery =
  'chore(memory): recover manual changes\n\nconversation: manual\nturn: manual';

test("a failed run's notes accepted in recovery after a restart are the agent's", async (context) => {
  const f = await idleClaude(context);
  const id = f.coordinator.snapshot.conversation!.id;
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written before a failure\n');
  await f.emit(failed, state('idle'));
  const resumed = await f.reopen();
  assert.equal(resumed.snapshot.recovery?.kind, 'pending');
  await resumed.recoverMemory('accept');
  assert.match(await f.recovered(), agentRecovery(id));
});

test("a run whose Claude exits before reporting leaves notes recovery commits as the agent's", async (context) => {
  const f = await idleClaude(context);
  const id = f.coordinator.snapshot.conversation!.id;
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written before the exit\n');
  f.child.kill();
  await f.eventually('run ended', () => !f.coordinator.snapshot.nativeRunning);
  const resumed = await f.reopen();
  assert.equal(resumed.snapshot.recovery?.kind, 'pending');
  await resumed.recoverMemory('accept');
  assert.match(await f.recovered(), agentRecovery(id));
});

test("a successful run's notes whose save a stop vetoes are recovered as the agent's", async (context) => {
  const f = await idleClaude(context);
  const id = f.coordinator.snapshot.conversation!.id;
  const commit = Workspace.prototype.commit;
  const committing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  vi.spyOn(f.workspace, 'commit').mockImplementationOnce(async function (
    this: Workspace,
    ...args: Parameters<Workspace['commit']>
  ) {
    committing.resolve();
    await released.promise;

    return commit.apply(this, args);
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => committing.promise);
  await f.coordinator.interrupt();
  released.resolve();

  await f.eventually(
    'recovery',
    () => f.coordinator.snapshot.phase === 'recovery',
  );

  await f.coordinator.recoverMemory('accept');
  assert.match(await f.recovered(), agentRecovery(id));
});

test("notes from a run that starts while recovery holds an earlier run's notes are recovered as manual", async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await writeFile(join(f.notes, 'first.md'), 'written by the first run\n');
  await f.emit(failed, state('idle'));
  await f.coordinator.send('Next');
  assert.equal(f.coordinator.snapshot.phase, 'recovery');
  const before = await f.published();
  await f.emit(state('running'));
  await writeFile(join(f.notes, 'second.md'), 'written by the second run\n');
  await f.emit(failed, state('idle'));
  await f.coordinator.recoverMemory('accept');
  assert.equal(await f.published(), before);

  assert.match(
    f.coordinator.snapshot.recovery!.diff,
    /written by the second run/,
  );

  await f.coordinator.recoverMemory('accept');
  assert.equal(await f.recovered(), manualRecovery);
});

test('a failed run that started with pending notes leaves them recovered as manual', async (context) => {
  const f = await idleClaude(context);
  await writeFile(join(f.notes, 'hand.md'), 'written by hand\n');
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.emit(failed, state('idle'));
  await f.coordinator.send('Next');
  assert.equal(f.coordinator.snapshot.phase, 'recovery');
  await f.coordinator.recoverMemory('accept');
  assert.equal(await f.recovered(), manualRecovery);
});

test("a run that starts while recovery commits an earlier run's notes leaves them pending as manual", async (context) => {
  const f = await idleClaude(context);
  const commit = Workspace.prototype.commitCaptured;
  await f.run();
  await writeFile(join(f.notes, 'first.md'), 'written by the first run\n');
  await f.emit(failed, state('idle'));
  await f.coordinator.send('Next');
  assert.equal(f.coordinator.snapshot.phase, 'recovery');
  const committed = Promise.withResolvers<void>();

  vi.spyOn(f.workspace, 'commitCaptured').mockImplementationOnce(
    async function (
      this: Workspace,
      ...args: Parameters<Workspace['commitCaptured']>
    ) {
      await f.emit(state('running'));

      await writeFile(
        join(f.notes, 'second.md'),
        'written by the second run\n',
      );

      return commit.apply(this, args).finally(committed.resolve);
    },
  );

  const before = await f.published();
  const accepting = f.coordinator.recoverMemory('accept');
  await f.reached(() => committed.promise);
  // the decision's settlement waits for the run that started under it
  await f.emit(failed, state('idle'));
  await f.reached(() => accepting);
  assert.equal(await f.published(), before);
  assert.equal(f.coordinator.snapshot.recovery?.kind, 'pending');
  await f.coordinator.recoverMemory('accept');
  assert.equal(await f.recovered(), manualRecovery);
});
