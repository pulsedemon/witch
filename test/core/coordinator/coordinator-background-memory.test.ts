import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { main } from '../../../src/memory/names.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { lifecycle, result, state } from '../../fixtures/claude-background.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';

test('a run Claude Code starts on its own commits and publishes its notes when it ends successfully', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'saved by the brew report\n');
  const phases: string[] = [];
  f.coordinator.subscribe(() => phases.push(f.coordinator.snapshot.phase));
  await f.emit(result('Saved.'), state('idle'));

  // the save takes the phase as the run's idle arrives, and can settle before the frame barrier does
  await f.eventually(
    'saved note',
    () => phases.includes('running') && f.coordinator.snapshot.phase === 'idle',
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
  assert.deepEqual(f.unsaved(), []);
  const next = f.coordinator.send('Next');
  await f.delivered(2, /Next/);
  const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

  await f.emit(
    state('running'),
    lifecycle(uuid, 'started'),
    result('Next answer.', [uuid]),
    state('idle'),
  );

  await next;
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal(f.coordinator.snapshot.recovery, undefined);
});

test('a successful run Claude Code starts on its own announces its completion until another run starts, unless its brew still runs', async (context) => {
  const f = await idleClaude(context);
  assert.equal(f.coordinator.snapshot.completedRun, undefined);
  await f.run();
  await f.emit(result('Done.'), state('idle'));

  // the next run reads its start only once this run's save has returned the phase to idle
  await f.eventually(
    'completion after the save',
    () =>
      !!f.coordinator.snapshot.completedRun &&
      f.coordinator.snapshot.phase === 'idle',
  );

  await f.run();
  assert.equal(f.coordinator.snapshot.completedRun, undefined);

  await f.emit(
    {
      type: 'system',
      subtype: 'task_started',
      task_id: 'brew',
      task_type: 'local_bash',
      description: 'Brew',
      tool_use_id: 'brew-tool',
      is_backgrounded: true,
    },
    result('Started the brew.'),
    state('idle'),
  );

  await f.eventually(
    'brew run saved',
    () =>
      f.coordinator.snapshot.nativeRunning === false &&
      f.coordinator.snapshot.phase === 'idle',
  );

  assert.equal(f.coordinator.snapshot.completedRun, undefined);
  await f.run();

  // the brew ends first, so only the failure keeps this run from announcing
  await f.emit(
    {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'brew',
      status: 'completed',
      output_file: '',
      summary: 'Background command "Brew" completed (exit code 0)',
    },
    failed,
    state('idle'),
  );

  await f.eventually(
    'failed run idle',
    () => f.coordinator.snapshot.nativeRunning === false,
  );

  assert.equal(f.coordinator.snapshot.completedRun, undefined);
  await f.run();
  await f.emit(result('Replied to the brew.'), state('idle'));

  await f.eventually(
    'completion once the brew has reported',
    () => !!f.coordinator.snapshot.completedRun,
  );
});

test("a prompt's turn clears an announced completion as it is admitted, before its setup", async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await f.emit(result('Done.'), state('idle'));

  await f.eventually(
    'completion after the save',
    () =>
      !!f.coordinator.snapshot.completedRun &&
      f.coordinator.snapshot.phase === 'idle',
  );

  const scopePaths = f.memory.scopePaths.bind(f.memory);
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  vi.spyOn(f.memory, 'scopePaths').mockImplementationOnce(async (...args) => {
    opened.resolve();
    await release.promise;

    return scopePaths(...args);
  });

  const next = f.coordinator.send('Next');
  context.onTestFinished(() => release.resolve());
  await f.reached(() => opened.promise);
  assert.equal(f.coordinator.snapshot.completedRun, undefined);
  release.resolve();
  await f.delivered(2, /Next/);
  const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

  await f.emit(
    state('running'),
    lifecycle(uuid, 'started'),
    result('Next answer.', [uuid]),
    state('idle'),
  );

  await next;
});

