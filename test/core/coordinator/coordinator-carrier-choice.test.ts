import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createElement } from 'react';
import { test, vi, type TestContext } from 'vitest';
import { ClaudeCommands } from '../../../src/agents/claude/commands.js';
import { ClaudeProjection } from '../../../src/agents/claude/projection.js';
import { familiarMarker } from '../../../src/agents/familiar-report.js';
import { App } from '../../../src/ui/App.js';
import { TurnGate } from '../../fixtures/agent.js';
import { unitFixture, when } from '../../fixtures/coordinator.js';
import {
  admit,
  launch,
  runnerFor,
} from '../../fixtures/coordinator-familiar.js';
import { approval, DOWN, ENTER, settle } from '../../fixtures/ui.js';
import { advance, change, mount, write } from '../../fixtures/ui-act.js';
import { within } from '../../fixtures/within.js';

const selection = { agent: 'b', id: 'b-model' } as const;

const binding = {
  directory: '/control',
  conversation: 'origin',
  activation: randomUUID(),
};

async function sourceTurn(t: TestContext) {
  const f = await unitFixture();
  t.onTestFinished(() => f.coordinator.close());

  return launch(t, f);
}

function registration(f: Awaited<ReturnType<typeof launch>>) {
  const receipt = f.owner.registration(f.slot.run, Date.now() + 30000);
  const outcome = admit(f, f.action, binding);
  assert.equal(outcome.kind, 'familiar-registered');

  return (accepted = true) => {
    receipt(accepted ? outcome : undefined);
  };
}

function worker(
  { source }: Awaited<ReturnType<typeof launch>>,
  status: 'running' | 'completed',
) {
  source.options.onEvent({
    type: 'subagent',
    subagent: { id: 'native-worker', name: 'worker', kind: '', status },
  });
}

function complete(
  f: Awaited<ReturnType<typeof launch>>,
  report = 'Carrier report',
) {
  f.slot.familiar!.report({
    kind: 'familiar-update',
    run: f.slot.run,
    sequence: 0,
    progress: { status: 'completed', report },
  });
}

for (const acknowledged of [false, true])
  test(`a blocker in one read invalidates a carrier wake (${acknowledged ? 'after' : 'before'} receipt)`, async (t) => {
    const f = await sourceTurn(t);
    const { coordinator, source, a } = f;

    Object.defineProperty(source.session, 'switchBlocked', {
      get: () => !f.slot.familiar,
    });

    const switching = coordinator.selectModel(selection);
    await when(coordinator, () => !!coordinator.snapshot.pendingModel);
    const first = registration(f);
    const second = { ...f, ...(await runnerFor(t)) };
    const last = acknowledged ? registration(second) : first;

    if (acknowledged) first();

    worker(f, 'running');
    worker(f, 'completed');
    last();
    await settle();
    assert.deepEqual(a.stops, []);
    assert.ok(coordinator.snapshot.pendingModel);
    a.gate!.open();
    await f.sending;
    complete(f);

    if (acknowledged) complete(second);

    await within(switching, 'switch after the source turn ends');
    assert.equal((await a.gate!.result).status, 'completed');
  });

test('a fresh choice can use a pending carrier after unrelated work ends', async (t) => {
  const f = await sourceTurn(t);
  const { coordinator, a } = f;
  worker(f, 'running');
  const receive = registration(f);
  worker(f, 'completed');
  const switching = coordinator.selectModel(selection);
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  assert.deepEqual(a.stops, []);
  receive();
  await within(switching, 'switch after the carrier receipt');
  await f.sending;
  assert.equal((await a.gate!.result).status, 'interrupted');
  complete(f);
});

test('a second admission preserves the first carrier wake if its receipt fails', async (t) => {
  const f = await sourceTurn(t);
  const { coordinator, source, a } = f;

  Object.defineProperty(source.session, 'switchBlocked', {
    get: () => !f.slot.familiar,
  });

  const switching = coordinator.selectModel(selection);
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  const first = registration(f);
  const second = { ...f, ...(await runnerFor(t)) };
  const last = registration(second);
  first();
  await settle();
  assert.deepEqual(a.stops, []);
  last(false);
  await within(switching, 'switch on the first carrier receipt');
  await f.sending;
  assert.equal((await a.gate!.result).status, 'interrupted');
  complete(f);
  complete(second);
});

