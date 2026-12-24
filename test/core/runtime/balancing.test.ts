import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import { automaticEffort } from '../../../src/core/runtime/routing.js';
import { initialSnapshot } from '../../../src/core/snapshot.js';
import {
  alternatives,
  phaseTarget,
  included,
  otherWork,
  placement,
} from '../../../src/core/runtime/balancing.js';
import type { Demand } from '../../../src/core/runtime/demand.js';
import { USAGE_CURRENT_MS } from '../../../src/core/runtime/usage.js';

const now = 2_000_000_000_000;
const old = now - USAGE_CURRENT_MS - 1;
const fable = { agent: 'claude', id: 'claude-fable-5-2' };
const opus = { agent: 'claude', id: 'claude-opus-5-5' };
const astra = { agent: 'codex', id: 'gpt-6.2-astra' };
const empty: Demand = { coordinators: {}, familiars: {}, unknown: [] };

const snapshot = initialSnapshot(
  ['claude', 'codex', 'opencode'].map((id) => ({
    id,
    label: id,
    installed: true,
  })),
);

snapshot.models = [opus, fable, astra, { ...astra, id: 'gpt-6-astra' }].map(
  (choice) => ({ ...choice, label: choice.id, efforts: [] }),
);

snapshot.latest = { claude: { opus: opus.id, fable: fable.id } };

const week = (percent: number, hours = 168, observedAt = now) => ({
  window: '7D',
  percent,
  observedAt,
  resetsAt: now / 1000 + hours * 3600,
});

const claude = (percent: number): AccountReading => ({
  limits: [week(percent)],
});

const codex = (
  percent: number,
  allowed: boolean | null = true,
): AccountReading => ({
  limits: [week(percent)],
  ordinaryUsage: { observedAt: now, allowed },
});

const pressure: AccountReading = {
  ...claude(69),
  modelLimits: [{ ...week(99), model: 'Fable' }],
  funding: {
    kind: 'extra-usage',
    enabled: true,
    used: 9938,
    limit: 10000,
    decimalPlaces: 2,
    currency: 'USD',
    observedAt: now,
  },
};

function decide(
  accounts: Record<string, AccountReading>,
  from = fable,
  demand?: Demand,
  hold?: string,
) {
  return placement(
    { ...snapshot, accounts },
    from,
    alternatives(snapshot, from),
    demand,
    now,
    hold,
  );
}

test('the selected model window and a current spending cap can justify a move even to another high window', () => {
  const accounts = { claude: pressure, codex: codex(96) };
  const choice = decide(accounts);
  assert.deepEqual(choice?.target, astra);

  assert.match(
    choice!.reason,
    /Fable 5.2.*7D 69%.*7D Fable 99%.*resets in.*USD 99.38 spent.*USD 100.00 cap.*included usage allowed/,
  );

  assert.equal(decide(accounts, opus), undefined);
  const staying = decide(accounts, fable, undefined, 'The user chose Fable.');
  assert.ok(!staying?.target);

  assert.match(
    staying!.reason,
    /extra-usage cap is nearly spent.*The user chose Fable/,
  );

  const funding = pressure.funding!;
  assert.equal(funding.kind, 'extra-usage');
  const over = { ...pressure, funding: { ...funding, used: 10081 } };

  assert.match(
    decide({ claude: over })!.reason,
    /extra-usage cap has been reached/,
  );

  for (const change of [
    { observedAt: old },
    { enabled: false },
    { used: 8999 },
    { limit: null },
    { limit: 0 },
    { used: null },
  ])
    assert.ok(
      !decide({
        ...accounts,
        claude: { ...pressure, funding: { ...funding, ...change } },
      })?.target,
    );

  const retained = {
    ...pressure,
    modelLimits: [{ ...week(90, 12, old), model: 'Fable' }],
  };

  assert.deepEqual(decide({ ...accounts, claude: retained })?.target, astra);

  assert.ok(
    !decide({
      ...accounts,
      claude: {
        ...retained,
        modelLimits: [{ ...week(90, 0, old), model: 'Fable' }],
      },
    })?.target,
  );

  assert.deepEqual(
    decide({ claude: claude(90), codex: codex(89) }, fable, {
      ...empty,
      unknown: ['codex'],
    })?.target,
    astra,
  );
});

test('Codex permission overrides a full meter and cannot be inferred from windows or credits', () => {
  const high = claude(98);

  assert.equal(
    decide({ claude: high, codex: codex(100) }, astra)?.target,
    undefined,
  );

  assert.deepEqual(
    decide({ claude: high, codex: codex(100, null) }, astra)?.target,
    opus,
  );

  assert.deepEqual(
    decide({ claude: claude(70), codex: codex(100) }, astra)?.target,
    opus,
  );

  assert.deepEqual(
    decide({ claude: pressure, codex: codex(100) })?.target,
    astra,
  );

  const paid = {
    ...codex(5, false),
    funding: {
      kind: 'credits' as const,
      unlimited: true,
      available: true,
      observedAt: now,
    },
  };

  assert.deepEqual(decide({ claude: high, codex: paid }, astra)?.target, opus);

  for (const account of [
    paid,
    codex(10, null),
    { ...codex(0), ordinaryUsage: { allowed: true, observedAt: old } },
    { ...codex(0), exhausted: [{ at: now, balance: null }] },
  ])
    assert.ok(!decide({ claude: pressure, codex: account })?.target);
});

