import assert from 'node:assert/strict';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { NativeStop } from '../../../src/agents/shutdown.js';
import type { JsonRpc } from '../../../src/agents/codex/json-rpc.js';
import {
  CodexAccount,
  probeAccountUsage,
} from '../../../src/agents/codex/limits.js';
import type {
  AccountReading,
  AgentSession,
  Limit,
  ModelDiscoveryOptions,
} from '../../../src/agents/types.js';
import {
  AccountUsage,
  creditCapacity,
  current,
  describeExhaustion,
  describeReading,
  due,
  headroom,
  limitsFor,
  over,
  refused,
  USAGE_CURRENT_MS,
  USAGE_PROBE_MS,
  usageContext,
} from '../../../src/core/runtime/usage.js';
import { SharedUsageStore } from '../../../src/persistence/account-usage.js';
import { FixtureAgent } from '../../fixtures/agent.js';
import { scratch } from '../../fixtures/scratch.js';

const now = Date.now();

const window = (
  name: string,
  percent: number,
  fields: Partial<Limit> = {},
): Limit => ({
  window: name,
  percent,
  observedAt: now - 1000,
  ...fields,
});

test('a window is current when observed within the bound and before its reset', () => {
  assert.equal(current(window('5H', 10), now), true);
  assert.equal(current(window('5H', 10, { observedAt: now + 1 }), now), false);

  assert.equal(
    current(window('5H', 10, { observedAt: now - USAGE_CURRENT_MS }), now),
    true,
  );

  assert.equal(
    current(window('5H', 10, { observedAt: now - USAGE_CURRENT_MS - 1 }), now),
    false,
  );

  assert.equal(
    current(window('5H', 10, { resetsAt: now / 1000 + 1 }), now),
    true,
  );

  assert.equal(current(window('5H', 10, { resetsAt: now / 1000 }), now), false);
});

test('only a non-empty reading whose every window is current and under the level has headroom', () => {
  const fresh = [window('5H', 20), window('7D', 40)];
  assert.equal(headroom(fresh, 90, now), true);
  assert.equal(headroom([], 90, now), false);
  assert.equal(headroom([window('5H', 20), window('7D', 90)], 90, now), false);

  assert.equal(
    headroom(
      [
        window('5H', 20),
        window('7D', 10, { observedAt: now - USAGE_CURRENT_MS - 1 }),
      ],
      90,
      now,
    ),
    false,
  );

  assert.equal(
    headroom([window('5H', 20, { resetsAt: now / 1000 - 1 })], 90, now),
    false,
  );
});

test('a current window at the level is over even beside a stale one, and a stale one alone is not', () => {
  const stale = window('7D', 99, { observedAt: now - USAGE_CURRENT_MS - 1 });
  assert.equal(over([window('5H', 90), stale], 90, now), true);
  assert.equal(over([window('5H', 89), stale], 90, now), false);
  assert.equal(over([], 90, now), false);
});

test('a reading is due when it has no window or any window is not current', () => {
  assert.equal(due({ limits: [] }, now), true);

  assert.equal(
    due(
      {
        limits: [window('5H', 20), window('7D', 40)],
        funding: { kind: 'unavailable', observedAt: now },
      },
      now,
    ),
    false,
  );

  assert.equal(
    due(
      {
        limits: [
          window('5H', 20),
          window('7D', 40, { observedAt: now - USAGE_CURRENT_MS - 1 }),
        ],
      },
      now,
    ),
    true,
  );
});

test('a stale model window makes a reading due beside current shared windows', () => {
  const reading = {
    limits: [window('7D', 40)],
    funding: { kind: 'unavailable' as const, observedAt: now },
  };

  const stale = window('7D', 40, { observedAt: now - USAGE_CURRENT_MS - 1 });

  assert.equal(
    due({ ...reading, modelLimits: [{ ...stale, model: 'Fable' }] }, now),
    true,
  );

  assert.equal(due({ ...reading, modelLimits: [] }, now), false);
});

function readings(runtime = 'b') {
  const b = new FixtureAgent(runtime);
  const published: Record<string, AccountReading>[] = [];

  const usage = new AccountUsage(
    [{ adapter: b, executable: runtime }],
    (limits) => published.push(limits),
  );

  return { b, usage, published };
}

test('Codex refreshes missing or stale permission alongside otherwise current account observations', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);

  for (const ordinaryUsage of [
    undefined,
    { allowed: false, observedAt: now - USAGE_CURRENT_MS - 1 },
  ]) {
    const { b, usage, published } = readings('codex');

    const account: AccountReading = {
      limits: [window('7D', 40)],
      funding: { kind: 'unavailable', observedAt: now },
      creditAccess: { state: 'unavailable', observedAt: now },
      ordinaryUsage,
    };

    const permission = { allowed: true, observedAt: now };
    b.accountRead = async () => ({ ...account, ordinaryUsage: permission });
    usage.report('codex', account);
    await usage.refresh('codex', '/w');
    assert.deepEqual(published.at(-1)?.codex?.ordinaryUsage, permission);
  }
});

test('model windows trigger a refresh when stale, reset, or observed before a refusal', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);

  for (const [windowFields, after] of [
    [{ observedAt: now - USAGE_CURRENT_MS - 1 }, undefined],
    [{ observedAt: now, resetsAt: now / 1000 }, undefined],
    [{ observedAt: now - 3000 }, now - 2000],
  ] as const) {
    const { b, usage, published } = readings('claude');

    const account: AccountReading = {
      limits: [window('7D', 40, { observedAt: now })],
      funding: { kind: 'unavailable', observedAt: now },
      modelLimits: [{ ...window('7D', 100, windowFields), model: 'Fable' }],
    };

    const fresh = { ...window('7D', 50, { observedAt: now }), model: 'Fable' };
    b.accountRead = async () => ({ ...account, modelLimits: [fresh] });
    usage.report('claude', account);
    await usage.refresh('claude', '/w', { force: true, after });
    assert.deepEqual(published.at(-1)?.claude?.modelLimits, [fresh]);
  }
});