test("a run that ends while a prompt's turn sets up, before its activity opens, announces no completion", async (context) => {
  const f = await idleClaude(context);
  const scopePaths = f.memory.scopePaths.bind(f.memory);
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());

  // the turn's first setup read, which comes before its activity opens
  vi.spyOn(f.memory, 'scopePaths').mockImplementationOnce(async (...args) => {
    opened.resolve();
    await release.promise;

    return scopePaths(...args);
  });

  const next = f.coordinator.send('Next');
  await f.reached(() => opened.promise);
  await f.emit(state('running'), result('Done.'), state('idle'));

  await f.eventually(
    'run idle',
    () => f.coordinator.snapshot.nativeRunning === false,
  );

  assert.equal(f.coordinator.snapshot.completedRun, undefined);
  release.resolve();
  await f.delivered(2, /Next/);
  const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

  await f.emit(
    state('running'),
    lifecycle(uuid, 'started'),
    result('Next answer.', [uuid]),
    state('idle'),
  );

  await next;
});

test("a later successful run leaves a failed run's notes for recovery", async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written before a failure\n');
  await f.emit(failed, state('idle'));
  await f.eventually('failed run notice', () => f.unsaved().length > 0);
  await f.run();
  await f.emit(result('Saved.'), state('idle'));

  await f.eventually(
    'recovery',
    () => f.coordinator.snapshot.phase === 'recovery',
  );

  assert.equal(await f.published(), before);
  assert.equal(await f.dirty(), true);
  assert.equal(f.coordinator.snapshot.recovery?.kind, 'pending');

  assert.match(
    f.coordinator.snapshot.recovery.diff,
    /written before a failure/,
  );

  // the later run's dirty start is the same notes, already explained
  assert.deepEqual(f.unsaved(), ["the run didn't finish successfully"]);
});

test('a run the user asked to stop keeps its notes for recovery', async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written after Escape\n');
  await f.coordinator.interrupt();
  await f.emit(result('Saved.'), state('idle'));
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal(f.coordinator.snapshot.nativeRunning, false);
  assert.equal(f.coordinator.snapshot.completedRun, undefined);
  assert.equal(await f.published(), before);
  assert.equal(await f.dirty(), true);
});

test("a failed worktree read at a self-started run's start is noted, and its notes still reach recovery", async (context) => {
  const f = await idleClaude(context);

  vi.spyOn(f.workspace, 'isDirty').mockRejectedValueOnce(
    new Error('read failed'),
  );

  await assert.rejects(f.run(), /read failed/);
  await writeFile(join(f.notes, 'unread.md'), 'saved while the read failed\n');
  await f.emit(result('Done.'), state('idle'));

  await f.eventually(
    'recovery for the notes',
    () => f.coordinator.snapshot.phase === 'recovery',
  );

  assert.ok(
    f.coordinator.snapshot.items.some(
      ({ kind, text }) => kind === 'notice' && text === 'read failed',
    ),
  );

  assert.equal(f.coordinator.snapshot.error, undefined);
});

for (const ending of ['switch', 'close'] as const)
  test(`a failed worktree read that settles after a ${ending} leaves no notice or error`, async (context) => {
    const f = await idleClaude(context);
    const read = Promise.withResolvers<boolean>();
    const reads = vi.spyOn(f.workspace, 'isDirty');
    const before = reads.mock.calls.length;
    reads.mockReturnValueOnce(read.promise);
    await f.emit(state('running'));
    await f.eventually('start read', () => reads.mock.calls.length > before);

    if (ending === 'switch') await f.coordinator.newConversation();
    else await f.close();

    read.reject(new Error('read failed'));
    await new Promise((resolve) => setImmediate(resolve));

    assert.ok(
      !f.coordinator.snapshot.items.some(({ text }) => text === 'read failed'),
    );

    assert.equal(f.coordinator.snapshot.error, undefined);
  });

