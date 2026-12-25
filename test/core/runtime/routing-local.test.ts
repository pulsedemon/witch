import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import { routingView } from '../../../src/core/runtime/familiar-only.js';
import type { Work } from '../../../src/core/runtime/routing.js';
import {
  defaultPolicy,
  resolve,
  route,
} from '../../../src/core/runtime/routing.js';

const qwen = 'qwen/qwen4-35b-a3b';
const small = 'qwen3.5-4b-mlx';
const laguna = 'poolside/laguna-s-2.1';
const now = 2_000_000_000_000;

const conversational = {
  agents: ['claude', 'codex'].map((id) => ({ id, label: id, installed: true })),
  models: [
    { agent: 'claude', id: 'opus', label: 'opus', efforts: [] },
    { agent: 'codex', id: 'gpt-6.1-sol', label: 'gpt-6.1-sol', efforts: [] },
  ],
  latest: {
    claude: {
      opus: 'claude-opus-5-5',
      sonnet: 'claude-sonnet-5-5',
      haiku: 'claude-haiku-5-5',
    },
  },
};

/** local offered beside opencode and both conversational runtimes. */
const withLocal = routingView(
  conversational,
  { opencode: true, local: [qwen, laguna] },
  () => true,
);

const askLocal = (
  fields: { work: Work } & Partial<Parameters<typeof route>[0]>,
  view = withLocal,
) =>
  route({
    caller: 'claude',
    // the stand-in hosted models list no efforts, which a review's policy effort would refuse
    policy: { ...defaultPolicy, efforts: {} },
    installed: view.installed,
    catalog: view.catalog,
    accounts: {},
    now,
    ...fields,
  });

test('a local model takes read-only work by name or rule, without effort or a hosted account', () => {
  for (const work of ['review', 'planning', 'investigation'] as const) {
    assert.deepEqual(
      askLocal({ work, named: { runtime: 'local', model: 'qwen' } }),
      {
        routes: [
          {
            runtime: 'local',
            model: 'qwen/qwen4-35b-a3b',
            reason: 'named explicitly',
          },
        ],
      },
    );

    assert.deepEqual(
      askLocal({
        work,
        policy: { ...defaultPolicy, efforts: {}, work: { [work]: 'local' } },
      }),
      {
        routes: [
          {
            runtime: 'local',
            model: 'qwen/qwen4-35b-a3b',
            reason: `the policy sends ${work} to local; local uses LM Studio at http://127.0.0.1:1234 without a hosted account`,
          },
        ],
      },
    );
  }

  assert.deepEqual(
    askLocal({
      work: 'implementation',
      named: { runtime: 'local', model: 'qwen' },
    }),
    {
      refused:
        "local runs only read-only familiars, so it can't take implementation",
    },
  );

  assert.deepEqual(
    askLocal({
      work: 'review',
      named: { runtime: 'local', model: 'llama-9' },
    }),
    {
      refused:
        'local runs only qwen/qwen4-35b-a3b, poolside/laguna-s-2.1, qwen3.5-4b-mlx and qwen/qwen3-coder-next, the models Witch lists for LM Studio',
    },
  );
});

