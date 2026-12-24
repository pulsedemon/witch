import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { parseCommand, writeControl } from '../../../src/cli/cli-control.js';
import type { Limit } from '../../../src/agents/types.js';
import { router } from '../../../src/core/runtime/router.js';
import { defaultPolicy } from '../../../src/core/runtime/routing.js';
import type { Policy } from '../../../src/core/runtime/routing.js';
import { USAGE_CURRENT_MS } from '../../../src/core/runtime/usage.js';
import { callControl } from '../../../src/persistence/control.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { TurnGate } from '../../fixtures/agent.js';
import { until } from '../../fixtures/within.js';

const policy: Policy = {
  ...defaultPolicy,
  families: { a: 'model', b: 'model' },
  // keeps both review seats on the fixture runtimes, which the pinned opencode would otherwise take one of
  work: { review: 'both' },
};

const labels: Record<string, string> = {
  'a-2-model': 'A2',
  'b-3-model': 'B3',
};

const window = (percent: number, observedAt = Date.now()): Limit => ({
  window: '7D',
  percent,
  observedAt,
});

async function start(
  register: Parameters<typeof orderedCleanup>[0],
  current = policy,
  local?: readonly string[],
) {
  const { start } = await unitCoordinationFixture(orderedCleanup(register));
  const session = await start('A');

  session.a.catalog.splice(0, 2, {
    id: 'a-2-model',
    label: 'A2',
    efforts: ['low'],
  });

  session.b.catalog.splice(0, 2, {
    id: 'b-3-model',
    label: 'B3',
    efforts: ['medium'],
  });

  await session.coordinator.refreshModels();

  session.coordination.router = router(
    session.coordinator,
    { read: async () => current },
    (deadline) => session.coordination.routingDemand(deadline),
    async () => ({ opencode: true, local }),
  );

  const route = async (action: Record<string, unknown> = {}) =>
    callControl(await session.binding(), {
      kind: 'route',
      work: 'implementation',
      ...action,
    } as never);

  return { ...session, route };
}

test('route control reports the only served local reviewer without effort', async (t) => {
  const id = 'poolside/laguna-s-2.1';

  const f = await start(
    t.onTestFinished,
    { ...defaultPolicy, work: { review: 'local' } },
    [id],
  );

  const result = await f.route({ work: 'review' });
  assert.ok(result.kind === 'route', JSON.stringify(result));
  assert.equal(result.routes[0]?.model, id);
  assert.equal(result.routes[0]?.effort, undefined);

  assert.ok(
    f.coordinator.snapshot.items.some(
      (item) =>
        item.kind === 'notice' && item.text.includes('local · Laguna S 2.1'),
    ),
  );
});

test('a route answers during a running turn with no selection turn, and shows its choice in the transcript', async (t) => {
  const f = await start(t.onTestFinished);
  const gate = new TurnGate();
  f.a.gate = gate;
  const sending = f.coordinator.send('Work');
  await gate.entered;

  try {
    const reply = await f.route();

    assert.deepEqual(
      { ...reply, id: undefined },
      {
        kind: 'route',
        routes: [
          {
            runtime: 'a',
            model: 'a-2-model',
            effort: 'low',
            reason:
              'implementation stays on a; a has no usage reading; a: 1 active coordinator, 0 running familiars',
          },
        ],
        id: undefined,
      },
    );

    assert.ok(
      f.coordinator.snapshot.items.some(
        (item) =>
          item.kind === 'notice' &&
          item.text ===
            'Routed implementation to a · A2 at low effort: implementation stays on a; a has no usage reading; a: 1 active coordinator, 0 running familiars',
      ),
    );
  } finally {
    gate.open();
    await sending;
  }
});

test("a review with no rule answers a route for each runtime with its policy effort, and shows each in the transcript and the command's text", async (t) => {
  const f = await start(t.onTestFinished, {
    ...policy,
    work: {},
    efforts: { a: 'low', b: 'medium' },
  });

  const reply = await f.route({
    work: 'review',
    of: { runtime: 'a', model: 'a-2-model' },
  });

  assert.equal(reply.kind, 'route');

  if (reply.kind !== 'route') return;

  assert.deepEqual(
    reply.routes.map(
      ({ runtime, model, effort }) => `${runtime} ${model} ${effort}`,
    ),
    ['a a-2-model low', 'b b-3-model medium'],
  );

  for (const { runtime, model, reason, effort } of reply.routes)
    assert.ok(
      f.coordinator.snapshot.items.some(
        (item) =>
          item.kind === 'notice' &&
          item.text ===
            `Routed review to ${runtime} · ${labels[model]} at ${effort} effort: ${reason}`,
      ),
      runtime,
    );

  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  assert.equal(writeControl(reply, false), 0);

  assert.match(
    String(write.mock.calls[0]![0]),
    /^Route: b b-3-model effort medium$/m,
  );
});

