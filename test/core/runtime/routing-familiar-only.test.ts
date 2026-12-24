import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import type { Demand } from '../../../src/core/runtime/demand.js';
import { routingView } from '../../../src/core/runtime/familiar-only.js';
import type { Route, Tier, Work } from '../../../src/core/runtime/routing.js';
import { defaultPolicy, route } from '../../../src/core/runtime/routing.js';
import type { Policy } from '../../../src/core/runtime/routing.js';
import { USAGE_CURRENT_MS } from '../../../src/core/runtime/usage.js';

const now = 2_000_000_000_000;

const localChecking =
  'the LM Studio check has not finished; route again shortly';

/** opencode pinned beside both conversational runtimes, none with a usage reading. */
const { catalog, installed } = routingView(
  {
    agents: ['claude', 'codex'].map((id) => ({
      id,
      label: id,
      installed: true,
    })),
    models: [
      { agent: 'claude', id: 'opus', label: 'opus', efforts: [] },
      { agent: 'codex', id: 'gpt-6.1-sol', label: 'gpt-6.1-sol', efforts: [] },
      {
        agent: 'codex',
        id: 'gpt-6.1-astra',
        label: 'gpt-6.1-astra',
        efforts: [],
      },
    ],
    latest: {
      claude: {
        opus: 'claude-opus-5-5',
        sonnet: 'claude-sonnet-5-5',
        haiku: 'claude-haiku-5-5',
      },
    },
  },
  { opencode: true },
  () => true,
);

/** a single route as itself; placement tests leave review effort out. */
function ask(fields: {
  work?: Work;
  caller?: string;
  of?: { runtime: string; model: string };
  named?: { runtime: string; model: string };
  tier?: Tier;
  policy?: Partial<Policy>;
  accounts?: Record<string, AccountReading>;
  demand?: Demand;
}) {
  const result: Route = route({
    work: fields.work ?? 'implementation',
    caller: fields.caller ?? 'claude',
    of: fields.of,
    named: fields.named,
    tier: fields.tier,
    policy: { ...defaultPolicy, efforts: {}, ...fields.policy },
    installed,
    catalog,
    accounts: fields.accounts ?? {},
    demand: fields.demand,
    now,
  });

  if ('refused' in result) return result;

  return result.routes.length === 1 ? result.routes[0]! : result.routes;
}

test('a familiar-only runtime is installed only when its pinned binary resolves', () => {
  const view = routingView(
    { agents: [], models: [], latest: {} },
    { opencode: true, local: ['qwen/qwen4-35b-a3b'] },
    () => false,
  );

  assert.deepEqual(view.installed, []);
  assert.deepEqual(view.catalog.familiarOnly, []);
  assert.deepEqual(view.catalog.unavailable, {});
  assert.deepEqual(installed, ['claude', 'codex', 'opencode']);
});

test('same-runtime review requires a conversational producer', () => {
  for (const connected of [true, false, undefined]) {
    const view = routingView(
      {
        agents: [{ id: 'claude', label: 'Claude', installed: true }],
        models: [],
        latest: { claude: { opus: 'claude-opus-5-5' } },
      },
      { opencode: connected },
      () => true,
    );

    const result = route({
      work: 'review',
      caller: 'claude',
      of: { runtime: 'opencode', model: 'z-ai/glm-5.3-flash' },
      policy: { ...defaultPolicy, work: { review: 'same' } },
      installed: view.installed,
      catalog: view.catalog,
      accounts: {},
      now,
    });

    assert.deepEqual(result, {
      refused:
        'same requires a conversational runtime. Choose other, both, or an explicit runtime.',
    });
  }
});

test('opencode is left out until OpenRouter is connected, and a route to it says how to connect', () => {
  const view = routingView(
    { agents: [], models: [], latest: {} },
    { opencode: false },
    () => true,
  );

  const connect =
    'OpenRouter is not connected. See Install in the Witch README to sign in.';

  assert.deepEqual(view.installed, []);
  assert.deepEqual(view.catalog.familiarOnly, []);

  assert.deepEqual(view.catalog.unavailable, {
    opencode: connect,
    local: localChecking,
  });

  assert.deepEqual(
    route({
      work: 'review',
      caller: 'claude',
      named: { runtime: 'opencode', model: 'glm' },
      policy: defaultPolicy,
      installed: view.installed,
      catalog: view.catalog,
      accounts: {},
      now,
    }),
    { refused: connect },
  );
});

const checking =
  'the OpenRouter connection check has not finished; route again shortly';

test('opencode left out while the connection check is unfinished says so, apart from not being connected', () => {
  const view = routingView(
    { agents: [], models: [], latest: {} },
    {},
    () => true,
  );

  assert.deepEqual(view.installed, []);
  assert.deepEqual(view.catalog.familiarOnly, []);

  assert.deepEqual(view.catalog.unavailable, {
    opencode: checking,
    local: localChecking,
  });
});

