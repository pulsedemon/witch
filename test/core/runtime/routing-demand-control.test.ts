import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test, vi } from 'vitest';
import type { Work, Policy } from '../../../src/core/runtime/routing.js';
import { defaultPolicy } from '../../../src/core/runtime/routing.js';
import { refreshWait, router } from '../../../src/core/runtime/router.js';
import type { Coordinator } from '../../../src/core/coordinator.js';
import { callControl } from '../../../src/persistence/control.js';
import {
  CoordinationStore,
  DeadlineExpired,
} from '../../../src/persistence/coordination.js';
import { StateStore } from '../../../src/persistence/store.js';
import {
  coordinationFixture,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import {
  orderedCleanup,
  type RegisterCleanup,
} from '../../fixtures/cleanup.js';
import { TurnGate } from '../../fixtures/agent.js';
import { isLockProbe } from '../../fixtures/probes.js';
import { pauseProbe } from '../../fixtures/processes.js';
import { until, within } from '../../fixtures/within.js';

async function setup(
  register: RegisterCleanup,
  fixture = unitCoordinationFixture,
  { idle = true } = {},
) {
  const f = await fixture(orderedCleanup(register));
  const session = await f.start('A');
  const peer = await f.start('C');
  session.a.catalog.splice(0, 2, { id: 'a-2-model', label: 'A2', efforts: [] });
  session.b.catalog.splice(0, 2, { id: 'b-3-model', label: 'B3', efforts: [] });
  await session.coordinator.refreshModels();
  await session.coordinator.selectModel({ agent: 'b', id: 'b-3-model' });
  assert.equal(session.coordinator.snapshot.native!.agent, 'b');

  if (idle)
    await until('initialized peers are idle', async () =>
      (await f.registry.presences()).every(({ phase }) => phase === 'idle'),
    );

  const policy: Policy = {
    ...defaultPolicy,
    families: { a: 'model', b: 'model' },
    // keeps both review seats on the fixture runtimes, which the pinned opencode would otherwise take one of
    work: { review: 'both' },
  };

  session.coordination.router = router(
    session.coordinator,
    { read: async () => policy },
    (deadline) => session.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
  );

  const report = (a = 93, b = 70, aHours = 67, bHours = 141) => {
    const now = Date.now();

    for (const [runtime, percent, hours] of [
      ['a', a, aHours],
      ['b', b, bHours],
    ] as const)
      session.coordinator.accountUsage.report(runtime, {
        limits: [
          {
            window: '7D',
            percent,
            observedAt: now,
            resetsAt: now / 1000 + hours * 3600,
          },
        ],
      });
  };

  report();

  const route = async (work: Work = 'review') => {
    const result = await callControl(await session.binding(), {
      kind: 'route',
      work,
      of: { runtime: 'b', model: 'b-3-model' },
    });

    if (result.kind !== 'route') assert.fail(JSON.stringify(result));

    return result;
  };

  return { session, peer, registry: f.registry, report, route, policy };
}

/** the turn `sending` started has reached `gate`; a send that ends or rejects first fails here at once. */
function entered(gate: TurnGate, sending: Promise<unknown>) {
  return within(
    Promise.race([
      gate.entered,
      sending.then(() => assert.fail('the send ended before its turn entered')),
    ]),
    3000,
    'turn entered',
  );
}

/** a demand read left pending until the test settles it, and a wait the test ends in place of the router's timer. */
function stalledRead() {
  const demand = Promise.withResolvers<never>();
  const requested = Promise.withResolvers<void>();
  const expired = Promise.withResolvers<void>();

  return {
    demand,
    /** resolves once `routing` asks for the read; a route that settles or rejects first fails here instead of at the test timeout. */
    requested: (routing: Promise<unknown>) =>
      Promise.race([
        requested.promise,
        routing.then(() =>
          assert.fail('the route settled before reading workload'),
        ),
      ]),
    expire: () => expired.resolve(),
    read: () => {
      requested.resolve();

      return demand.promise;
    },
    wait: () => expired.promise,
  };
}

test('a coordinator in another project protects its runtime only while active and under pressure', async (t) => {
  const f = await setup(t.onTestFinished);
  const peerId = f.peer.coordinator.snapshot.conversation!.id;

  assert.deepEqual(
    (await f.route()).routes.map(({ runtime }) => runtime),
    ['a', 'b'],
  );

  const gate = new TurnGate();
  f.peer.a.gate = gate;
  const sending = f.peer.coordinator.send('Work');

  try {
    await entered(gate, sending);

    await until('active peer', async () =>
      (await f.registry.presences()).some(
        (p) => p.id === peerId && p.phase === 'running',
      ),
    );

    const protectedRoute = await f.route();

    assert.deepEqual(
      protectedRoute.routes.map(({ runtime }) => runtime),
      ['b'],
    );

    assert.equal(protectedRoute.folded?.[0]?.from, 'a');
    assert.match(protectedRoute.folded![0]!.reason, /a: 1 active coordinator/);

    assert.match(
      protectedRoute.folded![0]!.reason,
      /a needs a capacity reserve/,
    );

    f.report(40, 70);

    assert.deepEqual(
      (await f.route()).routes.map(({ runtime }) => runtime),
      ['a', 'b'],
    );
  } finally {
    gate.open();
    await sending;
  }

  f.report();

  await until('idle peer', async () =>
    (await f.registry.presences()).some(
      (p) => p.id === peerId && p.phase === 'idle',
    ),
  );

  assert.deepEqual(
    (await f.route()).routes.map(({ runtime }) => runtime),
    ['a', 'b'],
  );
});

test('the current caller counts once and observed familiar runtime load changes later automatic placements', async (t) => {
  const f = await setup(t.onTestFinished);
  const callerId = f.session.coordinator.snapshot.conversation!.id;
  const writing = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const publish = CoordinationStore.prototype.publish;

  const held = vi
    .spyOn(CoordinationStore.prototype, 'publish')
    .mockImplementation(async function (
      this: CoordinationStore,
      presence: Parameters<typeof publish>[0],
    ) {
      if (presence.id === callerId && presence.phase === 'running') {
        writing.resolve();
        await written.promise;
      }

      await publish.call(this, presence);
    });

  const gate = new TurnGate();
  f.session.b.gate = gate;
  const sending = f.session.coordinator.send('Work');

  try {
    await entered(gate, sending);
    await within(writing.promise, 3000, 'held caller presence write');

    assert.equal(
      (await f.registry.presences()).find(({ id }) => id === callerId)!.phase,
      'idle',
    );

    assert.equal(
      (await f.session.coordination.routingDemand(Date.now() + 3000))
        .coordinators.b,
      1,
    );

    written.resolve();

    await until('caller presence is running on disk', async () =>
      (await f.registry.presences()).some(
        ({ id, phase }) => id === callerId && phase === 'running',
      ),
    );

    assert.equal(
      (await f.session.coordination.routingDemand(Date.now() + 3000))
        .coordinators.b,
      1,
    );
  } finally {
    written.resolve();
    held.mockRestore();
    gate.open();
    await sending;
  }

  f.report(80, 60, 24, 144);

  const placements = await Promise.all([
    f.route('implementation'),
    f.route('implementation'),
  ]);

  assert.ok(placements.every(({ routes }) => routes[0]!.runtime === 'a'));
  const emit = f.peer.a.sessions.at(-1)!.options.onEvent;
  const peerId = f.peer.coordinator.snapshot.conversation!.id;
  // runtime b familiars from the runtime a peer, so placement moves to a only if they count against b
  f.report(70, 80, 48, 24);

  for (const status of ['running', 'completed'] as const) {
    for (let i = 0; i < 3; i++)
      emit({
        type: 'subagent',
        subagent: {
          id: `load-${i}`,
          name: 'load',
          kind: 'review',
          runtime: 'b',
          model: 'b-3-model',
          status,
        },
      });

    await until('familiar counts published', async () =>
      (await f.registry.presences()).some(
        (p) =>
          p.id === peerId && p.familiars === (status === 'running' ? 3 : 0),
      ),
    );

    const result = await f.route('implementation');
    assert.equal(result.routes[0]!.runtime, status === 'running' ? 'a' : 'b');

    if (status === 'running')
      assert.match(
        result.routes[0]!.reason,
        /b: 0 active coordinators, 3 running familiars/,
      );
  }
});

test('native background work retains its reserve while a memory edit holds the operation phase', async (t) => {
  const f = await setup(t.onTestFinished, coordinationFixture);
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();

  const editFile: ConstructorParameters<typeof Coordinator>[4] = async () => {
    opened.resolve();
    await closed.promise;
  };

  Object.defineProperty(f.peer.coordinator, 'editFile', { value: editFile });
  // the fake editor ignores cancellation, so a timed-out test releases it before the fixture closes
  t.onTestFinished(() => closed.resolve());
  const emit = f.peer.a.sessions.at(-1)!.options.onEvent;
  const id = f.peer.coordinator.snapshot.conversation!.id;
  const editing = f.peer.coordinator.editMemory();

  await Promise.race([
    opened.promise,
    editing.then(() => assert.fail('the edit ended before opening the editor')),
  ]);

  try {
    for (const running of [false, true, false]) {
      emit({ type: 'running', running });

      await until('native activity published beside the edit', async () =>
        (await f.registry.presences()).some(
          (p) =>
            p.id === id && p.phase === 'editing' && p.nativeRunning === running,
        ),
      );

      const result = await f.route();

      assert.deepEqual(
        result.routes.map(({ runtime }) => runtime),
        running ? ['b'] : ['a', 'b'],
      );

      if (running)
        assert.match(result.folded![0]!.reason, /a: 1 active coordinator/);
    }
  } finally {
    closed.resolve();
    emit({ type: 'running', running: false });
    await editing;
  }
});

test('routing distinguishes active, idle and unknown coordinator demand', async (t) => {
  const f = await setup(t.onTestFinished);
  const id = f.peer.coordinator.snapshot.conversation!.id;
  const presence = (await f.registry.presences()).find((p) => p.id === id)!;

  for (const activity of [{ requests: 1 }, { brews: 1 }]) {
    await f.registry.publish({ ...presence, ...activity });
    const active = await f.route();

    assert.deepEqual(
      active.routes.map(({ runtime }) => runtime),
      ['b'],
    );

    assert.match(active.folded![0]!.reason, /a: 1 active coordinator/);
  }

  await f.registry.publish({ ...presence, nativeRunning: undefined });
  const idle = await f.route();

  assert.deepEqual(
    idle.routes.map(({ runtime }) => runtime),
    ['a', 'b'],
  );

  assert.match(idle.routes[0]!.reason, /a: 0 active coordinators/);
  // removed while idle, so routing that reused the stale record would still route both runtimes
  await f.registry.removePresence(id, presence.activation);
  assert.ok(!(await f.registry.presences()).some((p) => p.id === id));
  const unknown = await f.route();

  assert.deepEqual(
    unknown.routes.map(({ runtime }) => runtime),
    ['b'],
  );

  assert.match(unknown.folded![0]!.reason, /a workload unknown/);
  await f.registry.publish({ ...presence, nativeRunning: undefined });

  assert.deepEqual(
    (await f.route()).routes.map(({ runtime }) => runtime),
    ['a', 'b'],
  );

  await f.registry.publish({
    ...presence,
    familiars: 1,
    familiarRuntimes: undefined,
  });

  const legacy = await f.route();

  assert.deepEqual(
    legacy.routes.map(({ runtime }) => runtime),
    ['b'],
  );

  assert.match(legacy.folded![0]!.reason, /familiar load unknown/);

  await f.registry.publish({
    ...presence,
    phase: 'editing',
    nativeRunning: undefined,
  });

  const unknownNative = await f.route();

  assert.deepEqual(
    unknownNative.routes.map(({ runtime }) => runtime),
    ['b'],
  );

  assert.match(unknownNative.folded![0]!.reason, /a workload unknown/);
});

test('failed and slow workload reads retain diagnostics and protection through the control mailbox', async (t) => {
  const f = await setup(t.onTestFinished);

  f.session.coordination.router = router(
    f.session.coordinator,
    { read: async () => f.policy },
    async () => {
      throw new Error('workload read failed');
    },
    async () => ({ opencode: true }),
  );

  assert.deepEqual(
    (await f.route()).routes.map(({ runtime }) => runtime),
    ['b'],
  );

  assert.ok(
    f.session.coordinator.snapshot.items.some(
      ({ text, warning }) =>
        warning &&
        text === 'Routing workload unavailable: workload read failed',
    ),
  );

  const stall = stalledRead();
  const { demand } = stall;

  f.session.coordination.router = router(
    f.session.coordinator,
    { read: async () => f.policy },
    stall.read,
    async () => ({ opencode: true }),
    stall.wait,
  );

  const routing = f.route();

  try {
    await stall.requested(routing);
    stall.expire();
    const slow = await routing;

    assert.deepEqual(
      slow.routes.map(({ runtime }) => runtime),
      ['b'],
    );

    assert.match(slow.folded![0]!.reason, /coordinator activity is unknown/);

    assert.ok(
      f.session.coordinator.snapshot.items.some(
        ({ text, warning }) =>
          warning && /Routing workload unavailable: .*timed out/.test(text),
      ),
    );
  } finally {
    demand.reject(new Error('workload failed after timeout'));
    await demand.promise.catch(() => {});
  }

  assert.equal(
    f.session.coordinator.snapshot.items.filter(
      ({ text, warning }) =>
        warning &&
        text === 'Routing workload unavailable: workload failed after timeout',
    ).length,
    1,
  );
});

const timedOut = `Routing workload unavailable: the read timed out after ${refreshWait} ms.`;

const workloadWarnings = (f: Awaited<ReturnType<typeof setup>>) =>
  f.session.coordinator.snapshot.items
    .filter(
      ({ text, warning }) =>
        warning && text.startsWith('Routing workload unavailable'),
    )
    .map(({ text }) => text);

test('a workload probe killed at its deadline reports the routing timeout', async (t) => {
  // the routing read fails before any presence phase is counted
  const f = await setup(t.onTestFinished, unitCoordinationFixture, {
    idle: false,
  });

  const routing = new AsyncLocalStorage<true>();
  const elapsed = 250;
  const timeouts: (number | undefined)[] = [];
  let read: Promise<unknown> | undefined;
  let requested: { deadline: number; at: number } | undefined;
  const open = StateStore.prototype.openConversations;

  const opening = vi
    .spyOn(StateStore.prototype, 'openConversations')
    .mockImplementation(function (
      this: StateStore,
      ...args: Parameters<typeof open>
    ) {
      if (routing.getStore()) timeouts.push(args[1]?.timeout);

      return open.apply(this, args);
    });

  // execFile's kill timer can't be faked, so the test moves the clock to the deadline and kills the probe itself
  vi.useFakeTimers({ toFake: ['Date'] });

  f.session.coordination.router = router(
    f.session.coordinator,
    { read: async () => f.policy },
    (deadline) => {
      requested = { deadline, at: Date.now() };
      vi.setSystemTime(Date.now() + elapsed);

      return (read = routing.run(true, () =>
        f.session.coordination.routingDemand(deadline),
      ));
    },
    async () => ({ opencode: true }),
    () => new Promise(() => {}),
  );

  // background coordination reads spawn the same lock probe, so only the routing read's is paused
  const paused = pauseProbe(
    (child) => routing.getStore() === true && isLockProbe(child),
  );

  try {
    const routed = f.session.coordination.router({
      kind: 'route',
      work: 'review',
      of: { runtime: 'b', model: 'b-3-model' },
    });

    const child = await within(
      Promise.race([
        paused.started,
        routed.then((outcome) =>
          assert.fail(`route settled first: ${JSON.stringify(outcome)}`),
        ),
      ]),
      5000,
      'lock probe started',
    );

    vi.setSystemTime(requested!.deadline);
    child.kill('SIGKILL');
    const outcome = await within(routed, 5000, 'route returned');

    if (outcome.kind !== 'route') assert.fail(JSON.stringify(outcome));

    await assert.rejects(read!, DeadlineExpired);
    assert.equal(child.signalCode, 'SIGKILL');
  } finally {
    await paused.close();
    opening.mockRestore();
    vi.useRealTimers();
  }

  assert.equal(requested!.deadline - requested!.at, refreshWait);
  assert.deepEqual(timeouts, [refreshWait - elapsed]);
  assert.deepEqual(workloadWarnings(f), [timedOut]);
});

test('a workload read that expires reports the routing timeout once, before or after the timer', async (t) => {
  const f = await setup(t.onTestFinished);

  f.session.coordination.router = router(
    f.session.coordinator,
    { read: async () => f.policy },
    async () => {
      throw new DeadlineExpired();
    },
    async () => ({ opencode: true }),
  );

  await f.route();
  assert.deepEqual(workloadWarnings(f), [timedOut]);
  const stall = stalledRead();
  const { demand } = stall;

  f.session.coordination.router = router(
    f.session.coordinator,
    { read: async () => f.policy },
    stall.read,
    async () => ({ opencode: true }),
    stall.wait,
  );

  const routing = f.route();

  try {
    await stall.requested(routing);
    stall.expire();
    await routing;
    assert.deepEqual(workloadWarnings(f), [timedOut, timedOut]);
  } finally {
    demand.reject(new DeadlineExpired());
    await demand.promise.catch(() => {});
  }

  assert.deepEqual(workloadWarnings(f), [timedOut, timedOut]);
});

test('a workload failure after timeout stays out of another conversation', async (t) => {
  const f = await setup(t.onTestFinished);
  const stall = stalledRead();
  const { demand } = stall;

  f.session.coordination.router = router(
    f.session.coordinator,
    { read: async () => f.policy },
    stall.read,
    async () => ({ opencode: true }),
    stall.wait,
  );

  const routing = f.route();

  try {
    await stall.requested(routing);
    stall.expire();
    await routing;
    const before = f.session.coordinator.snapshot.conversation!.id;
    await f.session.coordinator.newConversation();
    assert.notEqual(f.session.coordinator.snapshot.conversation!.id, before);
  } finally {
    demand.reject(new Error('failure from previous conversation'));
    await demand.promise.catch(() => {});
  }

  assert.ok(
    !f.session.coordinator.snapshot.items.some(({ text }) =>
      /Routing workload unavailable|^Routed |^Route refused/.test(text),
    ),
  );
});
