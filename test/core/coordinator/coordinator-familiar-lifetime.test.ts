import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { FamiliarRun } from '../../../src/agents/familiar-requests.js';
import { identifyProcess, runs } from '../../../src/persistence/process.js';
import { TurnGate } from '../../fixtures/agent.js';
import { unitFixture, when } from '../../fixtures/coordinator.js';
import { killRecorded } from '../../fixtures/processes.js';
import { settle } from '../../fixtures/ui.js';
import { eventually, within } from '../../fixtures/within.js';

const report = 'Keep the foreign key.';

/** a turn held open on runtime `a` while a familiar Witch owns runs, its runner a process leading its own group. */
async function delegated(t: TestContext) {
  const f = await unitFixture();
  const { coordinator, a, b } = f;
  t.onTestFinished(() => coordinator.close());
  a.gate = new TurnGate();
  const sending = coordinator.send('Delegate a review');
  await a.gate.entered;
  const source = a.sessions[0]!;
  const owner = source.options.familiarOwner;
  assert.ok(owner);

  const runner = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1 << 30)'],
    { detached: true, stdio: 'ignore' },
  );

  runner.unref();
  const identity = await identifyProcess(runner.pid!);
  assert.ok(identity);
  t.onTestFinished(async () => void (await killRecorded(identity)));
  const id = randomUUID();

  const run = new FamiliarRun(
    { kind: 'familiar-register', run: id, name: 'review', runtime: 'codex' },
    (event) => owner.emit(event),
  );

  owner.own(
    run,
    identity,
    { conversation: 'origin', activation: 'origin' },
    'launch',
  );

  let sequence = 0;

  return {
    ...f,
    source,
    sending,
    run,
    identity,
    row: () =>
      coordinator.snapshot.subagents.find(
        (subagent) => subagent.id === run.subagent.id,
      ),
    complete: () =>
      run.report({
        kind: 'familiar-update',
        run: id,
        sequence: sequence++,
        progress: { status: 'completed', report },
      }),
    reported: (inputs = b.inputs) =>
      inputs.some(({ familiarReports }) =>
        familiarReports?.some((text) => text.includes(report)),
      ),
    switched: () => coordinator.snapshot.conversation?.agent === 'b',
  };
}

test('a cross-runtime choice interrupts a turn whose familiar still runs, and the familiar reports to the destination', async (t) => {
  const f = await delegated(t);
  const { coordinator } = f;
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.source.session.closed, true);
  assert.equal(f.switched(), true);
  assert.equal(await runs(f.identity), true);
  assert.equal(f.row()?.status, 'running');
  f.complete();
  await when(coordinator, () => f.reported());
  assert.equal(f.reported(f.a.inputs), false);
});

test('a plan reviewer row beside the familiar does not mark the familiar stopped when the source closes', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;

  source.options.onEvent({
    type: 'subagent',
    subagent: {
      id: 'reviewer',
      name: 'plan review',
      kind: 'familiar',
      status: 'running',
      planReview: true,
      reviewDigests: {
        planSha256: 'a'.repeat(64),
        briefSha256: 'b'.repeat(64),
      },
    },
  });

  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);
  assert.equal(f.row()?.status, 'running');
  f.complete();
  await when(coordinator, () => f.reported());
});

test('a familiar whose command handed its report to the source before the choice is not delivered again', async (t) => {
  const f = await delegated(t);
  const { coordinator } = f;
  f.complete();
  f.run.end('completed');
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);
  await coordinator.send('Continue');
  assert.equal(f.reported(), false);
});

test('a familiar that finished before the choice, with its command still to hand the report over, reports to the destination', async (t) => {
  const f = await delegated(t);
  const { coordinator } = f;
  f.complete();
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);
  await when(coordinator, () => f.reported());
  assert.equal(f.reported(f.a.inputs), false);

  // the row is marked as delivered, so the destination reads the report once, through the report channel
  assert.equal(
    coordinator.snapshot.items.find(({ text }) => text.includes(report))
      ?.reportRun,
    f.run.subagent.run,
  );

  assert.equal(JSON.stringify(f.b.inputs).split(report).length - 1, 1);
});