test.for(['Ctrl+C', 'Cancel turn'] as const)(
  "%s before redraw answers the released familiar's approval and leaves the destination turn running",
  async (key, t) => {
    const f = await sourceTurn(t);
    const { coordinator, slot, b } = f;
    const receive = registration(f);
    receive();
    const run = slot.familiar!;
    const id = slot.run;
    run.report({ kind: 'familiar-request', run: id, request: approval });

    // the status interval would otherwise redraw App between the switch and the key
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });

    const ui = await mount(createElement(App, { coordinator, onExit() {} }));

    t.onTestFinished(async () => {
      await change(ui.unmount);
      vi.useRealTimers();
    });

    await advance(500);

    if (key === 'Cancel turn') {
      await write(ui, DOWN + DOWN);
      assert.match(ui.text(), /› Cancel turn/);
    }

    await coordinator.selectModel(selection);
    await f.sending;
    assert.equal(coordinator.snapshot.conversation?.agent, selection.agent);
    b.gate = new TurnGate();
    const next = coordinator.send('Continue');

    try {
      await within(
        Promise.race([
          b.gate.entered,
          next.then(() => assert.fail('the send ended without dispatch')),
        ]),
        'the destination turn',
      );

      assert.match(ui.text(), /CTRL\+C STOP TURN/);
      await write(ui, key === 'Ctrl+C' ? '\u0003' : ENTER);
    } finally {
      b.gate.open();
      await next;
    }

    assert.equal((await b.gate.result).status, 'completed');

    assert.deepEqual(
      run.report({ kind: 'familiar-request-poll', run: id, id: approval.id }),
      { kind: 'familiar-response', response: { decision: 'cancel' } },
    );
  },
);

async function claudeTurn(t: TestContext, overlap = false) {
  const f = await sourceTurn(t);
  const { source, owner } = f;
  const other = overlap && (await runnerFor(t));
  const runners = other ? [f, other] : [f];
  const prefix = 'witch --familiar-detach';

  const tasks = new Map(
    runners.map((runner, index) => [`task-${index}`, runner]),
  );

  const marker = (run: string) =>
    familiarMarker({ version: 1, ...binding, run });

  const commands = new ClaudeCommands(
    {
      getTaskOutput: async (task) => ({
        output: marker(tasks.get(task)!.slot.run),
      }),
      backgroundTasks: async () => true,
      stopTask: async () => {},
    },
    binding,
    () => 'session',
    () => false,
    source.options.onEvent,
    { prefix, familiarOwner: owner },
  );

  const projection = new ClaudeProjection(
    source.options,
    () => undefined,
    () => {},
    () => {},
  );

  vi.spyOn(owner, 'verify').mockImplementation(
    ({ run }) => runners.find(({ slot }) => slot.run === run)!.identity,
  );

  Object.defineProperty(source.session, 'switchBlocked', {
    get: () => commands.blocksSwitch || projection.holding,
  });

  const emit = (body: object) => {
    const message = { session_id: 'session', ...body } as SDKMessage;
    commands.receive(message);
    projection.receive(message);
  };

  emit({
    type: 'assistant',
    message: {
      content: runners.map((_, index) => ({
        type: 'tool_use',
        name: 'Bash',
        id: `launch-${index}`,
        input: { command: prefix + ' --familiar-codex review' },
      })),
    },
  });

  emit({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [...tasks.keys()].map((task_id) => ({
      task_id,
      task_type: 'local_bash',
      description: 'review',
    })),
  });

  source.options.onEvent({
    type: 'tool',
    id: 'launch-0',
    title: prefix,
    text: marker(f.slot.run),
    done: false,
  });

  return {
    ...f,
    commands,
    async register(index = 0) {
      const { action, slot } = runners[index]!;
      const deadline = Date.now() + 30000;
      const receive = owner.registration(slot.run, deadline);
      const outcome = await commands.report(action, deadline);
      assert.equal(outcome.kind, 'familiar-registered');

      return (accepted = true) => receive(accepted ? outcome : undefined);
    },
    finish(index: number, status: 'completed' | 'failed' = 'completed') {
      return owner.report(
        {
          kind: 'familiar-update',
          run: runners[index]!.slot.run,
          sequence: 0,
          progress: { status, report: 'Carrier report' },
        },
        binding,
        Date.now() + 30000,
      );
    },
    confirm(index = 0) {
      emit({
        type: 'system',
        subtype: 'task_started',
        task_id: `task-${index}`,
        task_type: 'local_bash',
        tool_use_id: `launch-${index}`,
        description: 'review',
        is_backgrounded: true,
      });
    },
    fail(index = 0) {
      emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: `task-${index}`,
        patch: { status: 'failed' },
      });
    },
    failureSummary(index = 0) {
      emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: `task-${index}`,
        status: 'failed',
        summary: 'The launch failed.',
      });
    },
    workflow() {
      emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'workflow',
        task_type: 'local_workflow',
        description: 'workflow',
      });

      assert.equal(projection.holding, true);

      emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'workflow',
        status: 'completed',
      });

      assert.equal(projection.holding, false);
    },
  };
}

for (const order of ['before receipt', 'after receipt'])
  test(`Claude reports a late carrier confirmation ${order}`, async (t) => {
    const f = await claudeTurn(t);
    const { coordinator, a, owner, slot } = f;
    const receive = await f.register();
    assert.equal(f.commands.blocksSwitch, true);
    const switching = coordinator.selectModel(selection);
    await when(coordinator, () => !!coordinator.snapshot.pendingModel);

    if (order === 'after receipt') receive();

    f.confirm();
    assert.equal(f.commands.blocksSwitch, false);

    if (order === 'before receipt') {
      await settle();
      assert.deepEqual(a.stops, []);
      receive();
    }

    await within(switching, 'switch after both carrier conditions');
    await f.sending;
    assert.equal((await a.gate!.result).status, 'interrupted');

    const result = owner.report(
      {
        kind: 'familiar-update',
        run: slot.run,
        sequence: 0,
        progress: { status: 'completed', report: 'Carrier report' },
      },
      binding,
      Date.now() + 30000,
    );

    assert.equal(result?.kind, 'familiar-updated');

    await when(coordinator, () =>
      coordinator.snapshot.items.some(
        ({ id, reportRun }) =>
          id.endsWith('/launch-0') && reportRun === slot.run,
      ),
    );
  });

