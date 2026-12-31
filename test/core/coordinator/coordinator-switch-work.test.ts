import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { FamiliarRun } from '../../../src/agents/familiar-requests.js';
import type {
  AgentEvent,
  AgentSession,
  BackgroundCommand,
  Subagent,
} from '../../../src/agents/types.js';
import { brews } from '../../../src/core/background-activity.js';
import { reviewDirectory } from '../../../src/core/review/review-files.js';
import { SwitchWork } from '../../../src/core/switch-work.js';
import type { Snapshot } from '../../../src/core/snapshot.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { killRecorded } from '../../fixtures/processes.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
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
  a.gate = undefined;
  const close = session.close.bind(session);

  session.close = async (stop) => {
    await close(stop);
    onEvent({ type: 'closed' });
    emit({ ...build, status: 'completed' });
    emit({ ...testRun, status: 'failed', error: 'failed assertion' });
    emit({ ...timer, status: 'stopped' });
  };

  await c.selectModel(choice);
  emit({ ...timer, status: 'failed' });
  assert.equal(c.snapshot.conversation?.agent, 'b');
  // the source still writes the handoff summary
  assert.equal(a.inputs.length, 2);
  assert.match(a.inputs[1]!.prompt, /handoff summary/i);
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
      ['Brew shutdown unconfirmed  watch files', ''],
    ],
  );

  await c.send('Resume');
  assert.equal(b.inputs[0]?.prompt, 'Resume');

  assert.match(
    b.inputs[0]?.context ?? '',
    /Pending task context from a:\na: finish the migration/,
  );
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
    await session.close(stop);
    onEvent({ type: 'closed' });
  };

  onEvent({ type: 'subagent', subagent: { ...worker, status: 'completed' } });
  await within(Promise.all([sending, switching]), 3000, 'switch past timer');
  assert.equal((await gate.result).status, 'interrupted');
  assert.match(b.inputs[0]?.context ?? '', /keep working/);

  assert.deepEqual(
    c.snapshot.items.flatMap(({ text }) =>
      text?.startsWith('Model choice:') ? [text] : [],
    ),
    [
      'Model choice: b · b-model, waits for running work',
      'Model choice: b · b-model, now interrupts the current work',
    ],
  );

  assert.ok(
    c.snapshot.items.some(
      (i) => i.title === 'Brew shutdown unconfirmed  wait for build',
    ),
  );
});

for (const listed of [true, false])
  test(`an ordinary familiar admitted during the drain keeps its source until it exits${listed ? '' : ', even with nothing listed before'}`, async (t) => {
    const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
    const { coordinator: c, coordination, a } = await f.start();

    const {
      session,
      options: { onEvent },
    } = a.sessions[0]!;

    if (listed) onEvent({ type: 'command', command: timer });

    const worker = { id: 'late', name: 'ordinary', kind: 'task' };
    const reopened = Promise.withResolvers<void>();
    const drain = coordination.quiesce.bind(coordination);

    vi.spyOn(coordination, 'quiesce').mockImplementationOnce(async () => {
      const restore = await drain();
      onEvent({ type: 'subagent', subagent: { ...worker, status: 'running' } });

      onEvent({
        type: 'command',
        command: { ...timer, familiars: [worker.id] },
      });

      return () => {
        restore();
        reopened.resolve();
      };
    });

    const switching = c.selectModel(choice);
    await within(reopened.promise, 3000, 'source reporting reopened');
    assert.equal(session.closed, false);
    onEvent({ type: 'subagent', subagent: { ...worker, status: 'completed' } });

    onEvent({
      type: 'command',
      command: { ...timer, familiars: [worker.id], status: 'completed' },
    });

    await switching;
    assert.equal(c.snapshot.conversation?.agent, 'b');
    assert.equal(session.closed, true);
  });