/** the same runtimes and demand as the opencode tests, with opencode left out while its connection is still being checked. */
const unfinished = routingView(
  {
    agents: ['claude', 'codex'].map((id) => ({
      id,
      label: id,
      installed: true,
    })),
    models: [
      { agent: 'claude', id: 'opus', label: 'opus', efforts: [] },
      { agent: 'codex', id: 'gpt-6.1-sol', label: 'gpt-6.1-sol', efforts: [] },
    ],
    latest: { claude: { opus: 'claude-opus-5-5', haiku: 'claude-haiku-5-5' } },
  },
  {},
  () => true,
);

function askUnfinished(
  fields: { work: Work; tier?: Tier } & Partial<Parameters<typeof route>[0]>,
) {
  return route({
    caller: 'claude',
    policy: { ...defaultPolicy, efforts: {} },
    installed: unfinished.installed,
    catalog: unfinished.catalog,
    accounts: {},
    now,
    ...fields,
  });
}

test('a capacity shift that would have reached opencode says it was left out, and so does the cheap tier under auto', () => {
  const shift = askUnfinished({
    work: 'investigation',
    accounts: { claude: weekly(93), codex: weekly(100) },
    demand: { coordinators: { claude: 1 }, familiars: {}, unknown: [] },
  });

  assert.ok('routes' in shift, JSON.stringify(shift));

  assert.ok(
    shift.routes[0]!.reason.includes(checking),
    shift.routes[0]!.reason,
  );

  const cheap = askUnfinished({ work: 'investigation', tier: 'cheap' });
  assert.ok('routes' in cheap, JSON.stringify(cheap));
  assert.equal(cheap.routes[0]!.runtime, 'claude');

  assert.ok(
    cheap.routes[0]!.reason.includes(checking),
    cheap.routes[0]!.reason,
  );

  const unaffected = askUnfinished({ work: 'investigation' });
  assert.ok('routes' in unaffected, JSON.stringify(unaffected));
  assert.ok(!unaffected.routes[0]!.reason.includes(checking));
});

test("opencode is left out for a launch directory its familiar can't start in, whatever OpenRouter's state, on every path that would have reached it", () => {
  const refusal = "opencode can't start in this directory";

  for (const connected of [true, false, undefined]) {
    const view = routingView(
      { agents: [], models: [], latest: {} },
      { opencode: connected },
      () => true,
      refusal,
    );

    assert.deepEqual(view.installed, []);
    assert.deepEqual(view.catalog.familiarOnly, []);

    assert.deepEqual(view.catalog.unavailable, {
      opencode: refusal,
      local: refusal,
    });
  }

  const refused = routingView(
    {
      agents: ['claude', 'codex'].map((id) => ({
        id,
        label: id,
        installed: true,
      })),
      models: catalog.models.filter(({ agent }) => agent !== 'opencode'),
      latest: { claude: catalog.latest.claude! },
    },
    { opencode: true },
    () => true,
    refusal,
  );

  const asked = (
    fields: { work: Work } & Partial<Parameters<typeof route>[0]>,
  ) =>
    route({
      caller: 'claude',
      policy: { ...defaultPolicy, efforts: {} },
      installed: refused.installed,
      catalog: refused.catalog,
      accounts: {},
      now,
      ...fields,
    });

  const reasons = (result: Route) => {
    assert.ok('routes' in result, JSON.stringify(result));

    for (const { runtime } of result.routes)
      assert.notEqual(runtime, 'opencode');

    return result.routes.map(({ reason }) => reason).join('\n');
  };

  assert.deepEqual(
    asked({ work: 'review', named: { runtime: 'opencode', model: 'glm' } }),
    { refused: refusal },
  );

  assert.deepEqual(
    asked({
      work: 'investigation',
      policy: {
        ...defaultPolicy,
        efforts: {},
        work: { investigation: 'opencode' },
      },
    }),
    { refused: refusal },
  );

  assert.ok(
    reasons(asked({ work: 'investigation', tier: 'cheap' })).includes(refusal),
  );

  assert.ok(
    reasons(
      asked({
        work: 'investigation',
        accounts: { claude: weekly(93), codex: weekly(100) },
        demand: { coordinators: { claude: 1 }, familiars: {}, unknown: [] },
      }),
    ).includes(refusal),
  );

  const review = asked({
    work: 'review',
    of: { runtime: 'claude', model: 'opus' },
    accounts: { claude: weekly(34), codex: weekly(60) },
  });

  reasons(review);

  assert.deepEqual('dropped' in review && review.dropped, [
    { runtime: 'opencode', reason: refusal },
  ]);
});

test('opencode runs a named allowlisted model or family and refuses every other model', () => {
  for (const [model, expected] of [
    ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash'],
    ['glm', 'z-ai/glm-5.3-flash'],
    ['glmfull', 'z-ai/glm-5.3'],
    ['kimi', 'moonshotai/kimi-k3.1-pro'],
  ] as const) {
    assert.deepEqual(
      ask({
        work: 'investigation',
        named: { runtime: 'opencode', model },
      }),
      { runtime: 'opencode', model: expected, reason: 'named explicitly' },
    );
  }

  assert.deepEqual(
    ask({
      work: 'investigation',
      named: { runtime: 'opencode', model: 'qwen/qwen3.8-flash' },
    }),
    {
      refused:
        'opencode runs only z-ai/glm-5.3-flash, deepseek/deepseek-v4.1-flash, z-ai/glm-5.3 and moonshotai/kimi-k3.1-pro, the models it can run with zero retention',
    },
  );
});

