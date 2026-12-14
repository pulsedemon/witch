import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { NativeStop } from '../../../src/agents/shutdown.js';
import { CodexAccount } from '../../../src/agents/codex/limits.js';
import type {
  AccountReading,
  Limit,
  ModelDiscoveryOptions,
} from '../../../src/agents/types.js';
import {
  creditCapacity,
  current,
  describeExhaustion,
  describeReading,
  due,
  headroom,
  limitsFor,
  over,
  USAGE_CURRENT_MS,
  USAGE_PROBE_MS,
  usageContext,
} from '../../../src/core/runtime/usage.js';
import { live, now, readings, window } from '../../fixtures/account-usage.js';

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

test('a stale balance makes limited credits due beside current credit flags and access, and not unlimited ones or a hidden one beside no credits', () => {
  const balance = (
    observedAt: number,
    { unlimited = false, available = true } = {},
  ): AccountReading => ({
    limits: [window('7D', 40)],
    funding: { kind: 'credits', available, unlimited, observedAt: now },
    creditAccess: {
      state: available ? 'available' : 'unavailable',
      observedAt: now,
    },
    creditBalance: { amount: '5', observedAt },
  });

  const stale = now - USAGE_CURRENT_MS - 1;
  assert.equal(due(balance(stale), now), true);
  assert.equal(due(balance(now), now), false);
  assert.equal(due(balance(stale, { unlimited: true }), now), false);
  assert.equal(due(balance(stale, { available: false }), now), false);
});

test('Codex refreshes missing or stale permission alongside otherwise current account observations, and not current permission', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);

  for (const ordinaryUsage of [
    undefined,
    { allowed: false, observedAt: now - USAGE_CURRENT_MS - 1 },
    { allowed: false, observedAt: now },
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
    const due = ordinaryUsage?.observedAt !== now;

    assert.deepEqual(
      published.at(-1)?.codex?.ordinaryUsage,
      due ? permission : ordinaryUsage,
    );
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

test('a Claude probe after a clock rollback replaces the future-dated window it started from', async () => {
  const { b, usage, published } = readings('claude');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);

  try {
    usage.report('claude', {
      limits: [window('7D', 100, { observedAt: now + 60_000 })],
    });

    clock.mockReturnValue(now);
    const fresh = window('7D', 20, { observedAt: now });
    b.accountRead = async () => ({ limits: [fresh] });
    await usage.refresh('claude', '/w', { force: true });
    assert.deepEqual(published.at(-1)?.claude?.limits, [fresh]);
  } finally {
    clock.mockRestore();
  }
});

test.each(['while it ran', 'before it started'])(
  'a Claude probe after a clock rollback replaces the future-dated observations a report repaired %s',
  async (when) => {
    const { b, usage, published } = readings('claude');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    const skewed = { observedAt: now + 60_000 };
    const session = window('5H', 10, { observedAt: now });
    const later = window('5H', 12, { observedAt: now });

    try {
      // the stale session window makes the probe due while the skewed ones still look current
      usage.report('claude', {
        limits: [
          window('7D', 100, skewed),
          window('5H', 90, { observedAt: 0 }),
        ],
        modelLimits: [{ ...window('7D', 100, skewed), model: 'Fable' }],
        funding: { kind: 'unavailable', ...skewed },
        creditAccess: { state: 'unavailable', ...skewed },
      });

      if (when === 'before it started') {
        clock.mockReturnValue(now);
        usage.report('claude', { limits: [session] });
      }

      const read = Promise.withResolvers<AccountReading>();
      b.accountRead = () => read.promise;
      const probing = usage.refresh('claude', '/w', { force: true });
      clock.mockReturnValue(now);
      usage.report('claude', { limits: [later] });

      const fresh = {
        limits: [window('7D', 20, { observedAt: now }), later],
        modelLimits: [
          { ...window('7D', 20, { observedAt: now }), model: 'Fable' },
        ],
        funding: {
          kind: 'extra-usage' as const,
          enabled: true,
          used: 5,
          limit: 100,
          currency: 'USD',
          observedAt: now,
        },
        creditAccess: { state: 'available' as const, observedAt: now },
      };

      read.resolve({ ...fresh, limits: [fresh.limits[0]!] });
      await probing;

      const { limits, modelLimits, funding, creditAccess } =
        published.at(-1)!.claude!;

      assert.deepEqual({ limits, modelLimits, funding, creditAccess }, fresh);
    } finally {
      clock.mockRestore();
    }
  },
);

test.each(['while it ran', 'before it started'])(
  'an empty probe reply after a clock rollback clears a window a report repaired %s',
  async (when) => {
    const { b, usage, published } = readings();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);

    try {
      usage.report('b', {
        limits: [window('7D', 30, { observedAt: now + 60_000 })],
      });

      if (when === 'before it started') {
        clock.mockReturnValue(now);
        usage.report('b', { limits: [window('5H', 20, { observedAt: now })] });
      }

      const read = pending();
      b.accountRead = () => read.promise;
      const probing = usage.refresh('b', '/w', { force: true });
      clock.mockReturnValue(now);
      const session = window('5H', 10, { observedAt: now });
      usage.report('b', { limits: [session] });
      read.settle([]);
      await probing;
      assert.deepEqual(published.at(-1)!.b!.limits, [session]);
    } finally {
      clock.mockRestore();
    }
  },
);