test('an unpinned local rule follows discovery, but explicit choices never switch models', () => {
  const view = routingView(conversational, { local: [laguna] }, () => true);
  const { catalog } = view;
  assert.deepEqual(catalog.latest.local, { laguna });

  assert.deepEqual(
    catalog.models.filter(({ agent }) => agent === 'local').map(({ id }) => id),
    [laguna],
  );

  assert.deepEqual(resolve('local', 'laguna', catalog), { model: laguna });

  const missing = {
    refused: `LM Studio is not serving ${qwen}. It serves ${laguna}`,
  };

  for (const name of ['qwen', qwen]) {
    assert.deepEqual(resolve('local', name, catalog), missing);

    assert.deepEqual(
      askLocal(
        { work: 'review', named: { runtime: 'local', model: name } },
        view,
      ),
      missing,
    );

    assert.deepEqual(
      askLocal(
        {
          work: 'review',
          policy: { ...defaultPolicy, work: { review: 'local:' + name } },
        },
        view,
      ),
      missing,
    );
  }

  for (const work of ['planning', 'review', 'investigation'] as const) {
    const policy = { ...defaultPolicy, work: { [work]: 'local' } };
    const placed = askLocal({ work, policy }, view);
    assert.ok('routes' in placed);
    assert.equal(placed.routes[0]?.model, laguna);
    assert.equal(placed.routes[0]?.effort, undefined);

    assert.deepEqual(
      askLocal(
        { work, policy: { ...policy, families: { local: 'qwen' } } },
        view,
      ),
      missing,
    );

    const preferred = askLocal({
      work,
      policy: { ...policy, families: { local: 'laguna' } },
    });

    assert.ok('routes' in preferred);
    assert.equal(preferred.routes[0]?.model, laguna);
  }

  assert.deepEqual(
    askLocal(
      { work: 'planning', named: { runtime: 'local', model: 'typo-9' } },
      view,
    ),
    {
      refused:
        'local runs only qwen/qwen4-35b-a3b, poolside/laguna-s-2.1, qwen3.5-4b-mlx and qwen/qwen3-coder-next, the models Witch lists for LM Studio',
    },
  );
});

test('a launch refusal overrides even a partial model listing', () => {
  const view = routingView(
    conversational,
    { local: [laguna] },
    () => true,
    'overlapping checkout',
  );

  assert.deepEqual(
    askLocal(
      { work: 'review', named: { runtime: 'local', model: 'qwen' } },
      view,
    ),
    { refused: 'overlapping checkout' },
  );
});

test('hosted work stays hosted even when a usage window reads 100% without a refusal', () => {
  const full = (percent: number): AccountReading => ({
    limits: [{ window: '7D', percent, observedAt: now }],
  });

  // without opencode, so local is the only familiar-only runtime that could take the work
  const onlyLocal = routingView(
    conversational,
    { opencode: false, local: [qwen, laguna] },
    () => true,
  );

  for (const request of [
    { work: 'planning', tier: 'cheap' },
    { work: 'investigation' },
    {
      work: 'investigation',
      accounts: { claude: full(100), codex: full(100) },
    },
    { work: 'review', accounts: { claude: full(80), codex: full(10) } },
  ] as const) {
    const decided = askLocal(request, onlyLocal);
    assert.ok('routes' in decided, JSON.stringify(decided));

    assert.ok(
      decided.routes.every(({ runtime }) => runtime !== 'local'),
      JSON.stringify(decided),
    );
  }
});

test("a stopped LM Studio is named only by a request for local, and never in another route's reason", () => {
  const stopped = routingView(
    conversational,
    { opencode: true, local: [] },
    () => true,
  );

  const start =
    'Local familiars need LM Studio on port 1234 with Just in Time Model Loading off and a supported model downloaded with `lms get`';

  assert.deepEqual(
    askLocal(
      { work: 'review', named: { runtime: 'local', model: 'qwen' } },
      stopped,
    ),
    { refused: start },
  );

  for (const request of [
    { work: 'planning', tier: 'cheap' },
    { work: 'review' },
  ] as const) {
    const decided = askLocal(request, stopped);
    assert.ok('routes' in decided, JSON.stringify(decided));

    assert.ok(
      !JSON.stringify(decided).includes('LM Studio'),
      JSON.stringify(decided),
    );
  }
});