function pending() {
  let settle!: (limits: Limit[]) => void;

  const promise = new Promise<AccountReading>(
    (resolve) => (settle = (limits) => resolve({ limits })),
  );

  return { promise, settle };
}

test('a reading is read once while due, and a read in flight is joined', async () => {
  const { b, usage, published } = readings();
  const read = pending();
  b.accountRead = () => read.promise;
  const first = usage.refresh('b', '/w');
  let joined = false;
  const second = usage.refresh('b', '/w').then(() => (joined = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(joined, false);
  read.settle([window('7D', 40, { observedAt: Date.now() })]);
  await Promise.all([first, second]);
  assert.equal(b.accountReads.length, 1);
  assert.equal(published.at(-1)!.b!.limits[0]!.percent, 40);
  await usage.refresh('b', '/w');
  assert.equal(b.accountReads.length, 1);
});

for (const outcome of ['empty', 'failed'] as const)
  test(`an ${outcome} read is not repeated until the bound has passed`, async (t) => {
    const { b, usage, published } = readings();

    b.accountRead = () =>
      outcome === 'empty'
        ? Promise.resolve({ limits: [] })
        : Promise.reject(new Error('limits need a login'));

    await usage.refresh('b', '/w');
    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 1);

    assert.deepEqual(
      published,
      outcome === 'empty' ? [{ b: { limits: [] } }] : [],
    );

    const later = Date.now() + USAGE_CURRENT_MS + 1;
    vi.spyOn(Date, 'now').mockReturnValue(later);

    t.onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 2);
  });

test('force rereads a due reading inside the attempt throttle, joins a read in flight, and leaves a reading that is not due', async () => {
  const { b, usage, published } = readings();
  b.accountRead = async () => ({ limits: [] });
  await usage.refresh('b', '/w');
  await usage.refresh('b', '/w');
  assert.equal(b.accountReads.length, 1);
  const read = Promise.withResolvers<AccountReading>();
  b.accountRead = () => read.promise;
  const forced = usage.refresh('b', '/w', { force: true });
  const joined = usage.refresh('b', '/w', { force: true });
  assert.equal(b.accountReads.length, 2);

  read.resolve({
    limits: [window('7D', 40, { observedAt: Date.now() })],
    funding: { kind: 'unavailable', observedAt: Date.now() },
  });

  await Promise.all([forced, joined]);
  assert.equal(published.at(-1)!.b!.limits[0]!.percent, 40);
  await usage.refresh('b', '/w', { force: true });
  assert.equal(b.accountReads.length, 2);
});

test('after rereads a current reading observed before it, and leaves one observed later', async () => {
  const { b, usage, published } = readings();
  const at = Date.now() - 10;

  b.accountRead = async () => ({
    limits: [window('7D', 100, { observedAt: at - 1000 })],
    funding: { kind: 'unavailable', observedAt: at - 1000 },
  });

  await usage.refresh('b', '/w');
  assert.equal(b.accountReads.length, 1);

  b.accountRead = async () => ({
    limits: [window('7D', 20, { observedAt: at + 1 })],
    funding: { kind: 'unavailable', observedAt: at + 1 },
  });

  await usage.refresh('b', '/w', { force: true });
  assert.equal(b.accountReads.length, 1);
  await usage.refresh('b', '/w', { force: true, after: at });
  assert.equal(b.accountReads.length, 2);
  assert.equal(published.at(-1)!.b!.limits[0]!.percent, 20);
  await usage.refresh('b', '/w', { force: true, after: at });
  assert.equal(b.accountReads.length, 2);
});

test('after rereads a reading whose only observation from before it is a model window', async () => {
  const { b, usage } = readings();
  const at = Date.now();
  const later = { observedAt: at + 1 };

  usage.report('b', {
    limits: [window('7D', 20, later)],
    modelLimits: [
      { ...window('7D', 100, { observedAt: at - 1000 }), model: 'Fable' },
    ],
    funding: { kind: 'unavailable', ...later },
  });

  await usage.refresh('b', '/w', { force: true, after: at });
  assert.equal(b.accountReads.length, 1);
});

test('a report that arrives during a probe keeps its value when the probe finishes', async () => {
  const { b, usage, published } = readings();
  const read = pending();
  b.accountRead = () => read.promise;
  const probing = usage.refresh('b', '/w');
  const reported = [window('7D', 95, { observedAt: Date.now() })];
  usage.report('b', { limits: reported });
  read.settle([window('7D', 40, { observedAt: Date.now() - 1 })]);
  await probing;
  assert.equal(published.at(-1)!.b!.limits, reported);
});

test('fresh rolling credits without access retry a failed read after the attempt throttle', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    const { b, usage, published } = readings();

    b.accountRead = async () => {
      throw new Error('initial account read failed');
    };

    await usage.refresh('b', '/w');
    const native = new CodexAccount();

    const update = {
      limitId: 'codex',
      primary: {
        usedPercent: 100,
        windowDurationMins: 10080,
        resetsAt: null,
      },
      credits: { hasCredits: true, unlimited: false, balance: '27.123400' },
      spendControlReached: false,
      rateLimitReachedType: null,
    };

    usage.report('b', native.update(update));
    b.accountRead = async () => native.update(update, true)!;
    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 1);
    assert.equal(creditCapacity(published.at(-1)!.b, now), 'unknown');
    const later = now + USAGE_CURRENT_MS + 1;
    clock.mockReturnValue(later);
    usage.report('b', native.update(update));
    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 2);
    assert.equal(creditCapacity(published.at(-1)!.b, later), 'available');
  } finally {
    vi.restoreAllMocks();
  }
});