test("a stop asked as a finished run's save starts leaves its completion", async (context) => {
  const f = await idleClaude(context);
  await f.run();
  let asked = false;
  let stopping: Promise<void> | undefined;

  const unsubscribe = f.coordinator.subscribe(() => {
    if (asked || f.coordinator.snapshot.phase !== 'running') return;

    // interrupt publishes as it starts, which calls this listener again
    asked = true;
    stopping = f.coordinator.interrupt();
  });

  await f.emit(result('Done.'), state('idle'));
  unsubscribe();
  assert.ok(stopping);
  await stopping;
  assert.ok(f.coordinator.snapshot.completedRun);
});

test('a run that ends before its start read reports still saves its notes', async (context) => {
  const f = await idleClaude(context);
  const status = Workspace.prototype.status;
  const read = Promise.withResolvers<void>();
  // a read that fails before the test awaits it isn't an unhandled rejection
  read.promise.catch(() => {});
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());

  // the read sees the worktree before the note lands, and reports only after the run ends
  vi.spyOn(f.workspace, 'status').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    try {
      return await status.call(this);
    } catch (error) {
      // the coordinator turns a failed read into a dirty start, so the test reports it instead
      read.reject(error);

      throw error;
    } finally {
      read.resolve();
      await release.promise;
    }
  });

  await f.emit(state('running'));
  await f.reached(() => read.promise);
  await writeFile(join(f.notes, 'brew.md'), 'saved before the read reported\n');
  await f.emit(result('Saved.'), state('idle'));
  assert.equal(f.coordinator.snapshot.phase, 'running');
  release.resolve();

  await f.eventually(
    'saved note',
    () => f.coordinator.snapshot.phase === 'idle',
  );

  assert.equal(
    (
      await f.memory.git(f.memory.root, ['log', '-1', '--format=%s', main])
    ).trim(),
    'chore(memory): save claude notes',
  );
});

test('a run stopped while it started during a save announces no completion', async (context) => {
  const f = await idleClaude(context);
  const status = Workspace.prototype.status;
  const settling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());
  let reads = 0;
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'saved before another run\n');

  vi.spyOn(f.workspace, 'status').mockImplementation(async function (
    this: Workspace,
  ) {
    if (++reads === 2) {
      settling.resolve();
      await release.promise;
    }

    return status.call(this);
  });

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => settling.promise);
  await f.emit(state('running'));
  const stopped = f.coordinator.interrupt();
  release.resolve();
  await f.reached(() => stopped);
  await f.emit(result('Done.'), state('idle'));
  await f.eventually('settled', () => f.coordinator.snapshot.phase === 'idle');
  assert.equal(f.coordinator.snapshot.nativeRunning, false);
  assert.equal(f.coordinator.snapshot.completedRun, undefined);
});

test('a run that starts while a save settles keeps the commit off main', async (context) => {
  const f = await idleClaude(context);
  const status = Workspace.prototype.status;
  const settling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());
  let reads = 0;
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'saved before another run\n');

  // the commit's own read comes first, then settlement's
  vi.spyOn(f.workspace, 'status').mockImplementation(async function (
    this: Workspace,
  ) {
    if (++reads === 2) {
      settling.resolve();
      await release.promise;
    }

    return status.call(this);
  });

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => settling.promise);
  await f.emit(state('running'));
  release.resolve();
  await f.eventually('settled', () => f.coordinator.snapshot.phase === 'idle');
  assert.equal(await f.published(), before);
  assert.equal(await f.dirty(), false);

  assert.equal(
    (await f.memory.git(f.notes, ['log', '-1', '--format=%s'])).trim(),
    'chore(memory): save claude notes',
  );
});

test('a prompt sent while Claude runs on its own waits for that run and its saved notes', async (context) => {
  const f = await idleClaude(context);
  const publish = Workspace.prototype.publish;
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal((await f.inputs()).length, 1);
  const publishSettled = Promise.withResolvers<void>();
  // a publish that fails before the test awaits it isn't an unhandled rejection
  publishSettled.promise.catch(() => {});
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  // the save has published but not yet returned, so delivery still waits on it
  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    try {
      return await publish.call(this);
    } catch (error) {
      // settlement reports a failed publish only after the gate releases, so the test reports it now
      publishSettled.reject(error);

      throw error;
    } finally {
      publishSettled.resolve();
      await released.promise;
    }
  });

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => publishSettled.promise);
  assert.notEqual(await f.published(), before);
  await new Promise((resolve) => setTimeout(resolve, 100));
  // delivery takes the batch off the queue before it sends
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  assert.equal((await f.inputs()).length, 1);
  released.resolve();
  await f.delivered(2, /During the run/);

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

  await f.eventually('idle', () => f.coordinator.snapshot.phase === 'idle');
  assert.equal(f.coordinator.snapshot.recovery, undefined);
});

