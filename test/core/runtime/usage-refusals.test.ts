import assert from 'node:assert/strict';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import type { JsonRpc } from '../../../src/agents/codex/json-rpc.js';
import {
  CodexAccount,
  probeAccountUsage,
} from '../../../src/agents/codex/limits.js';
import type {
  AccountObservation,
  AccountReading,
  AgentSession,
} from '../../../src/agents/types.js';
import {
  AccountUsage,
  activeRefusals,
  creditCapacity,
  describeReading,
  refused,
  USAGE_CURRENT_MS,
} from '../../../src/core/runtime/usage.js';
import { SharedUsageStore } from '../../../src/persistence/account-usage.js';
import { live, now, readings, window } from '../../fixtures/account-usage.js';
import { exhaustion as switchFixture } from '../../fixtures/coordinator-exhaustion.js';
import { scratch } from '../../fixtures/scratch.js';

const credits = (
  balance: string | null,
  evidence: AccountObservation,
): AccountReading => ({
  limits: [],
  funding: { kind: 'credits', available: true, unlimited: false, ...evidence },
  ...(balance !== null && { creditBalance: { amount: balance, ...evidence } }),
  creditAccess: { state: 'available', ...evidence },
});

/** a clock the test moves, and a credits reading observed at its current time. */
function exhaustion(runtime = 'b') {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { b, usage, published } = readings(runtime);

  const reading = (balance: string, percent = 100): AccountReading => ({
    ...credits(balance, { observedAt: at }),
    limits: [window('7D', percent, { observedAt: at })],
  });

  return {
    b,
    usage,
    reading,
    latest: () => published.at(-1)![runtime]!,
    tick: (ms = 1000) => (at += ms),
    at: () => at,
  };
}

test('a refused runtime stays out while later readings keep its balance, and a top-up above the lowest since lets it back', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  usage.report('b', reading('70.67'));
  tick();
  usage.exhausted('b', '/w');
  tick();
  // the bucket Witch reads still says credits are usable after the refusal
  usage.report('b', reading('20.58'));
  assert.equal(refused(latest(), 'model', at()), true);
  assert.equal(creditCapacity(latest(), at()), 'unavailable');
  assert.equal(latest().exhausted?.[0]?.balance, '20.58');
  tick();
  usage.report('b', reading('10'));
  tick();
  usage.report('b', reading('15'));
  assert.equal(latest().exhausted, undefined);
  assert.equal(creditCapacity(latest(), at()), 'available');
  tick();
  usage.report('b', reading('15'));
  assert.equal(refused(latest(), 'model', at()), false);
});

test('room observed after a refusal lets the runtime back, and room observed before it does not', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  const before = reading('0', 40);
  tick();
  usage.exhausted('b', '/w');
  tick();
  usage.report('b', before);
  assert.equal(refused(latest(), 'model', at()), true);
  usage.report('b', reading('0', 40));
  assert.equal(latest().exhausted, undefined);
});

test('a refusal ends at its limit reset, and one for a model label blocks only that model', () => {
  const { usage, latest, tick, at } = exhaustion();
  usage.exhausted('b', '/w', { window: '7D', resetsAt: at() / 1000 + 1 });
  assert.equal(refused(latest(), 'model', at()), true);
  tick();
  assert.equal(refused(latest(), 'model', at()), false);
  usage.exhausted('b', '/w', { window: '7D', model: 'Fable' });
  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);
  assert.equal(refused(latest(), 'claude-opus-5-5', at()), false);
  assert.equal(refused(latest(), undefined, at()), false);
});

test('a 5H refusal survives fresh weekly headroom until the 5H reading shows room', () => {
  const { usage, latest, tick, at } = exhaustion('claude');
  const stale = window('5H', 20, { observedAt: at() });
  tick();
  usage.exhausted('claude', '/w', { window: '5H' });
  tick();
  const weekly = window('7D', 40, { observedAt: at() });
  const hourly = window('5H', 20, { observedAt: at() });
  usage.report('claude', { limits: [weekly] });
  assert.equal(refused(latest(), undefined, at()), true);
  usage.report('claude', { limits: [stale, weekly] });
  assert.equal(refused(latest(), undefined, at()), true);
  usage.report('claude', { limits: [hourly, weekly] });
  assert.equal(refused(latest(), undefined, at()), false);
});

