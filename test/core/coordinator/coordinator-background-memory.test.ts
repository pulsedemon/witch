import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agents/types.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import { main } from '../../../src/memory/names.js';
import { PromptDelivery } from '../../../src/core/prompt-delivery.js';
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
async function idleClaude(editFile?: (file: string) => Promise<void>) {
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

  const coordinator = new Coordinator(
    store,
    memory,
    [{ adapter: source.adapter, executable: '/fake/claude' }],
    undefined,
    editFile,
  );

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
    children: source.children,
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

test('a prompt sent while Claude runs on its own waits for that run and its saved notes', async () => {
  const f = await idleClaude();

  try {
    const before = await f.published();
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    await f.coordinator.send('During the run');
    assert.equal(f.coordinator.snapshot.queueOwned, true);
    assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal((await f.inputs()).length, 1);
    const publish = Workspace.prototype.publish;
    const publishing = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();

    vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
      async function (this: Workspace) {
        publishing.resolve();
        await released.promise;

        return publish.call(this);
      },
    );

    await f.emit(result('Saved.'), state('idle'));

    try {
      await within(publishing.promise, 5000, 'the save publishing');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await f.inputs()).length, 1);
    } finally {
      released.resolve();
    }

    await until('delivered', async () => (await f.inputs()).length === 2);
    assert.notEqual(await f.published(), before);

    assert.equal(
      (
        await f.memory.git(f.memory.root, ['log', '-1', '--format=%s', main])
      ).trim(),
      'chore(memory): save claude notes',
    );

    const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

    await f.emit(
      state('running'),
      lifecycle(uuid, 'started'),
      result('Answered.', [uuid]),
      state('idle'),
    );

    await until('idle', () => f.coordinator.snapshot.phase === 'idle');
    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test('a prompt held by a run that fails is delivered once the run ends', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    void f.coordinator.send('During the run');
    await until('held', () => f.coordinator.snapshot.queueOwned);
    await f.emit(failed, state('idle'));
    await until('delivered', async () => (await f.inputs()).length === 2);
  } finally {
    await f.coordinator.close();
  }
});

test('a prompt sent after a failed turn and held by a run runs without being sent again', async () => {
  const f = await idleClaude();

  try {
    const first = f.coordinator.send('Fails');
    await until('first input', async () => (await f.inputs()).length === 2);
    const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

    await f.emit(
      state('running'),
      lifecycle(uuid, 'started'),
      { ...failed, user_message_uuids: [uuid] },
      state('idle'),
    );

    await first;
    await f.run();
    void f.coordinator.send('After the failure');
    await until('held', () => f.coordinator.snapshot.queueOwned);
    await f.emit(result('Done.'), state('idle'));
    await until('delivered', async () => (await f.inputs()).length === 3);
  } finally {
    await f.coordinator.close();
  }
});

test('an interrupt leaves a prompt a run held for the next submission', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    void f.coordinator.send('During the run');
    await until('held', () => f.coordinator.snapshot.queueOwned);
    await f.coordinator.interrupt();
    assert.equal(f.coordinator.snapshot.queueOwned, false);
    await f.emit(result('Done.'), state('idle'));
    // a later run's save ends an operation, which wakes delivery
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by a later run\n');
    await f.emit(result('Saved.'), state('idle'));

    await until(
      'later save',
      async () => f.coordinator.snapshot.phase === 'idle' && !(await f.dirty()),
      500,
    );

    assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
    assert.equal((await f.inputs()).length, 1);
    void f.coordinator.send('Again');
    await until('resubmitted', async () => (await f.inputs()).length === 2);
    assert.match(JSON.stringify((await f.inputs())[1]), /During the run/);
  } finally {
    await f.coordinator.close();
  }
});

test('a prompt held by a run whose process exits runs once on a new Claude session', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    await f.coordinator.send('During the run');
    assert.equal(f.coordinator.snapshot.queueOwned, true);
    f.children[0]!.kill();
    await until('new session', () => f.children.length === 2);
    await until('delivered', async () => (await f.inputs()).length === 2);
    const [, input] = (await f.inputs()) as { message: { content: string } }[];
    assert.match(input!.message.content, /During the run$/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await f.inputs()).length, 2);
  } finally {
    await f.coordinator.close();
  }
});

