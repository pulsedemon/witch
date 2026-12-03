import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import { Coordinator } from '../../../src/core/coordinator.js';
import { main } from '../../../src/memory/names.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { StateStore } from '../../../src/persistence/store.js';
import { lifecycle, result, state } from '../../fixtures/claude-background.js';
import {
  frameWriter,
  jsonLines,
  launcher,
  stubClaudeSideQueries,
} from '../../fixtures/claude-adapter.js';
import { seededMemory } from '../../fixtures/seeded-memory.js';
import { scratch } from '../../fixtures/scratch.js';
import { eventually as polled } from '../../fixtures/within.js';

const failed = {
  ...result('Failed.'),
  subtype: 'error_during_execution',
  is_error: true,
  errors: ['Failed.'],
};

/**
 * an idle conversation on the scripted Claude, after a first turn that wrote no notes. a timed-out test's body keeps
 * running, so the waits, emits and gate awaits returned here start nothing once its own test aborts and stop waiting
 * when it does, though a frame write already underway can finish. the body's other awaits don't.
 */
async function idleClaude(
  { signal, onTestFinished }: TestContext,
  editFile?: (file: string) => Promise<void>,
) {
  /** runs `start` unless the test has aborted, and rejects once it aborts, even if the work settles afterwards. */
  const reached = async (start: () => Promise<unknown>): Promise<void> => {
    signal.throwIfAborted();
    const work = start();
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', abort);

    try {
      await Promise.race([work, aborted.promise]);
    } finally {
      signal.removeEventListener('abort', abort);
      signal.throwIfAborted();
    }
  };

  const eventually = (
    what: string,
    predicate: () => boolean | Promise<boolean>,
  ) => reached(() => polled(signal, what, predicate));

  const root = await scratch('witch-background-memory-');
  const project = join(root, 'project');
  await mkdir(project);
  const store = await StateStore.open(join(root, 'state'));
  const memory = await seededMemory(join(root, 'memory.git'));
  const source = await launcher('background');
  stubClaudeSideQueries(source.adapter);
  const skills = new Set<string>();
  const waiting = new Map<string, (received: boolean) => void>();
  const connect = source.adapter.connect.bind(source.adapter);

  vi.spyOn(source.adapter, 'connect').mockImplementation((options) =>
    connect({
      ...options,
      onEvent: (event) => {
        options.onEvent(event);

        if (event.type === 'skills' && event.skills[0]) {
          const { name } = event.skills[0];
          skills.add(name);
          waiting.get(name)?.(true);
        }
      },
    }),
  );

  signal.throwIfAborted();

  const coordinator = new Coordinator(
    store,
    memory,
    [{ adapter: source.adapter, executable: '/fake/claude' }],
    undefined,
    editFile,
  );

  let closing: Promise<void> | undefined;
  // a second close returns before the first finishes, so the test and its hook share one
  const close = () => (closing ??= coordinator.close());
  // a timed-out body may never resume to run its own cleanup. vitest runs finish hooks in reverse order, so a gate
  // a test registers afterwards releases before this close waits on it
  onTestFinished(close);
  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });
  const initial = coordinator.send('Start the brew');
  await eventually('initial native result', () => skills.has('result-1'));
  // setup or the first turn can replace a Claude that exited, so the exit check and diagnostics watch the latest one
  const child = source.children.at(-1)!;

  const barrier = frameWriter(
    source.cwd,
    (name) => {
      signal.throwIfAborted();

      if (skills.has(name)) return true;

      const failure = () =>
        new Error('the scripted Claude exited before its barrier');

      if (child.exitCode !== null || child.signalCode !== null) throw failure();

      const received = Promise.withResolvers<boolean>();
      const closed = () => received.reject(failure());
      const aborted = () => received.reject(signal.reason);
      waiting.set(name, received.resolve);
      child.once('close', closed);
      signal.addEventListener('abort', aborted, { once: true });

      return received.promise.finally(() => {
        waiting.delete(name);
        child.off('close', closed);
        signal.removeEventListener('abort', aborted);
      });
    },
    child,
    Infinity,
  );

  const emit = (...frames: object[]) => reached(() => barrier(...frames));
  await emit(state('idle'));
  await initial;

  // a run that starts while the first turn still settles is left for recovery
  await eventually(
    'idle after the first turn',
    () => coordinator.snapshot.phase === 'idle',
  );

  const [, notes] = await coordinator.memoryDirectories();
  // the coordinator replaces its workspace only on opening a conversation, so its spies stay with this test
  const { workspace } = coordinator as unknown as { workspace: Workspace };
  const reads = vi.spyOn(workspace, 'isDirty');

  /** starts a run with no turn open and waits for the coordinator's read of the worktree at its start. */
  const run = async () => {
    const read = reads.mock.calls.length;
    await emit(state('running'));

    await eventually('start read', () => {
      // vitest records an incomplete entry when the call starts
      const settled = reads.mock.settledResults[read];

      // the coordinator turns a failed read into a dirty start, so the wait reports the failure itself
      if (settled?.type === 'rejected') throw settled.value;

      return settled?.type === 'fulfilled';
    });
  };

  const published = () => memory.resolve(main);

  const dirty = async () =>
    (await memory.git(notes!, ['status', '--porcelain'])).trim() !== '';

  const inputs = () => jsonLines(join(source.cwd, 'inputs.jsonl'));

  /** waits until the scripted Claude sessions have recorded `count` inputs between them, then checks there are exactly `count` and the last matches `prompt`. */
  const delivered = (count: number, prompt: RegExp) =>
    reached(async () => {
      await eventually(
        `input ${count}`,
        async () => (await inputs()).length >= count,
      );

      const received = (await inputs()) as { message: { content: string } }[];
      assert.equal(received.length, count);
      assert.match(received[count - 1]!.message.content, prompt);
    });

  /** closes this coordinator and opens the conversation again on a new one, as a restart does. */
  const reopen = async () => {
    await close();

    // a new scripted Claude would replay the frames the closed one already read
    for (const file of await readdir(source.cwd))
      if (/^events-\d+\.json$/.test(file)) await rm(join(source.cwd, file));

    const reopened = new Coordinator(store, memory, [
      { adapter: source.adapter, executable: '/fake/claude' },
    ]);

    onTestFinished(() => reopened.close());
    await reopened.initialize(project, { continue: true });

    return reopened;
  };

  /** the message of the commit an accepted recovery put on `main`. */
  const recovered = async () =>
    (
      await memory.git(memory.root, ['log', '-1', '--format=%B', main])
    ).trimEnd();

  return {
    coordinator,
    memory,
    emit,
    eventually,
    reached,
    run,
    workspace,
    notes: notes!,
    published,
    dirty,
    inputs,
    delivered,
    child,
    children: source.children,
    close,
    reopen,
    recovered,
  };
}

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

test("a later successful run leaves a failed run's notes for recovery", async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written before a failure\n');
  await f.emit(failed, state('idle'));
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
});

test('a run the user asked to stop keeps its notes for recovery', async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written after Escape\n');
  await f.coordinator.interrupt();
  await f.emit(result('Saved.'), state('idle'));
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal(await f.published(), before);
  assert.equal(await f.dirty(), true);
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
  // the conversation isn't idle, so this run isn't tracked
  await f.emit(state('running'));
  await writeFile(join(f.notes, 'second.md'), 'written by the second run\n');
  await f.emit(failed, state('idle'));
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
