import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import { defaultPolicy, route } from '../../../src/core/runtime/routing.js';
import type { Work } from '../../../src/core/runtime/routing.js';
import type { Demand } from '../../../src/core/runtime/demand.js';
import { capacity } from '../../../src/core/runtime/capacity.js';
import { routingView } from '../../../src/core/runtime/familiar-only.js';
import { USAGE_CURRENT_MS } from '../../../src/core/runtime/usage.js';

const now = 2_000_000_000_000;
const empty: Demand = { coordinators: {}, familiars: {}, unknown: [] };

const account = (percent: number, hours: number): AccountReading => ({
  limits: [
    {
      window: '7D',
      percent,
      observedAt: now,
      resetsAt: now / 1000 + hours * 3600,
    },
  ],
});

const base: Parameters<typeof route>[0] = {
  work: 'review',
  caller: 'codex',
  of: { runtime: 'codex', model: 'gpt-6-astra' },
  policy: defaultPolicy,
  installed: ['codex', 'claude'],
  catalog: {
    models: ['gpt-6.1-sol', 'gpt-6-astra'].map((id) => ({
      agent: 'codex',
      id,
      label: id,
      efforts: ['high'],
    })),
    // Claude routes here have no row, so they keep the policy effort
    latest: { claude: { opus: 'claude-opus-5-5', fable: 'claude-fable-5-1' } },
  },
  accounts: { claude: account(93, 67), codex: account(70, 141) },
  demand: { ...empty, coordinators: { codex: 4 } },
  now,
};

function ask(options: Partial<typeof base> = {}) {
  const result = route({ ...base, ...options });

  if ('refused' in result) assert.fail(result.refused);

  return result;
}

test('review retains an idle runtime above the reserve threshold and protects an active coordinator only under pressure', () => {
  const free = ask();

  assert.deepEqual(
    free.routes.map(({ runtime }) => runtime),
    ['codex', 'claude'],
  );

  assert.match(free.routes[1]!.reason, /claude: 0 active coordinators/);
  assert.match(free.routes[1]!.reason, /7D 93%, resets in 2d19h/);
  const demand = { ...empty, coordinators: { codex: 4, claude: 1 } };
  const protectedReview = ask({ demand });

  assert.deepEqual(
    protectedReview.routes.map(({ runtime }) => runtime),
    ['codex'],
  );

  assert.equal(protectedReview.folded?.[0]?.from, 'claude');

  assert.match(
    protectedReview.folded![0]!.reason,
    /claude needs a capacity reserve for its active coordinator/,
  );

  const ample = ask({
    demand,
    accounts: { ...base.accounts, claude: account(40, 67) },
  });

  assert.deepEqual(
    ample.routes.map(({ runtime }) => runtime),
    ['codex', 'claude'],
  );
});

test('single-work placement uses reset timing and running demand before the percentage threshold', () => {
  const accounts = { claude: account(80, 24), codex: account(60, 144) };
  const demand = { ...empty, coordinators: { claude: 1 } };

  for (const work of [
    'planning',
    'implementation',
    'investigation',
  ] satisfies Work[]) {
    const available = ask({ work, accounts, demand });
    assert.equal(available.routes[0]!.runtime, 'claude');
    assert.equal(available.routes[0]!.model, 'claude-opus-5-5');
    assert.equal(available.routes[0]!.from, 'codex');

    const loaded = ask({
      work,
      accounts,
      demand: { ...demand, familiars: { claude: 3 } },
    });

    assert.equal(loaded.routes[0]!.runtime, 'codex');

    assert.match(
      loaded.routes[0]!.reason,
      /codex: 0 active coordinators, 0 running familiars/,
    );
  }
});

test('coordinator protection takes priority over a larger reset-adjusted allowance', () => {
  const result = ask({
    work: 'implementation',
    caller: 'claude',
    demand: { ...empty, coordinators: { claude: 1 } },
    accounts: { claude: account(93, 1), codex: account(70, 141) },
  });

  assert.equal(result.routes[0]!.runtime, 'codex');
  assert.match(result.routes[0]!.reason, /claude needs a capacity reserve/);
});

