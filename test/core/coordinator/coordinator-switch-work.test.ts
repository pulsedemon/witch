import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { FamiliarRun } from '../../../src/agents/familiar-requests.js';
import type {
  AgentEvent,
  BackgroundCommand,
} from '../../../src/agents/types.js';
import { reviewDirectory } from '../../../src/core/review/review-files.js';
import { TurnGate } from '../../fixtures/agent.js';
import { fixture, unitFixture } from '../../fixtures/coordinator.js';
import { onChange, within } from '../../fixtures/within.js';

const choice = { agent: 'b', id: 'b-model' };

const timer = {
  id: 'timer',
  description: 'wait for build',
  status: 'running',
  startedAt: 1,
} satisfies BackgroundCommand;

test('a switch after Escape stays idle, preserving late native exits and naming only stopped brews', async (t) => {
  const { coordinator: c, a, b } = await unitFixture();
  t.onTestFinished(() => c.close());

  const {
    session,
    options: { onEvent },
  } = a.sessions[0]!;

  const gate = (a.gate = new TurnGate());
  const sending = c.send('Start');
  await gate.entered;

  const emit = (command: BackgroundCommand) =>
    onEvent({ type: 'command', command });

  const build = { ...timer, id: 'make', description: 'make' };
  const testRun = { ...timer, id: 'suite', description: 'vitest' };
  const watcher = { ...timer, id: 'watch', description: 'watch files' };

  for (const command of [timer, build, testRun, watcher]) emit(command);

  await c.interrupt();
  await sending;
  const close = session.close.bind(session);

  session.close = async (stop) => {
    await close(stop);
    onEvent({ type: 'closed' });
    emit({ ...build, status: 'completed' });
    emit({ ...testRun, status: 'failed', error: 'failed assertion' });
  };

  await c.selectModel(choice);
  emit({ ...timer, status: 'failed' });
  assert.equal(c.snapshot.conversation?.agent, 'b');

  assert.deepEqual(
    a.inputs.map((i) => i.prompt),
    ['Start'],
  );

  assert.equal(b.inputs.length, 0);
  assert.deepEqual(c.snapshot.backgroundCommands, []);

  assert.deepEqual(
    c.snapshot.items
      .filter(
        (i) =>
          i.title?.startsWith('Brew ') && !i.title.startsWith('Brew started'),
      )
      .map((i) => [i.title, i.text]),
    [
      ['Brew completed  make', ''],
      ['Brew failed  vitest', 'failed assertion'],
      ['Brew stopped for runtime switch  wait for build', ''],
      ['Brew stopped for runtime switch  watch files', ''],
    ],
  );

  await c.send('Resume');
  assert.match(b.inputs.at(0)?.context ?? '', /Start/);
});

test('an active choice waits for the ordinary familiar, then interrupts without waiting for the brew', async (t) => {
  const { coordinator: c, a, b } = await unitFixture();
  t.onTestFinished(() => c.close());

  const {
    session,
    options: { onEvent },
  } = a.sessions[0]!;

  const gate = (a.gate = new TurnGate());
  const sending = c.send('keep working');
  await gate.entered;
  const worker = { id: 'other', name: 'ordinary', kind: 'task' };
  onEvent({ type: 'subagent', subagent: { ...worker, status: 'running' } });
  onEvent({ type: 'command', command: timer });
  const switching = c.selectModel(choice);

  await onChange(
    c.subscribe,
    () => !!c.snapshot.pendingModel,
    'blocked choice',
  );

  assert.equal(a.stops.length, 0);
  const interrupt = session.interrupt.bind(session);

  session.interrupt = async (stop) => {
    await interrupt(stop);
    onEvent({ type: 'closed' });
  };

  onEvent({ type: 'subagent', subagent: { ...worker, status: 'completed' } });
  await within(Promise.all([sending, switching]), 3000, 'switch past timer');
  assert.equal((await gate.result).status, 'interrupted');
  assert.match(b.inputs[0]?.context ?? '', /keep working/);

  assert.ok(
    c.snapshot.items.some(
      (i) => i.title === 'Brew stopped for runtime switch  wait for build',
    ),
  );
});

async function register(
  root: string,
  project: string,
  emit: (e: AgentEvent) => void,
  round: string,
) {
  const directory = await reviewDirectory(project);
  const plan = join(directory.path, 'plan.md');
  const brief = join(directory.path, 'brief.md');
  await writeFile(plan, 'the draft');
  await writeFile(brief, round + '\nprivate notes for reviewers');
  const run = randomUUID();

  new FamiliarRun(
    {
      kind: 'familiar-register',
      run,
      name: 'reviewer',
      runtime: 'claude',
      planReview: true,
      reviewInputs: { plan, brief },
    },
    emit,
    undefined,
    { cwd: directory.path, identity: directory.identity, scratch: root },
  );

  return { run, plan, brief };
}

const header =
  'Review round 3, return, unfrozen, author codex:model-a, no selector or sit-outs, no prior coverage';