test('a prompt held by a run that fails is delivered once the run ends', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  void f.coordinator.send('During the run');
  await f.eventually('held', () => f.coordinator.snapshot.queueOwned);
  await f.emit(failed);
  // the run holds the prompt until its idle, not its result
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  assert.equal((await f.inputs()).length, 1);
  await f.emit(state('idle'));
  await f.delivered(2, /During the run/);
});

test('a prompt sent after a failed turn and held by a run runs without being sent again', async (context) => {
  const f = await idleClaude(context);
  const first = f.coordinator.send('Fails');
  await f.delivered(2, /Fails/);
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
  await f.eventually('held', () => f.coordinator.snapshot.queueOwned);
  await f.emit(result('Done.'), state('idle'));
  await f.delivered(3, /After the failure/);
});

test('an interrupt leaves a prompt a run held for the next submission', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  void f.coordinator.send('During the run');
  await f.eventually('held', () => f.coordinator.snapshot.queueOwned);
  await f.coordinator.interrupt();
  assert.equal(f.coordinator.snapshot.queueOwned, false);
  await f.emit(result('Done.'), state('idle'));
  // a later run's save ends an operation, which wakes delivery
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by a later run\n');
  const phases: string[] = [];
  f.coordinator.subscribe(() => phases.push(f.coordinator.snapshot.phase));
  await f.emit(result('Saved.'), state('idle'));

  await f.eventually(
    'later save',
    () => phases.includes('running') && f.coordinator.snapshot.phase === 'idle',
  );

  assert.equal(await f.dirty(), false);
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  assert.equal((await f.inputs()).length, 1);
  void f.coordinator.send('Again');
  await f.delivered(2, /During the run\nAgain$/);
});

test('a prompt held by a run whose process exits runs once on a new Claude session', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  // the run still holds the prompt as its process exits
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  const sessions = f.children.length;
  f.child.kill();
  await f.eventually('new session', () => f.children.length === sessions + 1);
  await f.delivered(2, /During the run$/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 2);
  assert.deepEqual(f.coordinator.snapshot.queue, []);
});

test('an error reported while a run holds a prompt keeps the prompt from replaying', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  f.coordinator.report(new Error('Reported during the run'));
  assert.equal(f.coordinator.snapshot.queueOwned, false);
  await f.emit(result('Done.'), state('idle'));
  assert.equal(f.coordinator.snapshot.nativeRunning, false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 1);
  assert.equal(f.coordinator.snapshot.error, 'Reported during the run');
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
});

test('an error reported while a held prompt is still being admitted keeps it from replaying', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  const sending = f.coordinator.send('During the run');
  f.coordinator.report(new Error('Reported during admission'));
  await sending;
  await f.emit(result('Done.'), state('idle'));
  assert.equal(f.coordinator.snapshot.nativeRunning, false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 1);
  assert.equal(f.coordinator.snapshot.error, 'Reported during admission');
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
});

test('an error that replaces an earlier one keeps a held prompt from replaying', async (context) => {
  const f = await idleClaude(context);
  f.coordinator.report(new Error('Earlier'));
  await f.run();
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  f.coordinator.report(new Error('Later'));
  await f.emit(result('Done.'), state('idle'));
  assert.equal(f.coordinator.snapshot.nativeRunning, false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 1);
  assert.equal(f.coordinator.snapshot.error, 'Later');
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
});

test('an interrupt while a held prompt is still being admitted leaves it for the next submission', async (context) => {
  const f = await idleClaude(context);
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
  await f.delivered(2, /During the run\nAgain$/);
});