test('an unpinned local investigation uses the small Qwen for routine work and under pressure', () => {
  for (const localPressure of [
    undefined,
    'normal',
    'warning',
    'critical',
  ] as const) {
    const view = routingView(
      conversational,
      { local: [small, qwen], localPressure },
      () => true,
    );

    const pressure =
      localPressure === 'warning' || localPressure === 'critical';

    for (const work of ['investigation', 'planning', 'review'] as const) {
      const policy = { ...defaultPolicy, work: { [work]: 'local' } };

      for (const tier of [undefined, 'cheap', 'standard', 'strong'] as const) {
        const result = askLocal({ work, tier, policy }, view);
        assert.ok('routes' in result, JSON.stringify(result));

        const useSmall =
          work === 'investigation' && (tier !== 'strong' || pressure);

        assert.equal(result.routes[0]?.model, useSmall ? small : qwen);

        if (useSmall) {
          const reason = result.routes[0]!.reason;

          if (tier === 'strong') assert.match(reason, /memory pressure/);
          else {
            assert.match(reason, /routine investigation/);
            assert.doesNotMatch(reason, /memory pressure/);
          }
        }
      }
    }
  }
});

test('pressure never overrides a name, a rule pin or a saved family, or opts a runtime into local', () => {
  const view = routingView(
    conversational,
    { local: [small, qwen], localPressure: 'warning' },
    () => true,
  );

  const work = 'investigation';
  const policy = { ...defaultPolicy, work: { investigation: 'local' } };

  for (const request of [
    { named: { runtime: 'local', model: 'qwen' } },
    { policy: { ...policy, work: { investigation: 'local:qwen' } } },
    { policy: { ...policy, families: { local: 'qwen' } } },
  ]) {
    const result = askLocal({ work, tier: 'cheap', ...request }, view);
    assert.ok('routes' in result);
    assert.equal(result.routes[0]?.model, qwen);
  }

  const auto = askLocal({ work, tier: 'cheap' }, view);

  assert.ok(
    'routes' in auto && auto.routes.every((r) => r.runtime !== 'local'),
  );

  for (const name of [small, 'qwen-small'])
    assert.deepEqual(resolve('local', name, view.catalog), { model: small });
});

test('a small-only server supports lookups without silently taking a review', () => {
  const view = routingView(conversational, { local: [small] }, () => true);

  const policy = {
    ...defaultPolicy,
    work: { investigation: 'local', review: 'local' },
  };

  const result = askLocal({ work: 'investigation', policy }, view);
  assert.ok('routes' in result);
  assert.equal(result.routes[0]?.model, small);
  assert.ok('refused' in askLocal({ work: 'review', policy }, view));

  for (const localPressure of [undefined, 'normal'] as const) {
    const normal = routingView(
      conversational,
      { local: [small], localPressure },
      () => true,
    );

    assert.deepEqual(
      askLocal({ work: 'investigation', tier: 'strong', policy }, normal),
      {
        refused:
          'no suitable local model is available for investigation. Name a model or serve Qwen4 35B or Laguna',
      },
    );
  }

  assert.ok(
    'refused' in
      askLocal(
        {
          work: 'investigation',
          policy: { ...policy, families: { local: 'qwen' } },
        },
        view,
      ),
  );
});

test('a low OpenRouter balance keeps both hosted reviewers, and a seat that runs out leaves the other reviewing alone', () => {
  const accounts = {
    claude: { limits: [{ window: '7D', percent: 60, observedAt: now }] },
    codex: { limits: [{ window: '7D', percent: 10, observedAt: now }] },
    opencode: {
      limits: [],
      creditBalance: { amount: '0.996', displayDecimals: 2, observedAt: now },
    },
  };

  const hosted = askLocal({ work: 'review', accounts });
  assert.ok('routes' in hosted);

  assert.deepEqual(
    hosted.routes.map((r) => r.runtime),
    ['claude', 'codex'],
  );

  assert.match(hosted.dropped![0]!.reason, /less than \$1/);
  const named = { runtime: 'opencode', model: 'z-ai/glm-5.3' };
  const explicit = askLocal({ work: 'review', accounts, named });
  assert.ok('routes' in explicit);
  assert.deepEqual(explicit.routes, [{ ...named, reason: 'named explicitly' }]);
  const exhausted = { limits: [], exhausted: [{ at: now, balance: null }] };

  const funded = askLocal({
    work: 'review',
    accounts: {
      ...accounts,
      opencode: {
        limits: [],
        creditBalance: { amount: '1', displayDecimals: 2, observedAt: now },
      },
    },
  });

  assert.ok('routes' in funded);

  assert.deepEqual(
    funded.routes.map(({ runtime }) => runtime),
    ['codex', 'opencode'],
  );

  const alone = askLocal({
    work: 'review',
    accounts: { ...accounts, claude: exhausted },
  });

  assert.ok('routes' in alone);

  assert.deepEqual(
    alone.routes.map((r) => [r.runtime, r.from, r.model]),
    [['codex', undefined, 'gpt-6.1-sol']],
  );

  assert.deepEqual(
    alone.folded?.map((r) => [r.runtime, r.from]),
    [['codex', 'claude']],
  );
});