test('automatic placement compares allowance per worker when every runtime is protected', () => {
  for (const [accounts, coordinators, runtime, from] of [
    [
      { claude: account(95, 140), codex: account(92, 24) },
      { claude: 1, codex: 1 },
      'codex',
      'claude',
    ],
    [
      { claude: account(92, 24), codex: account(95, 140) },
      { claude: 1, codex: 1 },
      'claude',
      undefined,
    ],
    [
      { claude: account(95, 24), codex: account(94, 24) },
      { claude: 1, codex: 3 },
      'claude',
      undefined,
    ],
  ] as const) {
    const result = ask({
      work: 'implementation',
      caller: 'claude',
      accounts,
      demand: { ...empty, coordinators },
    });

    assert.equal(result.routes[0]!.runtime, runtime);
    assert.equal(result.routes[0]!.from, from);
  }
});

test('included allowance outranks destination credits, which outrank protected allowance', () => {
  const codex: AccountReading = {
    ...account(100, 144),
    funding: {
      kind: 'credits',
      unlimited: false,
      available: true,
      observedAt: now,
    },
    creditBalance: { amount: '42', observedAt: now },
    creditAccess: { state: 'available', observedAt: now },
  };

  const included = ask({
    work: 'implementation',
    caller: 'claude',
    accounts: { claude: account(50, 24), codex },
    demand: empty,
  });

  assert.equal(included.routes[0]!.runtime, 'claude');
  assert.equal(included.routes[0]!.from, undefined);

  for (const implementation of ['auto', 'same']) {
    const result = ask({
      work: 'implementation',
      caller: 'claude',
      policy: { ...defaultPolicy, work: { implementation } },
      accounts: { claude: account(93, 67), codex },
      demand: { ...empty, coordinators: { claude: 1 } },
    });

    assert.equal(result.routes[0]!.runtime, 'codex');
    assert.equal(result.routes[0]!.model, 'gpt-6.1-sol');
    assert.equal(result.routes[0]!.from, 'claude');
  }
});

test('unknown coordinator activity prevents automatic placement onto apparent spare capacity', () => {
  const result = ask({
    work: 'implementation',
    caller: 'claude',
    accounts: { claude: account(50, 24), codex: account(10, 24) },
    demand: { ...empty, unknown: ['codex'] },
  });

  assert.equal(result.routes[0]!.runtime, 'claude');
  assert.equal(result.routes[0]!.from, undefined);
  assert.match(result.routes[0]!.reason, /comparative workload is unknown/);
});

test('equal budgets and demand retain the intended runtime in either installed order', () => {
  for (const installed of [
    ['claude', 'codex'],
    ['codex', 'claude'],
  ]) {
    const result = ask({
      work: 'implementation',
      caller: 'claude',
      installed,
      demand: empty,
      accounts: { claude: account(50, 24), codex: account(50, 24) },
    });

    assert.equal(result.routes[0]!.runtime, 'claude');
    assert.equal(result.routes[0]!.from, undefined);
  }
});

test('both policies describe non-review placements as familiars', () => {
  for (const work of [
    'planning',
    'implementation',
    'investigation',
  ] satisfies Work[]) {
    const result = ask({
      work,
      demand: empty,
      policy: { ...defaultPolicy, work: { [work]: 'both' } },
    });

    assert.deepEqual(
      result.routes.map(({ runtime }) => runtime),
      ['codex', 'claude'],
    );

    for (const { reason } of result.routes)
      assert.match(
        reason,
        new RegExp(`^${work} requests a familiar on each runtime;`),
      );
  }
});

test('the strictest applicable window limits automatic placement without applying another model family window', () => {
  const claude = account(20, 24);

  const scoped = {
    ...claude,
    modelLimits: [{ ...account(100, 24).limits[0]!, model: 'Fable' }],
  };

  const options = {
    work: 'implementation' as const,
    demand: empty,
    accounts: { claude: scoped, codex: account(70, 141) },
  };

  assert.equal(ask(options).routes[0]!.runtime, 'claude');

  const short = {
    window: '5H',
    percent: 89,
    observedAt: now,
    resetsAt: now / 1000 + 4 * 3600,
  };

  const constrained = ask({
    ...options,
    accounts: {
      ...options.accounts,
      claude: { ...scoped, limits: [...claude.limits, short] },
    },
  });

  assert.equal(constrained.routes[0]!.runtime, 'codex');

  const fable = ask({
    ...options,
    policy: { ...defaultPolicy, work: { implementation: 'claude:fable' } },
  });

  assert.equal(fable.routes[0]!.runtime, 'codex');
  assert.equal(fable.routes[0]!.model, 'gpt-6-astra');
});