test('an error reported before a held prompt finishes admission keeps it queued when the run ends first', async (context) => {
  const f = await idleClaude(context);
  const gate = Promise.withResolvers<void>();
  context.onTestFinished(() => gate.resolve());

  // a timed-out test's coordinator can outlive its test, so only this coordinator's admission takes the gate
  const { delivery } = f.coordinator as unknown as {
    delivery: { steer(): Promise<boolean> };
  };

  const steer = vi.spyOn(delivery, 'steer').mockImplementationOnce(async () => {
    await gate.promise;

    return false;
  });

  await f.run();
  const sending = f.coordinator.send('During the run');
  await f.eventually('admitting', () => steer.mock.calls.length === 1);
  f.coordinator.report(new Error('Reported during admission'));
  await f.emit(result('Done.'), state('idle'));
  assert.equal(f.coordinator.snapshot.nativeRunning, false);
  gate.resolve();
  await sending;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 1);
  assert.equal(f.coordinator.snapshot.error, 'Reported during admission');
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
});

test('a prompt submitted after an earlier error stays owned while a run holds it, then runs', async (context) => {
  const f = await idleClaude(context);
  f.coordinator.report(new Error('Earlier'));
  await f.run();
  await f.coordinator.send('After the error');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  await f.emit(result('Done.'));
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  assert.equal((await f.inputs()).length, 1);
  await f.emit(state('idle'));
  await f.delivered(2, /After the error/);
});

test('a run that ends while a memory edit is open still announces its completion', async (context) => {
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();

  const f = await idleClaude(context, async () => {
    opened.resolve();
    await closed.promise;
  });

  // registered after the fixture's close, so it runs first and lets that close finish
  context.onTestFinished(() => closed.resolve());
  const editing = f.coordinator.editMemory();
  await f.reached(() => opened.promise);
  await f.emit(state('running'), result('Done.'), state('idle'));

  await f.eventually(
    'run idle',
    () => f.coordinator.snapshot.nativeRunning === false,
  );

  assert.ok(f.coordinator.snapshot.completedRun);
  closed.resolve();
  await f.reached(() => editing);
  assert.ok(f.coordinator.snapshot.completedRun);
});