test('an error reported while a run holds a prompt keeps the prompt from replaying', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    await f.coordinator.send('During the run');
    assert.equal(f.coordinator.snapshot.queueOwned, true);
    f.coordinator.report(new Error('Reported during the run'));
    assert.equal(f.coordinator.snapshot.queueOwned, false);
    await f.emit(result('Done.'), state('idle'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await f.inputs()).length, 1);
    assert.equal(f.coordinator.snapshot.error, 'Reported during the run');
    assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  } finally {
    await f.coordinator.close();
  }
});

test('an error reported while a held prompt is still being admitted keeps it from replaying', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    const sending = f.coordinator.send('During the run');
    f.coordinator.report(new Error('Reported during admission'));
    await sending;
    await f.emit(result('Done.'), state('idle'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await f.inputs()).length, 1);
    assert.equal(f.coordinator.snapshot.error, 'Reported during admission');
  } finally {
    await f.coordinator.close();
  }
});

test('an error that replaces an earlier one keeps a held prompt from replaying', async () => {
  const f = await idleClaude();

  try {
    f.coordinator.report(new Error('Earlier'));
    await f.run();
    await f.coordinator.send('During the run');
    f.coordinator.report(new Error('Later'));
    await f.emit(result('Done.'), state('idle'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await f.inputs()).length, 1);
    assert.equal(f.coordinator.snapshot.error, 'Later');
  } finally {
    await f.coordinator.close();
  }
});

test('an interrupt while a held prompt is still being admitted leaves it for the next submission', async () => {
  const f = await idleClaude();

  try {
    await f.run();
    const sending = f.coordinator.send('During the run');
    const interrupted = f.coordinator.interrupt();
    await sending;
    await interrupted;
    assert.equal(f.coordinator.snapshot.queueOwned, false);
    await f.emit(result('Done.'), state('idle'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await f.inputs()).length, 1);
    assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
    void f.coordinator.send('Again');
    await until('resubmitted', async () => (await f.inputs()).length === 2);
    assert.match(JSON.stringify((await f.inputs())[1]), /During the run/);
  } finally {
    await f.coordinator.close();
  }
});

test('an error reported before a held prompt finishes admission keeps it queued when the run ends first', async () => {
  const f = await idleClaude();
  const gate = Promise.withResolvers<void>();

  const steer = vi
    .spyOn(
      PromptDelivery.prototype as unknown as { steer(): Promise<boolean> },
      'steer',
    )
    .mockImplementationOnce(async () => {
      await gate.promise;

      return false;
    });

  try {
    await f.run();
    const sending = f.coordinator.send('During the run');
    await until('admitting', () => steer.mock.calls.length === 1);
    f.coordinator.report(new Error('Reported during admission'));
    await f.emit(result('Done.'), state('idle'));
    gate.resolve();
    await sending;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await f.inputs()).length, 1);
    assert.equal(f.coordinator.snapshot.error, 'Reported during admission');
  } finally {
    gate.resolve();
    await f.coordinator.close();
  }
});

test('a prompt submitted after an earlier error stays owned while a run holds it, then runs', async () => {
  const f = await idleClaude();

  try {
    f.coordinator.report(new Error('Earlier'));
    await f.run();
    await f.coordinator.send('After the error');
    assert.equal(f.coordinator.snapshot.queueOwned, true);
    await f.emit(result('Done.'), state('idle'));
    await until('delivered', async () => (await f.inputs()).length === 2);
  } finally {
    await f.coordinator.close();
  }
});