test('opencode never takes implementation, named or by rule', () => {
  const refused = {
    refused:
      "opencode runs only read-only familiars, so it can't take implementation",
  };

  assert.deepEqual(
    ask({ named: { runtime: 'opencode', model: 'deepseek' } }),
    refused,
  );

  assert.deepEqual(
    ask({ policy: { work: { implementation: 'opencode' } } }),
    refused,
  );
});

test('the cheap tier sends read-only automatic work to opencode and keeps implementation on a conversational runtime', () => {
  assert.deepEqual(ask({ work: 'investigation', tier: 'cheap' }), {
    runtime: 'opencode',
    model: 'z-ai/glm-5.3-flash',
    effort: 'low',
    reason:
      'investigation at the cheap tier goes to opencode; opencode bills OpenRouter credits',
  });

  const implementation = ask({ tier: 'cheap' });
  assert.ok('runtime' in implementation);
  assert.equal(implementation.runtime, 'claude');
});

test("the standard tier starts automatic work on its caller while nothing needs to shift, and picks opencode's standard family once a rule sends work there", () => {
  const automatic = ask({ work: 'investigation', tier: 'standard' });
  assert.ok('runtime' in automatic);
  assert.equal(automatic.runtime, 'claude');

  for (const [family, model] of [
    ['glm', 'z-ai/glm-5.3'],
    ['kimi', 'moonshotai/kimi-k3.1-pro'],
  ] as const)
    assert.deepEqual(
      ask({
        work: 'investigation',
        tier: 'standard',
        policy: {
          work: { investigation: 'opencode' },
          families: { ...defaultPolicy.families, opencode: family },
        },
      }),
      {
        runtime: 'opencode',
        model,
        effort: 'low',
        reason:
          'the policy sends investigation to opencode; opencode bills OpenRouter credits',
      },
      family,
    );
});

test('review on both or the other runtime leaves opencode out while no runtime needs to shift', () => {
  const of = { runtime: 'claude', model: 'opus' };

  const both = ask({
    work: 'review',
    of,
    policy: { work: { review: 'both' } },
  });

  assert.ok(Array.isArray(both));

  assert.deepEqual(
    both.map(({ runtime }) => runtime),
    ['claude', 'codex'],
  );

  const other = ask({
    work: 'review',
    caller: 'codex',
    of: { runtime: 'codex', model: 'gpt-6.1-sol' },
    policy: { work: { review: 'other' } },
  });

  assert.ok('runtime' in other);
  assert.equal(other.runtime, 'claude');
});

test("a review on opencode takes its default effort and refuses one the routed model can't lower to", () => {
  const of = { runtime: 'claude', model: 'opus' };

  assert.deepEqual(
    route({
      work: 'review',
      caller: 'claude',
      of,
      policy: { ...defaultPolicy, work: { review: 'opencode' } },
      installed,
      catalog,
      accounts: {},
      now,
    }),
    {
      routes: [
        {
          runtime: 'opencode',
          model: 'z-ai/glm-5.3-flash',
          effort: 'high',
          reason:
            'the policy sends review of claude work to opencode; opencode bills OpenRouter credits',
        },
      ],
    },
  );

  assert.deepEqual(
    route({
      work: 'review',
      caller: 'claude',
      of,
      policy: {
        ...defaultPolicy,
        work: { review: 'opencode' },
        efforts: { ...defaultPolicy.efforts, opencode: 'none' },
      },
      installed,
      catalog,
      accounts: {},
      now,
    }),
    {
      refused:
        'GLM 5.3 Flash lists no none effort or a lower one; change it with /delegation effort opencode <effort>',
    },
  );
});

const weekly = (percent: number): AccountReading => ({
  limits: [
    {
      window: '7D',
      percent,
      observedAt: now,
      resetsAt: now / 1000 + 72 * 3600,
    },
  ],
});

/** Claude near its weekly limit with this session's coordinator on it, and Codex at a full window. */
const pressure = {
  caller: 'claude',
  accounts: { claude: weekly(93), codex: weekly(100) },
  demand: { coordinators: { claude: 1 }, familiars: {}, unknown: [] },
};

function placed(result: ReturnType<typeof ask>) {
  assert.ok('runtime' in result, JSON.stringify(result));

  return { runtime: result.runtime, model: result.model, from: result.from };
}

const shifted = {
  runtime: 'opencode',
  model: 'z-ai/glm-5.3-flash',
  from: 'claude',
};

/** the same shift at the standard tier, or from a tier that falls back to it. */
const standard = { ...shifted, model: 'z-ai/glm-5.3' };

test('read-only work moves onto opencode when its runtime needs to shift and no runtime has unreserved room, and implementation never does', () => {
  for (const work of ['planning', 'investigation'] as const) {
    const result = ask({ ...pressure, work });
    assert.deepEqual(placed(result), shifted, work);
    assert.ok('reason' in result);

    assert.match(
      result.reason,
      /claude needs a capacity reserve for its active coordinator; .*no eligible runtime has verified unreserved included usage, and opencode bills OpenRouter credits$/,
    );
  }

  assert.equal(placed(ask(pressure)).runtime, 'claude');
});