async function register(
  root: string,
  project: string,
  emit: (e: AgentEvent) => void,
  round: string,
  filename = 'plan.md',
  prepared = true,
  revision = false,
) {
  const directory = await reviewDirectory(project);
  const plan = join(directory.path, filename);
  const brief = join(directory.path, 'brief.md');
  await writeFile(plan, 'the draft');

  const comparisons = revision
    ? {
        previous: join(directory.path, 'previous.md'),
        findings: join(directory.path, 'blockers.json'),
      }
    : {};

  const previousSha256 = createHash('sha256')
    .update('earlier draft')
    .digest('hex');

  const blockerFile =
    '{"findings":[{"summary":"Missing check","correction":"Add the check"}]}';

  const findingsSha256 = createHash('sha256').update(blockerFile).digest('hex');

  const notes =
    (revision
      ? `${round} previous-sha256=${previousSha256} findings-sha256=${findingsSha256}`
      : round) + '\nprivate notes for reviewers';

  if (comparisons.previous && comparisons.findings) {
    await writeFile(comparisons.previous, 'earlier draft');
    await writeFile(comparisons.findings, blockerFile);
  }

  await writeFile(brief, notes);
  const run = randomUUID();

  const familiar = new FamiliarRun(
    {
      kind: 'familiar-register',
      run,
      name: 'reviewer',
      runtime: 'claude',
      planReview: true,
      reviewInputs: { plan, brief, ...comparisons },
    },
    emit,
    undefined,
    { cwd: directory.path, identity: directory.identity, scratch: root },
  );

  // the wrapper reads its inputs after admission, so their digests arrive on a later update
  const prepare = () =>
    familiar.report({
      kind: 'familiar-update',
      run,
      sequence: 0,
      progress: {
        status: 'running',
        reviewDigests: {
          planSha256: createHash('sha256').update('the draft').digest('hex'),
          briefSha256: createHash('sha256').update(notes).digest('hex'),
          ...(revision && { previousSha256, findingsSha256 }),
        },
      },
    });

  if (prepared) prepare();

  return {
    run,
    plan,
    brief,
    prepare,
    ...comparisons,
    subagent: familiar.subagent,
  };
}

const header =
  'Review round 3, return, unfrozen, 1 earlier round with verified blockers, author codex:model-a, no selector or sit-outs, no prior coverage';

for (const changed of [undefined, 'previous', 'findings'] as const)
  test(`a switch ${changed ? `rejects a changed ${changed} file` : 'keeps the verified revision paths from a digest-only brief'}`, async (t) => {
    const { coordinator: c, a, b, root, project } = await unitFixture();
    t.onTestFinished(() => c.close());
    await c.send('review');

    const round = await register(
      root,
      project,
      a.sessions[0]!.options.onEvent,
      'Review round 3 plan=f72ccd80-4d9f-450d-90d7-e440e494062f attempt=1',
      'plan.md',
      true,
      true,
    );

    if (changed) await writeFile(round[changed]!, 'different bytes');

    await c.selectModel(choice);
    await c.send('continue');
    const context = b.inputs[0]!.context!;

    if (changed) {
      assert.match(context, /could not verify its round record/);

      return;
    }

    const line = context
      .split('\n')
      .find((entry) => entry.startsWith('{"planSha256"'));

    assert.ok(line);

    assert.deepEqual(JSON.parse(line).inputs, [
      {
        plan: round.plan,
        brief: round.brief,
        previous: round.previous,
        findings: round.findings,
        previousSha256: round.subagent.reviewDigests?.previousSha256,
        findingsSha256: round.subagent.reviewDigests?.findingsSha256,
      },
    ]);
  });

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

  const { plan, brief, run, prepare } = await register(
    root,
    project,
    (event) => {
      source.options.onEvent(event);
      pending = false;
    },
    header,
    'plan.md',
    false,
  );

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(b.inputs.length, 0);
  assert.equal(a.stops.length, 0);
  prepare();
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

  await register(
    root,
    project,
    b.sessions[0]!.options.onEvent,
    second,
    'revision.md',
  );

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

  assert.ok(
    c.snapshot.items.some(({ text }) =>
      text.includes('Using accepted memory.'),
    ),
  );

  await onChange(
    c.subscribe,
    () => c.snapshot.phase === 'idle' && c.snapshot.conversation?.agent === 'b',
    'recovered switch',
  );

  assert.equal(b.inputs.length, 0);
  await c.send('next');
  assert.ok(b.inputs[0]?.context?.includes(header));
});

