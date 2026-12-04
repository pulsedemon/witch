import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import { git } from '../../fixtures/git.js';
import { repositoryRead } from '../../fixtures/repository.js';
import { pullRequest } from '../../fixtures/merged.js';
import { Workspace } from '../../../src/memory/workspace.js';
import {
  fixture,
  notices,
  readRecord,
  unitFixture,
} from '../../fixtures/coordinator.js';
import { until } from '../../fixtures/within.js';

test('compaction stays pending and delivery owns its queue through a quiet reservation', async (t) => {
  const { coordinator: c, a } = await unitFixture();
  t.onTestFinished(() => c.close());
  const release = c.reserveSource();
  await c.send('held');
  assert.deepEqual(c.snapshot.queue, ['held']);
  assert.equal(c.snapshot.queueOwned, true);
  const compact = c.compact();
  await setImmediate();
  assert.equal(c.snapshot.pendingCompaction, true);
  assert.deepEqual(a.compactions, []);
  assert.equal(a.inputs.length, 0);
  release();
  assert.equal(await compact, true);

  await until(
    'held prompt delivered',
    () => a.inputs.length === 1 && c.snapshot.phase === 'idle',
  );

  assert.equal(a.compactions.length, 1);
  assert.equal(a.inputs[0]?.prompt, 'held');
});

test('Escape leaves the held prompt with the composer and cancels pending compaction', async (t) => {
  const { coordinator: c, a } = await unitFixture();
  t.onTestFinished(() => c.close());
  const release = c.reserveSource();
  await c.send('first');
  const compact = c.compact();
  await setImmediate();
  await c.interrupt();
  assert.equal(await compact, false);
  assert.equal(c.snapshot.queueOwned, false);
  assert.deepEqual(c.unqueue(c.snapshot.conversation!.id, 'first'), ['first']);
  await c.send('second');
  assert.equal(c.snapshot.queueOwned, true);
  release();
  await until('post-stop submission', () => a.inputs.length === 1);

  assert.deepEqual(
    a.inputs.map(({ prompt }) => prompt),
    ['second'],
  );

  assert.deepEqual(a.compactions, []);
});

test('the model picker and cross-runtime choice stay available while a same-runtime choice waits', async (t) => {
  const { coordinator: c, a, b } = await unitFixture();
  t.onTestFinished(() => c.close());
  await c.send('completed work');
  const release = c.reserveSource();
  assert.equal(await c.refreshModels(), true);
  const choice = { agent: 'a', id: 'a-big' };
  const selecting = c.selectModel(choice);
  await setImmediate();
  assert.deepEqual(c.snapshot.pendingModel, choice);
  release();
  await selecting;
  assert.equal(c.snapshot.native?.model, 'a-big');
  const next = c.reserveSource();
  release();
  assert.equal(c.snapshot.sourceReserved, true);
  await c.selectModel({ agent: 'b', id: 'b-model' });
  assert.equal(c.snapshot.conversation?.agent, 'b');

  assert.deepEqual(
    a.inputs.map(({ prompt }) => prompt),
    ['completed work'],
  );

  assert.equal(b.inputs.length, 0);
  await c.send('later');
  next();

  await until(
    'destination received the next prompt',
    () => b.inputs.length === 1,
  );

  assert.match(b.inputs[0]!.context!, /completed work/);
});

test('an interrupted task continues on the chosen runtime after the reserved memory is free', async (t) => {
  const { coordinator: c, a, b } = await unitFixture();
  t.onTestFinished(() => c.close());
  a.failNext = true;
  await c.send('unfinished request');
  const release = c.reserveSource();
  const selecting = c.selectModel({ agent: 'b', id: 'b-model' });

  try {
    await until(
      'destination activated',
      () => c.snapshot.conversation?.agent === 'b',
    );

    assert.equal(b.inputs.length, 0);
  } finally {
    release();
  }

  await selecting;
  assert.match(b.inputs[0]?.context ?? '', /unfinished request/);
  assert.match(b.inputs[0]?.prompt ?? '', /Continue the task/);

  assert.deepEqual(
    a.inputs.map(({ prompt }) => prompt),
    ['unfinished request'],
  );
});