test('only planning and investigations fall back to LM Studio after all hosted runtimes refuse usage', () => {
  const exhausted = { limits: [], exhausted: [{ at: now, balance: null }] };
  const accounts = { claude: exhausted, codex: exhausted, opencode: exhausted };

  for (const work of ['planning', 'investigation'] as const) {
    const result = askLocal({ work, accounts });
    assert.ok('routes' in result, JSON.stringify(result));

    assert.deepEqual(
      result.routes.map((r) => r.model),
      [qwen],
    );
  }

  for (const work of ['review', 'implementation'] as const)
    assert.ok('refused' in askLocal({ work, accounts }), work);

  assert.ok(
    'refused' in
      askLocal({
        work: 'planning',
        accounts,
        policy: { ...defaultPolicy, work: { planning: 'claude' } },
      }),
  );
});

test('a public sit-out keeps opencode when it is the only destination for a review rule', () => {
  const exhausted = { limits: [], exhausted: [{ at: now, balance: null }] };

  const result = askLocal({
    work: 'review',
    policy: { ...defaultPolicy, efforts: {}, work: { review: 'claude' } },
    accounts: { claude: exhausted, codex: exhausted },
    sitOut: ['opencode'],
  });

  assert.ok('routes' in result);

  assert.deepEqual(
    result.routes.map(({ runtime }) => runtime),
    ['opencode'],
  );
});

test('a review drops the seat of a runtime that ran out and never hands it to local', () => {
  const result = askLocal({
    work: 'review',
    of: { runtime: 'claude', model: 'claude-opus-5-5' },
    accounts: {
      codex: { limits: [], exhausted: [{ at: now, balance: null }] },
      opencode: {
        limits: [],
        creditBalance: { amount: '0.77', displayDecimals: 2, observedAt: now },
      },
    },
  });

  assert.ok('routes' in result);

  assert.deepEqual(
    result.routes.map(({ runtime, from }) => [runtime, from]),
    [['claude', undefined]],
  );

  assert.deepEqual(
    result.dropped?.map(({ runtime }) => runtime),
    ['codex'],
  );
});

test('a seat retry whose own runtime already reviews in the round is refused with the runtimes the round used', () => {
  assert.deepEqual(
    askLocal({
      work: 'review',
      retry: { seat: 'codex', used: ['codex', 'opencode'] },
    }),
    { refused: 'the round already used codex and opencode' },
  );
});