test('a sat-out runtime is left out of the reply, the transcript and the command text, and never announced as routed', async (t) => {
  const f = await start(t.onTestFinished, {
    ...policy,
    efforts: { a: 'low', b: 'medium' },
  });

  const reply = await f.route({
    work: 'review',
    of: { runtime: 'a', model: 'a-2-model' },
    sitOut: ['a'],
  });

  assert.equal(reply.kind, 'route');

  if (reply.kind !== 'route') return;

  assert.deepEqual(
    reply.routes.map(({ runtime }) => runtime),
    ['b'],
  );

  assert.deepEqual(
    reply.sittingOut?.map(({ runtime }) => runtime),
    ['a'],
  );

  const notices = f.coordinator.snapshot.items.flatMap((item) =>
    item.kind === 'notice' ? [item] : [],
  );

  assert.ok(!notices.some(({ text }) => text.startsWith('Routed review to a')));

  const left = notices.find(({ text }) =>
    text.startsWith('Left a out of review'),
  );

  assert.equal(
    left?.text,
    `Left a out of review: ${reply.sittingOut![0]!.reason}`,
  );

  assert.ok(!left?.warning);

  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  assert.equal(writeControl(reply, false), 0);

  assert.match(
    String(write.mock.calls[0]![0]),
    new RegExp(
      `^Sitting out: a\\nReason: ${reply.sittingOut![0]!.reason}$`,
      'm',
    ),
  );
});

test('automatic placement favors remaining allowance and refreshes stale readings first', async (t) => {
  const f = await start(t.onTestFinished);
  await until('the connect read of b', () => f.b.accountReads.length === 1);
  // past the connect read's back-off
  const now = Date.now() + USAGE_CURRENT_MS + 1;
  vi.spyOn(Date, 'now').mockReturnValue(now);

  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  f.coordinator.accountUsage.report('a', { limits: [window(92, now)] });

  f.coordinator.accountUsage.report('b', {
    limits: [window(40, now - USAGE_CURRENT_MS - 1)],
  });

  f.b.accountReading = { limits: [window(40, now)] };
  const reply = await f.route();
  vi.restoreAllMocks();
  assert.equal(f.b.accountReads.length, 2);
  assert.equal(reply.kind, 'route');

  if (reply.kind !== 'route') return;

  const reason =
    'automatic implementation; b (7D 40%); b: 0 active coordinators, 0 running familiars; a (7D 92%); a: 0 active coordinators, 0 running familiars; b has the most remaining allowance per worker among runtimes with the same coordinator protection, accounting for known reset times';

  assert.deepEqual(reply.routes, [
    { runtime: 'b', model: 'b-3-model', effort: 'medium', from: 'a', reason },
  ]);

  assert.ok(
    f.coordinator.snapshot.items.some(
      (item) =>
        item.kind === 'notice' &&
        item.warning &&
        item.text ===
          `Routed implementation to b · B3 at medium effort, passing over a for capacity: ${reason}`,
    ),
  );
});

test('a route at a tier names it in the transcript, and a runtime with no family at that tier says it ran its policy family', async (t) => {
  const f = await start(t.onTestFinished);
  const reply = await f.route({ work: 'review', tier: 'cheap' });
  assert.equal(reply.kind, 'route');

  if (reply.kind !== 'route') return;

  assert.deepEqual(
    reply.routes.map(({ runtime, model }) => `${runtime} ${model}`),
    ['a a-2-model', 'b b-3-model'],
  );

  for (const { runtime, model, reason } of reply.routes) {
    assert.match(
      reason,
      new RegExp(`; ${runtime} has no cheap family; using its policy family$`),
    );

    assert.ok(
      f.coordinator.snapshot.items.some(
        (item) =>
          item.kind === 'notice' &&
          item.text ===
            `Routed review at the cheap tier to ${runtime} · ${labels[model]}: ${reason}`,
      ),
      runtime,
    );
  }
});