test('a memory edit requested while Claude Code runs on its own opens after that run saves its notes', async () => {
  const opened: string[] = [];

  const f = await idleClaude(async (file) => {
    opened.push(file);
    await writeFile(file, 'edited by the user\n');
  });

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    const editing = f.coordinator.editMemory();

    await until(
      'pending edit',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    assert.deepEqual(opened, []);
    await f.emit(result('Saved.'), state('idle'));
    await within(editing, 5000, 'the edit');
    assert.equal(opened.length, 1);

    assert.deepEqual(
      (await f.memory.git(f.memory.root, ['log', '-2', '--format=%s', main]))
        .trim()
        .split('\n'),
      ['chore(memory): save edited notes', 'chore(memory): save claude notes'],
    );

    const edited = await f.memory.git(f.memory.root, [
      'show',
      '--name-only',
      '--format=',
      main,
    ]);

    assert.doesNotMatch(edited, /brew\.md/);
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test('a memory restore requested while Claude Code runs on its own lands after that run saves its notes', async () => {
  let note = '';
  let edits = 0;

  const f = await idleClaude(async (file) => {
    note = file;
    await writeFile(file, `edit ${++edits} before the run\n`);
  });

  const subjects = async () =>
    (await f.memory.git(f.memory.root, ['log', '-2', '--format=%s', main]))
      .trim()
      .split('\n');

  try {
    await f.coordinator.editMemory();
    const first = await f.published();
    await f.coordinator.editMemory();
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    const restoring = f.coordinator.restoreMemory(note, first);

    await until(
      'pending restore',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    assert.equal((await subjects())[0], 'chore(memory): save edited notes');
    await f.emit(result('Saved.'), state('idle'));
    await within(restoring, 5000, 'the restore');
    const [restored, saved] = await subjects();
    assert.match(restored!, /^chore\(memory\): restore /);
    assert.equal(saved, 'chore(memory): save claude notes');

    assert.doesNotMatch(
      await f.memory.git(f.memory.root, [
        'show',
        '--name-only',
        '--format=',
        main,
      ]),
      /brew\.md/,
    );

    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test('a memory edit waiting on a run opens before the prompt that run held', async () => {
  const delivered: number[] = [];

  const f = await idleClaude(async (file) => {
    delivered.push((await f.inputs()).length);
    await writeFile(file, 'edited by the user\n');
  });

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    await f.coordinator.send('During the run');
    const editing = f.coordinator.editMemory();
    await f.emit(result('Saved.'), state('idle'));
    await within(editing, 5000, 'the edit');
    assert.deepEqual(delivered, [1]);
    await until('delivered', async () => (await f.inputs()).length === 2);
    const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

    await f.emit(
      state('running'),
      lifecycle(uuid, 'started'),
      result('Answered.', [uuid]),
      state('idle'),
    );

    await until('idle', () => f.coordinator.snapshot.phase === 'idle');
    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test('a second memory request while one waits on a run is refused and the first still opens', async () => {
  const opened: string[] = [];

  const f = await idleClaude(async (file) => {
    opened.push(file);
    await writeFile(file, 'edited by the user\n');
  });

  try {
    await f.run();
    const editing = f.coordinator.editMemory();

    await until(
      'pending edit',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    const { pendingMemory } = f.coordinator.snapshot;

    await assert.rejects(
      f.coordinator.editMemory('global/other.md'),
      /already waiting/,
    );

    assert.deepEqual(f.coordinator.snapshot.pendingMemory, pendingMemory);
    await f.emit(result('Done.'), state('idle'));
    await within(editing, 5000, 'the edit');
    assert.equal(opened.length, 1);
    assert.doesNotMatch(opened[0]!, /other\.md$/);
  } finally {
    await f.coordinator.close();
  }
});

test('a stop while a memory edit waits on a run cancels the edit without recovery', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    const editing = f.coordinator.editMemory();

    await until(
      'pending edit',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    await f.coordinator.interrupt();
    await assert.rejects(editing, /Memory edit canceled/);
    assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
    await f.emit(result('Done.'), state('idle'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(opened, []);
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test('a conversation switch while a memory edit waits on a run cancels the edit', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    await f.run();
    const editing = f.coordinator.editMemory();

    await until(
      'pending edit',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    const before = f.coordinator.snapshot.conversation!.id;
    const switching = f.coordinator.newConversation();
    await assert.rejects(editing, /Memory edit canceled/);
    await switching;
    assert.notEqual(f.coordinator.snapshot.conversation!.id, before);
    assert.deepEqual(opened, []);

    assert.doesNotMatch(
      await f.memory.git(f.memory.root, ['log', '--format=%s', main]),
      /save edited notes/,
    );
  } finally {
    await f.coordinator.close();
  }
});

test('a save that fails to publish while a memory edit waits cancels the edit and keeps the error', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  vi.spyOn(Workspace.prototype, 'publish').mockRejectedValueOnce(
    new Error('remote refused'),
  );

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');

    const canceled = assert.rejects(
      f.coordinator.editMemory(),
      /Memory edit canceled/,
    );

    await f.emit(result('Saved.'), state('idle'));
    await canceled;
    assert.deepEqual(opened, []);
    assert.match(f.coordinator.snapshot.error ?? '', /remote refused/);
  } finally {
    await f.coordinator.close();
  }
});

test('an error reported again with the same text while a memory edit waits cancels the edit', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    f.coordinator.report(new Error('Shown before the edit'));
    await f.run();
    const editing = f.coordinator.editMemory();

    await until(
      'pending edit',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    f.coordinator.report(new Error('Shown before the edit'));
    await assert.rejects(editing, /Memory edit canceled/);
    await f.emit(result('Done.'), state('idle'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(opened, []);
    assert.equal(f.coordinator.snapshot.error, 'Shown before the edit');
  } finally {
    await f.coordinator.close();
  }
});

test("a stop while a run's save stalls cancels a waiting memory edit before the save finishes", async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
    async function (this: Workspace) {
      publishing.resolve();
      await released.promise;

      return publish.call(this);
    },
  );

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    const editing = f.coordinator.editMemory();
    await f.emit(result('Saved.'), state('idle'));
    await within(publishing.promise, 5000, 'the save publishing');
    void f.coordinator.interrupt();

    await within(
      assert.rejects(editing, /Memory edit canceled/),
      5000,
      'the edit canceled',
    );

    assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
    released.resolve();
    await until('saved', () => f.coordinator.snapshot.phase !== 'running');
    assert.deepEqual(opened, []);
  } finally {
    released.resolve();
    await f.coordinator.close();
  }
});

test('a memory edit waiting on a run that fails with unsaved notes is canceled without recovery', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');

    const canceled = assert.rejects(
      f.coordinator.editMemory(),
      /run ended without saving its notes/,
    );

    await f.emit(failed, state('idle'));
    await canceled;
    assert.deepEqual(opened, []);
    assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal(f.coordinator.snapshot.recovery, undefined);
    assert.equal(await f.dirty(), true);
  } finally {
    await f.coordinator.close();
  }
});

test('closing the conversation cancels a memory edit waiting on a run', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    await f.run();
    const editing = f.coordinator.editMemory();

    await until(
      'pending edit',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    const canceled = assert.rejects(editing, /Memory edit canceled/);
    await f.coordinator.close();
    await canceled;
    assert.deepEqual(opened, []);
  } finally {
    await f.coordinator.close();
  }
});

test('a prompt held by a run after an earlier error still runs when a waiting memory edit is canceled', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    f.coordinator.report(new Error('Earlier'));
    await f.run();
    await f.coordinator.send('After the error');

    const canceled = assert.rejects(
      f.coordinator.editMemory(),
      /run ended without saving its notes/,
    );

    await f.emit(result('Done.'), state('idle'));
    await canceled;
    await until('delivered', async () => (await f.inputs()).length === 2);
    assert.deepEqual(opened, []);
  } finally {
    await f.coordinator.close();
  }
});

test('a listener cannot add a second memory request while the first one starts waiting', async () => {
  const f = await idleClaude(async () => {});

  try {
    await f.run();
    let second: Promise<void> | undefined;

    const unsubscribe = f.coordinator.subscribe(() => {
      second ??= f.coordinator.editMemory('global/other.md');
    });

    const editing = f.coordinator.editMemory();
    unsubscribe();
    await assert.rejects(second!, /already waiting/);
    assert.equal(f.coordinator.snapshot.pendingMemory?.note, undefined);
    const canceled = assert.rejects(editing, /Memory edit canceled/);
    await f.coordinator.interrupt();
    await canceled;
  } finally {
    await f.coordinator.close();
  }
});

test("a delivery hold taken while an older drain unwinds keeps a held prompt's wake for its release", async () => {
  const f = await idleClaude();

  const delivery = (
    f.coordinator as unknown as {
      delivery: { draining?: PromiseWithResolvers<void> };
    }
  ).delivery;

  try {
    f.coordinator.report(new Error('Earlier'));
    await f.run();
    await f.coordinator.send('After the error');
    const unwinding = Promise.withResolvers<void>();
    // a drain from before the run still unwinding as the run ends
    delivery.draining = unwinding;
    await f.emit(result('Done.'), state('idle'));
    const release = f.coordinator.holdPromptDelivery();
    delivery.draining = undefined;
    unwinding.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await f.inputs()).length, 1);
    release();
    await until('delivered', async () => (await f.inputs()).length === 2);
  } finally {
    await f.coordinator.close();
  }
});

test("a run that starts while an older drain unwinds keeps a held prompt's wake for that run's end", async () => {
  const f = await idleClaude();

  const delivery = (
    f.coordinator as unknown as {
      delivery: { draining?: PromiseWithResolvers<void> };
    }
  ).delivery;

  try {
    f.coordinator.report(new Error('Earlier'));
    await f.run();
    await f.coordinator.send('After the error');
    const unwinding = Promise.withResolvers<void>();
    // a drain from before the run still unwinding as the run ends
    delivery.draining = unwinding;
    await f.emit(result('Done.'), state('idle'));
    await f.run();
    delivery.draining = undefined;
    unwinding.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await f.inputs()).length, 1);
    await f.emit(result('Done again.'), state('idle'));
    await until('delivered', async () => (await f.inputs()).length === 2);
  } finally {
    await f.coordinator.close();
  }
});