test('account-wide and model-scoped refusals recover independently', () => {
  const { usage, latest, tick, at } = exhaustion('claude');
  const fable = 'claude-fable-5-2';
  const sonnet = 'claude-sonnet-5-5';
  const opus = 'claude-opus-5-5';
  usage.exhausted('claude', '/w', { window: '7D', model: 'Fable' });
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Sonnet' });
  assert.equal(refused(latest(), fable, at()), true);
  assert.equal(refused(latest(), sonnet, at()), true);
  assert.equal(refused(latest(), opus, at()), false);
  tick();

  usage.report('claude', {
    limits: [window('7D', 40, { observedAt: at() })],
    modelLimits: [
      { ...window('7D', 30, { observedAt: at() }), model: 'Fable' },
    ],
  });

  assert.equal(refused(latest(), fable, at()), false);
  assert.equal(refused(latest(), sonnet, at()), true);
  usage.exhausted('claude', '/w', { window: '5H', resetsAt: at() / 1000 + 2 });
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Fable' });
  assert.equal(refused(latest(), opus, at()), true);
  tick();
  assert.equal(refused(latest(), opus, at()), false);
  assert.equal(refused(latest(), fable, at()), true);
  assert.equal(refused(latest(), sonnet, at()), true);
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Sonnet' });
  assert.equal(latest().exhausted![0]!.at, at());

  assert.deepEqual(
    latest().exhausted!.map(({ limit }) => limit?.model),
    ['Sonnet', 'Fable'],
  );
});

test('a model-scoped refusal ends at its own reset or on a verified top-up while the other model stays refused', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  const fable = 'claude-fable-5-2';
  const sonnet = 'claude-sonnet-5-5';

  usage.exhausted('b', '/w', {
    window: '7D',
    model: 'Fable',
    resetsAt: at() / 1000 + 1,
  });

  usage.exhausted('b', '/w', { window: '7D', model: 'Sonnet' });
  tick();
  assert.equal(refused(latest(), fable, at()), false);
  assert.equal(refused(latest(), sonnet, at()), true);
  usage.report('b', reading('10'));
  tick();
  usage.report('b', reading('15'));
  assert.equal(refused(latest(), sonnet, at()), false);
});

test("a model-label refusal waits for room in that model's own window, not only the shared one", () => {
  const { usage, latest, tick, at } = exhaustion();
  usage.exhausted('b', '/w', { window: '7D', model: 'Fable' });
  tick();

  const fable = (percent: number): AccountReading => ({
    limits: [window('7D', 40, { observedAt: at() })],
    modelLimits: [
      { ...window('7D', percent, { observedAt: at() }), model: 'Fable' },
    ],
  });

  usage.report('b', { limits: fable(40).limits });
  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);
  usage.report('b', fable(100));
  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);

  usage.report('b', {
    limits: [],
    ordinaryUsage: { allowed: true, observedAt: at() },
  });

  assert.equal(refused(latest(), 'claude-fable-5-2', at()), true);
  usage.report('b', fable(30));
  assert.equal(latest().exhausted, undefined);
});

test('unlimited credits observed after a Codex refusal let it back', () => {
  const { usage, latest, tick, at } = exhaustion('codex');
  usage.exhausted('codex', '/w');
  tick();

  usage.report('codex', {
    limits: [window('7D', 100, { observedAt: at() })],
    funding: {
      kind: 'credits',
      unlimited: true,
      available: true,
      observedAt: at(),
    },
    creditAccess: { state: 'available', observedAt: at() },
  });

  assert.equal(latest().exhausted, undefined);
});

test('unlimited credits from a request started before a refusal leave it in place', () => {
  const { usage, latest, tick, at } = exhaustion();
  const requestStartedAt = at();
  tick();
  usage.exhausted('b', '/w');
  tick();
  const observation = { observedAt: at(), requestStartedAt };

  usage.report('b', {
    limits: [window('7D', 100, { observedAt: at() })],
    funding: {
      kind: 'credits',
      unlimited: true,
      available: true,
      ...observation,
    },
    creditAccess: { state: 'available', ...observation },
  });

  assert.equal(refused(latest(), 'model', at()), true);
});

test('a balance from a request started before a refusal cannot become the floor a later balance beats', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  const requestStartedAt = at();
  tick();
  usage.exhausted('b', '/w');
  tick();
  const delayed = reading('50');

  usage.report('b', {
    ...delayed,
    creditBalance: { ...delayed.creditBalance!, requestStartedAt },
  });

  assert.equal(latest().exhausted![0]!.balance, null);
  tick();
  usage.report('b', reading('60'));
  assert.equal(latest().exhausted![0]!.balance, '60');
});