test('a memory edit requested while Claude Code runs on its own opens after that run saves its notes', async (context) => {
  const opened: string[] = [];

  const f = await idleClaude(context, async (file) => {
    opened.push(file);
    await writeFile(file, 'edited by the user\n');
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  const editing = f.coordinator.editMemory();

  await f.eventually(
    'pending edit',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  assert.deepEqual(opened, []);
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => editing);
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
});

test('a memory restore requested while Claude Code runs on its own lands after that run saves its notes', async (context) => {
  let note = '';
  let edits = 0;

  const f = await idleClaude(context, async (file) => {
    note = file;
    await writeFile(file, `edit ${++edits} before the run\n`);
  });

  const subjects = async () =>
    (await f.memory.git(f.memory.root, ['log', '-2', '--format=%s', main]))
      .trim()
      .split('\n');

  await f.coordinator.editMemory();
  const first = await f.published();
  await f.coordinator.editMemory();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  const restoring = f.coordinator.restoreMemory(note, first);

  await f.eventually(
    'pending restore',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  assert.equal((await subjects())[0], 'chore(memory): save edited notes');
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => restoring);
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
});

test('a memory edit waiting on a run opens before the prompt that run held', async (context) => {
  const delivered: number[] = [];

  const f = await idleClaude(context, async (file) => {
    delivered.push((await f.inputs()).length);
    await writeFile(file, 'edited by the user\n');
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.coordinator.send('During the run');
  const editing = f.coordinator.editMemory();
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => editing);
  assert.deepEqual(delivered, [1]);
  await f.delivered(2, /During the run$/);
  const uuid = ((await f.inputs())[1] as { uuid: string }).uuid;

  await f.emit(
    state('running'),
    lifecycle(uuid, 'started'),
    result('Answered.', [uuid]),
    state('idle'),
  );

  await f.eventually('idle', () => f.coordinator.snapshot.phase === 'idle');
  assert.equal(f.coordinator.snapshot.recovery, undefined);
});

test('a second memory request while one waits on a run is refused and the first still opens', async (context) => {
  const opened: string[] = [];

  const f = await idleClaude(context, async (file) => {
    opened.push(file);
    await writeFile(file, 'edited by the user\n');
  });

  await f.run();
  const editing = f.coordinator.editMemory();

  await f.eventually(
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
  await f.reached(() => editing);
  assert.equal(opened.length, 1);
  assert.doesNotMatch(opened[0]!, /other\.md$/);
});

test('a stop while a memory edit waits on a run cancels the edit without recovery', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  await f.eventually(
    'pending edit',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  await f.coordinator.interrupt();
  await canceled;
  assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
  await f.emit(result('Done.'), state('idle'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(opened, []);
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal(f.coordinator.snapshot.recovery, undefined);
});

test('a conversation switch while a memory edit waits on a run cancels the edit', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  await f.run();

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  await f.eventually(
    'pending edit',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  const before = f.coordinator.snapshot.conversation!.id;
  const switching = f.coordinator.newConversation();
  await canceled;
  await switching;
  assert.notEqual(f.coordinator.snapshot.conversation!.id, before);
  assert.deepEqual(opened, []);

  assert.doesNotMatch(
    await f.memory.git(f.memory.root, ['log', '--format=%s', main]),
    /save edited notes/,
  );
});

test('a save that fails to publish while a memory edit waits cancels the edit and keeps the error', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));

  vi.spyOn(f.workspace, 'publish').mockRejectedValueOnce(
    new Error('remote refused'),
  );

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
});

test('an error reported again with the same text while a memory edit waits cancels the edit', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  f.coordinator.report(new Error('Shown before the edit'));
  await f.run();

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  await f.eventually(
    'pending edit',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  f.coordinator.report(new Error('Shown before the edit'));
  await canceled;
  await f.emit(result('Done.'), state('idle'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(opened, []);
  assert.equal(f.coordinator.snapshot.error, 'Shown before the edit');
});

test("a stop while a run's save stalls cancels a waiting memory edit before the save finishes", async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    publishing.resolve();
    await released.promise;

    return publish.call(this);
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => publishing.promise);
  void f.coordinator.interrupt();
  await f.reached(() => canceled);
  assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
  released.resolve();
  await f.eventually('saved', () => f.coordinator.snapshot.phase !== 'running');
  assert.deepEqual(opened, []);
});

test('a memory edit waiting on a run that fails with unsaved notes is canceled without recovery', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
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
});

test('closing the conversation cancels a memory edit waiting on a run', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  await f.run();

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  await f.eventually(
    'pending edit',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  await f.close();
  await canceled;
  assert.deepEqual(opened, []);
});

test('a prompt held by a run after an earlier error still runs when a waiting memory edit is canceled', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  f.coordinator.report(new Error('Earlier'));
  await f.run();
  await f.coordinator.send('After the error');

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /run ended without saving its notes/,
  );

  await f.emit(result('Done.'), state('idle'));
  await canceled;
  await f.delivered(2, /After the error$/);
  assert.deepEqual(opened, []);
});

test('a listener cannot add a second memory request while the first one starts waiting', async (context) => {
  const f = await idleClaude(context, async () => {});
  await f.run();
  let second: Promise<void> | undefined;

  const unsubscribe = f.coordinator.subscribe(() => {
    second ??= f.coordinator.editMemory('global/other.md');
  });

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  unsubscribe();
  await assert.rejects(second!, /already waiting/);
  assert.equal(f.coordinator.snapshot.pendingMemory?.note, undefined);
  await f.coordinator.interrupt();
  await canceled;
});

