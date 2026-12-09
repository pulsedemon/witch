import assert from 'node:assert/strict';
import { test } from 'vitest';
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
    latest: { claude: { opus: 'claude-opus-5-5' } },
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
    accounts: {},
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

test('review on both or the other runtime leaves opencode out', () => {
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