test('a delayed lower balance floors a refusal behind a newer higher one until a balance read after its reply beats it', () => {
  const { usage, reading, latest, tick, at } = exhaustion();
  usage.exhausted('b', '/w');
  tick();
  const requestStartedAt = at();
  tick();
  usage.report('b', reading('20'));
  tick();
  const delayed = reading('10');

  usage.report('b', {
    ...delayed,
    creditBalance: { ...delayed.creditBalance!, requestStartedAt },
  });

  assert.equal(latest().creditBalance?.amount, '20');
  assert.equal(latest().exhausted![0]!.balance, '10');
  assert.equal(refused(latest(), 'model', at()), true);
  tick();
  usage.report('b', reading('20'));
  assert.equal(refused(latest(), 'model', at()), false);
});

test('a higher balance that is no longer current cannot let a refused runtime back', () => {
  const { usage, latest, tick, at } = exhaustion();

  const denied = (balance: string): AccountReading => ({
    ...credits(balance, { observedAt: at() }),
    creditAccess: { state: 'unavailable', observedAt: at() },
  });

  usage.exhausted('b', '/w');
  tick();
  usage.report('b', denied('10'));
  tick();
  usage.report('b', denied('20'));
  tick(USAGE_CURRENT_MS + 1000);
  usage.report('b', credits(null, { observedAt: at() }));
  assert.equal(refused(latest(), 'model', at()), true);
  tick();
  usage.report('b', credits('20', { observedAt: at() }));
  assert.equal(refused(latest(), 'model', at()), false);
});

test('Codex needs post-refusal permission even when a new window has room', () => {
  const { usage, latest, tick, at } = exhaustion('codex');

  const permitted = (
    allowed: boolean | null,
    percent: number,
  ): AccountReading => ({
    limits: [window('7D', percent, { observedAt: at() })],
    ordinaryUsage: { allowed, observedAt: at() },
  });

  const before = permitted(true, 100);
  tick();
  usage.exhausted('codex', '/w', { window: '7D', resetsAt: at() / 1000 + 1 });
  tick();
  usage.report('codex', { limits: [window('7D', 40, { observedAt: at() })] });
  assert.equal(refused(latest(), 'model', at()), true);
  usage.report('codex', before);
  assert.equal(refused(latest(), 'model', at()), true);

  for (const allowed of [null, false]) {
    tick();
    usage.report('codex', permitted(allowed, 40));
    assert.equal(refused(latest(), 'model', at()), true);
  }

  tick();
  usage.report('codex', permitted(true, 100));
  assert.equal(latest().exhausted, undefined);
  assert.equal(refused(latest(), 'model', at()), false);
});

test('a refusal survives the account first identifying itself and ends with another account', () => {
  const { usage, latest, at } = exhaustion();
  usage.exhausted('b', '/w');
  usage.report('b', { identity: 'first', limits: [] });
  assert.equal(refused(latest(), 'model', at()), true);
  usage.report('b', { identity: 'second', limits: [] });
  assert.equal(latest().exhausted, undefined);
});

test('a balance observed before the account first identifies itself outlasts an older or missing one in the identifying reply', () => {
  for (const replied of ['10', null]) {
    const { usage, latest, tick, at } = exhaustion();
    const requested = at();
    tick();
    usage.report('b', credits('25', { observedAt: at() }));
    tick();

    usage.report('b', {
      ...credits(replied, { observedAt: at(), requestStartedAt: requested }),
      identity: 'first',
    });

    assert.equal(latest().identity, 'first');
    assert.equal(latest().creditBalance?.amount, '25');
  }
});

test("a refusal carried to an account identified before it drops the old account's floor", () => {
  const { usage, latest, tick, at } = exhaustion();

  usage.report('b', {
    identity: 'first',
    limits: [],
    identityObservation: { observedAt: at() },
  });

  tick();
  const switched = at();
  tick();
  usage.exhausted('b', '/w');
  tick();
  usage.report('b', credits('1', { observedAt: at() }));
  tick();

  usage.report('b', {
    ...credits('25', { observedAt: at() }),
    identity: 'second',
    identityObservation: { observedAt: switched },
  });

  assert.equal(latest().exhausted?.[0]?.balance, '25');
  assert.equal(refused(latest(), 'model', at()), true);
  tick();
  usage.report('b', credits('30', { observedAt: at() }));
  assert.equal(refused(latest(), 'model', at()), false);
});

test('an account switch observed before a refusal keeps it, and one observed after drops it', () => {
  const { usage, latest, tick, at } = exhaustion();

  const identify = (identity: string, observedAt: number) =>
    usage.report('b', {
      identity,
      limits: [],
      identityObservation: { observedAt },
    });

  identify('first', at());
  tick();
  const switched = at();
  tick();
  usage.exhausted('b', '/w');
  tick();
  identify('second', switched);
  assert.equal(refused(latest(), 'model', at()), true);
  tick();
  identify('first', at());
  assert.equal(latest().exhausted, undefined);
});