test('Claude needs current account and matching model room, trying the next comparable family in order', () => {
  const account = {
    ...claude(10),
    modelLimits: [{ ...week(100), model: 'Opus' }],
  };

  assert.deepEqual(
    decide({ claude: account, codex: codex(97) }, astra)?.target,
    fable,
  );

  assert.equal(
    included(
      { limits: [], modelLimits: [{ ...week(3), model: 'Fable' }] },
      fable,
      now,
    ),
    false,
  );

  assert.equal(included({ limits: [week(5, 100, old)] }, fable, now), false);

  assert.equal(
    included(
      { ...account, modelLimits: [{ ...week(4, 100, old), model: 'Fable' }] },
      fable,
      now,
    ),
    false,
  );

  assert.equal(
    included(
      {
        ...account,
        exhausted: [{ at: now, balance: null, limit: { model: 'Fable' } }],
      },
      fable,
      now,
    ),
    false,
  );

  const alone = {
    ...snapshot,
    agents: snapshot.agents.filter((a) => a.id !== 'claude'),
    accounts: { codex: codex(97) },
  };

  const choices = alternatives(alone, astra);
  assert.deepEqual(choices, []);

  assert.match(
    placement(alone, astra, choices, empty, now)!.reason,
    /No other comparable model is available/,
  );

  assert.deepEqual(
    alternatives(snapshot, { agent: 'claude', id: 'unknown' }),
    [],
  );
});

test('below reserve only a 25% gain in allowance per worker pays for switching', () => {
  const demand = otherWork({ ...empty, coordinators: { claude: 1 } }, 'claude');
  assert.deepEqual(demand.coordinators, { claude: 0 });
  const near = { claude: claude(60), codex: codex(51) };
  assert.ok(!decide(near, fable, demand)?.target);
  const enough = { ...near, codex: codex(50) };
  assert.deepEqual(decide(enough, fable, demand)?.target, astra);
  assert.ok(!decide(enough)?.target);
  assert.ok(!decide(enough, fable, { ...empty, unknown: ['claude'] })?.target);

  assert.ok(
    !decide(enough, fable, { ...empty, familiars: { codex: 1 } })?.target,
  );

  assert.deepEqual(
    decide(
      enough,
      astra,
      otherWork({ ...empty, coordinators: { codex: 2 } }, 'codex'),
    )?.target,
    opus,
  );

  const resetting = { ...enough, claude: { limits: [week(60, 42)] } };
  assert.ok(!decide(resetting, fable, demand)?.target);
  assert.deepEqual(decide(resetting, astra, demand)?.target, opus);
});

test('planning prefers Fable with room, falls back to Opus and excludes stale and refused accounts', () => {
  const source = { agent: 'claude', id: 'claude-sonnet-5' };

  const plan = (account: AccountReading) =>
    phaseTarget(
      'plan',
      { ...snapshot, accounts: { claude: account } },
      source,
      now,
    );

  assert.deepEqual(plan(claude(10)), fable);
  assert.deepEqual(plan(pressure), opus);

  assert.deepEqual(
    phaseTarget(
      'plan',
      { ...snapshot, accounts: { claude: pressure } },
      fable,
      now,
    ),
    opus,
  );

  assert.equal(plan({ limits: [week(10, 168, old)] }), undefined);

  assert.equal(
    phaseTarget(
      'plan',
      { ...snapshot, accounts: { codex: codex(10, false) } },
      { agent: 'codex', id: 'gpt-6-sol' },
      now,
    ),
    undefined,
  );
});

test('automatic effort respects the selected model and a supported manual level', () => {
  const catalog = {
    ...snapshot,
    models: [{ ...astra, label: astra.id, efforts: ['low', 'medium', 'high'] }],
  };

  assert.equal(automaticEffort(catalog, 'codex', astra.id, 'strong'), 'high');

  assert.equal(
    automaticEffort(catalog, 'codex', astra.id, 'standard'),
    'medium',
  );

  assert.equal(automaticEffort(catalog, 'codex', astra.id, 'cheap'), 'low');

  assert.equal(
    automaticEffort(catalog, 'codex', astra.id, 'strong', 'medium'),
    'medium',
  );

  assert.equal(
    automaticEffort(snapshot, 'claude', fable.id, 'strong'),
    undefined,
  );

  const current = { ...catalog, accounts: { codex: codex(5) } };

  assert.deepEqual(
    phaseTarget('plan', current, { ...astra, effort: 'medium' }, now),
    { ...astra, effort: 'high' },
  );

  assert.equal(
    phaseTarget('plan', current, { ...astra, effort: 'high' }, now),
    undefined,
  );
});

test('a phase lists its tier model ahead of comparable ones even near the reserve', () => {
  const near = { ...snapshot, accounts: { codex: codex(95) } };

  assert.deepEqual(
    alternatives(near, { agent: 'claude', id: 'claude-sonnet-5' }, 'plan')[0]
      ?.id,
    astra.id,
  );
});

test('a phase gives a comparable fallback its phase effort', () => {
  const listed = {
    ...snapshot,
    models: snapshot.models.map((model) => ({
      ...model,
      efforts: ['low', 'medium', 'high'],
    })),
  };

  const fallback = alternatives(listed, opus, 'execute').filter(
    ({ id }) => id === astra.id,
  );

  assert.deepEqual(fallback, [{ ...astra, effort: 'medium' }]);
});
