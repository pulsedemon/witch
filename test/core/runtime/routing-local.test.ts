import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import { routingView } from '../../../src/core/runtime/familiar-only.js';
import type { Work } from '../../../src/core/runtime/routing.js';
import { defaultPolicy, route } from '../../../src/core/runtime/routing.js';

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
  { opencode: true, local: true },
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

test('a local model takes read-only work by name or rule, with no effort and no charge', () => {
  assert.deepEqual(withLocal.catalog.explicitOnly, ['local']);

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
            reason: `the policy sends ${work} to local; local runs on this machine at no charge`,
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
        'local runs only qwen/qwen4-35b-a3b and poolside/laguna-s-2.1, the models Witch lists for LM Studio',
    },
  );
});

test('no automatic placement, cheap tier, capacity shift or review seat lands on a local model', () => {
  const full = (percent: number): AccountReading => ({
    limits: [{ window: '7D', percent, observedAt: now }],
  });

  // without opencode, so local is the only familiar-only runtime that could take the work
  const onlyLocal = routingView(
    conversational,
    { opencode: false, local: true },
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
    { opencode: true, local: false },
    () => true,
  );

  const start =
    'LM Studio is not serving a listed model; run `lms server start` and download one with `lms get`';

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