test('the paid fallback excludes a runtime with headroom and no comparable model', () => {
  const result = ask({
    ...pressure,
    work: 'planning',
    policy: { work: { planning: 'claude:haiku' } },
    accounts: { claude: weekly(93), codex: weekly(40) },
  });

  assert.equal(placed(result).runtime, 'opencode');
  assert.ok('reason' in result);

  assert.match(
    result.reason,
    /codex lists no luna model to run; no eligible runtime has verified unreserved included usage/,
  );
});

test('a review on both runs one opencode familiar for the shares that shift there', () => {
  const result = route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'claude-opus-5-5' },
    policy: { ...defaultPolicy, efforts: {} },
    installed,
    catalog,
    accounts: pressure.accounts,
    demand: pressure.demand,
    now,
  });

  assert.ok('routes' in result);

  assert.deepEqual(
    [...result.routes, ...(result.folded ?? [])].map(
      ({ runtime, model, from }) => ({ runtime, model, from }),
    ),
    [shifted, { ...shifted, from: 'codex' }],
  );

  assert.equal(result.routes.length, 1);
});

/** a review of Claude work on both runtimes, as `--route review --of claude:<model>` asks. */
const review = (tier: Tier, accounts: Record<string, AccountReading>) =>
  route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'claude-opus-5-5' },
    tier,
    policy: { ...defaultPolicy, efforts: {} },
    installed,
    catalog,
    accounts,
    demand: pressure.demand,
    now,
  });

test("a review on both at a tier opencode lacks runs one opencode familiar instead of spending Claude's reserve", () => {
  const result = review('strong', pressure.accounts);
  assert.ok('routes' in result);

  assert.deepEqual(
    [...result.routes, ...(result.folded ?? [])].map(
      ({ runtime, model, from }) => ({ runtime, model, from }),
    ),
    [standard, { ...standard, from: 'codex' }],
  );

  assert.match(
    result.routes[0]!.reason,
    /; opencode has no strong family; using its standard family$/,
  );

  assert.equal(result.routes.length, 1);

  // Codex's share names the reserved Claude allowance it passed over
  assert.match(
    result.folded![0]!.reason,
    /claude \(7D 93%, resets in 3d0h\); claude: 1 active coordinator/,
  );
});

test("a stale Claude reading over the level keeps its coordinator's reserve until the window resets", () => {
  const stale = (resetsAt: number): AccountReading => ({
    limits: [
      {
        window: '7D',
        percent: 95,
        observedAt: now - USAGE_CURRENT_MS - 1,
        resetsAt,
      },
    ],
  });

  const held = review('cheap', {
    ...pressure.accounts,
    claude: stale(now / 1000 + 3600),
  });

  assert.ok('routes' in held);

  assert.deepEqual(
    held.routes.map(({ runtime }) => runtime),
    ['opencode'],
  );

  assert.match(
    held.routes[0]!.reason,
    /claude needs a capacity reserve for its active coordinator per its last 7D reading of 95%/,
  );

  // past its reset the last reading says nothing about the new window
  const reset = review('cheap', {
    ...pressure.accounts,
    claude: stale(now / 1000),
  });

  assert.ok('routes' in reset);
  assert.ok(reset.routes.some(({ runtime }) => runtime === 'claude'));
});

test('unreserved room on a conversational runtime outranks opencode, and opencode outranks destination credits unless the tier has no family there', () => {
  assert.deepEqual(
    placed(
      ask({
        ...pressure,
        work: 'planning',
        accounts: { ...pressure.accounts, codex: weekly(40) },
      }),
    ),
    { runtime: 'codex', model: 'gpt-6.1-sol', from: 'claude' },
  );

  const credits: AccountReading = {
    ...weekly(100),
    funding: {
      kind: 'credits',
      unlimited: false,
      available: true,
      observedAt: now,
    },
    creditBalance: { amount: '42', observedAt: now },
    creditAccess: { state: 'available', observedAt: now },
  };

  assert.deepEqual(
    placed(
      ask({
        ...pressure,
        work: 'planning',
        accounts: { ...pressure.accounts, codex: credits },
      }),
    ),
    shifted,
  );

  assert.deepEqual(
    placed(
      ask({
        ...pressure,
        work: 'planning',
        tier: 'standard',
        accounts: { ...pressure.accounts, codex: credits },
      }),
    ),
    standard,
  );

  // a current reading that the OpenRouter key can't spend, or that its balance is gone, keeps the work on credits that can
  for (const [state, opencode] of [
    ['key denied', { creditAccess: { state: 'unavailable', observedAt: now } }],
    [
      'balance gone',
      {
        funding: {
          kind: 'credits',
          unlimited: false,
          available: false,
          observedAt: now,
        },
        creditAccess: { state: 'available', observedAt: now },
      },
    ],
  ] as const)
    assert.deepEqual(
      placed(
        ask({
          ...pressure,
          work: 'planning',
          tier: 'standard',
          accounts: {
            ...pressure.accounts,
            codex: credits,
            opencode: { limits: [], ...opencode },
          },
        }),
      ),
      { runtime: 'codex', model: 'gpt-6.1-sol', from: 'claude' },
      state,
    );

  // a tier opencode has no family for would run a weaker model, so credits that run the tier keep it
  assert.deepEqual(
    placed(
      ask({
        ...pressure,
        work: 'planning',
        tier: 'strong',
        accounts: { ...pressure.accounts, codex: credits },
      }),
    ),
    { runtime: 'codex', model: 'gpt-6.1-astra', from: 'claude' },
  );
});

