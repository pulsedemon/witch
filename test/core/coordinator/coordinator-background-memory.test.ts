import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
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
import { until } from '../../fixtures/within.js';

const failed = {
  ...result('Failed.'),
  subtype: 'error_during_execution',
  is_error: true,
  errors: ['Failed.'],
};

/**
 * an idle conversation on the scripted Claude, after a first turn that wrote no notes. a timed-out test's body keeps
 * running, so the waits, emits and gate awaits returned here start nothing and reject once its own test aborts; the
 * body's other awaits don't.
 */
async function idleClaude({ signal, onTestFinished }: TestContext) {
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

  /** only vitest's test timeout bounds these waits, since a stall of unknown cause can outlast any attempt count. */
  const eventually = (
    what: string,
    predicate: () => boolean | Promise<boolean>,
  ) =>
    reached(() =>
      until(
        what,
        () => {
          signal.throwIfAborted();

          return predicate();
        },
        Infinity,
      ),
    );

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

  signal.throwIfAborted();

  const coordinator = new Coordinator(store, memory, [
    { adapter: source.adapter, executable: '/fake/claude' },
  ]);

  // a timed-out body may never resume to run its own cleanup
  onTestFinished(() => coordinator.close());
  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });
  const initial = coordinator.send('Start the brew');

  await eventually('initial native result', () =>
    events.some(
      (event) =>
        event.type === 'skills' && event.skills[0]?.name === 'result-1',
    ),
  );

  // setup or the first turn can replace a Claude that exited, so the barrier watches the session that answered
  const child = source.children.at(-1)!;

  const barrier = frameWriter(
    source.cwd,
    (name) => {
      signal.throwIfAborted();

      if (
        events.some(
          (event) => event.type === 'skills' && event.skills[0]?.name === name,
        )
      )
        return true;

      // an exited child never writes its barrier, so the wait fails now with frameWriter's diagnostics
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error('the scripted Claude exited before its barrier');

      return false;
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
  // a late resume would install this spy into the next test
  signal.throwIfAborted();
  const reads = vi.spyOn(Workspace.prototype, 'isDirty');

  /** whether `workspace` is this test's worktree. a timed-out test's coordinator can outlive its test and reach the next test's prototype mocks. */
  const owns = (workspace: Workspace) =>
    notes!.startsWith(`${workspace.root}/`);

  /** starts a run with no turn open and waits for the coordinator's read of the worktree at its start. */
  const run = async () => {
    const after = reads.mock.calls.length;
    await emit(state('running'));

    await eventually('start read', () => {
      const read = (reads.mock.contexts as Workspace[]).findIndex(
        (workspace, call) => call >= after && owns(workspace),
      );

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

  /** waits until Claude has `count` inputs, then checks there are exactly `count` and the last matches `prompt`. */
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

  return {
    coordinator,
    memory,
    emit,
    eventually,
    reached,
    run,
    owns,
    notes: notes!,
    published,
    dirty,
    inputs,
    delivered,
    child,
    children: source.children,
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
  let held = false;

  // the read sees the worktree before the note lands, and reports only after the run ends
  vi.spyOn(Workspace.prototype, 'status').mockImplementation(async function (
    this: Workspace,
  ) {
    if (held || !f.owns(this)) return status.call(this);

    held = true;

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
  // a timed-out body that resumes here would install this mock into the next test
  context.signal.throwIfAborted();

  // the commit's own read comes first, then settlement's
  vi.spyOn(Workspace.prototype, 'status').mockImplementation(async function (
    this: Workspace,
  ) {
    if (f.owns(this) && ++reads === 2) {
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
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'written by the run\n');
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal((await f.inputs()).length, 1);
  // a timed-out body that resumes here would install this mock into the next test
  context.signal.throwIfAborted();
  const publish = Workspace.prototype.publish;
  const publishSettled = Promise.withResolvers<void>();
  // a publish that fails before the test awaits it isn't an unhandled rejection
  publishSettled.promise.catch(() => {});
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());
  let held = false;

  // the save has published but not yet returned, so delivery still waits on it
  vi.spyOn(Workspace.prototype, 'publish').mockImplementation(async function (
    this: Workspace,
  ) {
    if (held || !f.owns(this)) return publish.call(this);

    held = true;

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
  await f.delivered(2, /During the run/);
});

test('a prompt held by a run whose process exits runs once on a new Claude session', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  // delivery takes the prompt off the queue before it sends, so the original session never had it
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
  await f.delivered(2, /During the run/);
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