test('a Claude probe replaces a model window left unchanged by two reports that repaired the clock while it ran', async () => {
  const { b, usage, published } = readings('claude');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
  const skewed = window('7D', 100, { observedAt: now + 60_000 });

  try {
    usage.report('claude', {
      limits: [skewed, window('5H', 90, { observedAt: 0 })],
      modelLimits: [
        { ...window('7D', 100, { observedAt: now }), model: 'Sonnet' },
      ],
    });

    clock.mockReturnValue(now);
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('claude', '/w', { force: true });
    usage.report('claude', { limits: [skewed] });
    clock.mockReturnValue(now - 1);

    usage.report('claude', {
      limits: [window('7D', 50, { observedAt: now - 1 })],
    });

    const fresh = [
      { ...window('7D', 20, { observedAt: now - 1 }), model: 'Sonnet' },
    ];

    read.resolve({
      limits: [window('7D', 40, { observedAt: now - 1 })],
      modelLimits: fresh,
    });

    await probing;
    assert.deepEqual(published.at(-1)?.claude?.modelLimits, fresh);
  } finally {
    clock.mockRestore();
  }
});

test('a delayed Claude probe keeps the window, extra usage and credit denial reported while it ran', async () => {
  const { b, usage, published } = readings('claude');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  const extra = (enabled: boolean, used: number, observedAt: number) => ({
    kind: 'extra-usage' as const,
    enabled,
    used,
    limit: 100,
    currency: 'USD',
    observedAt,
  });

  try {
    usage.report('claude', { limits: [window('7D', 20)] });
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('claude', '/w', { force: true });

    usage.report('claude', {
      limits: [window('7D', 100, { observedAt: now })],
      // a model window skewed into the future makes the probe's merge repair the clock
      modelLimits: [
        { ...window('7D', 10, { observedAt: now + 60_000 }), model: 'Fable' },
      ],
      funding: extra(false, 60, now - 60_000),
      creditAccess: { state: 'unavailable', observedAt: now - 60_000 },
    });

    // Claude stamps funding when it handles a reply, so the delayed one looks newer
    read.resolve({
      limits: [window('7D', 40, { observedAt: now - 2000 })],
      funding: extra(true, 50, now - 30_000),
      creditAccess: { state: 'unknown', observedAt: now - 30_000 },
    });

    await probing;
    const account = published.at(-1)?.claude;

    assert.deepEqual(
      account?.limits.map(({ percent }) => percent),
      [100],
    );

    assert.deepEqual(account?.funding, extra(false, 60, now - 60_000));
    assert.equal(account?.creditAccess?.state, 'unavailable');
  } finally {
    clock.mockRestore();
  }
});

