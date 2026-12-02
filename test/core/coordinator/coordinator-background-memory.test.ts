import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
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
import { until } from '../../fixtures/within.js';

const failed = {
  ...result('Failed.'),
  subtype: 'error_during_execution',
  is_error: true,
  errors: ['Failed.'],
};

/**
 * an idle conversation on the scripted Claude, after a first turn that wrote no notes. a timed-out test's body keeps
 * running, so its waits, emits and gates reject on its own test's signal.
 */
async function idleClaude({ signal, onTestFinished }: TestContext) {
  /** resolves with `promise`, or rejects once the test aborts, even if `promise` settles afterwards. */
  const reached = async <T>(promise: Promise<T>) => {
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', abort);

    try {
      return await Promise.race([promise, aborted.promise]);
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
    reached(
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

  // a timeout skips the test body's own cleanup
  onTestFinished(() => coordinator.close());
  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });

  const barrier = frameWriter(
    source.cwd,
    (name) => {
      signal.throwIfAborted();

      return events.some(
        (event) => event.type === 'skills' && event.skills[0]?.name === name,
      );
    },
    source.children[0]!,
    Infinity,
  );

  const emit = (...frames: object[]) => reached(barrier(...frames));
  const initial = coordinator.send('Start the brew');

  await eventually('initial native result', () =>
    events.some(
      (event) =>
        event.type === 'skills' && event.skills[0]?.name === 'result-1',
    ),
  );

  await emit(state('idle'));
  await initial;

  // a run that starts while the first turn still settles is left for recovery
  await eventually(
    'idle after the first turn',
    () => coordinator.snapshot.phase === 'idle',
  );

  const [, notes] = await coordinator.memoryDirectories();
  const reads = vi.spyOn(Workspace.prototype, 'isDirty');

  /** starts a run with no turn open and waits for the coordinator's read of the worktree at its start. */
  const run = async () => {
    const read = reads.mock.calls.length;
    await emit(state('running'));

    await eventually(
      'start read',
      // vitest records an incomplete entry when the call starts
      () => reads.mock.settledResults[read]?.type === 'fulfilled',
    );
  };

  const published = () => memory.resolve(main);

  const dirty = async () =>
    (await memory.git(notes!, ['status', '--porcelain'])).trim() !== '';

  return {
    coordinator,
    memory,
    emit,
    eventually,
    reached,
    run,
    notes: notes!,
    published,
    dirty,
    inputs: () => jsonLines(join(source.cwd, 'inputs.jsonl')),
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
  await f.eventually('next input', async () => (await f.inputs()).length === 2);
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
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());

  // the read sees the worktree before the note lands, and reports only after the run ends
  vi.spyOn(Workspace.prototype, 'status').mockImplementationOnce(
    async function (this: Workspace) {
      try {
        return await status.call(this);
      } finally {
        read.resolve();
        await release.promise;
      }
    },
  );

  await f.emit(state('running'));
  await f.reached(read.promise);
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
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());
  let reads = 0;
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
  await f.reached(reached.promise);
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
  const publish = Workspace.prototype.publish;
  const published = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  context.onTestFinished(() => released.resolve());

  // the save has published but not yet returned, so delivery still waits on it
  vi.spyOn(Workspace.prototype, 'publish').mockImplementationOnce(
    async function (this: Workspace) {
      try {
        return await publish.call(this);
      } finally {
        published.resolve();
        await released.promise;
      }
    },
  );

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(published.promise);
  assert.notEqual(await f.published(), before);
  await new Promise((resolve) => setTimeout(resolve, 100));
  // delivery takes the batch off the queue before it sends
  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  assert.equal((await f.inputs()).length, 1);
  released.resolve();
  await f.eventually('delivered', async () => (await f.inputs()).length === 2);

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
  await f.emit(failed, state('idle'));
  await f.eventually('delivered', async () => (await f.inputs()).length === 2);
});

test('a prompt sent after a failed turn and held by a run runs without being sent again', async (context) => {
  const f = await idleClaude(context);
  const first = f.coordinator.send('Fails');

  await f.eventually(
    'first input',
    async () => (await f.inputs()).length === 2,
  );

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
  await f.eventually('delivered', async () => (await f.inputs()).length === 3);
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
  await f.emit(result('Saved.'), state('idle'));

  await f.eventually(
    'later save',
    async () => f.coordinator.snapshot.phase === 'idle' && !(await f.dirty()),
  );

  assert.deepEqual(f.coordinator.snapshot.queue, ['During the run']);
  assert.equal((await f.inputs()).length, 1);
  void f.coordinator.send('Again');

  await f.eventually(
    'resubmitted',
    async () => (await f.inputs()).length === 2,
  );

  assert.match(JSON.stringify((await f.inputs())[1]), /During the run/);
});

test('a prompt held by a run whose process exits runs once on a new Claude session', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  await f.coordinator.send('During the run');
  assert.equal(f.coordinator.snapshot.queueOwned, true);
  f.children[0]!.kill();
  await f.eventually('new session', () => f.children.length === 2);
  await f.eventually('delivered', async () => (await f.inputs()).length === 2);
  const [, input] = (await f.inputs()) as { message: { content: string } }[];
  assert.match(input!.message.content, /During the run$/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 2);
});

test('an error reported while a run holds a prompt keeps the prompt from replaying', async (context) => {
  const f = await idleClaude(context);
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
});

test('an error reported while a held prompt is still being admitted keeps it from replaying', async (context) => {
  const f = await idleClaude(context);
  await f.run();
  const sending = f.coordinator.send('During the run');
  f.coordinator.report(new Error('Reported during admission'));
  await sending;
  await f.emit(result('Done.'), state('idle'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 1);
  assert.equal(f.coordinator.snapshot.error, 'Reported during admission');
});

test('an error that replaces an earlier one keeps a held prompt from replaying', async (context) => {
  const f = await idleClaude(context);
  f.coordinator.report(new Error('Earlier'));
  await f.run();
  await f.coordinator.send('During the run');
  f.coordinator.report(new Error('Later'));
  await f.emit(result('Done.'), state('idle'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await f.inputs()).length, 1);
  assert.equal(f.coordinator.snapshot.error, 'Later');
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

  await f.eventually(
    'resubmitted',
    async () => (await f.inputs()).length === 2,
  );

  assert.match(JSON.stringify((await f.inputs())[1]), /During the run/);
});

test('an error reported before a held prompt finishes admission keeps it queued when the run ends first', async (context) => {
  const f = await idleClaude(context);
  const gate = Promise.withResolvers<void>();
  context.onTestFinished(() => gate.resolve());

  const steer = vi
    .spyOn(
      PromptDelivery.prototype as unknown as { steer(): Promise<boolean> },
      'steer',
    )
    .mockImplementationOnce(async () => {
      await gate.promise;

      return false;
    });

  await f.run();
  const sending = f.coordinator.send('During the run');
  await f.eventually('admitting', () => steer.mock.calls.length === 1);
  f.coordinator.report(new Error('Reported during admission'));
  await f.emit(result('Done.'), state('idle'));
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
  await f.emit(result('Done.'), state('idle'));
  await f.eventually('delivered', async () => (await f.inputs()).length === 2);
});