test('a window a report leaves out keeps its earlier reading, and the same report again publishes nothing', () => {
  const { usage, published } = readings();
  const weekly = window('7D', 95);
  usage.report('b', { limits: [window('5H', 30), weekly] });
  const sparse = [window('5H', 31)];
  usage.report('b', { limits: sparse });
  usage.report('b', { limits: sparse });
  assert.equal(published.length, 2);
  assert.deepEqual(published.at(-1)!.b!.limits, [sparse[0], weekly]);
  assert.equal(over(published.at(-1)!.b!.limits, 90, now), true);
});

test('a report replacing a native slot keeps a slot-less window that shares the new label', () => {
  const { usage, published } = readings();
  const legacy = window('7D', 100);

  usage.report('b', {
    limits: [window('1H', 40, { slot: 'primary' }), legacy],
  });

  const weekly = window('7D', 10, { slot: 'primary', observedAt: now });
  usage.report('b', { limits: [weekly] });
  assert.deepEqual(published.at(-1)!.b!.limits, [weekly, legacy]);
});

test('a probe receives the reading it may extend, and an empty report clears headroom', async () => {
  const { b, usage, published } = readings();

  const kept = [
    window('7D', 99, { observedAt: Date.now() - USAGE_CURRENT_MS - 1 }),
  ];

  usage.report('b', { limits: kept });
  let previous: readonly Limit[] | undefined;

  b.accountRead = async (_options, last) => {
    previous = last.limits;

    return { limits: [] };
  };

  await usage.refresh('b', '/w');
  assert.equal(previous, kept);
  assert.deepEqual(published.at(-1)!.b!.limits, []);
  assert.equal(headroom(published.at(-1)!.b!.limits, 90, Date.now()), false);
});

test('a sparse Claude report preserves the known window until an explicit clear', () => {
  const { usage, published } = readings('claude');
  const full = window('7D', 100);
  usage.report('claude', { limits: [full] });
  usage.report('claude', { limits: [] });
  assert.deepEqual(published.at(-1)?.claude?.limits, [full]);
  usage.report('claude', { limits: [], limitsClearedAt: now });
  assert.deepEqual(published.at(-1)?.claude?.limits, []);
});

test('an empty Codex report keeps a full window until its account changes', () => {
  const { usage, published } = readings('codex');
  const full = window('7D', 100, { resetsAt: now / 1000 + 60 });
  usage.report('codex', { identity: 'same', limits: [full] });

  usage.report('codex', {
    identity: 'same',
    limits: [],
    ordinaryUsage: { allowed: null, observedAt: now },
  });

  assert.deepEqual(published.at(-1)!.codex!.limits, [full]);

  usage.report('codex', {
    identity: 'new',
    identityObservation: { observedAt: now },
    limits: [],
  });

  assert.deepEqual(published.at(-1)!.codex!.limits, []);
});

const live = (agent: string, readAccountUsage?: () => Promise<void>) =>
  ({
    info: { agent },
    closed: false,
    readAccountUsage,
  }) as unknown as AgentSession;

test('the live runtime reads through its session once its connect read ages, and a session that cannot read starts nothing', async () => {
  const { b, usage } = readings();
  const { usage: other, b: silent } = readings();
  let reads = 0;

  usage.connected(
    live('b', async () => void reads++),
    '/w',
  );

  other.connected(live('b'), '/w');
  await usage.refresh('b', '/w');
  assert.equal(reads, 0);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + USAGE_CURRENT_MS + 1);

  try {
    await usage.refresh('b', '/w');
    assert.equal(reads, 1);
    assert.equal(b.accountReads.length, 0);
    await other.refresh('b', '/w');
    assert.equal(silent.accountReads.length, 0);
  } finally {
    vi.restoreAllMocks();
  }
});

test('a connect reads the other runtimes', async () => {
  const { b, usage } = readings();
  usage.connected(live('a'), '/w');
  await Promise.resolve();
  assert.equal(b.accountReads.length, 1);
});

test('a probe that never answers is stopped at its bound, so a later read starts again', async () => {
  const { b, usage } = readings();
  let signal: AbortSignal | undefined;

  b.accountRead = (options: ModelDiscoveryOptions) => {
    signal = options.signal;

    return new Promise((_, reject) =>
      options.signal!.addEventListener('abort', () =>
        reject(options.signal!.reason),
      ),
    );
  };

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const probing = usage.refresh('b', '/w');
    vi.advanceTimersByTime(USAGE_PROBE_MS - 1);
    assert.equal(signal!.aborted, false);
    vi.advanceTimersByTime(1);
    await probing;
    assert.match(String(signal!.reason), /b usage read timed out/);
  } finally {
    vi.useRealTimers();
  }

  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + USAGE_CURRENT_MS + 1);

  try {
    b.accountRead = undefined;
    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 2);
  } finally {
    vi.restoreAllMocks();
  }
});