test('admission unblocks a choice during a turn and the destination reruns only the latest interrupted round', async (t) => {
  const { coordinator: c, a, b, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  const gate = (a.gate = new TurnGate());
  const source = a.sessions[0]!;
  let pending = true;

  Object.defineProperty(source.session, 'switchBlocked', {
    get: () => pending,
  });

  const sending = c.send('review the plan');
  await gate.entered;
  const switching = c.selectModel(choice);

  await onChange(
    c.subscribe,
    () => !!c.snapshot.pendingModel,
    'pending registration',
  );

  const destination = (b.gate = new TurnGate());

  const { plan, brief, run } = await register(
    root,
    project,
    (event) => {
      source.options.onEvent(event);
      pending = false;
    },
    header,
  );

  await within(destination.entered, 3000, 'review continuation');
  const context = b.inputs[0]!.context!;

  for (const value of [
    header,
    run,
    plan,
    brief,
    createHash('sha256').update('the draft').digest('hex'),
    'Reroute the recorded round',
  ])
    assert.ok(context.includes(value), value);

  assert.doesNotMatch(
    context,
    /private notes for reviewers|These familiars were interrupted/,
  );

  const second = header.replace('round 3', 'round 4');
  await register(root, project, b.sessions[0]!.options.onEvent, second);
  gate.open();
  await c.selectModel({ agent: 'a', id: 'a-model' });
  await Promise.all([sending, switching]);
  const next = a.inputs.at(-1)!.context!;
  assert.ok(next.includes(second));
  assert.ok(!next.includes(header));
});

test('a round survives memory recovery and rides the next prompt when the source was idle', async (t) => {
  const { coordinator: c, a, b, root, project } = await fixture();
  t.onTestFinished(() => c.close());
  await c.send('review');
  const { session, options } = a.sessions[0]!;
  await register(root, project, options.onEvent, header);
  const close = session.close.bind(session);

  session.close = async (stop) => {
    await writeFile(
      join(options.memoryDirectories[1]!, 'late.md'),
      'late change',
    );

    await close(stop);
  };

  await c.selectModel(choice);
  assert.equal(c.snapshot.phase, 'recovery');
  await c.recoverMemory('accept');

  await onChange(
    c.subscribe,
    () => c.snapshot.phase === 'idle' && c.snapshot.conversation?.agent === 'b',
    'recovered switch',
  );

  assert.equal(b.inputs.length, 0);
  await c.send('next');
  assert.ok(b.inputs[0]?.context?.includes(header));
});

test('an unreadable round record leaves the review incomplete', async (t) => {
  const { coordinator: c, a, b, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  await c.send('review');

  const { brief } = await register(
    root,
    project,
    a.sessions[0]!.options.onEvent,
    header,
  );

  await writeFile(brief, Buffer.from([255]));
  await c.selectModel(choice);
  await c.send('continue');
  assert.match(b.inputs[0]!.context!, /could not verify its round record/);
  assert.ok(!b.inputs[0]!.context!.includes(header));
});

test('a failed interrupt keeps the natural exit and releases the surviving brew', async (t) => {
  const { coordinator: c, a } = await unitFixture();
  t.onTestFinished(() => c.close());

  const {
    session,
    options: { onEvent },
  } = a.sessions[0]!;

  const gate = (a.gate = new TurnGate());
  const task = c.send('start both');
  await gate.entered;
  const other = { ...timer, id: 'other', description: 'watch tests' };
  onEvent({ type: 'command', command: timer });
  onEvent({ type: 'command', command: other });
  const interrupt = session.interrupt;

  session.interrupt = async () => {
    onEvent({ type: 'command', command: { ...timer, status: 'completed' } });

    throw new Error('interrupt refused');
  };

  try {
    await assert.rejects(c.selectModel(choice), /interrupt refused/);
  } finally {
    session.interrupt = interrupt;
    gate.open();
    await task;
  }

  assert.deepEqual(
    c.snapshot.backgroundCommands.map((c) => c.id),
    ['other'],
  );

  onEvent({ type: 'command', command: { ...other, status: 'stopped' } });

  assert.deepEqual(
    c.snapshot.items.flatMap((i) =>
      i.title?.startsWith('Brew ') ? [i.title] : [],
    ),
    [
      'Brew started  wait for build',
      'Brew started  watch tests',
      'Brew completed  wait for build',
      'Brew stopped  watch tests',
    ],
  );
});

test('unconfirmed source shutdown reports each pending brew once, even after a late completion', async (t) => {
  const { coordinator: c, a } = await unitFixture();
  t.onTestFinished(() => c.close());
  const { onEvent } = a.sessions[0]!.options;
  onEvent({ type: 'command', command: timer });
  a.failClose = true;

  try {
    await assert.rejects(c.selectModel(choice), /Close failed/);
  } finally {
    a.failClose = false;
  }

  onEvent({ type: 'command', command: { ...timer, status: 'completed' } });

  assert.deepEqual(
    c.snapshot.items.flatMap((i) =>
      i.title?.startsWith('Brew ') ? [i.title] : [],
    ),
    [
      'Brew started  wait for build',
      'Brew shutdown unconfirmed  wait for build',
    ],
  );
});

test('queued input carries the interrupted round instead of an automatic continuation', async (t) => {
  const { coordinator: c, a, b, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  const gate = (a.gate = new TurnGate());
  const sending = c.send('review this');
  await gate.entered;
  const { session, options } = a.sessions[0]!;
  await register(root, project, options.onEvent, header);
  const interrupt = session.interrupt.bind(session);

  session.interrupt = async (stop) => {
    await c.send('/next');
    await interrupt(stop);
  };

  const received = Promise.withResolvers<void>();
  b.onSend = async () => received.resolve();
  await Promise.all([sending, c.selectModel(choice)]);
  await within(received.promise, 3000, 'queued request');

  assert.deepEqual(
    b.inputs.map((i) => i.prompt),
    ['/next'],
  );

  assert.ok(b.inputs[0]!.context!.includes(header));
});