test("a shift reaches opencode at any unpinned tier, falling back from strong to its standard family, a pinned rule's only for a comparable model, and only while movement is on", () => {
  for (const work of ['planning', 'investigation'] as const) {
    const same = ask({ ...pressure, work, tier: 'standard' });
    assert.deepEqual(placed(same), standard, work);
    assert.ok('reason' in same);
    assert.ok(!same.reason.includes('family'), same.reason);
    const weaker = ask({ ...pressure, work, tier: 'strong' });
    assert.deepEqual(placed(weaker), standard, work);
    assert.ok('reason' in weaker);

    assert.match(
      weaker.reason,
      /; opencode has no strong family; using its standard family$/,
    );
  }

  // the policy family leads its row, on the tier's own row and on the one a stronger tier falls back to
  for (const tier of ['standard', 'strong'] as const)
    assert.deepEqual(
      placed(
        ask({
          ...pressure,
          work: 'planning',
          tier,
          policy: {
            families: { ...defaultPolicy.families, opencode: 'kimi' },
          },
        }),
      ),
      { ...shifted, model: 'moonshotai/kimi-k3.1-pro' },
      tier,
    );

  // a rule pinned to a standard family takes the row's first family, whatever the policy family is
  assert.deepEqual(
    placed(
      ask({
        ...pressure,
        work: 'planning',
        policy: {
          work: { planning: 'claude:sonnet' },
          families: { ...defaultPolicy.families, opencode: 'kimi' },
        },
      }),
    ),
    standard,
  );

  // a pinned rule keeps its model's capability whatever tier the request names
  for (const tier of [undefined, 'strong'] as const)
    assert.deepEqual(
      placed(
        ask({
          ...pressure,
          work: 'planning',
          tier,
          policy: { work: { planning: 'claude:haiku' } },
        }),
      ),
      shifted,
      tier,
    );

  assert.equal(
    placed(
      ask({
        ...pressure,
        work: 'planning',
        policy: { work: { planning: 'claude:opus' } },
      }),
    ).runtime,
    'claude',
  );

  assert.equal(
    placed(ask({ ...pressure, work: 'planning', policy: { shiftAt: null } }))
      .runtime,
    'claude',
  );
});

/** opencode after OpenRouter refused a run for credits, which its wrapper marks with no reset. */
const outOfCredits = (): AccountReading => ({
  limits: [],
  exhausted: [{ at: now - 60_000, balance: null }],
});

const ranOut = 'opencode ran out of usage';
const occurrences = (text: string) => text.split(ranOut).length - 1;

test('a runtime held by several refusals names the latest reset only when every one resets', () => {
  for (const [resetsAt, expected] of [
    [now / 1000 + 7200, /codex ran out of usage, resets in 2h0m/],
    [undefined, /codex ran out of usage(?!, resets)/],
  ] as const) {
    const result = ask({
      ...pressure,
      work: 'planning',
      accounts: {
        ...pressure.accounts,
        codex: {
          ...pressure.accounts.codex,
          exhausted: [
            {
              at: now - 60_000,
              limit: { window: '5H', resetsAt: now / 1000 + 3600 },
              balance: null,
            },
            {
              at: now - 60_000,
              limit: { window: '7D', ...(resetsAt && { resetsAt }) },
              balance: null,
            },
          ],
        },
      },
    });

    assert.ok('reason' in result);
    assert.match(result.reason, expected);
  }
});

test('a shift skips opencode while it is out of credits and keeps the work on its runtime', () => {
  const result = ask({
    ...pressure,
    work: 'planning',
    accounts: { ...pressure.accounts, opencode: outOfCredits() },
  });

  assert.equal(placed(result).runtime, 'claude');
  assert.ok('reason' in result);
  assert.equal(occurrences(result.reason), 1, result.reason);
});

test("a pinned rule's shift skips a refused opencode", () => {
  const result = ask({
    ...pressure,
    work: 'planning',
    policy: { work: { planning: 'claude:haiku' } },
    accounts: { ...pressure.accounts, opencode: outOfCredits() },
  });

  assert.deepEqual(placed(result), {
    runtime: 'claude',
    model: 'claude-haiku-5-5',
    from: undefined,
  });

  assert.ok('reason' in result);
  assert.equal(occurrences(result.reason), 1, result.reason);
});

test('a shift reaches opencode again once its balance rises above the lowest read since the refusal', () => {
  const refilled = (amount: string): AccountReading => ({
    limits: [],
    exhausted: [{ at: now - 60_000, balance: '0.17', balanceAt: now - 30_000 }],
    funding: {
      kind: 'credits',
      unlimited: false,
      available: true,
      observedAt: now,
    },
    creditBalance: { amount, observedAt: now },
    creditAccess: { state: 'available', observedAt: now },
  });

  const shift = (amount: string) =>
    placed(
      ask({
        ...pressure,
        work: 'planning',
        accounts: { ...pressure.accounts, opencode: refilled(amount) },
      }),
    );

  assert.equal(shift('0.17').runtime, 'claude');
  assert.deepEqual(shift('5'), shifted);
});