test('close stops a probe in flight with the stop options, and later reads start nothing', async () => {
  const { b, usage, published } = readings();
  let signal: AbortSignal | undefined;

  b.accountRead = (options: ModelDiscoveryOptions) => {
    signal = options.signal;

    return new Promise((_, reject) =>
      options.signal!.addEventListener('abort', () =>
        reject(options.signal!.reason),
      ),
    );
  };

  const probing = usage.refresh('b', '/w');
  const stop = { deadline: Date.now() + 1000 };
  await usage.close(stop);
  await probing;
  assert.ok(signal!.reason instanceof NativeStop);
  assert.deepEqual((signal!.reason as NativeStop).options, stop);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + USAGE_CURRENT_MS + 1);

  try {
    await usage.refresh('b', '/w');
  } finally {
    vi.restoreAllMocks();
  }

  assert.equal(b.accountReads.length, 1);
  assert.deepEqual(published, []);
});

test('the usage line leaves out runtimes without a window and marks one that is not current', () => {
  const agents = [
    { id: 'claude', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
    { id: 'other', label: 'Other' },
  ];

  assert.equal(usageContext({}, agents, now), undefined);

  assert.equal(
    usageContext(
      {
        claude: { limits: [window('5H', 23.5), window('7D', 61)] },
        codex: {
          limits: [window('7D', 49, { observedAt: now - 14 * 60_000 })],
        },
        other: { limits: [] },
      },
      agents,
      now,
    ),
    'Account usage: Claude Code 5H 24%, 7D 61%; Codex 7D 49%, not current (14 minutes old). A reading older than 10 minutes or past its reset is not current.',
  );
});

test('the usage line names a model-only window, and a reading given the windows of one model leaves out those of another', () => {
  const claude = {
    limits: [window('7D', 95)],
    modelLimits: [{ ...window('7D', 96), model: 'Fable' }],
  };

  assert.equal(
    usageContext({ claude }, [{ id: 'claude', label: 'Claude Code' }], now),
    'Account usage: Claude Code 7D 95%, 7D Fable 96%. A reading older than 10 minutes or past its reset is not current.',
  );

  assert.equal(
    describeReading(
      'Claude Code',
      claude,
      now,
      limitsFor(claude, 'claude-opus-5-5'),
    ),
    'Claude Code 7D 95%',
  );
});

test('the usage line includes current native permission even without other observations', () => {
  const agents = [{ id: 'codex', label: 'Codex' }];

  const codex: AccountReading = {
    limits: [],
    ordinaryUsage: { allowed: true, observedAt: now },
  };

  assert.match(
    usageContext({ codex }, agents, now) ?? '',
    /^Account usage: Codex included usage allowed\./,
  );

  assert.equal(
    usageContext({ codex }, agents, now + USAGE_CURRENT_MS + 1),
    undefined,
  );

  assert.match(
    usageContext(
      {
        codex: {
          ...codex,
          limits: [window('7D', 100)],
          creditAccess: { state: 'unavailable', observedAt: now },
        },
      },
      agents,
      now,
    ) ?? '',
    /^Account usage: Codex 7D 100%, included usage allowed, credit execution unavailable\./,
  );
});

test('the usage line gives active refusal scope alongside an earlier native permission', () => {
  const account = usageContext(
    {
      codex: {
        limits: [],
        ordinaryUsage: { allowed: true, observedAt: now - 2000 },
        exhausted: [{ at: now - 1000, windowRecovery: false, balance: null }],
      },
      claude: {
        limits: [],
        exhausted: [
          { at: now - 1000, limit: { model: 'Fable' }, balance: null },
        ],
      },
    },
    [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude' },
    ],
    now,
  );

  assert.match(
    account ?? '',
    /Codex included usage allowed, account-wide refusal active; Claude, Fable usage refusal active/,
  );
});

test('stale funding admits one read beside current windows, and the attempt throttle still applies', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    const { b, usage, published } = readings();
    const windows = [window('7D', 100)];

    const funding = {
      kind: 'credits' as const,
      balance: '10.00',
      unlimited: false,
      available: true,
      observedAt: now - USAGE_CURRENT_MS - 1,
    };

    usage.report('b', { limits: windows, funding });
    const pending = Promise.withResolvers<AccountReading>();
    b.accountRead = () => pending.promise;
    const first = usage.refresh('b', '/w');
    const joined = usage.refresh('b', '/w');
    const updated = { ...funding, balance: '27.123400', observedAt: now };
    pending.resolve({ limits: windows, funding: updated });
    await Promise.all([first, joined]);
    assert.equal(b.accountReads.length, 1);
    assert.deepEqual(published.at(-1)!.b!.funding, updated);
    usage.report('b', { limits: windows, funding });
    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 1);
  } finally {
    vi.restoreAllMocks();
  }
});

test('a newer window does not discard a probe credit update, but newer credits do', async () => {
  const { b, usage, published } = readings();

  const before = {
    kind: 'credits' as const,
    balance: '10',
    unlimited: false,
    available: true,
    observedAt: 1,
  };

  usage.report('b', { limits: [window('7D', 50)], funding: before });
  const pending = Promise.withResolvers<AccountReading>();
  b.accountRead = () => pending.promise;
  const probe = usage.refresh('b', '/w');
  const newerWindow = window('7D', 99);
  usage.report('b', { limits: [newerWindow] });
  const balance = { ...before, balance: '30', observedAt: Date.now() };
  pending.resolve({ limits: [window('7D', 60)], funding: balance });
  await probe;
  assert.equal(published.at(-1)!.b!.limits[0], newerWindow);
  assert.equal(published.at(-1)!.b!.funding, balance);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + USAGE_CURRENT_MS + 1);

  try {
    const later = Promise.withResolvers<AccountReading>();
    b.accountRead = () => later.promise;
    const reading = usage.refresh('b', '/w');

    const zero = {
      ...balance,
      balance: '0',
      available: false,
      observedAt: Date.now(),
    };

    usage.report('b', { limits: [newerWindow], funding: zero });

    later.resolve({
      limits: [newerWindow],
      funding: { ...balance, balance: '40', observedAt: Date.now() },
    });

    await reading;
    assert.equal(published.at(-1)!.b!.funding, zero);
  } finally {
    vi.restoreAllMocks();
  }
});