test("a model refusal recovers on its own window's room while a full account window keeps another refusal", () => {
  const { usage, latest, tick, at } = exhaustion('claude');

  const report = (account: number, sonnet?: number) =>
    usage.report('claude', {
      limits: [window('5H', account, { observedAt: at() })],
      modelLimits:
        sonnet === undefined
          ? []
          : [
              {
                ...window('7D', sonnet, { observedAt: at() }),
                model: 'Sonnet',
              },
            ],
    });

  report(20, 20);
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Sonnet' });
  tick();
  usage.exhausted('claude', '/w', { window: '5H' });
  tick();
  report(100, 30);

  assert.deepEqual(
    latest().exhausted?.map(({ limit }) => limit?.window),
    ['5H'],
  );

  tick();
  report(20);
  assert.equal(refused(latest(), 'claude-sonnet-5-5', at()), false);
});

test('a window refusal recovers on its own window while an account window kept from before it still has room', () => {
  const { usage, latest, tick, at } = exhaustion('claude');
  usage.report('claude', { limits: [window('7D', 20, { observedAt: at() })] });
  tick();
  usage.exhausted('claude', '/w', { window: '5H' });
  tick();
  usage.exhausted('claude', '/w', { window: '7D', model: 'Sonnet' });
  tick();
  usage.report('claude', { limits: [window('5H', 30, { observedAt: at() })] });
  assert.equal(refused(latest(), 'claude-opus-5-5', at()), false);
  assert.equal(refused(latest(), 'claude-sonnet-5-5', at()), true);
});

test('a Codex read keeps its balance beside a later rolling update without one, so a top-up past it lets the runtime back', async () => {
  for (const live of [false, true]) {
    const { b, usage, latest, tick, at } = exhaustion('codex');
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    usage.exhausted('codex', '/w');
    const probing = usage.refresh('codex', '/w');
    tick();
    // the read the refusal starts stamps its request after it
    const requestStartedAt = at();
    tick();
    usage.report('codex', credits(null, { observedAt: at() }));
    tick();
    const reply = credits('10', { requestStartedAt, observedAt: at() });

    // a live session delivers its read through a report, while the probe's stays pending
    if (live) usage.report('codex', reply);
    else {
      read.resolve(reply);
      await probing;
    }

    assert.equal(latest().exhausted?.[0]?.balance, '10');
    tick();
    usage.report('codex', credits('15', { observedAt: at() }));
    assert.equal(refused(latest(), undefined, at()), false);
  }
});

test('a Codex read requested before a rolling update without a balance lets the runtime back on the top-up it carries', async () => {
  for (const live of [false, true]) {
    const { b, usage, latest, tick, at } = exhaustion('codex');
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    usage.exhausted('codex', '/w');
    const probing = usage.refresh('codex', '/w');
    tick();
    usage.report('codex', credits('0', { observedAt: at() }));
    tick();
    const requestStartedAt = at();
    tick();
    usage.report('codex', credits(null, { observedAt: at() }));

    usage.report('codex', {
      limits: [window('7D', 100, { observedAt: at() })],
    });

    tick();
    const reply = credits('20', { requestStartedAt, observedAt: at() });

    if (live) usage.report('codex', reply);
    else read.resolve(reply);

    read.resolve({ limits: [] });
    await probing;
    assert.equal(refused(latest(), undefined, at()), false);
    assert.deepEqual(latest().creditBalance, reply.creditBalance);
  }
});

test('an expired Codex balance delivered after a current update without one leaves credits available', async () => {
  for (const live of [false, true]) {
    const { b, usage, latest, at } = exhaustion('codex');
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    const probing = usage.refresh('codex', '/w', { force: true });
    usage.report('codex', credits(null, { observedAt: at() }));

    const { funding, creditBalance } = credits('10', {
      observedAt: at() - 700_000,
    });

    const stale = { limits: [], funding, creditBalance };

    if (live) usage.report('codex', stale);
    else read.resolve(stale);

    read.resolve({ limits: [] });
    await probing;
    assert.equal(creditCapacity(latest(), at()), 'available');
  }
});