test('a local model routes by its exact id or its alias when named or pinned', () => {
  const coder = 'qwen/qwen3-coder-next';
  const view = routingView(conversational, { local: [coder] }, () => true);

  assert.deepEqual(
    askLocal(
      { work: 'review', named: { runtime: 'local', model: coder } },
      view,
    ),
    {
      routes: [{ runtime: 'local', model: coder, reason: 'named explicitly' }],
    },
  );

  const pinned = askLocal(
    {
      work: 'investigation',
      policy: {
        ...defaultPolicy,
        efforts: {},
        work: { investigation: `local:${coder}` },
      },
    },
    view,
  );

  assert.ok('routes' in pinned, JSON.stringify(pinned));

  assert.deepEqual(
    pinned.routes.map(({ runtime, model }) => ({ runtime, model })),
    [{ runtime: 'local', model: coder }],
  );

  assert.deepEqual(
    askLocal(
      {
        work: 'investigation',
        policy: {
          ...defaultPolicy,
          efforts: {},
          work: { investigation: 'local' },
        },
      },
      view,
    ),
    {
      refused:
        'no suitable local model is available for investigation. Name a model or serve Qwen3.5 4B, Qwen4 35B or Laguna',
    },
  );

  assert.deepEqual(resolve('local', 'coder', view.catalog), { model: coder });

  for (const request of [
    { named: { runtime: 'local', model: 'coder' } },
    {
      policy: {
        ...defaultPolicy,
        efforts: {},
        work: { investigation: 'local:coder' },
      },
    },
  ]) {
    const aliased = askLocal({ work: 'investigation', ...request }, view);
    assert.ok('routes' in aliased, JSON.stringify(aliased));

    assert.deepEqual(
      aliased.routes.map(({ runtime, model }) => ({ runtime, model })),
      [{ runtime: 'local', model: coder }],
    );
  }
});

test('an automatic cheap lookup runs on Qwen3 Coder Next when a launch would accept it, and otherwise keeps its hosted route', () => {
  const coder = 'qwen/qwen3-coder-next';
  const reachable = { opencode: true, local: [coder, qwen] } as const;

  const view = (connected: Partial<Parameters<typeof routingView>[1]>) =>
    routingView(
      conversational,
      { ...reachable, localPressure: 'normal', ...connected },
      () => true,
    );

  const lookup = (
    request: Partial<Parameters<typeof route>[0]> = {},
    connected: Partial<Parameters<typeof routingView>[1]> = {},
  ) =>
    askLocal(
      { work: 'investigation', tier: 'cheap', ...request },
      view(connected),
    );

  const ranOut = lookup({
    accounts: {
      local: { limits: [], exhausted: [{ at: now, balance: null }] },
    },
  });

  assert.ok('routes' in ranOut, JSON.stringify(ranOut));

  assert.deepEqual(
    ranOut.routes.map(({ runtime }) => runtime),
    ['opencode'],
  );

  for (const connected of [{}, { opencode: false }]) {
    const decided = lookup({}, connected);
    assert.ok('routes' in decided, JSON.stringify(decided));

    assert.deepEqual(
      decided.routes.map(({ runtime, model, reason }) => ({
        runtime,
        model,
        reason,
      })),
      [
        {
          runtime: 'local',
          model: coder,
          reason:
            'investigation at the cheap tier goes to local on Qwen3 Coder Next; local uses LM Studio at http://127.0.0.1:1234 without a hosted account',
        },
      ],
    );
  }

  for (const [request, connected] of [
    [{}, { localPressure: 'warning' }],
    [{}, { localPressure: 'critical' }],
    [{}, { localPressure: undefined }],
    [{}, { local: [qwen] }],
    [{}, { localRefused: { [coder]: 'LM Studio could not confirm it.' } }],
    [
      {
        policy: {
          ...defaultPolicy,
          efforts: {},
          families: { ...defaultPolicy.families, local: 'qwen' },
        },
      },
      {},
    ],
    [{ work: 'planning' }, {}],
  ] as const) {
    const kept = lookup(request, connected);
    assert.ok('routes' in kept, JSON.stringify(kept));

    assert.deepEqual(
      kept.routes.map(({ runtime }) => runtime),
      ['opencode'],
      JSON.stringify([request, connected]),
    );
  }

  for (const request of [
    { tier: 'standard' },
    {
      policy: {
        ...defaultPolicy,
        efforts: {},
        work: { investigation: 'codex' },
      },
    },
  ] as const) {
    const kept = lookup(request);
    assert.ok('routes' in kept, JSON.stringify(kept));

    assert.ok(
      kept.routes.every(({ runtime }) => runtime !== 'local'),
      JSON.stringify(request),
    );
  }

  const named = lookup({ named: { runtime: 'local', model: 'qwen' } });
  assert.ok('routes' in named, JSON.stringify(named));
  assert.equal(named.routes[0]?.model, qwen);
});
