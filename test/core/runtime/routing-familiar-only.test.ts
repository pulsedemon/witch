import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import type { Demand } from '../../../src/core/runtime/demand.js';
import { routingView } from '../../../src/core/runtime/familiar-only.js';
import type { Route, Tier, Work } from '../../../src/core/runtime/routing.js';
import { defaultPolicy, route } from '../../../src/core/runtime/routing.js';
import type { Policy } from '../../../src/core/runtime/routing.js';

const now = 2_000_000_000_000;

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
    ],
    latest: { claude: { opus: 'claude-opus-5-5', haiku: 'claude-haiku-5-5' } },
  },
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
    (runtime) => runtime !== 'opencode',
  );

  assert.deepEqual(view.installed, []);
  assert.deepEqual(view.catalog.familiarOnly, []);
  assert.deepEqual(installed, ['claude', 'codex', 'opencode']);
});

test('opencode runs a named allowlisted model or family and refuses every other model', () => {
  for (const [model, expected] of [
    ['hy4-flash-free', 'hy4-flash-free'],
    ['deepseek', 'deepseek-v4.1-flash-free'],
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
      named: { runtime: 'opencode', model: 'subq-savant-1.4-free' },
    }),
    {
      refused:
        'opencode runs only deepseek-v4.1-flash-free and hy4-flash-free, the models known to keep no data',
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
    model: 'deepseek-v4.1-flash-free',
    reason:
      'investigation at the cheap tier goes to opencode; opencode reports no usage limits',
  });

  const implementation = ask({ tier: 'cheap' });
  assert.ok('runtime' in implementation);
  assert.equal(implementation.runtime, 'claude');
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
          model: 'deepseek-v4.1-flash-free',
          effort: 'high',
          reason:
            'the policy sends review of claude work to opencode; opencode reports no usage limits',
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
        work: { review: 'opencode:hy' },
        efforts: { ...defaultPolicy.efforts, opencode: 'low' },
      },
      installed,
      catalog,
      accounts: {},
      now,
    }),
    {
      refused:
        'Hy4 Flash Free lists no low effort or a lower one; change it with /delegation effort opencode <effort>',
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
  model: 'deepseek-v4.1-flash-free',
  from: 'claude',
};

test('read-only work moves onto opencode when its runtime needs to shift and no runtime has unreserved room, and implementation never does', () => {
  for (const work of ['planning', 'investigation'] as const) {
    const result = ask({ ...pressure, work });
    assert.deepEqual(placed(result), shifted, work);
    assert.ok('reason' in result);

    assert.match(
      result.reason,
      /claude needs a capacity reserve for its active coordinator; .*no runtime has unreserved included usage, and opencode reports no usage limits$/,
    );
  }

  assert.equal(placed(ask(pressure)).runtime, 'claude');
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

test('unreserved room on a conversational runtime outranks opencode, and opencode outranks destination credits', () => {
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
      balance: '42',
      unlimited: false,
      available: true,
      observedAt: now,
    },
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
});

test('a shift reaches opencode only for a cheap capability and only while movement is on', () => {
  assert.equal(
    placed(ask({ ...pressure, work: 'planning', tier: 'strong' })).runtime,
    'claude',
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