test('a Codex balance requested before the floor was last read cannot clear the refusal beside a later update without one', async () => {
  for (const [live, floorBefore] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ]) {
    const { b, usage, latest, tick, at } = exhaustion('codex');
    const read = Promise.withResolvers<AccountReading>();
    b.accountRead = () => read.promise;
    usage.exhausted('codex', '/w');
    const probing = usage.refresh('codex', '/w');
    tick();

    if (floorBefore) usage.report('codex', credits('10', { observedAt: at() }));

    tick();
    const requestStartedAt = at();
    tick();
    usage.report('codex', credits('10', { observedAt: at() }));
    tick();
    usage.report('codex', credits(null, { observedAt: at() }));
    tick();
    const delayed = credits('20', { requestStartedAt, observedAt: at() });

    if (live) usage.report('codex', delayed);
    else {
      read.resolve(delayed);
      await probing;
    }

    assert.equal(refused(latest(), undefined, at()), true);
  }
});

test('a Codex read attempted after its refusal is not repeated for reporting no permission', async () => {
  const { b, usage, tick, at } = exhaustion('codex');
  let reads = 0;

  b.accountRead = async () => {
    reads++;

    return { limits: [] };
  };

  const refusedAt = at();
  usage.exhausted('codex', '/w');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  tick();
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  assert.equal(reads, 3);
});

test('a Codex read attempted with its refusal repeats only when it reports no permission requested after it', async () => {
  for (const permission of [true, false]) {
    const { b, usage, tick, at } = exhaustion('codex');
    const read = Promise.withResolvers<AccountReading>();
    let reads = 0;

    b.accountRead = () => {
      reads++;

      return read.promise;
    };

    usage.exhausted('codex', '/w');
    const recovering = usage.refresh('codex', '/w', { after: at() });
    tick();

    read.resolve({
      limits: [],
      ...(permission && {
        ordinaryUsage: {
          allowed: false,
          observedAt: at(),
          requestStartedAt: at(),
        },
      }),
    });

    await recovering;
    assert.equal(reads, permission ? 1 : 2);
  }
});

test('a delayed reply for an account seen before the current one leaves it and its refusal in place', () => {
  const { usage, latest, tick, at } = exhaustion();
  const requestStartedAt = at();
  tick();

  usage.report('b', {
    identity: 'second',
    identityObservation: { observedAt: at() },
    limits: [],
  });

  usage.exhausted('b', '/w');
  tick();

  usage.report('b', {
    identity: 'first',
    identityObservation: { observedAt: at(), requestStartedAt },
    limits: [],
  });

  assert.equal(latest().identity, 'second');
  assert.equal(refused(latest(), 'model', at()), true);
});

test('an older identity time echoed by the same account cannot let a delayed reply for another account through', () => {
  const { usage, latest, at } = exhaustion();

  const identity = (name: string, observedAt: number): AccountReading => ({
    identity: name,
    identityObservation: { observedAt },
    limits: [],
  });

  usage.report('b', identity('second', at() - 10));
  usage.exhausted('b', '/w');
  usage.report('b', identity('second', at() - 30));
  usage.report('b', identity('first', at() - 20));
  assert.equal(latest().identity, 'second');
  assert.equal(refused(latest(), 'model', at()), true);
});

test('a probe that started before a refusal does not restore the earlier mark', async () => {
  const { b, usage, latest, tick } = exhaustion();
  const read = Promise.withResolvers<AccountReading>();
  let started: AccountReading | undefined;

  b.accountRead = (_, previous) => {
    started = previous;

    return read.promise;
  };

  usage.exhausted('b', '/w');
  const earlier = latest().exhausted;
  tick();
  usage.exhausted('b', '/w');
  const mark = latest().exhausted;
  assert.equal(started!.exhausted, earlier);
  assert.notEqual(mark, earlier);
  read.resolve({ ...started!, limits: [] });
  await usage.refresh('b', '/w');
  assert.equal(latest().exhausted, mark);
});

test('a forced refresh rereads when every account observation arrived late but its request predates the refusal', async () => {
  const { b, usage, latest, tick, at } = exhaustion('codex');
  const before = at();
  tick();
  const refusedAt = at();

  b.accountRead = async () => {
    throw new Error('Initial recovery read failed');
  };

  usage.exhausted('codex', '/w');
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  tick();
  const evidence = { observedAt: at(), requestStartedAt: before };

  const late: AccountReading = {
    limits: [window('7D', 40, evidence)],
    funding: { kind: 'unavailable', ...evidence },
    creditAccess: { state: 'unavailable', ...evidence },
    ordinaryUsage: { allowed: true, ...evidence },
  };

  usage.report('codex', late);
  assert.equal(refused(latest(), undefined, at()), true);

  b.accountRead = async () => ({
    ...late,
    ordinaryUsage: { allowed: true, observedAt: at(), requestStartedAt: at() },
  });

  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  assert.equal(refused(latest(), undefined, at()), false);
});

