import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import {
  admitFamiliar,
  type FamiliarSlot,
} from '../../../src/agents/familiar-report.js';
import { FamiliarRun } from '../../../src/agents/familiar-requests.js';
import { SwitchWork } from '../../../src/core/switch-work.js';
import {
  callControl,
  ControlTimeoutError,
} from '../../../src/persistence/control.js';
import { removalWindow } from '../../../src/persistence/control-window.js';
import { runs } from '../../../src/persistence/process.js';
import { TurnGate } from '../../fixtures/agent.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import {
  serveControlRequests,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { fixture, unitFixture, when } from '../../fixtures/coordinator.js';
import {
  admit,
  launch,
  runnerFor,
} from '../../fixtures/coordinator-familiar.js';
import { settle } from '../../fixtures/ui.js';
import { within } from '../../fixtures/within.js';

const report = 'Keep the foreign key.';

/** holds the source turn open with a detached runner ready to register. */
async function delegating(t: TestContext, dirtyMemory = false) {
  const f = await (dirtyMemory ? fixture() : unitFixture());
  t.onTestFinished(() => f.coordinator.close());

  return launch(t, f, dirtyMemory);
}

function register(f: Awaited<ReturnType<typeof launch>>) {
  const { coordinator, b, owner, slot } = f;
  const id = slot.run;
  const published = owner.registration(id, Date.now() + 30000);

  published(
    admit(f, f.action, { conversation: 'origin', activation: 'origin' }),
  );

  const run = slot.familiar;
  assert.ok(run);
  let sequence = 0;

  return {
    ...f,
    run,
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

async function delegated(t: TestContext) {
  return register(await delegating(t));
}

/** the runner exits while `operation` is held. a failed exit still releases and joins it, and is the failure reported. */
async function exitsDuring(
  operation: Promise<void>,
  exited: Promise<unknown>,
  release: () => void,
) {
  const results = await Promise.allSettled([
    within(exited, 'runner exit').finally(release),
    operation,
  ]);

  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
}

test('a self-started run completes before an idle choice takes the familiar', async (t) => {
  const f = await delegated(t);
  const { coordinator, a, source } = f;
  a.gate!.open();
  await f.sending;
  source.options.onEvent({ type: 'running', running: true });
  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  await settle();
  assert.deepEqual(a.stops, []);
  assert.equal(f.run.owner?.released, false);
  source.options.onEvent({ type: 'running', running: false, run: 'completed' });
  assert.ok(coordinator.snapshot.completedRun);
  source.options.onEvent({ type: 'running', running: true });
  await settle();
  assert.equal(coordinator.snapshot.phase, 'idle');
  assert.ok(coordinator.snapshot.pendingModel);
  assert.deepEqual(a.stops, []);
  source.options.onEvent({ type: 'running', running: false, run: 'completed' });
  await within(switching, 'switch after native idle');
  assert.equal(f.switched(), true);
  assert.equal(f.row()?.status, 'running');
});

test('admitting a detached carrier wakes a waiting choice during the turn', async (t) => {
  const f = await delegating(t);
  const { coordinator, source, a } = f;

  Object.defineProperty(source.session, 'switchBlocked', {
    get: () => !f.slot.familiar?.owner,
  });

  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  assert.deepEqual(a.stops, []);
  const launched = register(f);
  await within(switching, 'switch after admission');
  await f.sending;
  assert.equal((await a.gate!.result).status, 'interrupted');
  assert.equal(launched.switched(), true);
  assert.equal(launched.row()?.status, 'running');
});

test('a carrier admitted while another familiar blocks the choice cannot wake it later', async (t) => {
  const f = await delegating(t);
  const { coordinator, source, a } = f;
  const worker = { id: 'other', name: 'other', kind: 'familiar' } as const;

  source.options.onEvent({
    type: 'subagent',
    subagent: { ...worker, status: 'running' },
  });

  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  const launched = register(f);

  source.options.onEvent({
    type: 'subagent',
    subagent: { ...worker, status: 'completed' },
  });

  await settle();
  assert.deepEqual(a.stops, []);
  assert.ok(coordinator.snapshot.pendingModel);
  a.gate!.open();
  await f.sending;
  launched.complete();
  await within(switching, 'switch after both familiars finish');
  assert.equal(launched.switched(), true);
});

for (const finished of [false, true])
  test(`canceling after source exit keeps a ${finished ? 'finished' : 'running'} familiar after its source closes`, async (t) => {
    const f = register(await delegating(t, true));
    const { coordinator, a, source, run } = f;
    const { session, options } = source;
    const interrupt = session.interrupt.bind(session);

    session.interrupt = async (stop) => {
      session.interrupt = interrupt;
      await interrupt(stop);
      await session.close();
      options.onEvent({ type: 'closed' });

      if (finished) f.complete();

      run.end('stopped');
    };

    let canceled = false;
    const workspace = coordinator['workspace']!;
    const status = workspace.status.bind(workspace);

    vi.spyOn(workspace, 'status').mockImplementation(async () => {
      if (!canceled && session.closed) {
        canceled = true;
        await coordinator.interrupt();
      }

      return status();
    });

    const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
    await f.sending;
    assert.equal(session.closed, true);
    await switching;
    assert.equal(canceled, true);
    assert.equal(f.switched(), false);
    assert.equal(run.owner?.released, true);

    if (!finished) {
      assert.equal(f.row()?.status, 'running');
      assert.equal(await runs(f.identity), true);
      f.complete();
    }

    a.gate!.open();
    await coordinator.send('Continue');
    assert.equal(f.reported(a.inputs), true);
    assert.equal(JSON.stringify(a.inputs).split(report).length - 1, 1);
  });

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
  const completion = f.row()?.rows.end;
  assert.ok(completion);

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

  assert.equal(holding.length, 2);

  assert.equal(
    holding.find(({ id }) => id === completion)?.reportRun,
    f.slot.run,
  );

  assert.equal(
    holding.find(({ id, kind }) => kind === 'tool' && id.endsWith('/launch'))
      ?.reportRun,
    f.slot.run,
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
  const instance = randomUUID();

  const request = {
    id: instance,
    instance,
    kind: 'approval' as const,
    title: 'deploy production',
    detail: '{}',
    commandTitle: true,
    decisions: ['decline' as const, 'cancel' as const],
  };

  run.report({ kind: 'familiar-request', run: id, request });
  await when(coordinator, () => coordinator.snapshot.requests.length === 1);
  assert.equal(coordinator.snapshot.requests[0]!.replayed, undefined);
  const displayed = `familiar/${id}/${instance}`;
  assert.equal(coordinator.snapshot.requests[0]!.instance, displayed);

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
  assert.equal(shown!.instance, displayed);
  assert.equal(shown!.title, request.title);
  assert.equal(shown!.commandTitle, true);
  assert.deepEqual(shown!.decisions, ['decline', 'cancel']);
  await coordinator.respond(shown!.id, { decision: 'cancel' });

  assert.equal(
    a.stops.some(({ operation }) => operation === 'interrupt'),
    false,
  );

  assert.deepEqual(
    run.report({ kind: 'familiar-request-poll', run: id, id: instance }),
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
    await within(f.exited, 'runner exit');
    assert.equal(f.run.subagent.status, 'stopped');

    assert.deepEqual(
      f.b.inputs.flatMap(({ familiarReports }) => familiarReports ?? []),
      [],
    );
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

  await exitsDuring(coordinator.clear(), f.exited, closing.resolve);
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

  const sent = f.sending.catch(() => {});
  await exitsDuring(coordinator.close(), f.exited, held.resolve);
  await sent;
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

async function registering(t: TestContext) {
  serveControlRequests();
  const setup = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const client = await setup.start();
  const f = await launch(t, client);
  const { coordinator, a, source } = f;
  const binding = client.coordination.familiarBinding();

  Object.defineProperty(source.session, 'switchBlocked', {
    get: () => !f.slot.familiar?.owner,
  });

  source.session.familiar = {
    warningScope: () => source.options,
    report: async (action) => admit(f, action, binding),
  };

  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  const host = client.coordination['familiarHost'];

  const mailbox = host as unknown as {
    handle: (typeof host)['handle'];
    reply: (typeof host)['reply'];
  };

  return {
    f,
    coordinator,
    a,
    source,
    binding,
    switching,
    setup,
    mailbox,
    host,
  };
}

for (const exit of ['before receipt', 'after receipt', 'no worker'] as const)
  test(`overlapping carriers keep only eligible wakes (${exit})`, async (t) => {
    const { f, a, coordinator, source, binding, mailbox, switching } =
      await registering(t);

    const second = { ...f, ...(await runnerFor(t)) };

    source.session.familiar = {
      report: async (action) =>
        admit(action.run === f.action.run ? f : second, action, binding),
    };

    const worker = (status: 'running' | 'completed') =>
      source.options.onEvent({
        type: 'subagent',
        subagent: { id: 'other', name: 'other', kind: 'familiar', status },
      });

    const reply = mailbox.reply.bind(mailbox);
    const writes = vi.spyOn(mailbox, 'reply');

    const hold = () => {
      const gate = {
        ready: Promise.withResolvers<void>(),
        send: Promise.withResolvers<void>(),
      };

      writes.mockImplementationOnce(async (...args) => {
        gate.ready.resolve();
        await gate.send.promise;

        return reply(...args);
      });

      return gate;
    };

    const first = hold();
    const last = hold();
    const validated = Promise.withResolvers<void>();

    const one = callControl(
      binding,
      f.action,
      Date.now() + 30000,
      new AbortController().signal,
      false,
      () => {
        if (exit === 'before receipt') worker('completed');

        validated.resolve();
      },
    );

    try {
      await within(first.ready.promise, 'first admission');

      if (exit !== 'no worker') worker('running');

      const two = callControl(binding, second.action);
      await within(last.ready.promise, 'second admission');
      first.send.resolve();
      await within(validated.promise, 'first client receipt');
      assert.equal((await one).kind, 'familiar-registered');

      await within(
        when(coordinator, () => !f.owner['registrations'].has(f.slot.run)),
        'first acknowledgement',
      );

      if (exit === 'after receipt') worker('completed');

      await settle();
      assert.deepEqual(a.stops, []);
      last.send.resolve();
      assert.equal((await two).kind, 'familiar-registered');
    } finally {
      first.send.resolve();
      last.send.resolve();
    }

    await within(
      when(coordinator, () => !f.owner.admitting),
      'second acknowledgement',
    );

    await settle();

    if (exit !== 'no worker') {
      assert.deepEqual(a.stops, []);
      assert.ok(coordinator.snapshot.pendingModel);
      a.gate!.open();

      for (const { slot } of [f, second])
        slot.familiar!.report({
          kind: 'familiar-update',
          run: slot.run,
          sequence: 0,
          progress: { status: 'completed', report },
        });
    }

    await within(switching, 'switch after overlapping carriers');
    await f.sending;

    assert.equal(
      (await a.gate!.result).status,
      exit === 'no worker' ? 'interrupted' : 'completed',
    );
  });

test('a carrier reply read past the deadline cannot interrupt a turn', async (t) => {
  const { f, a, source, binding, switching, mailbox, host } =
    await registering(t);

  const deadline = Date.now() + 30000;
  const read = files.readFile;
  const written = Promise.withResolvers<void>();
  const probing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const stat = files.lstat;
  const reply = mailbox.reply.bind(mailbox);

  vi.spyOn(mailbox, 'reply').mockImplementationOnce(async (...args) => {
    vi.useFakeTimers({
      now: deadline - 1,
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });

    vi.spyOn(files, 'lstat').mockImplementation(
      async (...args: Parameters<typeof files.lstat>) => {
        if (!String(args[0]).startsWith(join(binding.directory, 'inbox')))
          return stat(...args);

        probing.resolve();
        await release.promise;
        late.resolve();

        throw Object.assign(new Error('expired'), { code: 'ENOENT' });
      },
    );

    await reply(...args);
    written.resolve();
  });

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      if (String(args[0]).startsWith(join(binding.directory, 'replies'))) {
        await written.promise;
        const text = await read(...args);
        vi.setSystemTime(deadline);

        return text;
      }

      return read(...args);
    },
  );

  try {
    await assert.rejects(
      callControl(binding, f.action, deadline, new AbortController().signal),
      ControlTimeoutError,
    );

    await host.drain();
    await within(probing.promise, 'receipt check');
    await vi.advanceTimersByTimeAsync(1 + removalWindow);
    assert.equal(f.owner.admitting, false);
  } finally {
    release.resolve();
    vi.useRealTimers();
  }

  await within(late.promise, 'late receipt check');
  await settle();
  assert.equal(f.owner.unblockedCarriers, 0);
  assert.equal(f.owner.registering, false);
  assert.equal(f.owner.running, false);
  assert.deepEqual(a.stops, []);
  assert.equal(source.session.closed, false);

  f.slot.familiar!.report({
    kind: 'familiar-update',
    run: f.slot.run,
    sequence: 0,
    progress: { status: 'failed', report: 'expired' },
  });

  a.gate!.open();
  await f.sending;
  await within(switching, 'turn completion after timeout');
});

test('a timely validation with delayed unlink still wakes a choice', async (t) => {
  const { f, a, binding, switching, host } = await registering(t);
  const deadline = Date.now() + 30000;
  const now = vi.spyOn(Date, 'now');
  const validated = Promise.withResolvers<void>();
  const unlink = Promise.withResolvers<void>();
  const remove = files.rm;

  vi.spyOn(files, 'rm').mockImplementation(async (...args) => {
    if (String(args[0]).startsWith(join(binding.directory, 'inbox')))
      await unlink.promise;

    return remove(...args);
  });

  const registration = callControl(
    binding,
    f.action,
    deadline,
    new AbortController().signal,
    false,
    validated.resolve,
  );

  try {
    await within(validated.promise, 'client validation');
    await host.drain();
    now.mockReturnValue(deadline + 1);
    await settle();
    assert.deepEqual(a.stops, []);
    assert.equal(f.owner.registering, true);
    unlink.resolve();

    await within(
      when(f.coordinator, () => !f.owner.admitting),
      'receipt after delayed unlink',
    );
  } finally {
    unlink.resolve();
    now.mockRestore();
  }

  assert.equal((await registration).kind, 'familiar-registered');
  await within(switching, 'accepted reply');
  await f.sending;
  assert.equal((await a.gate!.result).status, 'interrupted');
});

test('a timely validation still wakes a choice when the host reply callback runs after the deadline', async (t) => {
  const { f, a, binding, switching, mailbox } = await registering(t);
  const deadline = Date.now() + 30000;
  const now = vi.spyOn(Date, 'now');
  t.onTestFinished(() => now.mockRestore());
  const validated = Promise.withResolvers<void>();
  const held = Promise.withResolvers<() => void>();
  const reply = mailbox.reply.bind(mailbox);

  vi.spyOn(mailbox, 'reply').mockImplementationOnce((...args) => {
    const written = args[4]!;
    args[4] = () => held.resolve(() => written(Date.now()));

    return reply(...args);
  });

  const registration = callControl(
    binding,
    f.action,
    deadline,
    new AbortController().signal,
    false,
    validated.resolve,
  );

  await within(validated.promise, 'client validation');
  now.mockReturnValue(deadline + 1);
  (await within(held.promise, 'held callback'))();
  assert.equal((await registration).kind, 'familiar-registered');
  await within(switching, 'accepted reply');
  await f.sending;
  assert.equal((await a.gate!.result).status, 'interrupted');
});

async function holdLookup({
  setup,
  source,
}: Pick<Awaited<ReturnType<typeof registering>>, 'setup' | 'source'>) {
  const sibling = join(setup.root, 'B');
  const looking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const locate = setup.memory.projectLocation.bind(setup.memory);
  const root = await locate(source.options.cwd);

  vi.spyOn(setup.memory, 'projectLocation').mockImplementation(
    async (cwd, signal) => {
      if (cwd === source.options.cwd) return root;

      if (cwd !== sibling) return locate(cwd, signal);

      looking.resolve();
      await release.promise;

      return { ...root, cwd };
    },
  );

  return { sibling, looking, release };
}

test('a waiting choice lets the carrier finish its warning lookup and publish the reply before interrupting', async (t) => {
  const { f, coordinator, a, source, binding, switching, setup, mailbox } =
    await registering(t);

  const { sibling, looking, release } = await holdLookup({ setup, source });
  const writing = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const replyTo = mailbox.reply.bind(mailbox);

  vi.spyOn(mailbox, 'reply').mockImplementation(async (...args) => {
    writing.resolve();
    await publish.promise;
    await replyTo(...args);
  });

  const registration = callControl(binding, {
    ...f.action,
    warningScope: true,
    warningCwd: sibling,
  });

  try {
    await within(looking.promise, 'sibling lookup');
    await settle();
    assert.deepEqual(a.stops, []);
    assert.equal(f.slot.familiar?.owner?.released, false);
  } finally {
    release.resolve();
  }

  try {
    await within(writing.promise, 'registration reply write');
    await settle();
    assert.deepEqual(a.stops, []);
    assert.equal(f.slot.familiar?.owner?.released, false);
  } finally {
    publish.resolve();
  }

  const reply = await registration;
  assert.equal(reply.kind, 'familiar-registered');
  assert.equal(reply.owned, true);
  assert.equal(reply.warnings?.cwd, sibling);
  await within(switching, 'switch after the reply');
  await f.sending;
  assert.equal(coordinator.snapshot.conversation?.agent, 'b');
  assert.equal(f.slot.familiar?.owner?.released, true);
  assert.equal(await runs(f.identity), true);
});

test('a successful registration dropped at expiry cannot interrupt a turn', async (t) => {
  const { f, a, source, binding, switching, mailbox, host } =
    await registering(t);

  const dispatch = mailbox.handle;
  const now = vi.spyOn(Date, 'now');
  const writes = vi.spyOn(mailbox, 'reply');
  let owned = false;

  vi.spyOn(mailbox, 'handle').mockImplementation(async (...args) => {
    const result = await dispatch(...args);
    owned = result.kind === 'familiar-registered' && !!result.owned;
    now.mockReturnValue(args[0].deadline);

    return result;
  });

  try {
    await assert.rejects(callControl(binding, f.action), ControlTimeoutError);
    await host.drain();
  } finally {
    now.mockRestore();
  }

  await settle();
  assert.equal(owned, true);
  assert.equal(writes.mock.calls.length, 0);
  assert.equal(f.owner.registering, false);
  assert.equal(f.owner.admitting, false);
  assert.equal(f.owner.running, false);
  assert.deepEqual(a.stops, []);
  assert.equal(source.session.closed, false);
  assert.equal(f.slot.familiar?.owner?.released, false);

  f.slot.familiar!.report({
    kind: 'familiar-update',
    run: f.slot.run,
    sequence: 0,
    progress: { status: 'failed', report: 'expired' },
  });

  a.gate!.open();
  await f.sending;
  await within(switching, 'switch on turn completion');
});

async function savingHandoff(t: TestContext) {
  serveControlRequests();
  const setup = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const client = await setup.start();
  const f = register(await launch(t, client));
  const { coordinator, a, source } = f;
  const { coordination } = client;
  const { onEvent } = source.options;
  a.gate!.open();
  await f.sending;
  const binding = coordination.familiarBinding();
  const worker = { id: 'other', name: 'other', kind: 'familiar' } as const;
  onEvent({ type: 'subagent', subagent: { ...worker, status: 'running' } });
  const switching = coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);

  const internal = coordinator as unknown as {
    save(): Promise<void>;

    current(): { handoff?: unknown };
  };

  const save = internal.save;
  const saving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  vi.spyOn(internal, 'save').mockImplementation(async () => {
    if (
      internal.current().handoff &&
      coordinator.snapshot.phase === 'switching'
    ) {
      saving.resolve();
      await resume.promise;
    }

    await save();
  });

  onEvent({ type: 'subagent', subagent: { ...worker, status: 'completed' } });
  await within(saving.promise, 'handoff save');

  return {
    f,
    source,
    coordination,
    binding,
    switching,
    onEvent,
    resume,
    setup,
  };
}

test('an idle choice reopens admission for a native run started during quiesce', async (t) => {
  const { f, source, coordination, binding, switching, onEvent, resume } =
    await savingHandoff(t);

  const worker = { ...f, ...(await runnerFor(t)) };
  const reviewer: FamiliarSlot = { run: randomUUID() };

  source.session.familiar = {
    report: async (action, _deadline, scope) =>
      action.run === reviewer.run
        ? admitFamiliar(
            reviewer,
            false,
            action,
            (request) => new FamiliarRun(request, onEvent, undefined, scope),
            () => {},
          )
        : admit(worker, action, binding),
  };

  const restored = Promise.withResolvers<void>();
  const quiesce = coordination.quiesce.bind(coordination);

  vi.spyOn(coordination, 'quiesce').mockImplementationOnce(async (mode) => {
    const finish = await quiesce(mode);

    return (commit) => {
      finish(commit);
      void (commit || restored.resolve());
    };
  });

  const draining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tasks = coordination['host'];
  const drain = tasks.drain.bind(tasks);

  vi.spyOn(tasks, 'drain').mockImplementationOnce(async () => {
    draining.resolve();
    await release.promise;
    await drain();
  });

  resume.resolve();
  await within(draining.promise, 'task drain');
  onEvent({ type: 'running', running: true });

  try {
    const reply = await callControl(binding, worker.action);
    assert.equal(reply.kind, 'familiar-registered');
    assert.equal(reply.owned, true);

    const registration = await callControl(binding, {
      kind: 'familiar-register',
      run: reviewer.run,
      runtime: 'claude',
      name: 'plan reviewer',
      planReview: true,
      reviewInputs: {
        plan: join(source.options.cwd, 'plan'),
        brief: join(source.options.cwd, 'brief'),
      },
    });

    assert.equal(registration.kind, 'familiar-registered');

    const reviewDigests = {
      planSha256: 'a'.repeat(64),
      briefSha256: 'b'.repeat(64),
    };

    const update = await callControl(binding, {
      kind: 'familiar-update',
      run: reviewer.run,
      sequence: 0,
      progress: { status: 'running', reviewDigests },
    });

    assert.equal(update.kind, 'familiar-updated');
    assert.deepEqual(reviewer.familiar?.subagent.reviewDigests, reviewDigests);
    assert.throws(() => coordination.commandPrefixes(), /no longer current/);
  } finally {
    release.resolve();
  }

  await within(restored.promise, 'admission restored');
  assert.equal(source.session.closed, false);
  assert.deepEqual(coordination.familiarBinding(), binding);
  assert.equal(f.run.owner?.released, true);
  onEvent({ type: 'running', running: false, run: 'completed' });

  worker.slot.familiar!.report({
    kind: 'familiar-update',
    run: worker.slot.run,
    sequence: 0,
    progress: { status: 'completed', report },
  });

  reviewer.familiar!.report({
    kind: 'familiar-update',
    run: reviewer.run,
    sequence: 1,
    progress: { status: 'failed', report: 'stopped' },
  });

  await within(switching, 'switch after new run');
  assert.equal(f.switched(), true);
  assert.equal(f.row()?.status, 'running');
});

for (const mode of ['native run', 'carrier poll', 'mixed command'] as const)
  test(`a handoff save keeps admission open for a new ${mode}`, async (t) => {
    const {
      f,
      source,
      coordination,
      binding,
      switching,
      onEvent,
      resume,
      setup,
    } = await savingHandoff(t);

    const worker = { ...f, ...(await runnerFor(t)) };
    const { sibling, looking, release } = await holdLookup({ setup, source });
    const inspected = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const drain = SwitchWork.prototype.drainPending;

    vi.spyOn(SwitchWork.prototype, 'drainPending').mockImplementation(function (
      this: SwitchWork,
      ...args
    ) {
      checked.resolve();

      return drain.apply(this, args);
    });

    const quiesce = vi.spyOn(coordination, 'quiesce');
    let first = true;

    source.session.familiar = {
      warningScope: () => source.options,
      report: async (action) => {
        if (first && mode !== 'native run') {
          first = false;
          inspected.resolve();
          await pending.promise;

          return { kind: 'familiar-pending' };
        }

        return admit(worker, action, binding, mode !== 'mixed command');
      },
    };

    const deadline = Date.now() + 30000;

    const poll = () =>
      callControl(
        binding,
        { ...worker.action, warningScope: true, warningCwd: sibling },
        deadline,
      );

    onEvent({ type: 'running', running: true });
    const initial = poll();

    try {
      if (mode === 'native run')
        await within(looking.promise, 'held warning lookup');
      else {
        await within(inspected.promise, 'adapter inspection');
        onEvent({ type: 'running', running: false, run: 'completed' });
      }

      resume.resolve();
      await within(checked.promise, 'switch drain check');
      assert.equal(quiesce.mock.calls.length, 0);

      if (mode !== 'native run') {
        pending.resolve();
        assert.equal((await initial).kind, 'familiar-pending');
        await settle();
        assert.equal(quiesce.mock.calls.length, 0);
      }

      const registration = mode === 'native run' ? initial : poll();
      await within(looking.promise, 'sibling warning lookup');
      assert.equal(source.session.closed, false);
      assert.equal(quiesce.mock.calls.length, 0);
      release.resolve();
      const reply = await registration;
      assert.equal(reply.kind, 'familiar-registered');
      assert.equal(reply.owned, true);
      assert.equal(reply.warnings?.cwd, sibling);
      assert.equal(source.session.closed, false);
      assert.equal(await runs(worker.identity), true);
      assert.equal(worker.slot.familiar?.owner?.released, false);

      if (mode === 'native run') {
        await settle();
        assert.equal(quiesce.mock.calls.length, 0);
        onEvent({ type: 'running', running: false, run: 'completed' });
      }

      worker.slot.familiar!.report({
        kind: 'familiar-update',
        run: worker.slot.run,
        sequence: 0,
        progress: { status: 'completed', report },
      });

      await within(switching, 'switch after new familiar');
      assert.equal(f.switched(), true);
      assert.equal(f.row()?.status, 'running');
    } finally {
      pending.resolve();
      release.resolve();
    }
  });