test('a later report of balance, credit access or permission observed in the same millisecond replaces the earlier one', () => {
  const { usage, published } = readings('codex');

  const report = (balance: string, available: boolean) =>
    usage.report('codex', {
      limits: [],
      funding: {
        kind: 'credits',
        unlimited: false,
        available: true,
        observedAt: now,
      },
      creditBalance: { amount: balance, observedAt: now },
      creditAccess: {
        state: available ? 'available' : 'unavailable',
        observedAt: now,
      },
      ordinaryUsage: { allowed: available, observedAt: now },
    });

  report('10', false);
  report('15', true);
  const account = published.at(-1)?.codex;
  assert.equal(account?.creditBalance?.amount, '15');
  assert.equal(account?.creditAccess?.state, 'available');
  assert.equal(account?.ordinaryUsage?.allowed, true);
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
  const at = Date.now() - 10;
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

  assert.equal(
    usageContext(
      {
        codex: {
          limits: [
            window('7D', 49, {
              observedAt: now - 90_000,
              resetsAt: now / 1000 - 1,
            }),
          ],
        },
      },
      agents,
      now,
    ),
    'Account usage: Codex 7D 49%, not current (1 minute old). A reading older than 10 minutes or past its reset is not current.',
  );

  assert.equal(
    usageContext(
      {
        codex: {
          limits: [window('7D', 49, { observedAt: now + 3 * 60_000 })],
        },
      },
      agents,
      now,
    ),
    "Account usage: Codex 7D 49%, not current (observed after the clock's time). A reading older than 10 minutes or past its reset is not current.",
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

  const denied: AccountReading = {
    limits: [],
    ordinaryUsage: { allowed: false, observedAt: now },
  };

  assert.match(
    usageContext({ codex: denied }, agents, now) ?? '',
    /^Account usage: Codex included usage not allowed\./,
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
          { at: now - 500, limit: { model: 'Sonnet' }, balance: null },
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
    /Codex included usage allowed, account-wide refusal active; Claude, Sonnet usage refusal active, Fable usage refusal active/,
  );
});

test('stale funding admits one read beside current windows, and the attempt throttle still applies', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    const { b, usage, published } = readings();
    const windows = [window('7D', 100)];

    const funding = {
      kind: 'credits' as const,
      unlimited: false,
      available: true,
      observedAt: now - USAGE_CURRENT_MS - 1,
    };

    const before = {
      limits: windows,
      funding,
      creditBalance: { amount: '10.00', observedAt: funding.observedAt },
    };

    usage.report('b', before);
    const pending = Promise.withResolvers<AccountReading>();
    b.accountRead = () => pending.promise;
    const first = usage.refresh('b', '/w');
    const joined = usage.refresh('b', '/w');

    const updated = {
      limits: windows,
      funding: { ...funding, observedAt: now },
      creditBalance: { amount: '27.123400', observedAt: now },
    };

    pending.resolve(updated);
    await Promise.all([first, joined]);
    assert.equal(b.accountReads.length, 1);
    assert.deepEqual(published.at(-1)!.b, updated);
    usage.report('b', before);
    await usage.refresh('b', '/w');
    assert.equal(b.accountReads.length, 1);
  } finally {
    vi.restoreAllMocks();
  }
});