test('a forced refresh rereads when only the balance was observed before the refusal', async () => {
  const { b, usage, reading, tick, at } = exhaustion('codex');
  usage.report('codex', reading('10'));
  tick();
  const refusedAt = at();

  b.accountRead = async () => {
    throw new Error('Initial recovery read failed');
  };

  usage.exhausted('codex', '/w');
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  tick();
  const fresh = { observedAt: at() };

  usage.report('codex', {
    limits: [window('7D', 40, fresh)],
    funding: { kind: 'credits', available: true, unlimited: false, ...fresh },
    creditAccess: { state: 'available', ...fresh },
    ordinaryUsage: { allowed: false, ...fresh },
  });

  let reads = 0;

  b.accountRead = async () => {
    reads++;

    throw new Error('Recovery read failed');
  };

  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  assert.equal(reads, 1);
});

test('a failed Codex read after a refusal is not repeated for a denial cached before it', async () => {
  const { b, usage, tick, at } = exhaustion('codex');

  usage.report('codex', {
    limits: [],
    ordinaryUsage: { allowed: false, observedAt: at() },
  });

  tick();
  const refusedAt = at();
  let reads = 0;

  b.accountRead = async () => {
    reads++;

    throw new Error('Recovery read failed');
  };

  usage.exhausted('codex', '/w');
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  assert.equal(reads, 1);
});

test('a Codex reply after a refusal that reports no credits needs no reread for the balance kept from before it', async () => {
  const { b, usage, latest, tick, at } = exhaustion('codex');
  usage.report('codex', credits('5', { observedAt: at() }));
  tick();
  const refusedAt = at();

  b.accountRead = async () => {
    throw new Error('Recovery read failed');
  };

  usage.exhausted('codex', '/w');
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  tick();
  const evidence = { observedAt: at(), requestStartedAt: at() };

  usage.report('codex', {
    limits: [window('7D', 40, evidence)],
    funding: { kind: 'unavailable', ...evidence },
    creditAccess: { state: 'unavailable', ...evidence },
    ordinaryUsage: { allowed: false, ...evidence },
  });

  assert.equal(latest().creditBalance?.amount, '5');
  let reads = 0;

  b.accountRead = async () => {
    reads++;

    return { limits: [] };
  };

  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  assert.equal(reads, 0);
});

test('a joined Codex read that started after a refusal retries when its permission was requested before it', async () => {
  const { b, usage, latest, tick, at } = exhaustion('codex');
  const before = at();
  tick();
  const refusedAt = at();

  b.accountRead = async () => {
    throw new Error('Initial recovery read failed');
  };

  usage.exhausted('codex', '/w');
  await usage.refresh('codex', '/w', { force: true, after: refusedAt });
  tick();
  const joined = Promise.withResolvers<AccountReading>();
  let reads = 0;

  b.accountRead = () => {
    reads++;

    return reads === 1
      ? joined.promise
      : Promise.resolve({
          limits: [],
          ordinaryUsage: {
            allowed: true,
            observedAt: at(),
            requestStartedAt: at(),
          },
        });
  };

  const started = usage.refresh('codex', '/w', { force: true });
  const recovering = usage.refresh('codex', '/w', { after: refusedAt });

  joined.resolve({
    limits: [],
    ordinaryUsage: {
      allowed: true,
      observedAt: at(),
      requestStartedAt: before,
    },
  });

  await started;
  assert.equal(refused(latest(), undefined, at()), true);
  await recovering;
  assert.equal(reads, 2);
  assert.equal(refused(latest(), undefined, at()), false);
});