test("a delivery hold taken while an older drain unwinds keeps a held prompt's wake for its release", async (context) => {
  const f = await idleClaude(context);

  const delivery = (
    f.coordinator as unknown as {
      delivery: { draining?: PromiseWithResolvers<void> };
    }
  ).delivery;

  f.coordinator.report(new Error('Earlier'));
  await f.run();
  await f.coordinator.send('After the error');
  const unwinding = Promise.withResolvers<void>();

  // close waits on delivery's drain, so a test that ends early still lets it finish
  context.onTestFinished(() => {
    if (delivery.draining === unwinding) delivery.draining = undefined;

    unwinding.resolve();
  });

  // a drain from before the run still unwinding as the run ends
  delivery.draining = unwinding;
  await f.emit(result('Done.'), state('idle'));
  const release = f.coordinator.holdPromptDelivery();
  delivery.draining = undefined;
  unwinding.resolve();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await f.inputs()).length, 1);
  release();
  await f.delivered(2, /After the error$/);
});

test("a run that starts while an older drain unwinds keeps a held prompt's wake for that run's end", async (context) => {
  const f = await idleClaude(context);

  const delivery = (
    f.coordinator as unknown as {
      delivery: { draining?: PromiseWithResolvers<void> };
    }
  ).delivery;

  f.coordinator.report(new Error('Earlier'));
  await f.run();
  await f.coordinator.send('After the error');
  const unwinding = Promise.withResolvers<void>();

  // close waits on delivery's drain, so a test that ends early still lets it finish
  context.onTestFinished(() => {
    if (delivery.draining === unwinding) delivery.draining = undefined;

    unwinding.resolve();
  });

  // a drain from before the run still unwinding as the run ends
  delivery.draining = unwinding;
  await f.emit(result('Done.'), state('idle'));
  await f.run();
  delivery.draining = undefined;
  unwinding.resolve();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await f.inputs()).length, 1);
  await f.emit(result('Done again.'), state('idle'));
  await f.delivered(2, /After the error$/);
});

test("a memory edit requested while a run's save is in flight waits for that save", async (context) => {
  const opened: string[] = [];

  const f = await idleClaude(context, async (file) => {
    opened.push(file);
    await writeFile(file, 'edited by the user\n');
  });

  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    publishing.resolve();
    await released.promise;

    return publish.call(this);
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => publishing.promise);
  const editing = f.coordinator.editMemory();
  assert.notEqual(f.coordinator.snapshot.pendingMemory, undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(opened, []);
  released.resolve();
  await f.reached(() => editing);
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
});

test('a prompt the run held whose admission ends under a delivery hold runs when the hold releases', async (context) => {
  const f = await idleClaude(context);
  const gate = Promise.withResolvers<void>();
  context.onTestFinished(() => gate.resolve());

  // a timed-out test's coordinator can outlive its test, so only this coordinator's admission takes the gate
  const { delivery } = f.coordinator as unknown as {
    delivery: { steer(): Promise<boolean> };
  };

  const steer = vi.spyOn(delivery, 'steer').mockImplementationOnce(async () => {
    await gate.promise;

    return false;
  });

  f.coordinator.report(new Error('Earlier'));
  await f.run();
  const sending = f.coordinator.send('After the error');
  await f.eventually('admitting', () => steer.mock.calls.length === 1);
  const release = f.coordinator.holdPromptDelivery();
  await f.emit(result('Done.'), state('idle'));
  gate.resolve();
  await sending;
  assert.equal((await f.inputs()).length, 1);
  release();
  await f.delivered(2, /After the error$/);
});

test("a compaction requested while a run's save is in flight cancels a waiting memory edit", async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    publishing.resolve();
    await released.promise;

    return publish.call(this);
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => publishing.promise);
  const compacting = f.coordinator.compact();
  await canceled;
  assert.equal(f.coordinator.snapshot.pendingCompaction, true);
  assert.deepEqual(opened, []);
  released.resolve();
  await f.coordinator.interrupt();
  await compacting.catch(() => {});
});