test('an exhaustion names its limit, reset and refused credits, and falls back when the runtime names none', () => {
  const resetsAt = now / 1000 + 2 * 86_400 + 3 * 3600;
  const credits = 'out of credits';

  for (const [limit, expected] of [
    [undefined, 'Claude is out of usage'],
    [{}, 'Claude is out of usage'],
    [
      { resetsAt, credits },
      'Claude is out of usage (resets in 2d3h; credits unavailable: out of credits)',
    ],
    [{ window: '7D' }, "Claude's 7D limit is used up"],
    [{ window: '7D', model: 'Fable' }, "Claude's Fable 7D limit is used up"],
    [
      { window: '7D', model: 'Fable', resetsAt },
      "Claude's Fable 7D limit is used up (resets in 2d3h)",
    ],
    [
      { window: '7D', model: 'Fable', resetsAt, credits },
      "Claude's Fable 7D limit is used up (resets in 2d3h; credits unavailable: out of credits)",
    ],
    [
      { window: '7D', model: 'Fable', resetsAt: now / 1000 - 1, credits },
      "Claude's Fable 7D limit is used up (credits unavailable: out of credits)",
    ],
  ] as const)
    assert.equal(describeExhaustion('Claude', limit, now), expected);
});

const fable = (percent: number) => [
  { ...window('7D', percent), model: 'Fable' },
];

test('a reading that changes only a per-model window is published', () => {
  const { usage, published } = readings();
  const limits = [window('7D', 50)];
  usage.report('b', { limits, modelLimits: fable(6) });
  const changed = fable(100);
  usage.report('b', { limits, modelLimits: changed });
  assert.equal(published.length, 2);
  assert.equal(published.at(-1)!.b!.modelLimits, changed);
});

test('a per-model window reported during a probe keeps its value when the probe finishes', async () => {
  const { b, usage, published } = readings();
  usage.report('b', { limits: [window('7D', 50)], modelLimits: fable(6) });
  const pending = Promise.withResolvers<AccountReading>();
  b.accountRead = () => pending.promise;
  const probe = usage.refresh('b', '/w');
  const newer = fable(100);
  usage.report('b', { limits: [window('7D', 51)], modelLimits: newer });
  pending.resolve({ limits: [window('7D', 60)], modelLimits: fable(6) });
  await probe;
  assert.equal(published.at(-1)!.b!.modelLimits, newer);
});

test('a new native account identity cannot inherit another account credits', () => {
  const { usage, published } = readings();

  usage.report('b', {
    identity: 'first',
    limits: [window('7D', 100)],
    funding: {
      kind: 'credits',
      balance: '50',
      unlimited: false,
      available: true,
      observedAt: now,
    },
    creditAccess: { state: 'available', observedAt: now },
  });

  usage.report('b', {
    identity: 'second',
    limits: [window('7D', 30, { observedAt: now + 1 })],
  });

  assert.equal(published.at(-1)!.b!.funding, undefined);
  assert.equal(published.at(-1)!.b!.creditAccess, undefined);
  assert.equal(published.at(-1)!.b!.limits[0]!.percent, 30);
});

test('an empty probe clears unchanged windows while retaining concurrent credit and window observations', async () => {
  for (const changed of [false, true]) {
    const { b, usage, published } = readings();
    const before = window('7D', 100);
    const five = window('5H', 90);
    usage.report('b', { limits: [before, five] });
    const pending = Promise.withResolvers<AccountReading>();
    b.accountRead = () => pending.promise;
    const reading = usage.refresh('b', '/w');
    const newer = window('5H', 50, { observedAt: Date.now() });

    const funding = {
      kind: 'credits' as const,
      balance: '20',
      available: true,
      unlimited: false,
      observedAt: Date.now(),
    };

    usage.report('b', { limits: [before, changed ? newer : five], funding });
    pending.resolve({ limits: [] });
    await reading;
    assert.deepEqual(published.at(-1)!.b!.limits, changed ? [newer] : []);
    assert.equal(published.at(-1)!.b!.funding, funding);
  }
});

test('a delayed local Codex session reply cannot undo a later probe spending denial', async () => {
  const { b, usage, published } = readings('codex');
  const denied = { requestStartedAt: now - 2000, observedAt: now - 1000 };
  const earlier = { requestStartedAt: now - 3000, observedAt: now };

  b.accountRead = async () => ({
    limits: [],
    funding: { kind: 'unavailable', ...denied },
    creditAccess: { state: 'unavailable', ...denied },
  });

  await usage.refresh('codex', '/w');

  usage.report('codex', {
    limits: [],
    funding: {
      kind: 'credits',
      balance: '90',
      available: true,
      unlimited: false,
      ...earlier,
    },
    creditAccess: { state: 'available', ...earlier },
  });

  const current = published.at(-1)!.codex!;
  assert.deepEqual(current.funding, { kind: 'unavailable', ...denied });
  assert.deepEqual(current.creditAccess, { state: 'unavailable', ...denied });
});

test('an older native Codex request cannot restore quota room through a local report', () => {
  const older = window('7D', 40, {
    requestStartedAt: now - 3000,
    observedAt: now,
  });

  const full = window('7D', 100, {
    requestStartedAt: now - 2000,
    observedAt: now - 1000,
  });

  const { usage, published } = readings('codex');
  usage.report('codex', { limits: [full] });
  usage.report('codex', { limits: [older] });
  assert.deepEqual(published.at(-1)?.codex?.limits, [full]);
});