test.each([
  ['included usage', false, false],
  ['unlimited credits', true, true],
] as const)(
  'Codex requires a new request to recover from %s evidence',
  async (_, credits, live) => {
    const { b, usage, latest, tick, at } = exhaustion('codex');
    const native = new CodexAccount();
    const earlier = Promise.withResolvers<unknown>();
    const later = Promise.withResolvers<unknown>();
    const retry = Promise.withResolvers<void>();
    let requests = 0;

    const rpc = {
      request: async (
        _method: string,
        _params: unknown,
        options: { accept?: (value: unknown) => void },
      ) => {
        requests++;

        if (requests === 2) retry.resolve();

        const reply = await (requests === 1 ? earlier : later).promise;
        options.accept?.(reply);

        return reply;
      },
    } as unknown as JsonRpc;

    const result = {
      accountId: 'account',
      ordinaryUsageAllowed: !credits,
      rateLimits: {
        limitId: 'codex',
        credits: credits
          ? { balance: null, hasCredits: true, unlimited: true }
          : null,
        spendControlReached: false,
        rateLimitReachedType: null,
      },
    };

    let started: Promise<void>;

    if (live) {
      let running: Promise<void> | undefined;

      const readAccountUsage = () =>
        (running ??= native
          .read(rpc)
          .then((reading) => usage.report('codex', reading))
          .finally(() => (running = undefined)));

      usage.connected(
        {
          info: { agent: 'codex' },
          readAccountUsage,
        } as AgentSession,
        '/w',
      );

      started = readAccountUsage();
    } else {
      b.accountRead = (_, previous) => probeAccountUsage(rpc, previous);
      started = usage.refresh('codex', '/w', { force: true });
    }

    tick();
    usage.exhausted('codex', '/w');

    const recovering = usage.refresh('codex', '/w', {
      force: true,
      after: at(),
    });

    tick();
    earlier.resolve(result);
    await started;
    assert.equal(refused(latest(), undefined, at()), true);
    const { exhausted, ...observations } = latest();

    const store = new SharedUsageStore(
      join(await scratch('witch-refusal-'), 'usage.json'),
    );

    await store.update(() => ({ codex: observations }));
    const { readings } = await store.read();

    assert.equal(
      refused({ ...readings.codex!, exhausted }, undefined, at()),
      true,
    );

    await retry.promise;
    assert.equal(requests, 2);
    later.resolve(result);
    await recovering;
    assert.equal(refused(latest(), undefined, at()), false);
  },
);

test('a refusal rereads its runtime past the throttle, so a top-up before the next read lets it back', async () => {
  const { b, usage, reading, latest, tick } = exhaustion();
  b.accountReading = reading('20.58');
  await usage.refresh('b', '/w');
  const read = Promise.withResolvers<AccountReading>();
  b.accountRead = () => read.promise;
  tick();
  usage.exhausted('b', '/w');
  tick();
  read.resolve(reading('20.58'));
  await usage.refresh('b', '/w');
  assert.equal(latest().exhausted?.[0]?.balance, '20.58');
  tick();
  usage.report('b', reading('30'));
  assert.equal(latest().exhausted, undefined);
});

/** a familiar-only runtime's source that answers with `balance` and counts its reads. */
function balanceSource(at: () => number) {
  const source = {
    balance: '0.00',
    reads: 0,
    read: async (): Promise<AccountReading> => {
      source.reads++;

      return credits(source.balance, { observedAt: at() });
    },
  };

  return source;
}

test('a registered source is read after a connect and on a refresh, under the attempt throttle', async () => {
  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  const source = balanceSource(Date.now);
  source.balance = '21.87';
  usage.register({ id: 'opencode', read: source.read });
  usage.connected(live('a'), '/w');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.reads, 1);

  assert.equal(
    describeReading('opencode', published.at(-1)!.opencode, Date.now()),
    'opencode 21.87 credits',
  );

  await usage.refresh('opencode', '/w');
  assert.equal(source.reads, 1);
});

test('a source runtime refused while its balance read runs reads again, so a later top-up lets it back', async () => {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  const source = balanceSource(() => at);
  const running = Promise.withResolvers<AccountReading>();

  usage.register({
    id: 'opencode',
    read: () => {
      if (source.reads) return source.read();

      source.reads++;

      return running.promise;
    },
  });

  const reading = usage.refresh('opencode', '/w', { force: true });
  const requestStartedAt = at;
  at += 1000;
  usage.exhausted('opencode', '/w');
  at += 1000;
  running.resolve(credits('0.00', { requestStartedAt, observedAt: at }));
  await reading;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.reads, 2);
  at += 1000;
  source.balance = '20.00';
  await usage.refresh('opencode', '/w', { force: true });
  assert.equal(refused(published.at(-1)!.opencode, undefined, at), false);
});

test('a refusal floor read before a clock rollback gives way to balances read after it', () => {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { usage, published } = readings();

  const reading = (balance: string): AccountReading => ({
    ...credits(balance, { observedAt: at }),
    limits: [window('7D', 100, { observedAt: at })],
  });

  const refusedAt = at;
  usage.exhausted('b', '/w');
  at = refusedAt + 3_600_000;
  usage.report('b', reading('10'));
  at = refusedAt + 1000;
  usage.report('b', reading('10'));
  at += 1000;
  usage.report('b', reading('15'));
  assert.equal(refused(published.at(-1)!.b, undefined, at), false);
});

