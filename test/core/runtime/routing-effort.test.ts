import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Limit } from '../../../src/agents/types.js';
import type { Catalog, Tier } from '../../../src/core/runtime/routing.js';
import { defaultPolicy, route } from '../../../src/core/runtime/routing.js';

const now = 2_000_000_000_000;
const installed = ['claude', 'codex'];

const window = (name: string, percent: number): Limit => ({
  window: name,
  percent,
  observedAt: now - 1000,
});

const fresh = {
  claude: [window('5H', 20), window('7D', 61)],
  codex: [window('7D', 49)],
};

test("a review route's effort is lowered to one its model lists, or the review is refused", () => {
  const ultra = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

  const listed: Catalog = {
    models: [
      {
        agent: 'claude',
        id: 'default',
        label: 'default',
        resolved: 'claude-opus-5-5',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        agent: 'claude',
        id: 'opus',
        label: 'opus',
        resolved: 'claude-opus-5-5',
        efforts: ['low', 'medium', 'high'],
      },
      {
        agent: 'claude',
        id: 'haiku',
        label: 'haiku',
        resolved: 'claude-haiku-5-5',
        efforts: ['high'],
      },
      { agent: 'codex', id: 'gpt-6.1-sol', label: 'sol', efforts: ultra },
      { agent: 'codex', id: 'gpt-6-astra', label: 'astra', efforts: ultra },
      {
        agent: 'codex',
        id: 'gpt-6-luna',
        label: 'luna',
        efforts: ['low', 'max', 'turbo', 'medium'],
      },
      { agent: 'codex', id: 'gpt-6-empty', label: 'empty', efforts: [] },
    ],
    // `opus` here names a model with no row, so a lookup through these aliases finds none for claude-opus-5-5
    latest: {
      claude: { opus: 'claude-opus-5-1', haiku: 'claude-haiku-5-5' },
    },
  };

  const routeReview = (
    efforts: Record<string, string>,
    fields: { named?: { runtime: string; model: string }; tier?: Tier } = {},
  ) =>
    route({
      work: 'review',
      caller: 'claude',
      installed,
      catalog: listed,
      accounts: {
        claude: { limits: fresh.claude },
        codex: { limits: fresh.codex },
      },
      now,
      policy: { ...defaultPolicy, efforts },
      ...fields,
    });

  const review = (...args: Parameters<typeof routeReview>) => {
    const result = routeReview(...args);

    return 'refused' in result
      ? result
      : result.routes.map(({ runtime, model, effort }) => ({
          runtime,
          model,
          effort,
        }));
  };

  const cheap = routeReview(
    { claude: 'high', codex: 'ultra' },
    { tier: 'cheap' },
  );

  assert.ok(!('refused' in cheap));

  assert.deepEqual(
    cheap.routes.map(({ runtime, model, effort }) => ({
      runtime,
      model,
      effort,
    })),
    [
      { runtime: 'claude', model: 'claude-haiku-5-5', effort: 'high' },
      { runtime: 'codex', model: 'gpt-6-luna', effort: 'max' },
    ],
  );

  assert.match(
    cheap.routes[1]!.reason,
    /; gpt-6-luna lists no ultra effort; using max$/,
  );

  assert.deepEqual(
    review(
      { codex: 'ultra' },
      { named: { runtime: 'codex', model: 'gpt-6-astra' } },
    ),
    [{ runtime: 'codex', model: 'gpt-6-astra', effort: 'ultra' }],
  );

  assert.deepEqual(
    review({ claude: 'max' }, { named: { runtime: 'claude', model: 'opus' } }),
    [{ runtime: 'claude', model: 'claude-opus-5-1', effort: 'max' }],
  );

  assert.deepEqual(
    review(
      { claude: 'max' },
      { named: { runtime: 'claude', model: 'claude-opus-5-5' } },
    ),
    [{ runtime: 'claude', model: 'claude-opus-5-5', effort: 'high' }],
  );

  assert.deepEqual(
    review(
      { claude: 'low' },
      { named: { runtime: 'claude', model: 'claude-haiku-5-5' } },
    ),
    {
      refused:
        'claude-haiku-5-5 lists no low effort or a lower one; change it with /delegation effort claude <effort>',
    },
  );

  assert.deepEqual(
    review(
      { codex: 'high' },
      { named: { runtime: 'codex', model: 'gpt-6-empty' } },
    ),
    {
      refused:
        'gpt-6-empty takes no effort setting; route the review to another model with /delegation family codex <family> or /delegation review <runtime>',
    },
  );

  assert.deepEqual(
    review(
      { codex: 'turbo' },
      { named: { runtime: 'codex', model: 'gpt-6-astra' } },
    ),
    {
      refused:
        'gpt-6-astra lists no turbo effort or a lower one; change it with /delegation effort codex <effort>',
    },
  );

  assert.deepEqual(
    review({ claude: 'low', codex: 'high' }, { tier: 'cheap' }),
    {
      refused:
        'claude-haiku-5-5 lists no low effort or a lower one; change it with /delegation effort claude <effort>',
    },
  );
});