test("a memory edit requested while a run's save is in flight waits for that save", async () => {
  const opened: string[] = [];

  const f = await idleClaude(async (file) => {
    opened.push(file);
    await writeFile(file, 'edited by the user\n');
  });

  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
    async function (this: Workspace) {
      publishing.resolve();
      await released.promise;

      return publish.call(this);
    },
  );

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    await f.emit(result('Saved.'), state('idle'));
    await within(publishing.promise, 5000, 'the save publishing');
    const editing = f.coordinator.editMemory();
    assert.notEqual(f.coordinator.snapshot.pendingMemory, undefined);
    assert.deepEqual(opened, []);
    released.resolve();
    await within(editing, 5000, 'the edit');
    assert.equal(opened.length, 1);

    assert.doesNotMatch(
      await f.memory.git(f.memory.root, [
        'show',
        '--name-only',
        '--format=',
        main,
      ]),
      /brew\.md/,
    );

    assert.equal(f.coordinator.snapshot.recovery, undefined);
  } finally {
    released.resolve();
    await f.coordinator.close();
  }
});

test('a prompt the run held whose admission ends under a delivery hold runs when the hold releases', async () => {
  const f = await idleClaude();
  const gate = Promise.withResolvers<void>();

  const steer = vi
    .spyOn(
      PromptDelivery.prototype as unknown as { steer(): Promise<boolean> },
      'steer',
    )
    .mockImplementationOnce(async () => {
      await gate.promise;

      return false;
    });

  try {
    f.coordinator.report(new Error('Earlier'));
    await f.run();
    const sending = f.coordinator.send('After the error');
    await until('admitting', () => steer.mock.calls.length === 1);
    const release = f.coordinator.holdPromptDelivery();
    await f.emit(result('Done.'), state('idle'));
    gate.resolve();
    await sending;
    assert.equal((await f.inputs()).length, 1);
    release();
    await until('delivered', async () => (await f.inputs()).length === 2);
  } finally {
    gate.resolve();
    await f.coordinator.close();
  }
});