test('a newer window does not discard a probe credit update, but newer credits do', async () => {
  const { b, usage, published } = readings();

  const before = {
    funding: {
      kind: 'credits' as const,
      unlimited: false,
      available: true,
      observedAt: 1,
    },
    creditBalance: { amount: '10', observedAt: 1 },
  };

  usage.report('b', { limits: [window('7D', 50)], ...before });
  const pending = Promise.withResolvers<AccountReading>();
  b.accountRead = () => pending.promise;
  const probe = usage.refresh('b', '/w');
  const newerWindow = window('7D', 99);
  usage.report('b', { limits: [newerWindow] });
  const repliedAt = Date.now();

  const toppedUp = {
    funding: { ...before.funding, observedAt: repliedAt },
    creditBalance: { amount: '30', observedAt: repliedAt },
  };

  pending.resolve({ limits: [window('7D', 60)], ...toppedUp });
  await probe;
  assert.equal(published.at(-1)!.b!.limits[0], newerWindow);
  assert.equal(published.at(-1)!.b!.funding, toppedUp.funding);
  assert.equal(published.at(-1)!.b!.creditBalance, toppedUp.creditBalance);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + USAGE_CURRENT_MS + 1);

  try {
    const later = Promise.withResolvers<AccountReading>();
    b.accountRead = () => later.promise;
    const reading = usage.refresh('b', '/w');
    const observedAt = Date.now();

    const zero = {
      funding: { ...toppedUp.funding, available: false, observedAt },
      creditBalance: { amount: '0', observedAt },
    };

    usage.report('b', { limits: [newerWindow], ...zero });

    later.resolve({
      limits: [newerWindow],
      funding: { ...toppedUp.funding, observedAt },
      creditBalance: { amount: '40', observedAt },
    });

    await reading;
    assert.equal(published.at(-1)!.b!.funding, zero.funding);
    assert.equal(published.at(-1)!.b!.creditBalance, zero.creditBalance);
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
    [{ model: 'Fable' }, 'Claude is out of Fable usage'],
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
      unlimited: false,
      available: true,
      observedAt: now,
    },
    creditBalance: { amount: '50', observedAt: now },
    creditAccess: { state: 'available', observedAt: now },
  });

  usage.report('b', {
    identity: 'second',
    limits: [window('7D', 30, { observedAt: now + 1 })],
  });

  assert.equal(published.at(-1)!.b!.funding, undefined);
  assert.equal(published.at(-1)!.b!.creditBalance, undefined);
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
      available: true,
      unlimited: false,
      observedAt: Date.now(),
    };

    const creditBalance = { amount: '20', observedAt: funding.observedAt };

    usage.report('b', {
      limits: [before, changed ? newer : five],
      funding,
      creditBalance,
    });

    pending.resolve({ limits: [] });
    await reading;
    assert.deepEqual(published.at(-1)!.b!.limits, changed ? [newer] : []);
    assert.equal(published.at(-1)!.b!.funding, funding);
    assert.equal(published.at(-1)!.b!.creditBalance, creditBalance);
  }
});

test('an empty probe reply with an older clear keeps a window observed after it', async () => {
  const { b, usage, published } = readings();
  const kept = window('7D', 40);
  usage.report('b', { limits: [kept] });
  const read = Promise.withResolvers<AccountReading>();
  b.accountRead = () => read.promise;
  const probing = usage.refresh('b', '/w', { force: true });

  usage.report('b', {
    limits: [kept],
    funding: { kind: 'unavailable', observedAt: now },
  });

  read.resolve({ limits: [], limitsClearedAt: now - 2000 });
  await probing;
  assert.deepEqual(published.at(-1)!.b!.limits, [kept]);
});

test('an empty Claude probe after a clock rollback keeps its window with the future time cleared', async () => {
  const { b, usage, published } = readings('claude');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);

  try {
    const skewed = window('7D', 30, { observedAt: now + 60_000 });
    usage.report('claude', { limits: [skewed] });
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('claude', '/w', { force: true });

    usage.report('claude', {
      limits: [],
      funding: { kind: 'unavailable', observedAt: now + 60_000 },
    });

    clock.mockReturnValue(now);
    read.resolve({ limits: [] });
    await probing;

    assert.deepEqual(
      published
        .at(-1)
        ?.claude?.limits.map(({ percent, observedAt }) => [
          percent,
          observedAt,
        ]),
      [[30, 0]],
    );
  } finally {
    clock.mockRestore();
  }
});