test('unknown coordinator activity preserves reserve and missing familiar attribution prevents automatic ranking', () => {
  for (const demand of [undefined, { ...empty, unknown: ['claude'] }]) {
    const result = ask({ demand });

    assert.deepEqual(
      result.routes.map(({ runtime }) => runtime),
      ['codex'],
    );

    assert.match(result.folded![0]!.reason, /claude workload unknown/);
  }

  const result = ask({
    work: 'implementation',
    caller: 'claude',
    accounts: { claude: account(70, 140), codex: account(20, 24) },
    demand: { coordinators: { codex: 1 }, unknown: [] },
  });

  assert.equal(result.routes[0]!.runtime, 'claude');
  assert.match(result.routes[0]!.reason, /familiar load unknown/);
  assert.match(result.routes[0]!.reason, /comparative workload is unknown/);
});

test('stale and reset windows do not attract automatic placements', () => {
  for (const stale of [
    { ...account(1, 24).limits[0]!, observedAt: now - USAGE_CURRENT_MS - 1 },
    { ...account(1, 24).limits[0]!, resetsAt: now / 1000 },
  ]) {
    const result = ask({
      work: 'implementation',
      demand: empty,
      accounts: { claude: { limits: [stale] }, codex: account(70, 141) },
    });

    assert.equal(result.routes[0]!.runtime, 'codex');

    assert.match(
      result.routes[0]!.reason,
      /claude's 7D reading is not current/,
    );
  }
});

test('a stale full window moves work from an idle caller until its reset', () => {
  const full = {
    ...account(100, 140).limits[0]!,
    observedAt: now - USAGE_CURRENT_MS - 1,
  };

  for (const [resetsAt, destination] of [
    [full.resetsAt, 'codex'],
    [now / 1000, 'claude'],
  ] as const) {
    const result = ask({
      work: 'implementation',
      caller: 'claude',
      accounts: {
        claude: { limits: [{ ...full, resetsAt }] },
        codex: account(40, 140),
      },
      demand: empty,
    });

    assert.equal(result.routes[0]?.runtime, destination);
  }
});