test("a compaction requested while a run's save is in flight cancels a waiting memory edit", async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
    async function (this: Workspace) {
      publishing.resolve();
      await released.promise;

      return publish.call(this);
    },
  );

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');

    const canceled = assert.rejects(
      f.coordinator.editMemory(),
      /Memory edit canceled/,
    );

    await f.emit(result('Saved.'), state('idle'));
    await within(publishing.promise, 5000, 'the save publishing');
    const compacting = f.coordinator.compact();
    await canceled;
    assert.equal(f.coordinator.snapshot.pendingCompaction, true);
    assert.deepEqual(opened, []);
    released.resolve();
    await f.coordinator.interrupt();
    await compacting.catch(() => {});
  } finally {
    released.resolve();
    await f.coordinator.close();
  }
});

test("a memory edit requested after a run's save failed keeps the save's error", async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));
  const status = Workspace.prototype.status;
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let reads = 0;

  vi.spyOn(Workspace.prototype, 'commit').mockRejectedValueOnce(
    new Error('index.lock exists'),
  );

  try {
    // no notes, so the failed save settles idle with its error rather than in recovery
    await f.run();

    // settlement's read, after the failed commit is reported
    vi.spyOn(Workspace.prototype, 'status').mockImplementation(async function (
      this: Workspace,
    ) {
      if (++reads === 1) {
        reached.resolve();
        await released.promise;
      }

      return status.call(this);
    });

    await f.emit(result('Saved.'), state('idle'));
    await within(reached.promise, 5000, 'the save settling');
    assert.match(f.coordinator.snapshot.error ?? '', /index\.lock exists/);

    const canceled = assert.rejects(
      f.coordinator.editMemory(),
      /Memory edit canceled/,
    );

    released.resolve();
    await canceled;
    assert.deepEqual(opened, []);
    assert.match(f.coordinator.snapshot.error ?? '', /index\.lock exists/);
  } finally {
    released.resolve();
    await f.coordinator.close();
  }
});