test("a memory edit requested after a run's save failed keeps the save's error", async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  const status = Workspace.prototype.status;
  const read = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  vi.spyOn(f.workspace, 'commit').mockRejectedValueOnce(
    new Error('index.lock exists'),
  );

  // no notes, so the failed save settles idle with its error rather than in recovery
  await f.run();

  // settlement's read, after the failed commit is reported
  vi.spyOn(f.workspace, 'status').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    read.resolve();
    await released.promise;

    return status.call(this);
  });

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => read.promise);
  assert.match(f.coordinator.snapshot.error ?? '', /index\.lock exists/);

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled/,
  );

  released.resolve();
  await canceled;
  assert.deepEqual(opened, []);
  assert.match(f.coordinator.snapshot.error ?? '', /index\.lock exists/);
});

test("a memory edit a listener requests on a failed save's idle publish keeps the save's error", async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  let requested: Promise<void> | undefined;

  vi.spyOn(f.workspace, 'commit').mockRejectedValueOnce(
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

  context.onTestFinished(unsubscribe);
  // no notes, so the failed save settles idle with its error rather than in recovery
  await f.run();
  await f.emit(result('Saved.'), state('idle'));
  await f.eventually('the request', () => requested !== undefined);
  await assert.rejects(requested!, /Memory edit canceled/);
  assert.deepEqual(opened, []);
  assert.match(f.coordinator.snapshot.error ?? '', /index\.lock exists/);
});

test('a stop as a waiting memory restore is admitted leaves the note unrestored', async (context) => {
  let note = '';
  let edits = 0;

  const f = await idleClaude(context, async (file) => {
    note = file;
    await writeFile(file, `edit ${++edits} before the run\n`);
  });

  await f.coordinator.editMemory();
  const first = await f.published();
  await f.coordinator.editMemory();
  await f.run();

  const unsubscribe = f.coordinator.subscribe(() => {
    if (f.coordinator.snapshot.phase !== 'editing') return;

    unsubscribe();
    void f.coordinator.interrupt();
  });

  context.onTestFinished(unsubscribe);
  const restoring = f.coordinator.restoreMemory(note, first);

  await f.eventually(
    'pending restore',
    () => f.coordinator.snapshot.pendingMemory !== undefined,
  );

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => restoring);

  assert.doesNotMatch(
    await f.memory.git(f.memory.root, ['log', '-1', '--format=%s', main]),
    /restore/,
  );

  assert.equal(await readFile(note, 'utf8'), 'edit 2 before the run\n');
});

test("a memory edit a listener requests as close interrupts a run's save is canceled", async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());
  let closing = false;
  let requested: Promise<void> | undefined;

  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    publishing.resolve();
    await released.promise;

    return publish.call(this);
  });

  const unsubscribe = f.coordinator.subscribe(() => {
    if (!closing || requested) return;

    requested = f.coordinator.editMemory();
    // asserted below; attached now so the refusal is never unhandled
    requested.catch(() => {});
  });

  context.onTestFinished(unsubscribe);
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => publishing.promise);
  closing = true;
  const closed = f.close();
  assert.ok(requested);
  await f.reached(() => assert.rejects(requested!, /Memory edit canceled/));
  assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
  released.resolve();
  await closed;
  assert.deepEqual(opened, []);
});

test("a memory edit requested once closing has begun during a run's save is refused at once", async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  const publish = Workspace.prototype.publish;
  const publishing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
  ) {
    publishing.resolve();
    await released.promise;

    return publish.call(this);
  });

  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => publishing.promise);
  const closing = f.close();
  await assert.rejects(f.coordinator.editMemory());
  assert.equal(f.coordinator.snapshot.pendingMemory, undefined);
  released.resolve();
  await closing;
  assert.deepEqual(opened, []);
});

test('a memory edit waiting on a run that started with unsaved notes is canceled when its save ends in recovery', async (context) => {
  const opened: string[] = [];
  const f = await idleClaude(context, async (file) => void opened.push(file));
  await writeFile(join(f.notes, 'before.md'), 'left before the run\n');
  await f.run();

  const canceled = assert.rejects(
    f.coordinator.editMemory(),
    /Memory edit canceled$/,
  );

  await f.emit(result('Saved.'), state('idle'));
  await canceled;

  await f.eventually(
    'recovery',
    () => f.coordinator.snapshot.phase === 'recovery',
  );

  assert.deepEqual(opened, []);
});