for (const order of [
  'before confirmation',
  'after confirmation',
  'before choice',
])
  test(`a carrier failure ${order} leaves the choice waiting`, async (t) => {
    const f = await claudeTurn(t);
    const { coordinator, a, owner } = f;
    const receive = await f.register();

    if (order === 'before choice') {
      f.confirm();
      f.fail();
    }

    const switching = coordinator.selectModel(selection);
    await when(coordinator, () => !!coordinator.snapshot.pendingModel);

    if (order === 'before confirmation') {
      receive();
      f.fail();
      f.confirm();
    } else {
      if (order === 'after confirmation') {
        f.confirm();
        f.fail();
      }

      receive();
    }

    await settle();
    assert.deepEqual(a.stops, []);
    assert.ok(coordinator.snapshot.pendingModel);
    assert.equal(owner.awaitingCarrierExit, true);
    f.failureSummary();
    await settle();
    assert.deepEqual(a.stops, []);
    a.gate!.open();
    await f.sending;

    await within(
      switching,
      'switch after the failed launch and source turn end',
    );

    assert.equal((await a.gate!.result).status, 'completed');
  });

test('a workflow that starts and ends before receipt invalidates the carrier wake', async (t) => {
  const f = await claudeTurn(t);
  const { coordinator, a, owner, slot } = f;
  const receive = await f.register();
  const switching = coordinator.selectModel(selection);
  await when(coordinator, () => !!coordinator.snapshot.pendingModel);
  f.confirm();
  f.workflow();
  receive();
  await settle();
  assert.deepEqual(a.stops, []);
  assert.ok(coordinator.snapshot.pendingModel);
  a.gate!.open();
  await f.sending;

  owner.report(
    {
      kind: 'familiar-update',
      run: slot.run,
      sequence: 0,
      progress: { status: 'completed', report: 'Carrier report' },
    },
    binding,
    Date.now() + 30000,
  );

  await within(switching, 'switch after the workflow and source turn end');
  assert.equal((await a.gate!.result).status, 'completed');
});

for (const failure of ['native exit', 'pending summary', 'wrapper report'])
  test(`an overlapping Claude carrier fails by ${failure}`, async (t) => {
    const f = await claudeTurn(t, true);
    const { coordinator, a } = f;
    const first = await f.register();
    const switching = coordinator.selectModel(selection);
    await when(coordinator, () => !!coordinator.snapshot.pendingModel);
    f.confirm(1);
    const second = await f.register(1);
    first();
    f.confirm();
    await settle();
    assert.deepEqual(a.stops, []);

    if (failure !== 'pending summary') {
      if (failure === 'wrapper report') {
        assert.equal(f.finish(0, 'failed')?.kind, 'familiar-updated');
        second(false);
        assert.equal(f.owner.awaitingCarrierExit, true);
      } else {
        f.failureSummary();
        second();
      }

      await settle();
      assert.deepEqual(a.stops, []);
      assert.ok(coordinator.snapshot.pendingModel);

      if (failure === 'wrapper report') {
        f.failureSummary();
        assert.equal(f.owner.awaitingCarrierExit, false);
      }

      a.gate!.open();
      f.finish(1);
    } else {
      f.fail(1);
      second();
      await settle();
      assert.deepEqual(a.stops, []);
      assert.ok(coordinator.snapshot.pendingModel);
      f.failureSummary(1);
    }

    await within(switching, 'switch on the surviving eligible route');
    await f.sending;

    assert.equal(
      (await a.gate!.result).status,
      failure === 'pending summary' ? 'interrupted' : 'completed',
    );
  });

for (const revoke of ['failed launch', 'brief blocker'])
  test(`a ${revoke} after the release check revokes the carrier wake`, async (t) => {
    const f = await claudeTurn(t);
    const { coordinator, a } = f;
    const receive = await f.register();
    const switching = coordinator.selectModel(selection);
    await when(coordinator, () => !!coordinator.snapshot.pendingModel);
    receive();
    const revoked = Promise.withResolvers<void>();

    const unsubscribe = coordinator.subscribe(() => {
      if (coordinator.snapshot.pendingModel) return;

      unsubscribe();

      if (revoke === 'failed launch') f.failureSummary();
      else f.workflow();

      revoked.resolve();
    });

    t.onTestFinished(unsubscribe);
    f.confirm();
    await within(revoked.promise, 'revoke after pending-model clearance');
    await settle();
    assert.deepEqual(a.stops, []);
    assert.ok(coordinator.snapshot.pendingModel);
    a.gate!.open();

    if (revoke === 'brief blocker') f.finish(0);

    await within(switching, 'switch after the source turn ends');
    await f.sending;
    assert.equal((await a.gate!.result).status, 'completed');
  });