for (const [status, when] of [
  ['completed', 'interrupt'],
  ['failed', 'interrupt'],
  ['failed', 'close'],
] as const)
  test(`a reviewer that ${status === 'completed' ? 'completes' : 'fails'} ${when === 'interrupt' ? 'before the native disconnect needs no rerun' : 'during the native disconnect keeps its round'}`, async (t) => {
    const { coordinator: c, a, b, root, project } = await unitFixture();
    t.onTestFinished(() => c.close());
    const gate = (a.gate = new TurnGate());
    const sending = c.send('review');
    await gate.entered;
    const { session, options } = a.sessions[0]!;
    const { subagent } = await register(root, project, options.onEvent, header);

    const ended = () =>
      options.onEvent({ type: 'subagent', subagent: { ...subagent, status } });

    const stop = session[when].bind(session);

    session[when] = async (options) => {
      ended();
      await stop(options);
    };

    await Promise.all([sending, c.selectModel(choice)]);
    assert.equal(b.inputs.length, 1);
    const rerun = b.inputs[0]!.context!.includes('Reroute the recorded round');
    assert.equal(rerun, when === 'close');
  });

test('destination failure leaves the interrupted round for one source prompt', async (t) => {
  const { coordinator: c, a, b, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  await c.send('review');
  await register(root, project, a.sessions[0]!.options.onEvent, header);
  b.failConnect = true;
  await assert.rejects(c.selectModel(choice), /Destination unavailable/);
  await c.send('resume');
  assert.ok(a.inputs.at(-1)?.context?.includes(header));
  await c.send('next');
  assert.ok(!a.inputs.at(-1)?.context?.includes(header));
});

for (const replacement of ['invalid brief', 'valid brief', 'draft'])
  test(
    'a replaced ' + replacement + ' leaves the review incomplete',
    async (t) => {
      const { coordinator: c, a, b, root, project } = await unitFixture();
      t.onTestFinished(() => c.close());
      await c.send('review');

      const { plan, brief } = await register(
        root,
        project,
        a.sessions[0]!.options.onEvent,
        header,
      );

      if (replacement === 'draft') await writeFile(plan, 'a different draft');
      else
        await writeFile(
          brief,
          replacement === 'invalid brief'
            ? Buffer.from([255])
            : header + '\nnew notes',
        );

      await c.selectModel(choice);
      await c.send('continue');
      assert.match(b.inputs[0]!.context!, /could not verify its round record/);
      assert.ok(!b.inputs[0]!.context!.includes(header));
    },
  );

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

test('/clear discards an interrupted round', async (t) => {
  const { coordinator: c, a, b, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  await c.send('review');
  await register(root, project, a.sessions[0]!.options.onEvent, header);
  await c.selectModel(choice);
  await c.clear();
  await c.send('next');
  assert.ok(!b.inputs.at(-1)?.context?.includes(header));
});

test('a source close that fails after stopping the reviewer keeps its round', async (t) => {
  const { coordinator: c, a, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  await c.send('review');
  await register(root, project, a.sessions[0]!.options.onEvent, header);
  a.failClose = true;

  try {
    await assert.rejects(c.selectModel(choice), /Close failed/);
  } finally {
    a.failClose = false;
  }

  await c.send('resume');
  assert.ok(a.inputs.at(-1)?.context?.includes(header));
});

test('a brew owing its exit when the source closes on its interrupt does not hold the switch', async (t) => {
  const { coordinator: c, a, b } = await unitFixture();
  t.onTestFinished(() => c.close());

  const {
    session,
    options: { onEvent },
  } = a.sessions[0]!;

  const gate = (a.gate = new TurnGate());
  const sending = c.send('keep working');
  await gate.entered;
  onEvent({ type: 'command', command: timer });
  const interrupt = session.interrupt.bind(session);

  session.interrupt = async (stop) => {
    onEvent({ type: 'command', command: { ...timer, awaitingExit: true } });
    await interrupt(stop);
    // Claude closes a switching session on an interrupt receipt that needs one
    await session.close();
    onEvent({ type: 'closed' });
  };

  await within(
    Promise.all([sending, c.selectModel(choice)]),
    3000,
    'switch past the owed exit',
  );

  assert.equal(c.snapshot.conversation?.agent, 'b');
  assert.match(b.inputs[0]?.context ?? '', /keep working/);

  assert.ok(
    c.snapshot.items.some(
      (i) => i.title === 'Brew shutdown unconfirmed  wait for build',
    ),
  );
});

test('an interrupting switch shuts familiar admission only after the source turn stops, then waits out a late familiar', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const { coordinator: c, coordination, a } = await f.start();

  const {
    session,
    options: { onEvent },
  } = a.sessions[0]!;

  const gate = (a.gate = new TurnGate());
  const sending = c.send('keep working');
  await gate.entered;
  onEvent({ type: 'command', command: timer });
  const worker = { id: 'late', name: 'ordinary', kind: 'task' };
  const reopened = Promise.withResolvers<void>();
  const drain = coordination.quiesce.bind(coordination);
  let interrupted: boolean | undefined;

  vi.spyOn(coordination, 'quiesce').mockImplementationOnce(async () => {
    // the source turn can still read coordination context until its interrupt
    interrupted = a.stops.some((stop) => stop.operation === 'interrupt');
    const restore = await drain();
    onEvent({ type: 'subagent', subagent: { ...worker, status: 'running' } });
    onEvent({ type: 'command', command: { ...timer, familiars: [worker.id] } });

    return () => {
      restore();
      reopened.resolve();
    };
  });

  const switching = c.selectModel(choice);
  await within(reopened.promise, 3000, 'source reporting reopened');
  assert.equal(interrupted, true);
  assert.equal(session.closed, false);
  onEvent({ type: 'subagent', subagent: { ...worker, status: 'completed' } });

  onEvent({
    type: 'command',
    command: { ...timer, familiars: [worker.id], status: 'completed' },
  });

  await within(Promise.all([sending, switching]), 3000, 'switch after worker');
  assert.equal((await gate.result).status, 'interrupted');
  assert.equal(c.snapshot.conversation?.agent, 'b');
  assert.equal(session.closed, true);
});

test('a listed brew whose ordinary familiars have ended does not hold the switch', async (t) => {
  const { coordinator: c, a, b } = await unitFixture();
  t.onTestFinished(() => c.close());
  const { onEvent } = a.sessions[0]!.options;
  const gate = (a.gate = new TurnGate());
  const sending = c.send('keep working');
  await gate.entered;
  const worker = { id: 'done', name: 'ordinary', kind: 'task' };
  onEvent({ type: 'subagent', subagent: { ...worker, status: 'completed' } });
  onEvent({ type: 'command', command: { ...timer, familiars: [worker.id] } });
  // the familiar ended before its script listed, so the script is an ordinary brew
  assert.deepEqual(brews(c.snapshot), [{ ...timer, familiars: [worker.id] }]);

  await within(
    Promise.all([sending, c.selectModel(choice)]),
    3000,
    'switch past the listed brew',
  );

  assert.equal(c.snapshot.conversation?.agent, 'b');
  assert.match(b.inputs[0]?.context ?? '', /keep working/);
});

test('a brew first listed during the switch is one the source stops', () => {
  const commands: AgentSession['commands'] = {};

  const snapshot = {
    backgroundCommands: [],
    subagents: [],
  } as unknown as Snapshot;

  const published: unknown[] = [];

  new SwitchWork(
    { commands } as AgentSession,
    () => snapshot,
    (event) => published.push(event),
  ).receive(timer);

  assert.equal(commands.switching?.(timer.id, timer.startedAt), true);
  assert.deepEqual(published, [{ type: 'command', command: timer }]);
});

for (const changed of [false, true])
  test(`reviewers reading their own copies of one round leave one record${changed ? ' from the copy that still verifies' : ''}`, async (t) => {
    const { coordinator: c, a, b, root, project } = await unitFixture();
    t.onTestFinished(() => c.close());
    await c.send('review');
    const { onEvent } = a.sessions[0]!.options;
    const first = await register(root, project, onEvent, header);
    const second = await register(root, project, onEvent, header, 'copy.md');

    if (changed) await writeFile(second.plan, 'a different draft');

    await c.selectModel(choice);
    await c.send('continue');
    const context = b.inputs[0]!.context!;
    assert.equal(context.split('Reroute the recorded round').length, 2);
    assert.ok(context.includes(first.plan));
    assert.equal(context.includes(second.plan), !changed);
  });

test("a brew first listed while an interrupt runs is the switch's to stop even when nothing was listed before", async (t) => {
  const { coordinator: c, a } = await unitFixture();
  t.onTestFinished(() => c.close());

  const {
    session,
    options: { onEvent },
  } = a.sessions[0]!;

  const gate = (a.gate = new TurnGate());
  const sending = c.send('keep working');
  await gate.entered;
  const interrupt = session.interrupt.bind(session);

  session.interrupt = async (stop) => {
    onEvent({ type: 'command', command: timer });
    await interrupt(stop);
  };

  await Promise.all([sending, c.selectModel(choice)]);

  assert.ok(
    c.snapshot.items.some(
      (i) => i.title === 'Brew shutdown unconfirmed  wait for build',
    ),
  );
});

test('a tracked brew stays tracked across exit waits and is retired by its terminal event', () => {
  const commands: AgentSession['commands'] = {};

  const snapshot = {
    backgroundCommands: [],
    subagents: [
      { id: 'done', name: 'ordinary', kind: '', status: 'completed' },
    ],
  } as unknown as Snapshot;

  const work = new SwitchWork(
    { commands } as AgentSession,
    () => snapshot,
    () => {},
  );

  work.receive(timer);
  work.receive({ ...timer, awaitingExit: true, familiars: ['done'] });
  assert.equal(work.tracks(timer.id, timer.startedAt), true);
  work.receive({ ...timer, status: 'completed' });
  assert.equal(work.tracks(timer.id, timer.startedAt), false);
  work.receive({ ...timer, startedAt: 2 });
  assert.equal(work.tracks(timer.id, 2), true);
});

const reviewer = {
  id: 'reviewer',
  name: 'reviewer',
  kind: 'familiar',
  planReview: true,
  status: 'running',
} satisfies Subagent;

const reviewerCases: [string, (work: SwitchWork) => void, boolean][] = [
  [
    'fails during disconnect keeps',
    (work) => {
      work.beginDisconnect();
      work.observe({ ...reviewer, status: 'failed' });
    },
    true,
  ],
  [
    'completes then fails during disconnect keeps',
    (work) => {
      work.beginDisconnect();
      work.observe({ ...reviewer, status: 'completed' });
      work.observe({ ...reviewer, status: 'failed' });
    },
    true,
  ],
  [
    'the switch interrupt stops before disconnect keeps',
    (work) => work.observe({ ...reviewer, status: 'stopped' }),
    true,
  ],
  [
    'completes then fails and is captured again before disconnect keeps',
    (work) => {
      work.observe({ ...reviewer, status: 'completed' });
      work.observe({ ...reviewer, status: 'failed' });
      work.observe({ ...reviewer, status: 'failed' });
    },
    true,
  ],
];

for (const [name, events, stops] of reviewerCases)
  test(`a reviewer that ${name} its round`, () => {
    const work = new SwitchWork(
      { commands: {} } as AgentSession,
      () => ({ backgroundCommands: [], subagents: [] }) as unknown as Snapshot,
      () => {},
    );

    work.observe(reviewer);
    events(work);
    assert.equal(work.stops, stops);
  });

for (const closed of [false, true])
  test(`a reviewer that fails during the drain ${closed ? 'after source closure leaves an' : 'with the source still live leaves no'} interrupted round`, async (t) => {
    const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
    const { coordinator: c, coordination, a, b } = await f.start();
    await c.send('review the plan');

    const {
      session,
      options: { cwd, onEvent },
    } = a.sessions[0]!;

    const drain = coordination.quiesce.bind(coordination);

    vi.spyOn(coordination, 'quiesce').mockImplementationOnce(
      async (switching) => {
        const finish = await drain(switching);
        const { subagent } = await register(f.root, cwd, onEvent, header);
        const command = { ...timer, familiars: [subagent.id] };
        onEvent({ type: 'command', command });

        if (closed) await session.close();

        onEvent({
          type: 'subagent',
          subagent: { ...subagent, status: 'failed' },
        });

        onEvent({ type: 'command', command: { ...command, status: 'failed' } });

        return finish;
      },
    );

    await c.selectModel(choice);
    assert.equal(c.snapshot.conversation?.agent, 'b');
    await c.send('continue');
    const context = b.inputs.map((input) => input.context).join('\n');

    if (closed) assert.match(context, /Reroute the recorded round/);
    else
      assert.doesNotMatch(
        context,
        /interrupted a plan review|Reroute the recorded round/,
      );
  });

for (const closed of [false, true])
  test(`a reviewer stopped and then failed during the drain ${closed ? 'after source closure' : 'with the source still live'} keeps its round`, async (t) => {
    const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
    const { coordinator: c, coordination, a, b } = await f.start();
    await c.send('review the plan');

    const {
      session,
      options: { cwd, onEvent },
    } = a.sessions[0]!;

    const drain = coordination.quiesce.bind(coordination);

    vi.spyOn(coordination, 'quiesce').mockImplementationOnce(
      async (switching) => {
        const finish = await drain(switching);
        const { subagent } = await register(f.root, cwd, onEvent, header);
        const command = { ...timer, familiars: [subagent.id] };
        onEvent({ type: 'command', command });

        if (closed) await session.close();

        onEvent({
          type: 'subagent',
          subagent: { ...subagent, status: 'stopped' },
        });

        onEvent({
          type: 'subagent',
          subagent: { ...subagent, status: 'failed' },
        });

        onEvent({ type: 'command', command: { ...command, status: 'failed' } });

        return finish;
      },
    );

    await c.selectModel(choice);
    assert.equal(c.snapshot.conversation?.agent, 'b');
    await c.send('continue');
    const context = b.inputs.map((input) => input.context).join('\n');
    assert.match(context, /Reroute the recorded round/);
  });

for (const late of ['listed', 'completed'] as const)
  test(`an interrupted turn ${late === 'listed' ? 'waits when a brew first lists' : 'resumes when its listed brew completes on its own'} while an idle switch closes the source`, async (t) => {
    const { coordinator: c, a, b } = await unitFixture();
    t.onTestFinished(() => c.close());

    const {
      session,
      options: { onEvent },
    } = a.sessions[0]!;

    const gate = (a.gate = new TurnGate());
    const sending = c.send('Start');
    await gate.entered;
    await c.interrupt();
    await sending;
    a.gate = undefined;

    if (late === 'completed') onEvent({ type: 'command', command: timer });

    const close = session.close.bind(session);

    session.close = async (stop) => {
      onEvent({
        type: 'command',
        command: late === 'listed' ? timer : { ...timer, status: 'completed' },
      });

      await close(stop);
      onEvent({ type: 'closed' });
    };

    await within(c.selectModel(choice), 3000, 'idle switch');
    assert.equal(c.snapshot.conversation?.agent, 'b');
    assert.equal(b.inputs.length, late === 'listed' ? 0 : 1);
  });

for (const [late, owned, listed] of [
  ['a familiar a listed brew registers', false, true],
  ['a familiar Witch owns that a listed brew registers', true, true],
  ['a familiar an unlisted terminal registers', false, false],
  ['a familiar Witch owns that an unlisted terminal registers', true, false],
  ['an exit a listed brew comes to owe', undefined, true],
] as const)
  test(`${late} just before the source disconnects keeps the switch waiting`, async (t) => {
    const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
    const { coordinator: c, coordination, a } = await f.start();

    const {
      session,
      options: { onEvent, familiarOwner },
    } = a.sessions[0]!;

    onEvent({ type: 'command', command: timer });
    const internal = c as unknown as { save(): Promise<void> };
    const save = internal.save.bind(c);
    let registered = false;
    let worker = { id: 'late', name: 'ordinary', kind: 'task' };
    let run: FamiliarRun | undefined;
    let blocked = false;
    Object.defineProperty(session, 'switchBlocked', { get: () => blocked });

    // a detached familiar the switch never held, since it registered after the switch started
    const identity = owned
      ? await (async () => {
          const runner = spawn(
            process.execPath,
            ['-e', 'setInterval(() => {}, 1 << 30)'],
            { detached: true, stdio: 'ignore' },
          );

          runner.unref();
          const found = await identifyProcess(runner.pid!);
          assert.ok(found);
          t.onTestFinished(async () => void (await killRecorded(found)));

          return found;
        })()
      : undefined;

    // the provisional handoff save comes just before connect
    vi.spyOn(internal, 'save').mockImplementation(async () => {
      if (c.snapshot.phase === 'switching' && !registered) {
        registered = true;

        if (owned === undefined) {
          onEvent({
            type: 'command',
            command: { ...timer, awaitingExit: true },
          });

          return save();
        }

        if (identity) {
          run = new FamiliarRun(
            {
              kind: 'familiar-register',
              run: randomUUID(),
              name: 'late',
              runtime: 'codex',
            },
            (event) => familiarOwner!.emit(event),
          );

          familiarOwner!.own(run, identity, {
            conversation: 'origin',
            activation: 'origin',
          });

          worker = run.subagent;
        } else {
          // an unlisted codex terminal blocks the switch in its adapter before it has a command row
          blocked = !listed;

          onEvent({
            type: 'subagent',
            subagent: { ...worker, status: 'running' },
          });
        }

        if (listed)
          onEvent({
            type: 'command',
            command: { ...timer, familiars: [worker.id] },
          });
      }

      return save();
    });

    let finished = false;

    const finish = () => {
      finished = true;
      blocked = false;

      if (owned === undefined)
        return onEvent({
          type: 'command',
          command: { ...timer, status: 'completed' },
        });

      if (run)
        run.report({
          kind: 'familiar-update',
          run: run.subagent.run!,
          sequence: 0,
          progress: { status: 'completed', report: 'Late report.' },
        });
      else
        onEvent({
          type: 'subagent',
          subagent: { ...worker, status: 'completed' },
        });

      if (listed)
        onEvent({
          type: 'command',
          command: { ...timer, familiars: [worker.id], status: 'completed' },
        });
    };

    const drain = coordination.quiesce.bind(coordination);

    // the switch reopens the mailbox and waits, so the worker can finish
    vi.spyOn(coordination, 'quiesce').mockImplementationOnce(async () => {
      const restore = await drain();

      return () => {
        restore();
        finish();
      };
    });

    const close = session.close.bind(session);
    let closedEarly: boolean | undefined;

    session.close = async (stop) => {
      closedEarly ??= !finished;
      await close(stop);
    };

    await within(c.selectModel(choice), 3000, 'switch after worker');
    assert.equal(registered, true);
    assert.equal(closedEarly, false);
    assert.equal(c.snapshot.conversation?.agent, 'b');
  });

test('digests that first arrive with a staged receipt reach a running reviewer', async (t) => {
  const { coordinator: c, root, project } = await unitFixture();
  t.onTestFinished(() => c.close());
  const directory = await reviewDirectory(project);
  const events: AgentEvent[] = [];
  const run = randomUUID();

  const familiar = new FamiliarRun(
    {
      kind: 'familiar-register',
      run,
      name: 'reviewer',
      runtime: 'claude',
      planReview: true,
    },
    (event) => events.push(event),
    undefined,
    { cwd: directory.path, identity: directory.identity, scratch: root },
  );

  const reviewDigests = {
    planSha256: 'a'.repeat(64),
    briefSha256: 'b'.repeat(64),
  };

  familiar.report({
    kind: 'familiar-update',
    run,
    sequence: 0,
    progress: {
      status: 'completed',
      model: 'observed',
      report: JSON.stringify({
        status: 'completed',
        runtime: 'claude',
        model: 'observed',
        planSha256: reviewDigests.planSha256,
        findings: [],
      }),
      receiptFile: {
        path: join(root, 'receipt.json'),
        device: '1',
        inode: '1',
      } as never,
      reviewDigests,
    },
  });

  const latest = events.at(-1);
  assert.equal(latest?.type, 'subagent');
  assert.equal(latest.subagent.status, 'running');
  assert.deepEqual(latest.subagent.reviewDigests, reviewDigests);
});