test('the cheap tier keeps automatic work on its runtime while opencode is refused, and says why', () => {
  const quiet = ask({
    work: 'investigation',
    tier: 'cheap',
    accounts: { opencode: outOfCredits() },
  });

  assert.deepEqual(placed(quiet), {
    runtime: 'claude',
    model: 'claude-haiku-5-5',
    from: undefined,
  });

  assert.ok('reason' in quiet);
  assert.ok(quiet.reason.endsWith(`; ${ranOut}`), quiet.reason);

  const pressed = ask({
    ...pressure,
    work: 'investigation',
    tier: 'cheap',
    accounts: { ...pressure.accounts, opencode: outOfCredits() },
  });

  assert.equal(placed(pressed).runtime, 'claude');
  assert.ok('reason' in pressed);
  assert.equal(occurrences(pressed.reason), 1, pressed.reason);

  const refusal = ask({
    work: 'investigation',
    tier: 'cheap',
    policy: { shiftAt: null },
    accounts: {
      claude: {
        ...weekly(100),
        exhausted: [{ at: now - 60_000, balance: null }],
      },
      opencode: outOfCredits(),
    },
  });

  assert.ok('refused' in refusal, JSON.stringify(refusal));
  assert.ok(refusal.refused.endsWith(`; ${ranOut}`), refusal.refused);
});

test('a review on both whose opencode destination is refused keeps each share routable', () => {
  const result = route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'claude-opus-5-5' },
    policy: { ...defaultPolicy, efforts: {} },
    installed,
    catalog,
    accounts: { ...pressure.accounts, opencode: outOfCredits() },
    demand: pressure.demand,
    now,
  });

  assert.ok('routes' in result, JSON.stringify(result));
  assert.equal(result.dropped, undefined);
  const placements = [...result.routes, ...(result.folded ?? [])];

  assert.deepEqual(
    placements.map(({ runtime, from }) => ({ runtime, from })),
    [
      { runtime: 'claude', from: undefined },
      { runtime: 'claude', from: 'codex' },
    ],
  );

  assert.equal(occurrences(placements[0]!.reason), 1, placements[0]!.reason);
});

test('a policy rule that sends review to a refused opencode refuses, saying it ran out', () => {
  assert.deepEqual(
    ask({
      work: 'review',
      of: { runtime: 'claude', model: 'opus' },
      policy: { work: { review: 'opencode' } },
      accounts: { opencode: outOfCredits() },
    }),
    { refused: ranOut },
  );
});

test('a named opencode model runs as named and its reason says it ran out', () => {
  assert.deepEqual(
    ask({
      work: 'investigation',
      named: { runtime: 'opencode', model: 'glm' },
      accounts: { opencode: outOfCredits() },
    }),
    {
      runtime: 'opencode',
      model: 'z-ai/glm-5.3-flash',
      reason: `named explicitly; ${ranOut}`,
    },
  );
});

/** an unruled review of Claude work, as the runtime and passed-over runtime of each route. */
function seats(
  accounts: Record<string, AccountReading>,
  fields: Omit<Parameters<typeof ask>[0], 'accounts'> = {},
) {
  const result = ask({
    work: 'review',
    of: { runtime: 'claude', model: 'opus' },
    accounts,
    ...fields,
  });

  assert.ok(Array.isArray(result), JSON.stringify(result));

  return result.map(({ runtime, model, from }) => ({ runtime, model, from }));
}

const claudeSeat = {
  runtime: 'claude',
  model: 'claude-opus-5-5',
  from: undefined,
};

const codexSeat = { runtime: 'codex', model: 'gpt-6.1-sol', from: undefined };

test('an unruled review hands opencode the seat of the conversational runtime with the highest usage at or over 50%', () => {
  assert.deepEqual(seats({ claude: weekly(34), codex: weekly(49) }), [
    claudeSeat,
    codexSeat,
  ]);

  assert.deepEqual(seats({ claude: weekly(34), codex: weekly(49.4) }), [
    claudeSeat,
    codexSeat,
  ]);

  // 49.6% shows as 50% in the usage rows
  for (const percent of [49.6, 50])
    assert.deepEqual(seats({ claude: weekly(34), codex: weekly(percent) }), [
      claudeSeat,
      { runtime: 'opencode', model: 'z-ai/glm-5.3', from: 'codex' },
    ]);

  assert.deepEqual(seats({ claude: weekly(70), codex: weekly(60) }), [
    codexSeat,
    { runtime: 'opencode', model: 'z-ai/glm-5.3', from: 'claude' },
  ]);

  const result = ask({
    work: 'review',
    of: { runtime: 'claude', model: 'opus' },
    accounts: { claude: weekly(34), codex: weekly(60) },
  });

  assert.ok(Array.isArray(result));

  assert.equal(
    result[1]!.reason,
    "review of claude work requests a familiar on each runtime; codex's 7D usage of 60% is the highest at or over 50%, so opencode takes its seat; opencode bills OpenRouter credits",
  );
});