test('a sparse Claude report echoing its model list after a clock rollback leaves a probe free to replace it', async () => {
  const { b, usage, published } = readings('claude');
  const ahead = { observedAt: now + 5000 };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(ahead.observedAt);

  try {
    usage.report('claude', {
      limits: [window('7D', 50, ahead)],
      modelLimits: [{ ...window('7D', 100, ahead), model: 'Sonnet' }],
      modelLimitsObservedAt: ahead.observedAt,
    });

    clock.mockReturnValue(now);
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('claude', '/w', { force: true });
    const { modelLimits, modelLimitsObservedAt } = published.at(-1)!.claude!;

    usage.report('claude', {
      limits: [window('5H', 10, { observedAt: now })],
      modelLimits,
      modelLimitsObservedAt,
    });

    read.resolve({
      limits: [window('7D', 20, { observedAt: now })],
      modelLimits: [
        { ...window('7D', 20, { observedAt: now }), model: 'Sonnet' },
      ],
      modelLimitsObservedAt: now,
    });

    await probing;

    assert.deepEqual(
      published.at(-1)!.claude!.modelLimits?.map(({ percent }) => percent),
      [20],
    );
  } finally {
    clock.mockRestore();
  }
});

test('an empty Codex probe reply keeps a window it left unchanged while another observation changed', async () => {
  const { b, usage, published } = readings('codex');
  const full = window('7D', 100, { observedAt: now });
  usage.report('codex', { limits: [full] });
  const read = pending();
  b.accountRead = () => read.promise;
  const probing = usage.refresh('codex', '/w', { force: true });

  usage.report('codex', {
    limits: [],
    funding: { kind: 'unavailable', observedAt: now },
  });

  read.settle([]);
  await probing;
  assert.deepEqual(published.at(-1)!.codex!.limits, [full]);
});

test('a Codex probe reply cannot replace a window it left unchanged with an older sample of it', async () => {
  const { b, usage, published } = readings('codex');

  const full = window('7D', 100, {
    requestStartedAt: now - 1000,
    observedAt: now,
  });

  usage.report('codex', { limits: [full] });
  const read = pending();
  b.accountRead = () => read.promise;
  const probing = usage.refresh('codex', '/w', { force: true });

  usage.report('codex', {
    limits: [],
    funding: { kind: 'unavailable', observedAt: now },
  });

  read.settle([
    window('7D', 40, { requestStartedAt: now - 2000, observedAt: now }),
  ]);

  await probing;
  assert.deepEqual(published.at(-1)!.codex!.limits, [full]);
});

test('a Codex probe reply echoing its snapshot from before a clock rollback keeps the window and credits reported while it ran', async () => {
  const { b, usage, published } = readings('codex');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

  try {
    const echoed = {
      limits: [window('7D', 20, { observedAt: now + 5000 })],
      funding: { kind: 'unavailable' as const, observedAt: now + 5000 },
    };

    usage.report('codex', echoed);
    clock.mockReturnValue(now);
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('codex', '/w', { force: true });

    const reported = {
      limits: [window('7D', 100, { observedAt: now })],
      funding: {
        kind: 'credits' as const,
        available: true,
        unlimited: false,
        observedAt: now,
      },
      creditBalance: { amount: '50', observedAt: now },
    };

    usage.report('codex', reported);
    read.resolve(echoed);
    await probing;
    const { limits, funding, creditBalance } = published.at(-1)!.codex!;
    assert.deepEqual({ limits, funding, creditBalance }, reported);
  } finally {
    clock.mockRestore();
  }
});

test('a Codex probe tied with the stored reading takes its reply for every field and window that did not change while it ran', async () => {
  const { b, usage, published } = readings('codex');
  const at = { requestStartedAt: now, observedAt: now };

  usage.report('codex', {
    limits: [window('7D', 20, at)],
    funding: { kind: 'credits', available: true, unlimited: false, ...at },
    creditAccess: { state: 'available', ...at },
  });

  const read = Promise.withResolvers<AccountReading>();
  b.accountRead = () => read.promise;
  const probing = usage.refresh('codex', '/w', { force: true });
  usage.report('codex', { limits: [window('5H', 30, at)] });

  const denied = {
    funding: { kind: 'unavailable' as const, ...at },
    creditAccess: { state: 'unavailable' as const, ...at },
  };

  read.resolve({
    limits: [window('7D', 100, at), window('5H', 5, at)],
    ...denied,
  });

  await probing;
  const { limits, funding, creditAccess } = published.at(-1)!.codex!;
  assert.deepEqual({ funding, creditAccess }, denied);

  assert.deepEqual(
    limits.map(({ window, percent }) => `${window} ${percent}`).sort(),
    ['5H 30', '7D 100'],
  );
});