test('the row of the command that only launched a taken familiar is left out with its report, with the output it takes afterwards', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  f.complete();

  const output = (text: string, done: boolean) =>
    source.options.onEvent({
      type: 'tool',
      id: 'launch',
      title: 'witch --familiar-detach',
      text,
      done,
    });

  output('WITCH_FAMILIAR marker\n', false);
  const close = source.session.close.bind(source.session);

  // the wrapper reports to its mailbox before it prints, so the report can reach the row after Witch took the run
  source.session.close = async (...stop) => {
    output(`${report}\n\nSaved report: report.txt`, true);

    return close(...stop);
  };

  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);
  await when(coordinator, () => f.reported());

  const holding = coordinator.snapshot.items.filter(({ text }) =>
    text.includes(report),
  );

  assert.deepEqual(
    holding.map(({ kind, reportRun }) => [kind, reportRun]),
    [
      ['tool', f.run.subagent.run],
      [holding[1]?.kind, f.run.subagent.run],
    ],
  );

  assert.equal(JSON.stringify(f.b.inputs).split(report).length - 1, 1);
});

test("another command's output that holds a taken report's text stays in the handoff", async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  f.complete();

  source.options.onEvent({
    type: 'tool',
    id: 'other',
    title: 'cat notes.txt',
    text: `Notes\n${report}\nMore notes`,
    done: true,
  });

  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);
  await when(coordinator, () => f.reported());

  assert.equal(
    coordinator.snapshot.items.find(({ id }) => id.endsWith('/other'))
      ?.reportRun,
    undefined,
  );

  assert.ok(JSON.stringify(f.b.inputs).includes('More notes'));
});

test('a finished familiar that a later source turn pruned is still marked and delivered once when Witch takes it', async (t) => {
  const f = await delegated(t);
  const { coordinator } = f;
  f.complete();
  f.a.gate!.open();
  await f.sending;
  f.a.gate = undefined;
  await coordinator.send('Carry on');
  assert.equal(f.row(), undefined);
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  assert.equal(f.switched(), true);
  await when(coordinator, () => f.reported());

  assert.equal(
    coordinator.snapshot.items.find(({ text }) => text.includes(report))
      ?.reportRun,
    f.run.subagent.run,
  );

  assert.equal(JSON.stringify(f.b.inputs).split(report).length - 1, 1);
});

test('a cross-runtime choice stops a brew and takes the familiar beside it', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;

  source.options.onEvent({
    type: 'command',
    command: {
      id: 'brew',
      description: 'sleep 60',
      status: 'running',
      startedAt: 1,
    },
  });

  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(source.session.closed, true);
  assert.equal(f.switched(), true);

  assert.ok(
    coordinator.snapshot.items.some(
      ({ title }) => title === 'Brew shutdown unconfirmed  sleep 60',
    ),
  );

  assert.equal(await runs(f.identity), true);
  f.complete();
  await when(coordinator, () => f.reported());
});

/** lists the command that launched the familiar, which its adapter saw do nothing else when `carrier` is set. */
async function listed(
  f: Awaited<ReturnType<typeof delegated>>,
  carrier: boolean,
) {
  const { coordinator, source } = f;

  const command = (status: 'running' | 'completed') =>
    source.options.onEvent({
      type: 'command',
      command: {
        id: 'launch',
        description: 'witch --familiar-detach',
        status,
        startedAt: 1,
        familiars: [f.run.subagent.id],
        ...(carrier && { carrier: true as const }),
      },
    });

  command('running');

  await when(
    coordinator,
    () => coordinator.snapshot.backgroundCommands.length === 1,
  );

  return command;
}

test('a listed command that only launched the familiar does not hold a cross-runtime choice', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  await listed(f, true);
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(source.session.closed, true);
  assert.equal(f.switched(), true);
  assert.equal(f.row()?.status, 'running');
  assert.deepEqual(coordinator.snapshot.backgroundCommands, []);
});

test('a listed command that only launched the familiar and comes to owe its exit at the interrupt does not hold the switch', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  await listed(f, true);
  const interrupt = source.session.interrupt.bind(source.session);

  // claude drops a launch-only brew from its list without an exit as the turn stops
  source.session.interrupt = async (options) => {
    source.options.onEvent({
      type: 'command',
      command: {
        id: 'launch',
        description: 'witch --familiar-detach',
        status: 'running',
        startedAt: 1,
        familiars: [f.run.subagent.id],
        carrier: true,
        awaitingExit: true,
      },
    });

    await interrupt(options);
  };

  await within(
    coordinator.selectModel({ agent: 'b', id: 'b-model' }),
    3000,
    'the switch past the held carrier',
  );

  await f.sending;
  assert.equal(f.switched(), true);
  assert.equal(f.row()?.status, 'running');
});