test('a review that loses a runtime to usage routes once and says on its own line which runtime it passed over', async (t) => {
  const f = await start(t.onTestFinished);
  f.coordinator.accountUsage.report('a', { limits: [window(95)] });
  f.coordinator.accountUsage.report('b', { limits: [window(40)] });
  const gate = new TurnGate();
  f.a.gate = gate;
  const sending = f.coordinator.send('Review');
  await gate.entered;

  try {
    const reply = await f.route({
      work: 'review',
      of: { runtime: 'a', model: 'a-2-model' },
    });

    assert.equal(reply.kind, 'route');

    if (reply.kind !== 'route') return;

    const reason =
      'review of a work prefers a; a (7D 95%); a: 1 active coordinator, 0 running familiars; b (7D 40%); b: 0 active coordinators, 0 running familiars; a needs a capacity reserve for its active coordinator; b has the most remaining allowance per worker among runtimes with the same coordinator protection, accounting for known reset times';

    assert.deepEqual(reply.routes, [
      {
        runtime: 'b',
        model: 'b-3-model',
        reason:
          'review of a work requests a familiar on each runtime; b (7D 40%); b: 0 active coordinators, 0 running familiars',
      },
    ]);

    assert.deepEqual(reply.folded, [
      { runtime: 'b', model: 'b-3-model', from: 'a', reason },
    ]);

    const notices = f.coordinator.snapshot.items
      .filter(({ kind, text }) => kind === 'notice' && text.includes(' · '))
      .map(({ text, warning }) => ({ text, warning }));

    assert.deepEqual(notices, [
      {
        text: 'Routed review to b · B3: review of a work requests a familiar on each runtime; b (7D 40%); b: 0 active coordinators, 0 running familiars',
        warning: undefined,
      },
      {
        text: `Passed over a for review for capacity; b · B3 already has it: ${reason}`,
        warning: true,
      },
    ]);
  } finally {
    gate.open();
    await sending;
  }
});

test('a review leaves out a runtime that ran out with nowhere to shift, and says so on its own line', async (t) => {
  const f = await start(t.onTestFinished);
  f.coordinator.accountUsage.report('a', { limits: [window(40)] });
  f.coordinator.accountUsage.report('b', { limits: [window(100)] });
  f.coordinator.accountUsage.exhausted('a', '/w');

  const reply = await f.route({
    work: 'review',
    of: { runtime: 'b', model: 'b-3-model' },
  });

  assert.equal(reply.kind, 'route');

  if (reply.kind !== 'route') return;

  assert.deepEqual(
    reply.routes.map(({ runtime }) => runtime),
    ['b'],
  );

  assert.deepEqual(
    reply.dropped?.map(({ runtime }) => runtime),
    ['a'],
  );

  assert.match(reply.dropped![0]!.reason, /a ran out of usage/);

  assert.ok(
    f.coordinator.snapshot.items.some(
      (item) =>
        item.kind === 'notice' &&
        item.warning &&
        item.text === `Left a out of review: ${reply.dropped![0]!.reason}`,
    ),
  );

  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  assert.equal(writeControl(reply, false), 0);

  assert.ok(
    String(write.mock.calls[0]![0]).includes(
      `Left out: a\nReason: ${reply.dropped![0]!.reason}`,
    ),
  );
});

test('a route after an empty read starts no new one, and says the reading is missing', async (t) => {
  const f = await start(t.onTestFinished);
  await until('the connect read of b', () => f.b.accountReads.length === 1);
  f.coordinator.accountUsage.report('a', { limits: [window(95)] });
  const reply = await f.route();
  assert.equal(f.b.accountReads.length, 1);
  assert.equal(reply.kind, 'route');

  if (reply.kind === 'route')
    assert.equal(
      reply.routes[0]!.reason,
      'automatic implementation; a (7D 95%); a: 0 active coordinators, 0 running familiars; b has no usage reading; b: 0 active coordinators, 0 running familiars; no verified destination capacity; a has the most remaining allowance per worker among runtimes with the same coordinator protection, accounting for known reset times',
    );
});