test('a Codex probe keeps the later-requested spending and permission whether or not one was reported while it ran', async () => {
  for (const during of [false, true]) {
    const { b, usage, published } = readings('codex');
    const denied = { requestStartedAt: now - 2000, observedAt: now - 1000 };
    const earlier = { requestStartedAt: now - 3000, observedAt: now };

    const refused = {
      funding: { kind: 'unavailable' as const, ...denied },
      creditAccess: { state: 'unavailable' as const, ...denied },
      ordinaryUsage: { allowed: false, ...denied },
    };

    const older = {
      funding: {
        kind: 'credits' as const,
        available: true,
        unlimited: false,
        ...earlier,
      },
      creditBalance: { amount: '90', ...earlier },
      creditAccess: { state: 'available' as const, ...earlier },
      ordinaryUsage: { allowed: true, ...earlier },
    };

    if (!during) usage.report('codex', { limits: [], ...refused });

    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('codex', '/w', { force: true });

    usage.report('codex', {
      limits: [window('7D', 10, { observedAt: now })],
      ...(during && older),
    });

    read.resolve({ limits: [], ...(during ? refused : older) });
    await probing;
    const { funding, creditAccess, ordinaryUsage } = published.at(-1)!.codex!;
    assert.deepEqual({ funding, creditAccess, ordinaryUsage }, refused);
  }
});

test('a delayed local Codex session reply cannot undo a later probe spending or usage denial', async () => {
  const { b, usage, published } = readings('codex');
  const denied = { requestStartedAt: now - 2000, observedAt: now - 1000 };
  const earlier = { requestStartedAt: now - 3000, observedAt: now };

  b.accountRead = async () => ({
    limits: [],
    funding: { kind: 'unavailable', ...denied },
    creditAccess: { state: 'unavailable', ...denied },
    ordinaryUsage: { allowed: false, ...denied },
  });

  await usage.refresh('codex', '/w');

  usage.report('codex', {
    limits: [],
    funding: {
      kind: 'credits',
      available: true,
      unlimited: false,
      ...earlier,
    },
    creditBalance: { amount: '90', ...earlier },
    creditAccess: { state: 'available', ...earlier },
    ordinaryUsage: { allowed: true, ...earlier },
  });

  const current = published.at(-1)!.codex!;
  assert.deepEqual(current.funding, { kind: 'unavailable', ...denied });
  assert.deepEqual(current.creditAccess, { state: 'unavailable', ...denied });
  assert.deepEqual(current.ordinaryUsage, { allowed: false, ...denied });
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

test('a Codex probe keeps whichever of its sample and a window reported during it was requested later', async () => {
  const { b, usage, published } = readings('codex');
  const read = pending();
  b.accountRead = () => read.promise;
  const probing = usage.refresh('codex', '/w');

  const reported = {
    weekly: window('7D', 100, {
      requestStartedAt: now - 1000,
      observedAt: now,
    }),
    session: window('5H', 30, {
      requestStartedAt: now - 3000,
      observedAt: now,
    }),
  };

  usage.report('codex', { limits: [reported.weekly, reported.session] });

  const probed = {
    weekly: window('7D', 40, { requestStartedAt: now - 2000, observedAt: now }),
    session: window('5H', 90, {
      requestStartedAt: now - 2000,
      observedAt: now,
    }),
  };

  read.settle([probed.weekly, probed.session]);
  await probing;

  assert.deepEqual(published.at(-1)!.codex!.limits, [
    reported.weekly,
    probed.session,
  ]);
});
