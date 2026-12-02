import assert from 'node:assert/strict';
import { test } from 'vitest';
import { main } from '../../../src/memory/names.js';
import { fixture, unitFixture } from '../../fixtures/coordinator.js';
import { until, within } from '../../fixtures/within.js';

for (const window of ['beginActivity', 'prepareNote'] as const) {
  test(`an interrupt during ${window} stops the memory editor before it opens`, async (t) => {
    const signals: boolean[] = [];

    const { coordinator, memory } = await fixture(async (_path, signal) => {
      signals.push(signal.aborted);

      if (signal.aborted)
        throw new DOMException('Editing interrupted', 'AbortError');
    });

    t.onTestFinished(() => coordinator.close());

    const internals = coordinator as unknown as Record<string, unknown> & {
      workspace: Record<string, unknown>;
    };

    const target = window === 'beginActivity' ? internals : internals.workspace;

    const original = (target[window] as (...args: unknown[]) => unknown).bind(
      target,
    );

    target[window] = async (...args: unknown[]) => {
      await coordinator.interrupt();

      return original(...args);
    };

    await coordinator.editMemory();
    assert.deepEqual(signals, [true]);
    assert.equal(coordinator.snapshot.error, undefined);

    const subjects = await memory.git(memory.root, [
      'log',
      '--format=%s',
      main,
    ]);

    assert.ok(!subjects.includes('chore(memory): save edited notes'));
  });
}

test('a model choice that waits for a no-turn run cancels a memory edit waiting for the same run', async () => {
  const opened: string[] = [];

  const { coordinator, a } = await unitFixture(
    async (file) => void opened.push(file),
  );

  const source = a.sessions[0]!;

  try {
    source.options.onEvent({ type: 'running', running: true });
    const editing = coordinator.editMemory();

    await until(
      'pending edit',
      () => coordinator.snapshot.pendingMemory !== undefined,
    );

    const canceled = assert.rejects(editing, /Memory edit canceled/);
    const choosing = coordinator.selectModel({ agent: 'b', id: 'b-big' });
    await canceled;
    assert.notEqual(coordinator.snapshot.pendingModel, undefined);
    source.options.onEvent({ type: 'running', running: false });
    await within(choosing, 3000, 'the handoff');
    assert.equal(coordinator.snapshot.conversation!.agent, 'b');
    assert.deepEqual(opened, []);
  } finally {
    await coordinator.close();
  }
});