test("the seat opencode takes runs the requested tier's family, the policy family first, and stays put at a tier opencode lacks", () => {
  const accounts = { claude: weekly(34), codex: weekly(60) };

  assert.deepEqual(
    seats(accounts, {
      tier: 'standard',
      policy: {
        families: { ...defaultPolicy.families, opencode: 'kimi' },
      },
    })[1],
    { runtime: 'opencode', model: 'moonshotai/kimi-k3.1-pro', from: 'codex' },
  );

  assert.deepEqual(seats(accounts, { tier: 'cheap' })[1], {
    runtime: 'opencode',
    model: 'z-ai/glm-5.3-flash',
    from: 'codex',
  });

  assert.deepEqual(
    seats(accounts, { tier: 'strong' }).map(({ runtime }) => runtime),
    ['claude', 'codex'],
  );
});

test('an explicit both rule, shifts turned off and a stale reading each keep both review seats on the conversational runtimes', () => {
  const accounts = { claude: weekly(34), codex: weekly(60) };

  for (const policy of [{ work: { review: 'both' } }, { shiftAt: null }])
    assert.deepEqual(
      seats(accounts, { policy }).map(({ runtime }) => runtime),
      ['claude', 'codex'],
    );

  const stale = weekly(60);
  stale.limits[0]!.observedAt = now - USAGE_CURRENT_MS - 1;

  assert.deepEqual(
    seats({ claude: weekly(34), codex: stale }).map(({ runtime }) => runtime),
    ['claude', 'codex'],
  );
});

test('a review seat opencode would take stays on its runtime while opencode is out of credits or left out, and the route leaves opencode out with the reason', () => {
  const review = (
    view: { installed: readonly string[]; catalog: typeof catalog },
    extra: { tier?: Tier; sitOut?: string[] } = {},
  ) => {
    const result = route({
      work: 'review',
      caller: 'claude',
      of: { runtime: 'claude', model: 'opus' },
      policy: { ...defaultPolicy, efforts: {} },
      installed: view.installed,
      catalog: view.catalog,
      accounts: {
        claude: weekly(34),
        codex: weekly(60),
        opencode: outOfCredits(),
      },
      now,
      ...extra,
    });

    assert.ok('routes' in result, JSON.stringify(result));

    for (const { reason } of result.routes)
      assert.doesNotMatch(reason, /opencode|OpenRouter/);

    return {
      routes: result.routes.map(({ runtime }) => runtime),
      dropped: result.dropped,
    };
  };

  assert.deepEqual(review({ installed, catalog }), {
    routes: ['claude', 'codex'],
    dropped: [{ runtime: 'opencode', reason: ranOut }],
  });

  assert.deepEqual(review(unfinished), {
    routes: ['claude', 'codex'],
    dropped: [{ runtime: 'opencode', reason: checking }],
  });

  assert.deepEqual(review(unfinished, { sitOut: ['codex'] }), {
    routes: ['claude'],
    dropped: undefined,
  });

  for (const extra of [{ tier: 'strong' as const }, { sitOut: ['opencode'] }])
    for (const view of [unfinished, { installed, catalog }])
      assert.deepEqual(review(view, extra), {
        routes: ['claude', 'codex'],
        dropped: undefined,
      });
});

test('a runtime that allows no included usage counts as full without its route saying it ran out', () => {
  const denied: AccountReading = {
    limits: [],
    ordinaryUsage: { allowed: false, observedAt: now },
    creditAccess: { state: 'unavailable', observedAt: now },
  };

  const result = route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'opus' },
    policy: { ...defaultPolicy, efforts: {} },
    installed,
    catalog,
    accounts: { claude: weekly(34), codex: denied },
    demand: { coordinators: {}, familiars: {}, unknown: [] },
    now,
  });

  assert.ok('routes' in result, JSON.stringify(result));
  const taken = result.routes.find(({ runtime }) => runtime === 'opencode');
  assert.ok(taken, JSON.stringify(result));
  assert.equal(taken.from, 'codex');

  assert.match(
    taken.reason,
    /; codex allows no included usage and counts as full, so opencode takes its seat;/,
  );
});

test('opencode takes the review seat of a runtime that ran out, and never the only conversational seat', () => {
  const exhausted: AccountReading = {
    ...weekly(100),
    exhausted: [
      {
        at: now - 60_000,
        windowRecovery: false,
        limit: { window: '7D', resetsAt: now / 1000 + 3600 },
        balance: null,
      },
    ],
  };

  const result = route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'opus' },
    policy: { ...defaultPolicy, efforts: {} },
    installed,
    catalog,
    accounts: { claude: weekly(34), codex: exhausted },
    now,
  });

  assert.ok('routes' in result, JSON.stringify(result));
  assert.equal(result.dropped, undefined);
  assert.equal(result.folded, undefined);

  assert.deepEqual(
    result.routes.map(({ runtime, from }) => ({ runtime, from })),
    [
      { runtime: 'claude', from: undefined },
      { runtime: 'opencode', from: 'codex' },
    ],
  );

  const alone = route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'opus' },
    policy: { ...defaultPolicy, efforts: {} },
    installed: ['claude', 'opencode'],
    catalog,
    accounts: { claude: weekly(60) },
    now,
  });

  assert.ok('routes' in alone, JSON.stringify(alone));

  assert.deepEqual(
    alone.routes.map(({ runtime }) => runtime),
    ['claude'],
  );
});