/** a clock the test moves, and a credits reading observed at its current time. */
function exhaustion(runtime = 'b') {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { b, usage, published } = readings(runtime);

  const reading = (balance: string, percent = 100): AccountReading => ({
    limits: [window('7D', percent, { observedAt: at })],
    funding: {
      kind: 'credits',
      balance,
      unlimited: false,
      available: true,
      observedAt: at,
    },
    creditAccess: { state: 'available', observedAt: at },
  });

  return {
    b,
    usage,
    reading,
    latest: () => published.at(-1)![runtime]!,
    tick: () => (at += 1000),
    at: () => at,
  };
}

test('a refused runtime stays out while later readings keep its balance, and a top-up above the lowest since lets it back', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  usage.report('b', reading('70.67'));
  tick();
  usage.exhausted('b', '/w');
  tick();
  // the bucket Witch reads still says credits are usable after the refusal
  usage.report('b', reading('20.58'));
  assert.equal(refused(latest(), 'model', at()), true);
  assert.equal(creditCapacity(latest(), at()), 'unavailable');
  assert.equal(latest().exhausted?.[0]?.balance, '20.58');
  tick();
  usage.report('b', reading('10'));
  tick();
  usage.report('b', reading('15'));
  assert.equal(latest().exhausted, undefined);
  assert.equal(creditCapacity(latest(), at()), 'available');
  tick();
  usage.report('b', reading('15'));
  assert.equal(refused(latest(), 'model', at()), false);
});

test('room observed after a refusal lets the runtime back, and room observed before it does not', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  const before = reading('0', 40);
  tick();
  usage.exhausted('b', '/w');
  tick();
  usage.report('b', before);
  assert.equal(refused(latest(), 'model', at()), true);
  usage.report('b', reading('0', 40));
  assert.equal(latest().exhausted, undefined);
});

test('a refusal ends at its limit reset, and one for a model label blocks only that model', () => {
  const { usage, latest, tick, at } = exhaustion();
  usage.exhausted('b', '/w', { window: '7D', resetsAt: at() / 1000 + 1 });
  assert.equal(refused(latest(), 'model', at()), true);
  tick();
  assert.equal(refused(latest(), 'model', at()), false);
  usage.exhausted('b', '/w', { window: '7D', model: 'Fable' });
  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);
  assert.equal(refused(latest(), 'claude-opus-5-5', at()), false);
  assert.equal(refused(latest(), undefined, at()), false);
});

test('a 5H refusal survives fresh weekly headroom until the 5H reading shows room', () => {
  const { usage, latest, tick, at } = exhaustion('claude');
  const stale = window('5H', 20, { observedAt: at() });
  tick();
  usage.exhausted('claude', '/w', { window: '5H' });
  tick();
  const weekly = window('7D', 40, { observedAt: at() });
  const hourly = window('5H', 20, { observedAt: at() });
  usage.report('claude', { limits: [weekly] });
  assert.equal(refused(latest(), undefined, at()), true);
  usage.report('claude', { limits: [stale, weekly] });
  assert.equal(refused(latest(), undefined, at()), true);
  usage.report('claude', { limits: [hourly, weekly] });
  assert.equal(refused(latest(), undefined, at()), false);
});

test('account-wide and model-scoped refusals recover independently', () => {
  const { usage, latest, tick, at } = exhaustion('claude');
  const fable = 'claude-fable-5-2';
  const sonnet = 'claude-sonnet-5-5';
  const opus = 'claude-opus-5-5';
  usage.exhausted('claude', '/w', { window: '7D', model: 'Fable' });
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Sonnet' });
  assert.equal(refused(latest(), fable, at()), true);
  assert.equal(refused(latest(), sonnet, at()), true);
  assert.equal(refused(latest(), opus, at()), false);
  tick();

  usage.report('claude', {
    limits: [window('7D', 40, { observedAt: at() })],
    modelLimits: [
      { ...window('7D', 30, { observedAt: at() }), model: 'Fable' },
    ],
  });

  assert.equal(refused(latest(), fable, at()), false);
  assert.equal(refused(latest(), sonnet, at()), true);
  usage.exhausted('claude', '/w', { window: '5H', resetsAt: at() / 1000 + 2 });
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Fable' });
  assert.equal(refused(latest(), opus, at()), true);
  tick();
  assert.equal(refused(latest(), opus, at()), false);
  assert.equal(refused(latest(), fable, at()), true);
  assert.equal(refused(latest(), sonnet, at()), true);
});

test("a model-label refusal waits for room in that model's own window, not only the shared one", () => {
  const { usage, latest, tick, at } = exhaustion();
  usage.exhausted('b', '/w', { window: '7D', model: 'Fable' });
  tick();

  const fable = (percent: number): AccountReading => ({
    limits: [window('7D', 40, { observedAt: at() })],
    modelLimits: [
      { ...window('7D', percent, { observedAt: at() }), model: 'Fable' },
    ],
  });

  usage.report('b', { limits: fable(40).limits });
  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);
  usage.report('b', fable(100));
  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);
  usage.report('b', fable(30));
  assert.equal(latest().exhausted, undefined);
});

test('unlimited credits observed after a Codex refusal let it back', () => {
  const { usage, latest, tick, at } = exhaustion('codex');
  usage.exhausted('codex', '/w');
  tick();

  usage.report('codex', {
    limits: [window('7D', 100, { observedAt: at() })],
    funding: {
      kind: 'credits',
      balance: null,
      unlimited: true,
      available: true,
      observedAt: at(),
    },
    creditAccess: { state: 'available', observedAt: at() },
  });

  assert.equal(latest().exhausted, undefined);
});