test('close waits for native shutdown before publishing accepted memory', async (t) => {
  const { coordinator: c, a, memory, workspace } = await fixture();
  t.onTestFinished(() => c.close());
  const w = workspace();
  await w.ensureWorktree();
  await writeFile(join(w.root, 'accepted.md'), 'accepted\n');
  await w.commit('accepted notes');
  const before = await memory.resolve('main');
  const session = a.sessions.at(-1)!.session;
  const close = session.close.bind(session);
  const entered = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  const statuses: boolean[] = [];
  const status = Workspace.prototype.status;

  vi.spyOn(Workspace.prototype, 'status').mockImplementation(function (
    this: Workspace,
  ) {
    statuses.push(session.closed);

    return status.call(this);
  });

  session.close = async (options) => {
    entered.resolve();
    await allow.promise;
    await close(options);
  };

  const release = c.reserveSource();
  const interrupt = session.interrupt.bind(session);

  session.interrupt = async (options) => {
    release();
    await interrupt(options);
  };

  const closing = c.close();

  try {
    await entered.promise;
    assert.equal(await memory.resolve('main'), before);
    assert.deepEqual(statuses, []);
  } finally {
    allow.resolve();
    await closing;
  }

  assert.deepEqual(statuses, [true]);

  assert.equal(
    await memory.git(memory.root, ['show', 'main:accepted.md']),
    'accepted\n',
  );
});

test('edits and restores wait without publishing reserved memory', async (t) => {
  const { coordinator: c, memory } = await fixture(async (file) => {
    await writeFile(file, 'edited while free\n');
  });

  t.onTestFinished(() => c.close());
  const path = 'global/MEMORY.md';
  const first = c.reserveSource();
  const before = await memory.resolve('main');
  const editing = c.editMemory(path);

  await until(
    'edit pending',
    () => c.snapshot.pendingMemory?.action === 'edit',
  );

  assert.equal(await memory.resolve('main'), before);
  first();
  await editing;
  const edited = await memory.resolve('main');

  assert.equal(
    await memory.git(memory.root, ['show', `main:${path}`]),
    'edited while free\n',
  );

  const second = c.reserveSource();
  const restoring = c.restoreMemory(path, before);

  await until(
    'restore pending',
    () => c.snapshot.pendingMemory?.action === 'restore',
  );

  assert.equal(await memory.resolve('main'), edited);
  second();
  await restoring;

  assert.equal(
    await memory.git(memory.root, ['show', `main:${path}`]),
    await memory.git(memory.root, ['show', `${before}:${path}`]),
  );
});

test('source-owned memory stays untouched through recovery requests and a new native cycle', async (t) => {
  const { coordinator: c, a, workspace, root } = await fixture();
  t.onTestFinished(() => c.close());
  const w = workspace();
  await w.ensureWorktree();
  const enter = a.sessions.at(-1)!.options.onEvent;
  const release = c.reserveSource();
  enter({ type: 'running', running: true });
  await writeFile(join(w.root, 'partial.md'), 'partial');
  enter({ type: 'running', running: false, run: 'completed' });

  for (const decision of ['accept', 'discard', 'keep'] as const)
    await assert.rejects(c.recoverMemory(decision), /reserved source/);

  const editing = c.editMemory();
  const cancelled = assert.rejects(editing, /ended without saving/);
  assert.equal(c.snapshot.pendingMemory?.action, 'edit');
  release();
  await cancelled;
  assert.equal(await w.isDirty(), true);
  await c.close();

  assert.equal(
    (await readRecord(root, c.snapshot.conversation!.id)).notesRun,
    undefined,
  );
});

test('releasing a quiet source wakes a waiting merge cleanup without a repository update', async (t) => {
  const { coordinator, project } = await fixture();
  t.onTestFinished(() => coordinator.close());
  await git(project, 'init', '-q', '-b', 'feat/x');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
  const release = coordinator.reserveSource();

  const read = repositoryRead({
    pullRequest: pullRequest('0'.repeat(40)),
  }) as Repository;

  let reads = 0;

  const repository = {
    get snapshot() {
      reads++;

      return read;
    },
    subscribe: () => () => {},
    unfollow: () => {},
  };

  const cleanup = vi.spyOn(coordinator, 'cleanUpMerge');
  const stop = watchMerges(repository, coordinator);

  try {
    await until('watch checked the merged branch', () => reads > 0);
    assert.equal(cleanup.mock.calls.length, 0);
    release();

    await until('cleanup result', () =>
      notices(coordinator).some((notice) =>
        notice.includes("feat/x's last commit isn't the one it merged"),
      ),
    );

    assert.equal(cleanup.mock.calls.length, 1);
  } finally {
    stop();
  }
});
