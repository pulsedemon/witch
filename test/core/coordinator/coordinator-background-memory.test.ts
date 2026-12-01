import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agents/types.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import { main } from '../../../src/memory/names.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { StateStore } from '../../../src/persistence/store.js';
import { lifecycle, result, state } from '../../fixtures/claude-background.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import { seededMemory } from '../../fixtures/seeded-memory.js';
import { scratch } from '../../fixtures/scratch.js';
import { until, within } from '../../fixtures/within.js';

const failed = {
  ...result('Failed.'),
  subtype: 'error_during_execution',
  is_error: true,
  errors: ['Failed.'],
};

/** an idle conversation on the scripted Claude, after a first turn that wrote no notes. */
async function idleClaude() {
  const root = await scratch('witch-background-memory-');
  const project = join(root, 'project');
  await mkdir(project);
  const store = await StateStore.open(join(root, 'state'));
  const memory = await seededMemory(join(root, 'memory.git'));
  const source = await launcher('background');
  const events: AgentEvent[] = [];
  const connect = source.adapter.connect.bind(source.adapter);

  vi.spyOn(source.adapter, 'connect').mockImplementation((options) =>
    connect({
      ...options,
      onEvent: (event) => {
        events.push(event);
        options.onEvent(event);
      },
    }),
  );

  const coordinator = new Coordinator(store, memory, [
    { adapter: source.adapter, executable: '/fake/claude' },
  ]);

  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });

  const emit = frameWriter(
    source.cwd,
    (name) =>
      events.some(
        (event) => event.type === 'skills' && event.skills[0]?.name === name,
      ),
    source.children[0]!,
  );

  const initial = coordinator.send('Start the brew');

  await until('initial native result', () =>
    events.some(
      (event) =>
        event.type === 'skills' && event.skills[0]?.name === 'result-1',
    ),
  );

  await emit(state('idle'));
  await initial;

  // a run that starts while the first turn still settles is left for recovery
  await until(
    'idle after the first turn',
    () => coordinator.snapshot.phase === 'idle',
  );

  const [, notes] = await coordinator.memoryDirectories();
  const reads = vi.spyOn(Workspace.prototype, 'isDirty');

  /** starts a run with no turn open and waits for the coordinator's read of the worktree at its start. */
  const run = async () => {
    const read = reads.mock.calls.length;
    await emit(state('running'));

    await until(
      'start read',
      // vitest records an incomplete entry when the call starts
      () => reads.mock.settledResults[read]?.type === 'fulfilled',
      500,
    );
  };

  const published = () => memory.resolve(main);

  const dirty = async () =>
    (await memory.git(notes!, ['status', '--porcelain'])).trim() !== '';

  return {
    coordinator,
    memory,
    emit,
    run,
    notes: notes!,
    published,
    dirty,
    inputs: () => jsonLines(join(source.cwd, 'inputs.jsonl')),
  };
}

test('a run Claude Code starts on its own commits and publishes its notes when it ends successfully', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'saved by the brew report\n');
    await f.emit(result('Saved.'), state('idle'));
    // the save takes the phase as the run's idle arrives
    assert.equal(f.coordinator.snapshot.phase, 'running');

    await until(
      'saved note',
      () => f.coordinator.snapshot.phase === 'idle',
      500,
    );

    assert.equal(
      (
        await f.memory.git(f.memory.root, ['log', '-1', '--format=%s', main])
      ).trim(),
      'chore(memory): save claude notes',
    );

    const commit = await f.memory.git(f.memory.root, [
      'show',
      '--name-only',
      '--format=%b',
      main,
    ]);

    assert.match(
      commit,
      new RegExp(`conversation: ${f.coordinator.snapshot.conversation!.id}`),
    );

    assert.match(commit, /brew\.md/);
    assert.equal(await f.dirty(), false);
    assert.equal(f.coordinator.snapshot.recovery, undefined);
    const next = f.coordinator.send('Next');
    await until('next input', async () => (await f.inputs()).length === 2);
    const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

    await f.emit(
      state('running'),
      lifecycle(uuid, 'started'),
      result('Next answer.', [uuid]),
      state('idle'),
    );

    await within(next, 5000, 'next turn');
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test("a later successful run leaves a failed run's notes for recovery", async () => {
  const f = await idleClaude();

  try {
    const before = await f.published();
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written before a failure\n');
    await f.emit(failed, state('idle'));
    await f.run();
    await f.emit(result('Saved.'), state('idle'));
    await until('recovery', () => f.coordinator.snapshot.phase === 'recovery');
    assert.equal(await f.published(), before);
    assert.equal(await f.dirty(), true);
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'pending');

    assert.match(
      f.coordinator.snapshot.recovery.diff,
      /written before a failure/,
    );
  } finally {
    await f.coordinator.close();
  }
});

test('a run the user asked to stop keeps its notes for recovery', async () => {
  const f = await idleClaude();

  try {
    const before = await f.published();
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written after Escape\n');
    await f.coordinator.interrupt();
    await f.emit(result('Saved.'), state('idle'));
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal(await f.published(), before);
    assert.equal(await f.dirty(), true);
  } finally {
    await f.coordinator.close();
  }
});

test('a run that ends before its start read reports still saves its notes', async () => {
  const f = await idleClaude();
  const status = Workspace.prototype.status;
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  // the read sees the worktree before the note lands, and reports only after the run ends
  vi.spyOn(Workspace.prototype, 'status').mockImplementationOnce(
    async function (this: Workspace) {
      const result = await status.call(this);
      read.resolve();
      await release.promise;

      return result;
    },
  );

  try {
    await f.emit(state('running'));
    await read.promise;

    await writeFile(
      join(f.notes, 'brew.md'),
      'saved before the read reported\n',
    );

    await f.emit(result('Saved.'), state('idle'));
    assert.equal(f.coordinator.snapshot.phase, 'running');
    release.resolve();

    await until(
      'saved note',
      () => f.coordinator.snapshot.phase === 'idle',
      500,
    );

    assert.equal(
      (
        await f.memory.git(f.memory.root, ['log', '-1', '--format=%s', main])
      ).trim(),
      'chore(memory): save claude notes',
    );
  } finally {
    release.resolve();
    await f.coordinator.close();
  }
});

test('a run that starts while a save settles keeps the commit off main', async () => {
  const f = await idleClaude();
  const status = Workspace.prototype.status;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;

  try {
    const before = await f.published();
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'saved before another run\n');

    // the commit's own read comes first, then settlement's
    vi.spyOn(Workspace.prototype, 'status').mockImplementation(async function (
      this: Workspace,
    ) {
      if (++reads === 2) {
        reached.resolve();
        await release.promise;
      }

      return status.call(this);
    });

    await f.emit(result('Saved.'), state('idle'));
    await reached.promise;
    await f.emit(state('running'));
    release.resolve();
    await until('settled', () => f.coordinator.snapshot.phase === 'idle', 500);
    assert.equal(await f.published(), before);
    assert.equal(await f.dirty(), false);

    assert.equal(
      (await f.memory.git(f.notes, ['log', '-1', '--format=%s'])).trim(),
      'chore(memory): save claude notes',
    );
  } finally {
    release.resolve();
    await f.coordinator.close();
  }
});