test('a listed command that launched the familiar beside other work holds a cross-runtime choice', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  const command = await listed(f, false);
  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  f.a.gate!.open();
  await f.sending;
  assert.equal(source.session.closed, false);
  assert.equal(f.run.owner?.released, false);
  command('completed');
  f.complete();
  await within(switching, 5000, 'the switch after the command ended');
  assert.equal(f.switched(), true);
});

test('a cross-runtime choice that is canceled gives the familiar back to the source', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  let outliving = true;

  Object.defineProperty(source.session, 'switchBlocked', {
    get: () =>
      outliving && f.a.stops.some(({ operation }) => operation === 'interrupt'),
  });

  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.run.owner?.released, true);
  await coordinator.interrupt();
  await switching.catch(() => {});
  outliving = false;
  assert.equal(source.session.closed, false);
  assert.equal(f.switched(), false);
  assert.equal(f.run.owner?.released, false);
});

test("a released familiar's pending request keeps its row through the switch, and its answer reaches the familiar", async (t) => {
  const f = await delegated(t);
  const { coordinator, run } = f;
  const id = run.subagent.run!;

  run.report({
    kind: 'familiar-request',
    run: id,
    request: {
      id: 'approval',
      kind: 'approval',
      title: 'Allow the command?',
      detail: 'ls',
    },
  });

  await when(coordinator, () => coordinator.snapshot.requests.length === 1);
  const [request] = coordinator.snapshot.requests;
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);

  assert.deepEqual(coordinator.snapshot.requests, [
    { ...request, replayed: true },
  ]);

  await coordinator.respond(request!.id, { decision: 'accept' });

  assert.deepEqual(
    run.report({ kind: 'familiar-request-poll', run: id, id: 'approval' }),
    { kind: 'familiar-response', response: { decision: 'accept' } },
  );
});

test("an owned familiar's managed approval sent again as replayed keeps its decisions and command, and its cancel stops no Witch turn", async (t) => {
  const f = await delegated(t);
  const { coordinator, run, a } = f;
  const id = run.subagent.run!;

  const request = {
    id: 'managed',
    kind: 'approval' as const,
    title: 'deploy production',
    detail: '{}',
    commandTitle: true,
    decisions: ['decline' as const, 'cancel' as const],
  };

  run.report({ kind: 'familiar-request', run: id, request });
  await when(coordinator, () => coordinator.snapshot.requests.length === 1);
  assert.equal(coordinator.snapshot.requests[0]!.replayed, undefined);

  run.report({
    kind: 'familiar-request',
    run: id,
    request: { ...request, replayed: true },
  });

  await when(
    coordinator,
    () => coordinator.snapshot.requests[0]?.replayed === true,
  );

  const [shown, ...rest] = coordinator.snapshot.requests;
  assert.deepEqual(rest, []);
  assert.equal(shown!.commandTitle, true);
  assert.deepEqual(shown!.decisions, ['decline', 'cancel']);
  await coordinator.respond(shown!.id, { decision: 'cancel' });

  assert.equal(
    a.stops.some(({ operation }) => operation === 'interrupt'),
    false,
  );

  assert.deepEqual(
    run.report({ kind: 'familiar-request-poll', run: id, id: 'managed' }),
    { kind: 'familiar-response', response: { decision: 'cancel' } },
  );
});

test("a switch that takes a familiar makes its shown and later requests independent of any Witch turn, whatever the familiar's own turn reports", async (t) => {
  const f = await delegated(t);
  const { coordinator, run } = f;
  const id = run.subagent.run!;

  const request = (name: string) => ({
    id: name,
    kind: 'approval' as const,
    title: 'deploy production',
    detail: '{}',
  });

  run.report({ kind: 'familiar-request', run: id, request: request('shown') });
  await when(coordinator, () => coordinator.snapshot.requests.length === 1);
  assert.equal(coordinator.snapshot.requests[0]!.replayed, undefined);
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await f.sending;
  assert.equal(f.switched(), true);
  // the familiar's own turn still owns both, so neither arrives replayed
  run.report({ kind: 'familiar-request', run: id, request: request('shown') });
  run.report({ kind: 'familiar-request', run: id, request: request('later') });
  await when(coordinator, () => coordinator.snapshot.requests.length === 2);

  assert.deepEqual(
    coordinator.snapshot.requests.map(({ replayed }) => replayed),
    [true, true],
  );
});