for (const missing of ['stale credits', 'missing credit access'] as const)
  test(`a route refreshes ${missing} beside current full windows and uses the returned capacity`, async (t) => {
    const f = await start(t.onTestFinished);

    await until(
      'the initial account read',
      () => f.b.accountReads.length === 1,
    );

    const now = Date.now() + USAGE_CURRENT_MS + 1;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    try {
      const funding = {
        kind: 'credits' as const,
        unlimited: false,
        available: missing !== 'stale credits',
        observedAt:
          missing === 'stale credits' ? now - USAGE_CURRENT_MS - 1 : now,
      };

      f.coordinator.accountUsage.report('a', { limits: [window(100, now)] });

      f.coordinator.accountUsage.report('b', {
        limits: [window(100, now)],
        funding,
        creditBalance: {
          amount: missing === 'stale credits' ? '0' : '27.123400',
          observedAt: funding.observedAt,
        },
      });

      f.b.accountReading = {
        limits: [window(100, now)],
        funding: {
          ...funding,
          available: true,
          observedAt: now,
        },
        creditBalance: { amount: '27.123400', observedAt: now },
        creditAccess: { state: 'available', observedAt: now },
      };

      const result = await f.route();
      assert.equal(result.kind, 'route');

      if (result.kind !== 'route') assert.fail(JSON.stringify(result));

      assert.deepEqual(result.routes, [
        {
          runtime: 'b',
          model: 'b-3-model',
          effort: 'medium',
          from: 'a',
          reason:
            'implementation prefers a; a (7D 100%); a: 0 active coordinators, 0 running familiars; b (7D 100%, 27.12 credits); b: 0 active coordinators, 0 running familiars; a has a full applicable usage window; b has usable credits for its full window',
        },
      ]);

      assert.deepEqual(
        f.coordinator.snapshot.accounts.b!.funding,
        f.b.accountReading.funding,
      );

      assert.equal(f.b.accountReads.length, 2);
    } finally {
      vi.restoreAllMocks();
    }
  });

test('a read slower than the wait still gets a reply, routed on what is current', async (t) => {
  const f = await start(t.onTestFinished);
  await until('the connect read of b', () => f.b.accountReads.length === 1);
  const now = Date.now() + USAGE_CURRENT_MS + 1;
  vi.spyOn(Date, 'now').mockReturnValue(now);

  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  f.coordinator.accountUsage.report('a', { limits: [window(95, now)] });

  f.coordinator.accountUsage.report('b', {
    limits: [window(10, now - USAGE_CURRENT_MS - 1)],
  });

  const reading = Promise.withResolvers<void>();
  const expired = Promise.withResolvers<void>();

  // like a native probe, it ends only when aborted
  f.b.accountRead = ({ signal }) => {
    reading.resolve();

    return new Promise((_, reject) =>
      signal!.addEventListener('abort', () => reject(signal!.reason)),
    );
  };

  f.coordination.router = router(
    f.coordinator,
    { read: async () => policy },
    (deadline) => f.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
    () => expired.promise,
  );

  const routing = f.route();
  await reading.promise;
  expired.resolve();
  const reply = await routing;
  vi.restoreAllMocks();
  assert.equal(f.b.accountReads.length, 2);
  assert.equal(reply.kind, 'route');

  if (reply.kind === 'route') {
    assert.equal(reply.routes[0]!.runtime, 'a');
    assert.match(reply.routes[0]!.reason, /b's 7D reading is not current;/);
  }
});

test('a route right after opencode ran out of credits reads its balance again, and a top-up lets it back', async (t) => {
  // any launchable path installs opencode for routing, which never runs it here
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const f = await start(t.onTestFinished);
  const source = { balance: '0.00', reads: 0 };
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + source.reads);

  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  f.coordinator.accountUsage.register({
    id: 'opencode',
    read: async () => {
      // each read moves the clock past the refusal it may lift, so its observation is never in the future
      source.reads++;
      const observedAt = Date.now();

      return {
        limits: [],
        funding: {
          kind: 'credits',
          unlimited: false,
          available: Number(source.balance) > 0,
          observedAt,
        },
        creditBalance: { amount: source.balance, observedAt },
        creditAccess: { state: 'available', observedAt },
      };
    },
  });

  f.coordinator.accountUsage.exhausted(
    'opencode',
    f.coordinator.snapshot.conversation!.cwd,
  );

  await until('the refusal floor', () => source.reads === 1);

  const action = {
    work: 'review',
    named: { runtime: 'opencode', model: 'glm' },
  };

  const reason = async () =>
    ((await f.route(action)) as { routes: { reason: string }[] }).routes[0]!
      .reason;

  assert.match(await reason(), /opencode ran out of usage/);
  assert.equal(source.reads, 2);
  source.balance = '20.00';
  assert.equal(await reason(), 'named explicitly');
  assert.equal(source.reads, 3);
});

