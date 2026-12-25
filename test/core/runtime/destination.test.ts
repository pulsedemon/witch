import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import { otherModel } from '../../../src/core/runtime/destination.js';
import { initialSnapshot } from '../../../src/core/snapshot.js';

const efforts = ['low', 'medium', 'high', 'max'];
const fable = 'claude-fable-5-2';
const opus = 'claude-opus-5-5';
const sonnet = 'claude-sonnet-5-5';
const sol = 'gpt-6.1-sol';
const terra = 'gpt-6.1-terra';
const astra = 'gpt-6.1-astra';

const snapshot = initialSnapshot([
  { id: 'claude', label: 'Claude Code', installed: true },
  { id: 'codex', label: 'Codex', installed: true },
]);

snapshot.models = [
  ...[fable, opus, sonnet].map((id) => ({ agent: 'claude', id })),
  ...[sol, terra, astra].map((id) => ({ agent: 'codex', id })),
].map((model) => ({ ...model, label: model.id, efforts }));

snapshot.latest = {
  claude: { fable, opus, sonnet },
  codex: { sol, terra, astra },
};

const resetsAt = () => Date.now() / 1000 + 86_400;

const week = (percent: number) => ({
  window: '7D',
  percent,
  observedAt: Date.now(),
  resetsAt: resetsAt(),
});

/** Claude's weekly window at `percent`, with Fable refused for the rest of the week. */
const refusedFable = (
  percent: number,
  extra: Partial<AccountReading> = {},
): AccountReading => ({
  limits: [week(percent)],
  exhausted: [
    {
      at: Date.now() - 1000,
      balance: null,
      limit: { window: '7D', model: 'Fable', resetsAt: resetsAt() },
    },
  ],
  ...extra,
});

const fromFable = { agent: 'claude', id: fable, long: false };

const placed = (accounts: Record<string, AccountReading>) => ({
  ...snapshot,
  accounts,
});

test('a refused Fable continues on Opus at the pinned effort', () => {
  assert.deepEqual(
    otherModel(placed({ claude: refusedFable(50) }), fromFable, 'max'),
    {
      selection: { agent: 'claude', id: opus, automatic: true, effort: 'max' },
    },
  );
});

test("a full model window moves on to the next family at that tier's default effort", () => {
  const claude = refusedFable(50, {
    modelLimits: [{ ...week(100), model: 'Opus' }],
  });

  assert.deepEqual(otherModel(placed({ claude }), fromFable), {
    selection: {
      agent: 'claude',
      id: sonnet,
      automatic: true,
      effort: 'medium',
    },
  });
});

test('a 1M window stays on the long form of the next model', () => {
  assert.deepEqual(
    otherModel(placed({ claude: refusedFable(50) }), {
      ...fromFable,
      id: `${fable}[1m]`,
      long: true,
    }),
    {
      selection: {
        agent: 'claude',
        id: `${opus}[1m]`,
        automatic: true,
        effort: 'high',
      },
    },
  );
});

test("the refused model's tier leads before the strongest family", () => {
  const codex: AccountReading = {
    limits: [week(40)],
    ordinaryUsage: { observedAt: Date.now(), allowed: true },
  };

  assert.deepEqual(
    otherModel(
      placed({ codex }),
      { agent: 'codex', id: sol, long: false },
      'high',
    ),
    {
      selection: { agent: 'codex', id: terra, automatic: true, effort: 'high' },
    },
  );
});

test('a weekly window with no room reports why no model can continue', () => {
  assert.deepEqual(
    otherModel(placed({ claude: refusedFable(100) }), fromFable),
    { reason: 'Claude Code 7D 100% has no room' },
  );
});

test('a runtime that lists no other model reports it', () => {
  const only = {
    ...placed({ claude: refusedFable(50) }),
    models: snapshot.models.filter(({ id }) => id === fable),
    latest: { claude: { fable } },
  };

  assert.deepEqual(otherModel(only, fromFable), {
    reason: 'Claude Code lists no other model',
  });
});
