import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { sameProject } from '../../src/core/answer-project.js';
import type { MemoryScope } from '../../src/memory/memory.js';
import { transactionBudget } from '../../src/persistence/coordination.js';

const scope = (project: string): MemoryScope => ({ global: 'global', project });

test('a lookup that ignores its signal still answers no once the budget runs out', async () => {
  const budget = new AbortController();

  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValue(budget.signal);

  // a stalled realpath or lstat never sees the signal Git gets
  const stalled = Promise.withResolvers<MemoryScope>();
  const memory = { scopePaths: () => stalled.promise };
  const stop = new AbortController().signal;
  const check = sameProject(memory, '/repo', 'p', stop);
  assert.deepEqual(timeout.mock.calls, [[transactionBudget]]);
  budget.abort();
  assert.equal(await check, false);
  stalled.reject(new Error('late failure'));
});

test('a stop answers no while the lookup is still running', async () => {
  const stop = new AbortController();
  const memory = { scopePaths: () => new Promise<MemoryScope>(() => {}) };
  const check = sameProject(memory, '/repo', 'p', stop.signal);
  stop.abort();
  assert.equal(await check, false);
});

test('a lookup compares the project and passes on a failure it was not stopped for', async () => {
  const stop = new AbortController().signal;
  const memory = { scopePaths: async () => scope('p') };
  assert.equal(await sameProject(memory, '/repo', 'p', stop), true);
  assert.equal(await sameProject(memory, '/repo', 'q', stop), false);

  const failing = {
    scopePaths: async (): Promise<MemoryScope> => {
      throw new Error('fatal: not a git repository');
    },
  };

  await assert.rejects(
    sameProject(failing, '/repo', 'p', stop),
    /not a git repository/,
  );
});