test('a route that gives up on a slow connection check says it is still running, and the next route offers opencode', async (t) => {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const f = await start(t.onTestFinished);
  const check = Promise.withResolvers<{ opencode: boolean }>();
  const asked = Promise.withResolvers<void>();
  const expired = Promise.withResolvers<void>();
  let waits = 0;

  f.coordination.router = router(
    f.coordinator,
    { read: async () => policy },
    (deadline) => f.coordination.routingDemand(deadline),
    () => {
      asked.resolve();

      return check.promise;
    },
    // only the first route's wait ends, so the second waits for its own reads
    () => (waits++ ? new Promise<never>(() => {}) : expired.promise),
  );

  const action = {
    work: 'review',
    named: { runtime: 'opencode', model: 'glm' },
  };

  const first = f.route(action);
  await asked.promise;
  expired.resolve();

  assert.partialDeepStrictEqual(await first, {
    kind: 'error',
    message:
      'the OpenRouter connection check has not finished; route again shortly',
  });

  check.resolve({ opencode: true });
  const second = await f.route(action);
  assert.equal(second.kind, 'route');

  if (second.kind === 'route')
    assert.equal(second.routes[0]!.runtime, 'opencode');
});

const overlap = "opencode can't start in this directory";

test('a route whose launch directory the check refuses leaves opencode out with the reason, judging the directory its caller names', async (t) => {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const f = await start(t.onTestFinished);
  const { cwd } = f.coordinator.snapshot.conversation!;
  const checked: string[] = [];

  const route = router(
    f.coordinator,
    { read: async () => policy },
    (deadline) => f.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
    undefined,
    async (directory) => {
      checked.push(directory);

      return directory === cwd ? overlap : undefined;
    },
  );

  const action = {
    kind: 'route' as const,
    work: 'review' as const,
    named: { runtime: 'opencode', model: 'glm' },
  };

  assert.partialDeepStrictEqual(await route(action), {
    kind: 'error',
    message: overlap,
  });

  const elsewhere = await route(action, undefined, '/staged');
  assert.equal(elsewhere.kind, 'route');

  if (elsewhere.kind === 'route')
    assert.equal(elsewhere.routes[0]!.runtime, 'opencode');

  assert.deepEqual(checked, [cwd, '/staged']);
});

test('a launch check that fails leaves opencode out with its error and still routes other work', async (t) => {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const f = await start(t.onTestFinished);

  const route = router(
    f.coordinator,
    { read: async () => policy },
    (deadline) => f.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
    undefined,
    async () => {
      throw new Error('no such directory');
    },
  );

  assert.partialDeepStrictEqual(
    await route({
      kind: 'route',
      work: 'review',
      named: { runtime: 'opencode', model: 'glm' },
    }),
    { kind: 'error', message: 'no such directory' },
  );

  const other = await route({ kind: 'route', work: 'investigation' });
  assert.equal(other.kind, 'route');
});

test('a route that gives up on a slow launch check stops it and says it has not finished', async (t) => {
  vi.stubEnv('WITCH_OPENCODE_EXECUTABLE', process.execPath);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const f = await start(t.onTestFinished);
  const asked = Promise.withResolvers<AbortSignal>();
  const expired = Promise.withResolvers<void>();

  const route = router(
    f.coordinator,
    { read: async () => policy },
    (deadline) => f.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
    () => expired.promise,
    (_directory, signal) => {
      asked.resolve(signal);

      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error));
      });
    },
  );

  const first = route({
    kind: 'route',
    work: 'review',
    named: { runtime: 'opencode', model: 'glm' },
  });

  const signal = await asked.promise;
  expired.resolve();

  assert.partialDeepStrictEqual(await first, {
    kind: 'error',
    message:
      "the check of the launch directory against Witch's control directory has not finished; route again shortly",
  });

  assert.ok(signal.aborted);
});