test.for(['clear', 'newConversation'] as const)(
  '%s stops a released familiar and delivers no report',
  async (leave, t) => {
    const f = await delegated(t);
    const { coordinator } = f;
    await coordinator.selectModel({ agent: 'b', id: 'b-model' });
    await f.sending;
    assert.equal(f.switched(), true);
    await coordinator[leave]();

    await eventually(
      t.signal,
      'runner exit',
      async () => !(await runs(f.identity)),
    );

    assert.equal(f.run.subagent.status, 'stopped');
    assert.equal(f.reported(), false);
  },
);

test('an idle choice made during a pending stop takes the familiar past the switch once the stop settles', async (t) => {
  const f = await delegated(t);
  const { coordinator, a } = f;
  a.gate!.open();
  await f.sending;
  const stop = Promise.withResolvers<void>();

  const { pendingStops } = coordinator as unknown as {
    pendingStops: Set<Promise<void>>;
  };

  pendingStops.add(stop.promise);
  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  pendingStops.delete(stop.promise);
  stop.resolve();
  await within(switching, 3000, 'the switch after the stop settled');
  assert.equal(f.switched(), true);
  assert.equal(await runs(f.identity), true);
  assert.equal(f.row()?.status, 'running');
});

test('a cross-runtime choice made during a compaction waits for it and then for the familiar, even beside a listed brew', async (t) => {
  const f = await delegated(t);
  const { coordinator, a, source } = f;
  a.gate!.open();
  await f.sending;

  // a listed brew turns on the mid-operation wake
  source.options.onEvent({
    type: 'command',
    command: {
      id: 'build',
      description: 'build',
      status: 'running',
      startedAt: 1,
    },
  });

  a.gate = new TurnGate();
  const compacting = coordinator.compact();
  await a.gate.entered;
  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  a.gate.open();
  assert.equal(await compacting, true);
  await when(coordinator, () => coordinator.snapshot.phase === 'idle');
  // an interrupt the idle publish woke would have started by now
  await settle();
  assert.ok(coordinator.snapshot.pendingModel);
  assert.equal(source.session.closed, false);

  assert.equal(
    a.stops.some(({ operation }) => operation === 'interrupt'),
    false,
  );

  f.complete();
  await within(switching, 5000, 'the switch after the familiar ended');
  assert.equal(f.switched(), true);
});

test('closing the conversation stops a familiar without waiting for its session to close', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  f.a.gate!.open();
  await f.sending;
  const close = source.session.close.bind(source.session);
  const closing = Promise.withResolvers<void>();

  source.session.close = async (...stop) => {
    await closing.promise;

    return close(...stop);
  };

  const cleared = coordinator.clear();

  await eventually(
    t.signal,
    'runner exit',
    async () => !(await runs(f.identity)),
  );

  closing.resolve();
  await cleared;
  assert.equal(f.run.subagent.status, 'stopped');
});

test('shutdown stops a familiar while the interrupt of its source turn is still held', async (t) => {
  const f = await delegated(t);
  const { coordinator, source } = f;
  const interrupt = source.session.interrupt.bind(source.session);
  const held = Promise.withResolvers<void>();

  source.session.interrupt = async (...stop) => {
    await held.promise;

    return interrupt(...stop);
  };

  const closing = coordinator.close();

  await eventually(
    t.signal,
    'runner exit',
    async () => !(await runs(f.identity)),
  );

  held.resolve();
  await closing;
  await f.sending.catch(() => {});
  assert.equal(f.run.subagent.status, 'stopped');
});

test('a cross-runtime choice with no turn open applies while a familiar runs, and its report follows', async (t) => {
  const f = await delegated(t);
  const { coordinator } = f;
  f.a.gate!.open();
  await f.sending;
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  assert.equal(f.switched(), true);
  assert.equal(f.row()?.status, 'running');
  assert.equal(f.b.inputs.length, 0);
  f.complete();
  await when(coordinator, () => f.reported());
});