test('unlimited credits from a request started before a refusal leave it in place', () => {
  const { usage, latest, tick, at } = exhaustion();
  const requestStartedAt = at();
  tick();
  usage.exhausted('b', '/w');
  tick();
  const observation = { observedAt: at(), requestStartedAt };

  usage.report('b', {
    limits: [window('7D', 100, { observedAt: at() })],
    funding: {
      kind: 'credits',
      balance: null,
      unlimited: true,
      available: true,
      ...observation,
    },
    creditAccess: { state: 'available', ...observation },
  });

  assert.equal(refused(latest(), 'model', at()), true);
});

test('a balance from a request started before a refusal cannot become the floor a later balance beats', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  const requestStartedAt = at();
  tick();
  usage.exhausted('b', '/w');
  tick();
  const delayed = reading('50');

  usage.report('b', {
    ...delayed,
    funding: { ...delayed.funding!, requestStartedAt },
  });

  assert.equal(latest().exhausted![0]!.balance, null);
  tick();
  usage.report('b', reading('60'));
  assert.equal(latest().exhausted![0]!.balance, '60');
});

test('Codex needs post-refusal permission even when a new window has room', () => {
  const { usage, latest, tick, at } = exhaustion('codex');

  const permitted = (
    allowed: boolean | null,
    percent: number,
  ): AccountReading => ({
    limits: [window('7D', percent, { observedAt: at() })],
    ordinaryUsage: { allowed, observedAt: at() },
  });

  const before = permitted(true, 100);
  tick();
  usage.exhausted('codex', '/w');
  tick();
  usage.report('codex', { limits: [window('7D', 40, { observedAt: at() })] });
  assert.equal(refused(latest(), 'model', at()), true);
  usage.report('codex', before);
  assert.equal(refused(latest(), 'model', at()), true);

  for (const allowed of [null, false]) {
    tick();
    usage.report('codex', permitted(allowed, 40));
    assert.equal(refused(latest(), 'model', at()), true);
  }

  tick();
  usage.report('codex', permitted(true, 100));
  assert.equal(latest().exhausted, undefined);
  assert.equal(refused(latest(), 'model', at()), false);
});

test('a refusal survives the account first identifying itself and ends with another account', () => {
  const { usage, latest, at } = exhaustion();
  usage.exhausted('b', '/w');
  usage.report('b', { identity: 'first', limits: [] });
  assert.equal(refused(latest(), 'model', at()), true);
  usage.report('b', { identity: 'second', limits: [] });
  assert.equal(latest().exhausted, undefined);
});

test('a delayed reply for an account seen before the current one leaves it and its refusal in place', () => {
  const { usage, latest, tick, at } = exhaustion();
  const requestStartedAt = at();
  tick();

  usage.report('b', {
    identity: 'second',
    identityObservation: { observedAt: at() },
    limits: [],
  });

  usage.exhausted('b', '/w');
  tick();

  usage.report('b', {
    identity: 'first',
    identityObservation: { observedAt: at(), requestStartedAt },
    limits: [],
  });

  assert.equal(latest().identity, 'second');
  assert.equal(refused(latest(), 'model', at()), true);
});

test('an older identity time echoed by the same account cannot let a delayed reply for another account through', () => {
  const { usage, latest, at } = exhaustion();

  const identity = (name: string, observedAt: number): AccountReading => ({
    identity: name,
    identityObservation: { observedAt },
    limits: [],
  });

  usage.report('b', identity('second', at() - 10));
  usage.exhausted('b', '/w');
  usage.report('b', identity('second', at() - 30));
  usage.report('b', identity('first', at() - 20));
  assert.equal(latest().identity, 'second');
  assert.equal(refused(latest(), 'model', at()), true);
});

test('a probe that started before a refusal does not restore the earlier mark', async () => {
  const { b, usage, latest, tick } = exhaustion();
  const read = Promise.withResolvers<AccountReading>();
  let started: AccountReading | undefined;

  b.accountRead = (_, previous) => {
    started = previous;

    return read.promise;
  };

  usage.exhausted('b', '/w');
  const earlier = latest().exhausted;
  tick();
  usage.exhausted('b', '/w');
  const mark = latest().exhausted;
  assert.equal(started!.exhausted, earlier);
  assert.notEqual(mark, earlier);
  read.resolve({ ...started!, limits: [] });
  await usage.refresh('b', '/w');
  assert.equal(latest().exhausted, mark);
});

test('a forced refresh retries when every account observation arrived late but its request predates the refusal', async () => {
  const { b, usage, latest, tick, at } = exhaustion('codex');
  const before = at();
  tick();
  const refusedAt = at();

  b.accountRead = async () => {
    throw new Error('Initial recovery read failed');
  };

  usage.exhausted('codex', '/w');
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  tick();
  const evidence = { observedAt: at(), requestStartedAt: before };

  const late: AccountReading = {
    limits: [window('7D', 40, { observedAt: at() })],
    funding: { kind: 'unavailable', ...evidence },
    creditAccess: { state: 'unavailable', ...evidence },
    ordinaryUsage: { allowed: true, ...evidence },
  };

  usage.report('codex', late);
  assert.equal(refused(latest(), undefined, at()), true);

  b.accountRead = async () => ({
    ...late,
    ordinaryUsage: { allowed: true, observedAt: at(), requestStartedAt: at() },
  });

  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  assert.equal(refused(latest(), undefined, at()), false);
});