test('after a clock rollback a balance read before the floor stays below it, and the next balance read restarts the floor', () => {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { usage, published } = readings();
  const latest = () => published.at(-1)!.b!;
  const refusedAt = at;
  usage.exhausted('b', '/w');
  at = refusedAt + 2000;
  usage.report('b', credits('20', { observedAt: at }));
  at = refusedAt + 4000;

  usage.report(
    'b',
    credits('10', { requestStartedAt: refusedAt + 1000, observedAt: at }),
  );

  at = refusedAt + 3000;
  assert.equal(refused(latest(), 'model', at), true);
  assert.equal(creditCapacity(latest(), at), 'unavailable');
  usage.report('b', { limits: [] });
  assert.equal(latest().exhausted?.[0]?.balance, '10');
  at += 500;
  usage.report('b', credits('20', { observedAt: at }));
  assert.equal(refused(latest(), 'model', at), true);
  at += 500;
  usage.report('b', credits('25', { observedAt: at }));
  assert.equal(refused(latest(), 'model', at), false);
});

test('a Codex update after a clock rollback cannot restore an echoed permission a later denial replaced', () => {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { usage, published } = readings('codex');
  const granted = { allowed: true, observedAt: now + 6000 };
  at = now + 6000;
  usage.report('codex', { limits: [], ordinaryUsage: granted });
  at = now + 7000;

  usage.report('codex', {
    limits: [],
    ordinaryUsage: { allowed: false, observedAt: at },
  });

  at = now + 5000;
  usage.exhausted('codex', '/w');

  usage.report('codex', {
    limits: [window('5H', 10, { observedAt: at })],
    ordinaryUsage: granted,
  });

  at = now + 6001;
  assert.equal(refused(published.at(-1)!.codex, 'model', at), true);
});

test('a source runtime refused for its credits stays out at the same balance and comes back once the balance rises', async (t) => {
  let at = now;
  vi.spyOn(Date, 'now').mockImplementation(() => at);

  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  const source = balanceSource(() => at);
  usage.register({ id: 'opencode', read: source.read });
  const latest = () => published.at(-1)!.opencode;
  usage.exhausted('opencode', '/w');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.reads, 1);
  assert.equal(refused(latest(), undefined, at), true);
  at += 1000;
  await usage.refresh('opencode', '/w', { force: true });
  assert.equal(refused(latest(), undefined, at), true);
  at += 1000;
  source.balance = '20.00';
  await usage.refresh('opencode', '/w', { force: true });
  assert.equal(source.reads, 3);
  assert.equal(refused(latest(), undefined, at), false);
});

test('Codex window headroom cannot clear a refusal without positive included permission', async () => {
  const published: Record<string, AccountReading>[] = [];
  const usage = new AccountUsage([], (accounts) => published.push(accounts));
  let observedAt = now;
  vi.spyOn(Date, 'now').mockImplementation(() => observedAt);

  try {
    usage.exhausted('codex', '/w');

    for (const allowed of [undefined, null, false, true]) {
      observedAt++;

      usage.report('codex', {
        limits: [window('7D', 40, { observedAt })],
        ...(allowed !== undefined && {
          ordinaryUsage: { allowed, observedAt },
        }),
      });

      const account = published.at(-1)!.codex!;
      assert.equal(Boolean(account.exhausted), allowed !== true);
      assert.equal(refused(account, undefined, observedAt), allowed !== true);
    }
  } finally {
    await usage.close({});
    vi.restoreAllMocks();
  }
});

test('a pending background switch records a second, independently scoped refusal', async () => {
  const { coordinator, claude, codex } = await switchFixture();
  const emit = claude.sessions.at(-1)!.options.onEvent;

  try {
    await coordinator.send('Start the task');
    emit({ type: 'running', running: true });
    emit({ type: 'exhausted', limit: { window: '7D', model: 'Fable' } });

    assert.equal(
      refused(
        coordinator.snapshot.accounts.claude,
        'claude-opus-5-5',
        Date.now(),
      ),
      false,
    );

    emit({ type: 'exhausted', limit: { window: '5H' } });
    const account = coordinator.snapshot.accounts.claude;
    const at = Date.now();

    assert.deepEqual(
      activeRefusals(account, 'claude-fable-5-2', at).map(({ limit }) => limit),
      [{ window: '5H' }, { window: '7D', model: 'Fable' }],
    );

    assert.deepEqual(
      activeRefusals(account, 'claude-opus-5-5', at).map(({ limit }) => limit),
      [{ window: '5H' }],
    );

    assert.equal(codex.inputs.length, 0);
  } finally {
    emit({ type: 'running', running: false });
    await coordinator.close();
  }
});