test('a refused runtime with no full window still gives opencode its review seat', () => {
  const refusedCodex: AccountReading = {
    limits: [],
    exhausted: [
      {
        at: now - 60_000,
        windowRecovery: false,
        limit: { window: '7D', resetsAt: now / 1000 + 3600 },
        balance: null,
      },
    ],
  };

  const result = route({
    work: 'review',
    caller: 'claude',
    of: { runtime: 'claude', model: 'opus' },
    policy: { ...defaultPolicy, efforts: {} },
    installed,
    catalog,
    accounts: { claude: weekly(34), codex: refusedCodex },
    demand: { coordinators: {}, familiars: {}, unknown: [] },
    now,
  });

  assert.ok('routes' in result, JSON.stringify(result));
  assert.equal(result.folded, undefined);

  assert.deepEqual(
    result.routes.map(({ runtime, from }) => ({ runtime, from })),
    [
      { runtime: 'claude', from: undefined },
      { runtime: 'opencode', from: 'codex' },
    ],
  );

  assert.equal(
    result.routes[1]!.reason,
    'review of claude work requests a familiar on each runtime; codex ran out of usage and counts as full, so opencode takes its seat; opencode bills OpenRouter credits',
  );
});

test('the seat opencode takes skips a family that cannot run the review effort, and stays put when none can', () => {
  const review = (
    opencode: string,
    accounts: Record<string, AccountReading> = {},
  ) =>
    route({
      work: 'review',
      caller: 'claude',
      of: { runtime: 'claude', model: 'opus' },
      policy: { ...defaultPolicy, efforts: { opencode } },
      installed,
      catalog,
      accounts: { claude: weekly(34), codex: weekly(60), ...accounts },
      now,
    });

  const none = review('none');
  assert.ok('routes' in none, JSON.stringify(none));

  assert.deepEqual(
    none.routes.map(({ runtime, model, effort }) => ({
      runtime,
      model,
      effort,
    })),
    [
      { runtime: 'claude', model: 'claude-opus-5-5', effort: undefined },
      {
        runtime: 'opencode',
        model: 'moonshotai/kimi-k3.1-pro',
        effort: 'none',
      },
    ],
  );

  // neither credits nor a pending connection is what keeps out a runtime with no model for the effort
  for (const unknown of [
    review('minimal'),
    review('minimal', { opencode: outOfCredits() }),
    route({
      work: 'review',
      caller: 'claude',
      of: { runtime: 'claude', model: 'opus' },
      policy: { ...defaultPolicy, efforts: { opencode: 'minimal' } },
      installed: unfinished.installed,
      catalog: unfinished.catalog,
      accounts: { claude: weekly(34), codex: weekly(60) },
      now,
    }),
  ]) {
    assert.ok('routes' in unknown, JSON.stringify(unknown));
    assert.equal(unknown.dropped, undefined);

    assert.deepEqual(
      unknown.routes.map(({ runtime }) => runtime),
      ['claude', 'codex'],
    );
  }
});

test('the handover ranks runtimes by their readings, not by the rounded percentages it shows', () => {
  assert.deepEqual(seats({ claude: weekly(60.4), codex: weekly(60) }), [
    codexSeat,
    { runtime: 'opencode', model: 'z-ai/glm-5.3', from: 'claude' },
  ]);
});

test('a review that sits out a conversational runtime or opencode hands over no seat', () => {
  const routed = (sitOut: string[], claude = 34) => {
    const result = route({
      work: 'review',
      caller: 'claude',
      of: { runtime: 'claude', model: 'opus' },
      policy: { ...defaultPolicy, efforts: {} },
      installed,
      catalog,
      accounts: { claude: weekly(claude), codex: weekly(60) },
      sitOut,
      now,
    });

    assert.ok('routes' in result, JSON.stringify(result));

    return result.routes.map(({ runtime }) => runtime);
  };

  assert.deepEqual(routed([]), ['claude', 'opencode']);
  assert.deepEqual(routed(['claude']), ['codex']);
  assert.deepEqual(routed(['claude'], 70), ['codex']);
  assert.deepEqual(routed(['codex']), ['claude']);
  assert.deepEqual(routed(['opencode']), ['claude', 'codex']);
});

test("the handover reads only the windows of the model a runtime's own review seat runs", () => {
  const claude = (model: string): AccountReading => ({
    ...weekly(34),
    modelLimits: [
      {
        model,
        window: '7D',
        percent: 80,
        observedAt: now,
        resetsAt: now / 1000 + 72 * 3600,
      },
    ],
  });

  const routed = (model: string) =>
    seats(
      { claude: claude(model), codex: weekly(40) },
      { of: { runtime: 'claude', model: 'claude-fable-5-2' } },
    );

  assert.deepEqual(routed('Fable'), [claudeSeat, codexSeat]);

  assert.deepEqual(routed('Opus'), [
    codexSeat,
    { runtime: 'opencode', model: 'z-ai/glm-5.3', from: 'claude' },
  ]);
});