test("a memory edit a listener requests on a failed save's idle publish keeps the save's error", async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));
  let requested: Promise<void> | undefined;

  vi.spyOn(Workspace.prototype, 'commit').mockRejectedValueOnce(
    new Error('index.lock exists'),
  );

  const unsubscribe = f.coordinator.subscribe(() => {
    const { phase, error } = f.coordinator.snapshot;

    if (requested || phase !== 'idle' || !error?.includes('index.lock exists'))
      return;

    requested = f.coordinator.editMemory();
    // asserted below; attached now so the refusal is never unhandled
    requested.catch(() => {});
  });

  try {
    // no notes, so the failed save settles idle with its error rather than in recovery
    await f.run();
    await f.emit(result('Saved.'), state('idle'));
    await until('the request', () => requested !== undefined);
    await assert.rejects(requested!, /Memory edit canceled/);
    assert.deepEqual(opened, []);
    assert.match(f.coordinator.snapshot.error ?? '', /index\.lock exists/);
  } finally {
    unsubscribe();
    await f.coordinator.close();
  }
});

test('a stop as a waiting memory restore is admitted leaves the note unrestored', async () => {
  let note = '';
  let edits = 0;

  const f = await idleClaude(async (file) => {
    note = file;
    await writeFile(file, `edit ${++edits} before the run\n`);
  });

  try {
    await f.coordinator.editMemory();
    const first = await f.published();
    await f.coordinator.editMemory();
    await f.run();

    const unsubscribe = f.coordinator.subscribe(() => {
      if (f.coordinator.snapshot.phase !== 'editing') return;

      unsubscribe();
      void f.coordinator.interrupt();
    });

    const restoring = f.coordinator.restoreMemory(note, first);

    await until(
      'pending restore',
      () => f.coordinator.snapshot.pendingMemory !== undefined,
    );

    await f.emit(result('Saved.'), state('idle'));
    await within(restoring, 5000, 'the restore');

    assert.doesNotMatch(
      await f.memory.git(f.memory.root, ['log', '-1', '--format=%s', main]),
      /restore/,
    );

    assert.equal(await readFile(note, 'utf8'), 'edit 2 before the run\n');
  } finally {
    await f.coordinator.close();
  }
});

test("a memory edit a listener requests as close interrupts a run's save is canceled", async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let closing = false;
  let requested: Promise<void> | undefined;

  vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
    async function (this: Workspace) {
      publishing.resolve();
      await released.promise;

      return publish.call(this);
    },
  );

  const unsubscribe = f.coordinator.subscribe(() => {
    if (!closing || requested) return;

    requested = f.coordinator.editMemory();
    // asserted below; attached now so the refusal is never unhandled
    requested.catch(() => {});
  });

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    await f.emit(result('Saved.'), state('idle'));
    await within(publishing.promise, 5000, 'the save publishing');
    closing = true;
    const closed = f.coordinator.close();
    assert.ok(requested);

    await within(
      assert.rejects(requested, /Memory edit canceled/),
      2000,
      'the request canceled',
    );

    assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
    released.resolve();
    await closed;
    assert.deepEqual(opened, []);
  } finally {
    unsubscribe();
    released.resolve();
    await f.coordinator.close();
  }
});

test("a memory edit requested once closing has begun during a run's save is refused at once", async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
    async function (this: Workspace) {
      publishing.resolve();
      await released.promise;

      return publish.call(this);
    },
  );

  try {
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
    await f.emit(result('Saved.'), state('idle'));
    await within(publishing.promise, 5000, 'the save publishing');
    const closing = f.coordinator.close();
    await assert.rejects(f.coordinator.editMemory());
    assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
    released.resolve();
    await closing;
    assert.deepEqual(opened, []);
  } finally {
    released.resolve();
    await f.coordinator.close();
  }
});

test('a memory edit waiting on a run that started with unsaved notes is canceled when its save ends in recovery', async () => {
  const opened: string[] = [];
  const f = await idleClaude(async (file) => void opened.push(file));

  try {
    await writeFile(join(f.notes, 'before.md'), 'left before the run\n');
    await f.run();

    const canceled = assert.rejects(
      f.coordinator.editMemory(),
      /Memory edit canceled$/,
    );

    await f.emit(result('Saved.'), state('idle'));
    await canceled;
    await until('recovery', () => f.coordinator.snapshot.phase === 'recovery');
    assert.deepEqual(opened, []);
  } finally {
    await f.coordinator.close();
  }
});