test('--route takes the kind of work, the producer, a named model and a tier', () => {
  const prefix = [
    '--control-dir',
    '/task/control',
    '--control-conversation',
    'conversation',
    '--control-activation',
    '11111111-1111-4111-8111-111111111111',
  ];

  assert.deepEqual(
    parseCommand([
      ...prefix,
      '--route',
      'review',
      '--of',
      'codex:gpt-6.1-sol',
      '--named',
      'claude:claude-opus-4-1',
    ]).control?.action,
    {
      kind: 'route',
      work: 'review',
      of: { runtime: 'codex', model: 'gpt-6.1-sol' },
      named: { runtime: 'claude', model: 'claude-opus-4-1' },
      tier: undefined,
    },
  );

  assert.deepEqual(
    parseCommand([...prefix, '--route', 'review', '--tier', 'cheap']).control
      ?.action,
    {
      kind: 'route',
      work: 'review',
      of: undefined,
      named: undefined,
      tier: 'cheap',
    },
  );

  assert.deepEqual(
    parseCommand([
      ...prefix,
      '--route',
      'review',
      '--sit-out',
      'codex',
      '--sit-out',
      'claude',
    ]).control?.action,
    {
      kind: 'route',
      work: 'review',
      of: undefined,
      named: undefined,
      tier: undefined,
      sitOut: ['codex', 'claude'],
    },
  );

  for (const args of [
    ['--peers', '--sit-out', 'codex'],
    ['--route', 'planning', '--sit-out', 'codex'],
  ])
    assert.throws(() => parseCommand([...prefix, ...args]), {
      message: '--sit-out requires --route review.',
    });

  for (const option of [
    ['--of', 'a:b'],
    ['--tier', 'cheap'],
  ])
    assert.throws(() => parseCommand([...prefix, '--peers', ...option]), {
      message: '--of, --named and --tier require --route.',
    });

  // without the binding options, only --tier itself marks this as a control command rather than a prompt
  assert.throws(() => parseCommand(['--tier', 'cheap']), {
    message: /^Choose exactly one control action/,
  });

  assert.throws(
    () =>
      parseCommand([
        ...prefix,
        '--route',
        'review',
        '--tier',
        'cheap',
        '--named',
        'claude:haiku',
      ]),
    {
      message:
        "--tier and --named can't be combined; a named model sets its own tier.",
    },
  );

  assert.throws(() =>
    parseCommand([...prefix, '--route', 'review', '--tier', 'cheapest']),
  );

  assert.throws(
    () => parseCommand([...prefix, '--route', 'review', '--of', 'codex']),
    {
      message: 'Name a runtime and model as <runtime>:<model>.',
    },
  );
});

test('a policy that cannot be read refuses the route in the transcript as well as to the agent', async (t) => {
  const f = await start(t.onTestFinished);
  const unreadable = 'The delegation policy at /p/policy.json is unreadable.';

  f.coordination.router = router(
    f.coordinator,
    {
      read: async () => {
        throw new Error(unreadable);
      },
    },
    (deadline) => f.coordination.routingDemand(deadline),
    async () => ({ opencode: true }),
  );

  const reply = await f.route();

  assert.deepEqual(
    { ...reply, id: undefined },
    { kind: 'error', message: unreadable, id: undefined },
  );

  assert.ok(
    f.coordinator.snapshot.items.some(
      (item) =>
        item.kind === 'notice' && item.text === `Route refused: ${unreadable}`,
    ),
  );
});

test('a cheap investigation asks for the cold lookup check and keeps its hosted route when local.json is unreadable, and other work never asks', async (t) => {
  const f = await start(t.onTestFinished);
  const coder = 'qwen/qwen3-coder-next';
  const asked: boolean[] = [];

  const route = (
    read: () => Promise<Record<string, never>>,
    action: Record<string, unknown>,
  ) => {
    f.coordination.router = router(
      f.coordinator,
      { read: async () => policy, local: { read } },
      (deadline) => f.coordination.routingDemand(deadline),
      async (lookup) => {
        asked.push(lookup);

        return {
          opencode: true,
          local: [coder],
          localPressure: 'normal' as const,
        };
      },
    );

    return f.route(action);
  };

  const lookup = { work: 'investigation', tier: 'cheap' };
  const readable = await route(async () => ({}), lookup);
  assert.ok(readable.kind === 'route', JSON.stringify(readable));

  assert.deepEqual(
    readable.routes.map(({ runtime, model }) => `${runtime} ${model}`),
    [`local ${coder}`],
  );

  const broken = await route(async () => {
    throw new Error('local.json is unreadable.');
  }, lookup);

  assert.ok(broken.kind === 'route', JSON.stringify(broken));
  assert.ok(broken.routes.every(({ runtime }) => runtime !== 'local'));
  await route(async () => ({}), { work: 'investigation' });
  await route(async () => ({}), { work: 'implementation', tier: 'cheap' });
  assert.deepEqual(asked, [true, true, false, false]);
});