test('automatic placement keeps the caller when native permission supplies no comparable quota', () => {
  const claude = account(50, 140);

  const codex = {
    limits: [],
    ordinaryUsage: { allowed: true, observedAt: now },
  };

  const stale = {
    ...account(1, 1).limits[0]!,
    observedAt: now - USAGE_CURRENT_MS - 1,
  };

  const reset = { ...stale, observedAt: now, resetsAt: now / 1000 };
  const current = { window: '5H', percent: 20, observedAt: now };

  for (const [limits, diagnostic] of [
    [[], /codex \(included usage allowed\)/],
    [[stale], /codex's 7D reading is not current/],
    [[reset], /codex's 7D reading is not current/],
    [
      [current, stale],
      /codex \(5H 20%, included usage allowed\); codex's 7D reading is not current/,
    ],
  ] as const) {
    const {
      routes: [selected],
    } = ask({
      work: 'investigation',
      caller: 'claude',
      accounts: { claude, codex: { ...codex, limits } },
      demand: { ...empty, coordinators: { claude: 1 } },
    });

    assert.equal(selected?.runtime, 'claude');
    assert.match(selected.reason, diagnostic);
    assert.doesNotMatch(selected.reason, /most remaining allowance/);
  }

  const {
    routes: [selected],
  } = ask({
    work: 'investigation',
    caller: 'codex',
    accounts: { claude, codex },
    demand: empty,
  });

  assert.equal(selected?.runtime, 'codex');
  assert.doesNotMatch(selected.reason, /most remaining allowance/);
});

test('native included-usage permission can take work off a protected caller without a quota score', () => {
  const result = ask({
    work: 'investigation',
    caller: 'claude',
    accounts: {
      claude: account(95, 140),
      codex: { limits: [], ordinaryUsage: { allowed: true, observedAt: now } },
    },
    demand: { ...empty, coordinators: { claude: 1 } },
  });

  const [selected] = result.routes;
  assert.equal(selected?.runtime, 'codex');
  assert.equal(selected.from, 'claude');

  assert.match(
    selected.reason,
    /claude needs a capacity reserve.*codex allows included usage/,
  );

  assert.doesNotMatch(selected.reason, /most remaining allowance/);
});

test('permission beside a full meter leaves allowance unknown at equal protection', () => {
  const {
    routes: [selected],
  } = ask({
    work: 'investigation',
    caller: 'codex',
    accounts: {
      claude: account(35, 140),
      codex: {
        ...account(100, 140),
        ordinaryUsage: { allowed: true, observedAt: now },
      },
    },
    demand: empty,
  });

  assert.equal(selected?.runtime, 'codex');
  assert.doesNotMatch(selected.reason, /most remaining allowance/);
});

test('denied included usage can shift work to unlimited credits below 100%', () => {
  const {
    routes: [selected],
  } = ask({
    work: 'implementation',
    caller: 'claude',
    accounts: {
      claude: account(100, 140),
      codex: {
        ...account(40, 140),
        ordinaryUsage: { allowed: false, observedAt: now },
        funding: {
          kind: 'credits',
          available: true,
          unlimited: true,
          observedAt: now,
        },
        creditAccess: { state: 'available', observedAt: now },
      },
    },
    demand: empty,
  });

  assert.equal(selected?.runtime, 'codex');
  assert.equal(selected.from, 'claude');

  assert.match(
    selected.reason,
    /7D 40%.*included usage not allowed, unlimited credits/,
  );

  assert.match(selected.reason, /codex has usable credits for the work$/);
});

test('explicit included and credit denial refuses a share when no destination qualifies', () => {
  const codex: AccountReading = {
    ...account(40, 140),
    ordinaryUsage: { allowed: false, observedAt: now },
    creditAccess: { state: 'unavailable', observedAt: now },
  };

  const accounts = { codex };

  for (const shiftAt of [defaultPolicy.shiftAt, null]) {
    const options = {
      accounts,
      demand: empty,
      policy: { ...defaultPolicy, shiftAt },
    };

    const single = route({ ...base, ...options, work: 'implementation' });
    assert.ok('refused' in single);

    assert.match(
      single.refused,
      /codex allows no included usage; codex has no usable credits/,
    );

    const review = ask(options);

    assert.deepEqual(
      review.routes.map(({ runtime }) => runtime),
      ['claude'],
    );

    assert.equal(review.dropped?.[0]?.runtime, 'codex');
    assert.match(review.dropped[0].reason, /codex has no usable credits/);
  }
});

test('a review on both runtimes keeps the other share when an exhausted runtime has no catalog', () => {
  const result = ask({
    catalog: { ...base.catalog, models: [] },
    accounts: {
      claude: account(40, 140),
      codex: {
        ...account(40, 140),
        exhausted: [{ at: now - 1000, windowRecovery: false, balance: null }],
      },
    },
  });

  assert.deepEqual(
    result.routes.map(({ runtime }) => runtime),
    ['claude'],
  );

  assert.equal(result.dropped?.[0]?.runtime, 'codex');
  assert.match(result.dropped[0].reason, /codex ran out of usage/);
});

test('the paid review fallback excludes the producer from available capacity', () => {
  const { catalog, installed } = routingView(
    {
      agents: base.installed.map((id) => ({ id, label: id, installed: true })),
      models: base.catalog.models,
      latest: base.catalog.latest,
    },
    { opencode: true },
    () => true,
  );

  const {
    routes: [selected],
  } = ask({
    caller: 'claude',
    of: { runtime: 'claude', model: 'claude-opus-5-5' },
    policy: { ...defaultPolicy, work: { review: 'other' } },
    accounts: { claude: account(40, 140), codex: account(100, 140) },
    demand: empty,
    catalog,
    installed,
  });

  assert.equal(selected?.runtime, 'opencode');
  assert.equal(selected.from, 'codex');

  assert.match(
    selected.reason,
    /claude produced the work; no eligible runtime has verified unreserved included usage/,
  );
});

test('explicit rules retain placement until protection is needed and shift off and named models bypass balancing', () => {
  const options = {
    work: 'implementation' as const,
    caller: 'claude',
    demand: { ...empty, coordinators: { claude: 1 } },
  };

  const idle = ask({
    ...options,
    demand: empty,
    policy: { ...defaultPolicy, work: { implementation: 'same' } },
  });

  assert.equal(idle.routes[0]!.runtime, 'claude');

  const protectedRoute = ask({
    ...options,
    policy: { ...defaultPolicy, work: { implementation: 'same' } },
  });

  assert.equal(protectedRoute.routes[0]!.runtime, 'codex');

  assert.equal(
    ask({ ...options, policy: { ...defaultPolicy, shiftAt: null } }).routes[0]!
      .runtime,
    'claude',
  );

  assert.equal(
    ask({ ...options, named: { runtime: 'claude', model: 'claude-opus-5' } })
      .routes[0]!.model,
    'claude-opus-5',
  );

  for (const review of ['auto', 'auto:sol'])
    assert.deepEqual(
      route({ ...base, policy: { ...defaultPolicy, work: { review } } }),
      {
        refused:
          'auto is for planning, implementation and investigation; use /delegation review clear for default review coverage, or both to skip its seat handover',
      },
    );
});

test("Codex's own included-usage permission decides its room over its window, and a null or stale one leaves the window to decide", () => {
  const review = (
    percent: number,
    ordinaryUsage: AccountReading['ordinaryUsage'],
    claudePercent = 40,
  ) =>
    ask({
      caller: 'claude',
      of: { runtime: 'claude', model: 'claude-opus-5-5' },
      accounts: {
        claude: account(claudePercent, 67),
        codex: { ...account(percent, 141), ordinaryUsage },
      },
      demand: { ...empty, coordinators: { claude: 1 } },
    });

  const allowed = review(100, { allowed: true, observedAt: now });

  assert.deepEqual(
    allowed.routes.map(({ runtime }) => runtime),
    ['codex', 'claude'],
  );

  assert.match(allowed.routes[0]!.reason, /7D 100%, .*included usage allowed/);
  const shifted = review(100, { allowed: true, observedAt: now }, 95);

  assert.deepEqual(
    shifted.routes.map(({ runtime }) => runtime),
    ['codex'],
  );

  assert.equal(shifted.folded?.[0]?.from, 'claude');
  assert.equal(shifted.folded?.[0]?.runtime, 'codex');

  for (const ordinaryUsage of [
    { allowed: null, observedAt: now },
    { allowed: true, observedAt: now - USAGE_CURRENT_MS - 1 },
  ]) {
    const spent = review(100, ordinaryUsage);

    assert.deepEqual(
      spent.routes.map(({ runtime }) => runtime),
      ['claude'],
    );

    assert.match(
      spent.folded![0]!.reason,
      /codex has a full applicable usage window/,
    );
  }

  const refused = review(40, { allowed: false, observedAt: now });

  assert.deepEqual(
    refused.routes.map(({ runtime }) => runtime),
    ['claude'],
  );

  assert.match(refused.folded![0]!.reason, /codex allows no included usage/);
});

test('a half-used thirty-minute window with fifteen minutes remaining scores one', () => {
  const reading = {
    limits: [
      {
        window: '30M',
        percent: 50,
        observedAt: now,
        resetsAt: now / 1000 + 900,
      },
    ],
  };

  assert.equal(capacity('codex', 'model', reading, empty, 80, now).score, 1);
});

test('included permission admits Codex with missing or expired windows without ranking it ahead of the caller', () => {
  for (const limits of [
    [],
    [{ window: '7D', percent: 50, resetsAt: now / 1000 - 1, observedAt: now }],
  ]) {
    const codex = { ordinaryUsage: { allowed: true, observedAt: now }, limits };
    const state = capacity('codex', 'model', codex, empty, 80, now);
    assert.equal(state.included, true);
    assert.equal(state.score, undefined);

    const result = route({
      ...base,
      work: 'investigation',
      caller: 'claude',
      accounts: { claude: account(50, 120), codex },
      demand: empty,
    });

    assert.ok('routes' in result);
    assert.equal(result.routes[0]?.runtime, 'claude');
  }
});