test.each([
  ['included usage', false, false],
  ['unlimited credits', true, true],
] as const)(
  'Codex requires a new request to recover from %s evidence',
  async (_, credits, live) => {
    const { b, usage, latest, tick, at } = exhaustion('codex');
    const native = new CodexAccount();
    const earlier = Promise.withResolvers<unknown>();
    const later = Promise.withResolvers<unknown>();
    const retry = Promise.withResolvers<void>();
    let requests = 0;

    const rpc = {
      request: async (
        _method: string,
        _params: unknown,
        options: { accept?: (value: unknown) => void },
      ) => {
        requests++;

        if (requests === 2) retry.resolve();

        const reply = await (requests === 1 ? earlier : later).promise;
        options.accept?.(reply);

        return reply;
      },
    } as unknown as JsonRpc;

    const result = {
      accountId: 'account',
      ordinaryUsageAllowed: !credits,
      rateLimits: {
        limitId: 'codex',
        credits: credits
          ? { balance: null, hasCredits: true, unlimited: true }
          : null,
        spendControlReached: false,
        rateLimitReachedType: null,
      },
    };

    let started: Promise<void>;

    if (live) {
      let running: Promise<void> | undefined;

      const readAccountUsage = () =>
        (running ??= native
          .read(rpc)
          .then((reading) => usage.report('codex', reading))
          .finally(() => (running = undefined)));

      usage.connected(
        {
          info: { agent: 'codex' },
          readAccountUsage,
        } as AgentSession,
        '/w',
      );

      started = readAccountUsage();
    } else {
      b.accountRead = (_, previous) => probeAccountUsage(rpc, previous);
      started = usage.refresh('codex', '/w', { force: true });
    }

    tick();
    usage.exhausted('codex', '/w');

    const recovering = usage.refresh('codex', '/w', {
      force: true,
      after: at(),
    });

    tick();
    earlier.resolve(result);
    await started;
    assert.equal(refused(latest(), undefined, at()), true);
    const { exhausted, ...observations } = latest();

    const store = new SharedUsageStore(
      join(await scratch('witch-refusal-'), 'usage.json'),
    );

    await store.update(() => ({ codex: observations }));
    const { readings } = await store.read();

    assert.equal(
      refused({ ...readings.codex!, exhausted }, undefined, at()),
      true,
    );

    await retry.promise;
    assert.equal(requests, 2);
    later.resolve(result);
    await recovering;
    assert.equal(refused(latest(), undefined, at()), false);
  },
);

test('a refusal rereads its runtime past the throttle, so a top-up before the next read lets it back', async () => {
  const { b, usage, reading, latest, tick } = exhaustion();
  b.accountReading = reading('20.58');
  await usage.refresh('b', '/w');
  const read = Promise.withResolvers<AccountReading>();
  b.accountRead = () => read.promise;
  tick();
  usage.exhausted('b', '/w');
  tick();
  read.resolve(reading('20.58'));
  await usage.refresh('b', '/w');
  assert.equal(latest().exhausted?.[0]?.balance, '20.58');
  tick();
  usage.report('b', reading('30'));
  assert.equal(latest().exhausted, undefined);
});

/** a familiar-only runtime's source that answers with `balance` and counts its reads. */
function balanceSource(at: () => number) {
  const source = {
    balance: '0.00',
    reads: 0,
    read: async (): Promise<AccountReading> => {
      source.reads++;

      return {
        limits: [],
        funding: {
          kind: 'credits',
          balance: source.balance,
          unlimited: false,
          available: true,
          observedAt: at(),
        },
        creditAccess: { state: 'available', observedAt: at() },
      };
    },
  };

  return source;
}

test('a registered source is read after a connect and on a refresh, under the attempt throttle', async () => {
  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  const source = balanceSource(Date.now);
  source.balance = '21.87';
  usage.register({ id: 'opencode', read: source.read });
  usage.connected(live('a'), '/w');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.reads, 1);

  assert.equal(
    describeReading('opencode', published.at(-1)!.opencode, Date.now()),
    'opencode 21.87 credits',
  );

  await usage.refresh('opencode', '/w');
  assert.equal(source.reads, 1);
});

test('a source runtime refused for its credits stays out at the same balance and comes back once the balance rises', async (t) => {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  const source = balanceSource(() => at);
  usage.register({ id: 'opencode', read: source.read });
  const latest = () => published.at(-1)!.opencode;
  usage.exhausted('opencode', '/w');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.reads, 1);
  assert.equal(refused(latest(), undefined, at), true);
  at += 1000;
  await usage.refresh('opencode', '/w', { force: true });
  assert.equal(refused(latest(), undefined, at), true);
  at += 1000;
  source.balance = '20.00';
  await usage.refresh('opencode', '/w', { force: true });
  assert.equal(source.reads, 3);
  assert.equal(refused(latest(), undefined, at), false);
});

test('Codex window headroom cannot clear a refusal without positive included permission', async () => {
  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  let observedAt = now;
  vi.spyOn(Date, 'now').mockImplementation(() => observedAt);

  try {
    usage.exhausted('codex', '/w');

    for (const allowed of [undefined, null, false, true]) {
      observedAt++;

      usage.report('codex', {
        limits: [window('7D', 40, { observedAt })],
        ...(allowed !== undefined && {
          ordinaryUsage: { allowed, observedAt },
        }),
      });

      const account = published.at(-1)!.codex!;
      assert.equal(Boolean(account.exhausted), allowed !== true);
      assert.equal(refused(account, undefined, observedAt), allowed !== true);
    }
  } finally {
    await usage.close({});
    vi.restoreAllMocks();
  }
});
