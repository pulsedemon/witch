import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { openLocked } from '../../../src/persistence/lock.js';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import type { AccountReading, Limit } from '../../../src/agents/types.js';
import { accountReading } from '../../../src/agents/claude/usage.js';
import { CodexAccount } from '../../../src/agents/codex/limits.js';
import { mergeShared } from '../../../src/core/runtime/shared-usage.js';
import {
  AccountUsage,
  refused,
  USAGE_CURRENT_MS,
} from '../../../src/core/runtime/usage.js';
import { SharedUsageStore } from '../../../src/persistence/account-usage.js';
import { FixtureAgent } from '../../fixtures/agent.js';
import { scratch } from '../../fixtures/scratch.js';

const limit = (window: string, percent: number, observedAt: number): Limit => ({
  window,
  percent,
  observedAt,
});

const percents = (reading: { limits: readonly Limit[] } | undefined) =>
  reading?.limits.map(({ window, percent }) => `${window} ${percent}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

/** a session's readings shared through `dir`; `settled` waits for the file reads and writes it has started. */
async function session(dir: string, runtime = 'b') {
  const agent = new FixtureAgent(runtime);
  const published: Record<string, AccountReading>[] = [];

  const usage = new AccountUsage(
    [{ adapter: agent, executable: runtime }],
    (accounts) => published.push(accounts),
  );

  const store = new SharedUsageStore(join(dir, 'usage.json'));
  const calls: Promise<unknown>[] = [];
  const read = store.read.bind(store);
  const update = store.update.bind(store);
  const failures: Error[] = [];

  store.read = () => {
    const call = read();
    calls.push(call);

    return call;
  };

  store.update = (merge) => {
    const failure = failures.shift();
    const call = failure ? Promise.reject(failure) : update(merge);
    calls.push(call);

    return call;
  };

  usage.share(store);

  const settled = async () => {
    for (let index = 0; index < calls.length; index++)
      await calls[index]!.catch(() => {});

    // the sharing loop's own handlers run after the calls it awaited
    await new Promise((resolve) => setImmediate(resolve));
  };

  await settled();

  return {
    agent,
    usage,
    published,
    calls,
    settled,
    failures,
    latest: () => published.at(-1)?.[runtime],
  };
}

type Session = Awaited<ReturnType<typeof session>>;

async function tick(...sessions: Session[]) {
  vi.advanceTimersByTime(2000);

  for (const each of sessions) await each.settled();
}

async function shared(dir: string) {
  return JSON.parse(await readFile(join(dir, 'usage.json'), 'utf8')) as Record<
    string,
    AccountReading
  >;
}

test('a newer window from another process replaces an older one, and an older or tied one does not', () => {
  const merged = mergeShared(
    {
      limits: [limit('5H', 10, 100), limit('7D', 20, 100), limit('1H', 1, 300)],
    },
    {
      limits: [
        limit('5H', 30, 200),
        limit('7D', 40, 100),
        limit('1H', 2, 200),
        limit('1D', 5, 50),
      ],
    },
  );

  assert.deepEqual(percents(merged), ['5H 30', '7D 20', '1H 1', '1D 5']);
});

test('a native slot from another process replaces its own earlier window before a slot-less one with its label', () => {
  const legacy = limit('7D', 5, 100);
  const weekly = { ...limit('7D', 10, 300), slot: 'primary' as const };

  const merged = mergeShared(
    {
      limits: [legacy, { ...limit('30M', 100, 200), slot: 'primary' }],
    },
    { limits: [weekly] },
  );

  assert.deepEqual(merged.limits, [legacy, weekly]);
});

test('a slot-less window from another process outlives native slots observed before it, not ones observed after', () => {
  const base = {
    limits: [
      { ...limit('1H', 5, 200), slot: 'primary' as const },
      { ...limit('1D', 5, 200), slot: 'secondary' as const },
    ],
  };

  assert.deepEqual(
    percents(mergeShared(base, { limits: [limit('7D', 100, 300)] })),
    ['1H 5', '1D 5', '7D 100'],
  );

  assert.equal(mergeShared(base, { limits: [limit('7D', 100, 100)] }), base);
});

test('an empty window list from another process clears nothing, and a reading with nothing newer comes back as it was', () => {
  const base = { limits: [limit('7D', 20, 100)] };
  assert.equal(mergeShared(base, { limits: [] }), base);
  assert.equal(mergeShared(base, { limits: [limit('7D', 99, 50)] }), base);
});

test('included-usage permission comes from the side with the newer observation, and an absent one keeps the other', () => {
  const base = {
    limits: [],
    ordinaryUsage: { allowed: false, observedAt: 100 },
  };

  assert.deepEqual(
    mergeShared(base, {
      limits: [],
      ordinaryUsage: { allowed: true, observedAt: 200 },
    }).ordinaryUsage,
    { allowed: true, observedAt: 200 },
  );

  assert.equal(
    mergeShared(base, {
      limits: [],
      ordinaryUsage: { allowed: true, observedAt: 50 },
    }),
    base,
  );

  assert.equal(mergeShared(base, { limits: [] }), base);
});

test('a Codex balance survives a rolling update and clears a peer refusal through the shared file', async () => {
  const dir = await scratch('shared-usage-');
  const writer = await session(dir, 'codex');
  const peer = await session(dir, 'codex');
  const account = new CodexAccount();
  const funding = { hasCredits: true, unlimited: false };
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  const reportBalance = (balance: string) =>
    writer.usage.report(
      'codex',
      account.update(
        {
          credits: { ...funding, balance },
          spendControlReached: false,
          rateLimitReachedType: null,
        },
        true,
      ),
    );

  try {
    peer.usage.exhausted('codex', '/w');
    await peer.usage.refresh('codex', '/w');
    clock.mockReturnValue(now + 1000);
    reportBalance('10');
    await tick(writer, peer);
    await tick(writer, peer);
    assert.equal(peer.latest()?.exhausted?.[0]?.balance, '10');
    clock.mockReturnValue(now + 2000);
    reportBalance('20');
    clock.mockReturnValue(now + 3000);
    writer.usage.report('codex', account.update({ credits: funding }));
    const balance = { amount: '20', observedAt: now + 2000 };
    assert.equal(writer.latest()?.funding?.observedAt, now + 3000);
    assert.deepEqual(writer.latest()?.creditBalance, balance);
    await tick(writer, peer);
    await tick(writer, peer);
    assert.deepEqual(peer.latest()?.creditBalance, balance);
    assert.equal(peer.latest()?.exhausted, undefined);
  } finally {
    clock.mockRestore();
    await Promise.all([writer.usage.close({}), peer.usage.close({})]);
  }
});

/** a credits reading whose spending access defaults to denied. */
const credits = (
  amount: string | undefined,
  at: number,
  requestStartedAt = at,
  access: 'available' | 'unavailable' = 'unavailable',
): AccountReading => {
  const evidence = { requestStartedAt, observedAt: at };

  return {
    limits: [],
    funding: {
      kind: 'credits',
      available: true,
      unlimited: false,
      ...evidence,
    },
    ...(amount !== undefined && {
      creditBalance: { amount, ...evidence },
    }),
    creditAccess: { state: access, ...evidence },
  };
};

test('a delayed shared balance equal to the floor holds a refusal against a local balance read before it', async () => {
  const dir = await scratch('shared-usage-');
  const peer = await session(dir);
  const writer = await session(dir);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    peer.usage.exhausted('b', '/w');
    await peer.usage.refresh('b', '/w');
    clock.mockReturnValue(now + 1000);
    peer.usage.report('b', credits('10', now + 1000));
    clock.mockReturnValue(now + 3000);
    peer.usage.report('b', credits('20', now + 3000));
    clock.mockReturnValue(now + 4000);
    writer.usage.report('b', credits('10', now + 4000, now + 2000));
    // the peer reads the file before its own writes land
    peer.failures.push(new Error('locked'), new Error('locked'));
    await tick(writer, peer);
    await tick(writer, peer);
    assert.equal(peer.latest()?.creditBalance?.amount, '20');
    clock.mockReturnValue(now + 5000);

    peer.usage.report(
      'b',
      credits(undefined, now + 5000, now + 5000, 'available'),
    );

    assert.equal(refused(peer.latest(), 'model', now + 5000), true);
    clock.mockReturnValue(now + 6000);
    peer.usage.report('b', credits('20', now + 6000, now + 6000, 'available'));
    assert.equal(refused(peer.latest(), 'model', now + 6000), false);
  } finally {
    clock.mockRestore();
    await Promise.all([writer.usage.close({}), peer.usage.close({})]);
  }
});

test("another account's older balance in the shared file does not lower a refusal's floor", async () => {
  const dir = await scratch('shared-usage-');
  const peer = await session(dir);
  const writer = await session(dir);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    peer.usage.report('b', {
      ...credits('10', now),
      identity: 'first',
      identityObservation: { observedAt: now },
    });

    clock.mockReturnValue(now + 1000);
    peer.usage.exhausted('b', '/w');
    await peer.usage.refresh('b', '/w');
    clock.mockReturnValue(now + 2000);
    peer.usage.report('b', credits('10', now + 2000));
    clock.mockReturnValue(now + 3000);

    writer.usage.report('b', {
      ...credits('1', now + 3000),
      identity: 'second',
      identityObservation: { observedAt: now - 1000 },
    });

    peer.failures.push(new Error('locked'), new Error('locked'));
    await tick(writer, peer);
    await tick(writer, peer);
    assert.equal(peer.latest()?.exhausted?.[0]?.balance, '10');
    clock.mockReturnValue(now + 4000);
    peer.usage.report('b', credits('5', now + 4000, now + 4000, 'available'));
    assert.equal(refused(peer.latest(), 'model', now + 4000), true);
  } finally {
    clock.mockRestore();
    await Promise.all([writer.usage.close({}), peer.usage.close({})]);
  }
});

test("another runtime's shared update does not make a failed Codex read after a refusal repeat", async () => {
  const dir = await scratch('shared-usage-');
  const peer = await session(dir, 'codex');
  const writer = await session(dir, 'codex');
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    peer.usage.report('codex', {
      limits: [],
      ordinaryUsage: { allowed: false, observedAt: now },
    });

    await tick(writer, peer);
    const read = Promise.withResolvers<AccountReading>();
    let reads = 0;

    peer.agent.accountRead = () => {
      reads++;

      return read.promise;
    };

    clock.mockReturnValue(now + 1000);
    peer.usage.exhausted('codex', '/w');

    const recovering = peer.usage.refresh('codex', '/w', {
      force: true,
      after: now + 1000,
    });

    writer.usage.report('claude', { limits: [limit('5H', 10, now + 1000)] });
    await tick(writer, peer);
    await tick(writer, peer);
    assert.deepEqual(percents(peer.published.at(-1)?.claude), ['5H 10']);
    read.reject(new Error('Recovery read failed'));
    await recovering;
    assert.equal(reads, 1);
  } finally {
    clock.mockRestore();
    await Promise.all([writer.usage.close({}), peer.usage.close({})]);
  }
});

test("a switch adopted from the shared file drops the old account's refusal floor", async () => {
  const dir = await scratch('shared-usage-');
  const peer = await session(dir);
  const writer = await session(dir);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    peer.usage.report('b', {
      identity: 'first',
      limits: [],
      identityObservation: { observedAt: now },
    });

    clock.mockReturnValue(now + 2000);
    peer.usage.exhausted('b', '/w');
    await peer.usage.refresh('b', '/w');
    clock.mockReturnValue(now + 3000);
    peer.usage.report('b', credits('1', now + 3000));
    clock.mockReturnValue(now + 4000);

    writer.usage.report('b', {
      ...credits('25', now + 4000, now + 4000, 'available'),
      identity: 'second',
      identityObservation: { observedAt: now + 1000 },
    });

    peer.failures.push(new Error('locked'), new Error('locked'));
    await tick(writer, peer);
    await tick(writer, peer);
    assert.equal(peer.latest()?.identity, 'second');
    assert.equal(peer.latest()?.exhausted?.[0]?.balance, '25');
    assert.equal(refused(peer.latest(), 'model', now + 4000), true);
  } finally {
    clock.mockRestore();
    await Promise.all([writer.usage.close({}), peer.usage.close({})]);
  }
});

test('per-model windows come from the side with the newer one, and an absent list keeps the other', () => {
  const older = [{ ...limit('7D', 10, 100), model: 'Fable' }];
  const newer = [{ ...limit('7D', 60, 200), model: 'Fable' }];
  const base = { limits: [], modelLimits: older };

  assert.equal(
    mergeShared(base, { limits: [], modelLimits: newer }).modelLimits,
    newer,
  );

  assert.equal(mergeShared(base, { limits: [] }).modelLimits, older);

  assert.equal(
    mergeShared(
      { limits: [], modelLimits: newer },
      { limits: [], modelLimits: older },
    ).modelLimits,
    newer,
  );
});

test('a newer explicit model-list clear reaches a peer and survives replay of the old list', async () => {
  const dir = await scratch('shared-usage-');
  const old = Date.now() - 1000;
  const first = await session(dir);
  const second = await session(dir);

  const reading = {
    limits: [],
    modelLimits: [{ ...limit('7D', 100, old), model: 'Sonnet' }],
    modelLimitsObservedAt: old,
  };

  try {
    first.usage.report('b', reading);
    await tick(first, second);
    await tick(first, second);
    assert.deepEqual(second.latest()?.modelLimits, reading.modelLimits);

    first.usage.report('b', {
      limits: [],
      modelLimits: [],
      modelLimitsObservedAt: old + 500,
    });

    await tick(first, second);
    await tick(first, second);
    assert.deepEqual(second.latest()?.modelLimits, []);
    second.usage.report('b', reading);
    assert.deepEqual(second.latest()?.modelLimits, []);
  } finally {
    await Promise.all([first.usage.close({}), second.usage.close({})]);
  }
});

test.each(['new', 'old', undefined])(
  'a probe begun under an old account only applies to the shared new account when it identifies that account (%s)',
  async (identity) => {
    const identified = identity === 'new';
    const dir = await scratch('shared-usage-');
    const reader = await session(dir);
    const now = Date.now();
    const old = { requestStartedAt: now - 4000, observedAt: now - 3000 };
    const other = { requestStartedAt: now - 2000, observedAt: now - 1000 };
    const fresh = { requestStartedAt: now - 1500, observedAt: now };
    const reply = Promise.withResolvers<AccountReading>();

    reader.usage.report('b', {
      limits: [],
      identity: 'old',
      identityObservation: old,
    });

    await tick(reader);
    reader.agent.accountRead = () => reply.promise;
    const refreshing = reader.usage.refresh('b', '/w', { force: true });
    const file = new SharedUsageStore(join(dir, 'usage.json'));

    try {
      await file.update(() => ({
        b: {
          limits: [],
          identity: 'new',
          identityObservation: other,
          ordinaryUsage: { allowed: true, ...other },
        },
      }));

      await tick(reader);
      assert.equal(reader.latest()?.identity, 'new');

      reply.resolve({
        limits: [],
        ...(identity && {
          identity,
          identityObservation: identified ? fresh : old,
        }),
        ordinaryUsage: { allowed: false, ...fresh },
      });

      await refreshing;
      assert.equal(reader.latest()?.ordinaryUsage?.allowed, !identified);
    } finally {
      reply.resolve({ limits: [] });
      await reader.usage.close({});
    }
  },
);

test('an empty probe reply after a clock rollback clears a window a shared update repaired while it ran', async () => {
  const dir = await scratch('shared-usage-');
  const reader = await session(dir);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
  const reply = Promise.withResolvers<AccountReading>();

  try {
    reader.usage.report('b', { limits: [limit('7D', 30, now + 60_000)] });
    reader.agent.accountRead = () => reply.promise;
    const refreshing = reader.usage.refresh('b', '/w', { force: true });
    clock.mockReturnValue(now);

    await new SharedUsageStore(join(dir, 'usage.json')).update(() => ({
      b: { limits: [], ordinaryUsage: { allowed: true, observedAt: now } },
    }));

    await tick(reader);
    reply.resolve({ limits: [] });
    await refreshing;
    assert.deepEqual(reader.latest()?.limits, []);
  } finally {
    clock.mockRestore();
    reply.resolve({ limits: [] });
    await reader.usage.close({});
  }
});

test.each(['before', 'after', 'untimed'] as const)(
  'a shared account switch keeps a local refusal recorded after the switch was observed, and drops one recorded before it or with no time (%s)',
  async (switched) => {
    const dir = await scratch('shared-usage-');
    const reader = await session(dir);

    reader.usage.report('b', {
      limits: [],
      identity: 'first',
      ...(switched !== 'untimed' && {
        identityObservation: { observedAt: Date.now() - 3000 },
      }),
    });

    await tick(reader);
    const file = new SharedUsageStore(join(dir, 'usage.json'));

    try {
      // the refusal lands in the past, so a switch observed after it is not future-dated
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 2000);
      reader.usage.exhausted('b', '/w');
      clock.mockRestore();
      const { at } = reader.latest()!.exhausted![0]!;

      await file.update(() => ({
        b: {
          limits: [],
          identity: 'second',
          ...(switched !== 'untimed' && {
            identityObservation: {
              observedAt: switched === 'before' ? at - 1 : at + 1,
            },
          }),
        },
      }));

      await tick(reader);
      assert.equal(reader.latest()?.identity, 'second');

      assert.equal(
        reader.latest()?.exhausted?.length ?? 0,
        switched === 'before' ? 1 : 0,
      );
    } finally {
      await reader.usage.close({});
    }
  },
);

test('a reading without an identity merges into an identified one, and another identity replaces it only when not older', () => {
  const base = { identity: 'first', limits: [limit('7D', 20, 100)] };
  const anonymous = mergeShared(base, { limits: [limit('7D', 30, 200)] });
  assert.equal(anonymous.identity, 'first');
  assert.deepEqual(percents(anonymous), ['7D 30']);

  const other = {
    identity: 'second',
    limits: [limit('5H', 70, 100)],
  };

  assert.equal(mergeShared(base, other), other);

  assert.equal(
    mergeShared(base, { ...other, limits: [limit('5H', 70, 99)] }),
    base,
  );
});

test('an older account request cannot replace a newer identity even if it finishes later', async () => {
  const dir = await scratch('shared-usage-');
  const store = new SharedUsageStore(join(dir, 'usage.json'));
  const now = Date.now();

  const current = {
    limits: [],
    identity: 'current',
    identityObservation: {
      requestStartedAt: now - 2000,
      observedAt: now - 1000,
    },
  };

  const old = {
    limits: [limit('7D', 20, now)],
    identity: 'old',
    identityObservation: { requestStartedAt: now - 3000, observedAt: now },
  };

  await store.update(() => ({ b: current }));
  const reader = await session(dir);

  try {
    reader.usage.exhausted('b', '/w');
    reader.usage.report('b', old);
    assert.equal(reader.latest()?.identity, current.identity);
    assert.equal(reader.latest()?.exhausted?.length, 1);
    await store.update((readings) => ({ b: mergeShared(readings.b, old) }));
    assert.deepEqual((await store.read()).readings.b, current);
  } finally {
    await reader.usage.close({});
  }
});

test("a reading one session records reaches another's accounts after a tick, without its refusal mark", async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const observedAt = Date.now();
  const ordinaryUsage = { allowed: true, observedAt };
  first.agent.accountReading = { limits: [limit('7D', 42, observedAt)] };

  first.usage.report('b', {
    limits: [limit('7D', 42, observedAt)],
    ordinaryUsage,
  });

  first.usage.exhausted('b', '/w');
  await first.settled();
  await tick(first, second);
  await tick(first, second);
  assert.deepEqual(percents(second.latest()), ['7D 42']);
  assert.deepEqual(second.latest()!.ordinaryUsage, ordinaryUsage);
  assert.equal(second.latest()!.exhausted, undefined);
  assert.notEqual(first.latest()!.exhausted, undefined);
  assert.equal('exhausted' in (await shared(dir)).b!, false);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('a reading already shared is published before the first refresh decides to read', async () => {
  const dir = await scratch('shared-usage-');
  const observedAt = Date.now();

  await new SharedUsageStore(join(dir, 'usage.json')).update(() => ({
    b: {
      limits: [limit('7D', 55, observedAt)],
      funding: { kind: 'unavailable', observedAt },
    },
  }));

  const agent = new FixtureAgent('b');
  const published: Record<string, AccountReading>[] = [];

  const usage = new AccountUsage(
    [{ adapter: agent, executable: 'b' }],
    (accounts) => published.push(accounts),
  );

  usage.share(new SharedUsageStore(join(dir, 'usage.json')));
  await usage.refresh('b', '/w');
  assert.deepEqual(percents(published.at(-1)?.b), ['7D 55']);
  assert.equal(agent.accountReads.length, 0);
  await usage.close({});
});

test('replaying a local model window keeps membership from a newer shared list', async () => {
  const dir = await scratch('shared-usage-');
  const now = Date.now();
  const fable = { ...limit('7D', 20, now - 5000), model: 'Fable' };
  const sonnet = { ...limit('7D', 100, now - 1000), model: 'Sonnet' };
  const local = { ...fable, percent: 30, observedAt: now - 3000 };

  await new SharedUsageStore(join(dir, 'usage.json')).update(() => ({
    b: { limits: [], modelLimits: [fable, sonnet] },
  }));

  const reader = await session(dir);
  const report = { limits: [], modelLimits: [local] };

  try {
    reader.usage.report('b', report);
    assert.deepEqual(reader.latest()?.modelLimits, [local, sonnet]);
    reader.usage.report('b', report);
    assert.deepEqual(reader.latest()?.modelLimits, [local, sonnet]);
  } finally {
    await reader.usage.close({});
  }
});

test('a delayed account reply cannot supersede a later native request through shared usage', async () => {
  const dir = await scratch('shared-usage-');
  const store = new SharedUsageStore(join(dir, 'usage.json'));
  const now = Date.now();

  const deniedAt = {
    requestStartedAt: now - 2000,
    observedAt: now - 1000,
  };

  const delayedAt = {
    requestStartedAt: now - 3000,
    observedAt: now,
  };

  const denial: AccountReading = {
    limits: [],
    ordinaryUsage: { allowed: false, ...deniedAt },
    funding: { kind: 'unavailable', ...deniedAt },
    creditAccess: { state: 'unavailable', ...deniedAt },
  };

  const stale: AccountReading = {
    limits: [],
    ordinaryUsage: { allowed: true, ...delayedAt },
    funding: {
      kind: 'credits',
      available: true,
      unlimited: false,
      ...delayedAt,
    },
    creditBalance: { amount: '50', ...delayedAt },
    creditAccess: { state: 'available', ...delayedAt },
  };

  await store.update(() => ({ b: denial }));

  await store.update((current) => ({
    b: mergeShared(current.b, stale),
  }));

  const reader = await session(dir);
  const expected = { ...denial, creditBalance: stale.creditBalance };

  try {
    assert.deepEqual(reader.latest(), expected);
    reader.usage.report('b', stale);
    assert.deepEqual(reader.latest(), expected);

    const later = {
      allowed: true,
      requestStartedAt: now - 500,
      observedAt: now,
    };

    reader.usage.report('b', { limits: [], ordinaryUsage: later });
    assert.deepEqual(reader.latest()?.ordinaryUsage, later);
  } finally {
    await reader.usage.close({});
  }
});

test('a future shared observation is repaired once and does not beat a fresh denial', async () => {
  const dir = await scratch('shared-usage-');
  const file = join(dir, 'usage.json');
  const now = Date.now();
  const ahead = now + USAGE_CURRENT_MS;

  const future: AccountReading = {
    limits: [limit('7D', 64, ahead)],
    creditBalance: { amount: '50', observedAt: ahead },
    ordinaryUsage: { allowed: true, observedAt: ahead },
  };

  const denial: AccountReading = {
    limits: [],
    ordinaryUsage: { allowed: false, observedAt: now },
  };

  await writeFile(file, JSON.stringify({ b: future }));
  const late = await session(dir);

  try {
    assert.deepEqual(late.latest()?.ordinaryUsage, {
      allowed: true,
      observedAt: 0,
    });

    assert.deepEqual(late.latest()?.creditBalance, {
      amount: '50',
      observedAt: 0,
    });

    assert.equal((await shared(dir)).b?.ordinaryUsage?.observedAt, 0);
    // recreate a clock jump after intake, so the write must repair under its own lock too
    await writeFile(file, JSON.stringify({ b: future }));
    late.usage.report('b', denial);
    await tick(late);

    assert.deepEqual(
      (await shared(dir)).b?.ordinaryUsage,
      denial.ordinaryUsage,
    );
  } finally {
    await late.usage.close({});
  }
});

test('an explicit account-wide window clear persists across sessions and sparse reads', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const at = Date.now() - 3000;
  const old = { limits: [limit('7D', 20, at)] };

  try {
    first.usage.report('b', old);
    await tick(first, second);
    await tick(first, second);
    assert.deepEqual(percents(second.latest()), ['7D 20']);
    first.usage.report('b', { limits: [], limitsClearedAt: at + 1000 });
    await tick(first, second);
    await tick(first, second);
    assert.deepEqual(second.latest()?.limits, []);
    second.usage.report('b', old);
    assert.deepEqual(second.latest()?.limits, []);
    second.usage.report('b', { limits: [limit('7D', 35, at + 2000)] });
    await tick(second, first);
    await tick(second, first);
    assert.deepEqual(percents(first.latest()), ['7D 35']);
    second.usage.report('b', { limits: [], limitsClearedAt: at + 1000 });
    assert.deepEqual(percents(second.latest()), ['7D 35']);
  } finally {
    await Promise.all([first.usage.close({}), second.usage.close({})]);
  }
});

test('an older local report leaves a newer shared reading in place', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const observedAt = Date.now();
  const funding = { kind: 'unavailable' as const, observedAt };
  const modelLimits = [{ ...limit('7D', 80, observedAt), model: 'Fable' }];

  first.usage.report('b', {
    limits: [limit('7D', 70, observedAt)],
    modelLimits,
    funding,
  });

  await tick(first, second);
  await tick(first, second);

  second.usage.report('b', {
    limits: [limit('7D', 10, observedAt - 1000)],
    modelLimits: [{ ...limit('7D', 5, observedAt - 1000), model: 'Fable' }],
    funding: { kind: 'unavailable', observedAt: observedAt - 1000 },
  });

  assert.deepEqual(percents(second.latest()), ['7D 70']);
  assert.equal(second.latest()!.modelLimits![0]!.percent, 80);
  assert.equal(second.latest()!.funding!.observedAt, observedAt);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('a delayed local reply requested before a shared full window leaves it in place', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const at = Date.now() - 1000;

  first.usage.report('b', {
    limits: [{ ...limit('7D', 100, at), requestStartedAt: at }],
  });

  await tick(first, second);
  await tick(first, second);

  second.usage.report('b', {
    limits: [{ ...limit('7D', 40, at + 10), requestStartedAt: at - 10 }],
  });

  assert.deepEqual(percents(second.latest()), ['7D 100']);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('an explicit Claude clear removes shared windows and model windows in every process', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const observedAt = Date.now() - 1000;

  first.usage.report('b', {
    limits: [limit('7D', 70, observedAt)],
    modelLimits: [{ ...limit('7D', 80, observedAt), model: 'Fable' }],
  });

  await tick(first, second);
  await tick(first, second);
  assert.deepEqual(percents(second.latest()), ['7D 70']);

  first.usage.report(
    'b',
    accountReading(
      { rate_limits_available: false, rate_limits: null },
      first.latest()!,
    ),
  );

  await tick(first, second);
  await tick(first, second);
  assert.deepEqual(percents(second.latest()), []);
  assert.deepEqual(second.latest()!.modelLimits, []);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

for (const during of ['report', 'probe'] as const)
  test(`a newer model list from a ${during} keeps a newer shared sample of a window it retained`, async () => {
    const dir = await scratch('shared-usage-');
    const first = await session(dir);
    const second = await session(dir);
    const at = Date.now() - 1000;
    const read = Promise.withResolvers<AccountReading>();
    second.agent.accountRead = () => read.promise;
    const probe = during === 'probe' && second.usage.refresh('b', '/w');

    first.usage.report('b', {
      limits: [limit('7D', 70, at)],
      modelLimits: [{ ...limit('7D', 100, at), model: 'Fable' }],
    });

    await tick(first, second);
    await tick(first, second);

    const retained: AccountReading = {
      limits: [limit('7D', 70, at + 1)],
      modelLimits: [
        { ...limit('7D', 30, at - 1000), model: 'Fable' },
        { ...limit('7D', 10, at + 1), model: 'Opus' },
      ],
      modelLimitsObservedAt: at + 1,
    };

    if (probe) {
      read.resolve(retained);
      await probe;
    } else second.usage.report('b', retained);

    const models = () =>
      second
        .latest()!
        .modelLimits!.map((entry) => `${entry.model} ${entry.percent}`);

    assert.deepEqual(models(), ['Fable 100', 'Opus 10']);
    second.usage.report('b', { ...retained, modelLimitsObservedAt: at + 2 });
    assert.deepEqual(models(), ['Fable 100', 'Opus 10']);
    await Promise.all([first.usage.close({}), second.usage.close({})]);
  });

test('a local reply with the same request time as a shared full window leaves it in place', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const at = Date.now() - 1000;

  first.usage.report('b', {
    limits: [{ ...limit('7D', 100, at + 20), requestStartedAt: at + 10 }],
  });

  await tick(first, second);
  await tick(first, second);

  second.usage.report('b', {
    limits: [{ ...limit('7D', 40, at + 30), requestStartedAt: at + 10 }],
  });

  assert.deepEqual(percents(second.latest()), ['7D 100']);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('a delayed window observed before an adopted clear stays cleared, even beside an older echoed clear', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const at = Date.now() - 1000;
  first.usage.report('b', { limits: [limit('7D', 70, at)] });
  await tick(first, second);
  await tick(first, second);

  first.usage.report(
    'b',
    accountReading(
      { rate_limits_available: false, rate_limits: null },
      first.latest()!,
    ),
  );

  await tick(first, second);
  await tick(first, second);
  second.usage.report('b', { limits: [limit('7D', 40, at + 1)] });
  assert.deepEqual(percents(second.latest()), []);

  second.usage.report('b', {
    limits: [limit('7D', 40, at + 2)],
    limitsClearedAt: at,
  });

  assert.deepEqual(percents(second.latest()), []);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('an empty model list reported after a shared one clears it locally', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const observedAt = Date.now() - 1000;

  first.usage.report('b', {
    limits: [limit('7D', 70, observedAt)],
    modelLimits: [{ ...limit('7D', 80, observedAt), model: 'Fable' }],
  });

  await tick(first, second);
  await tick(first, second);

  second.usage.report('b', {
    limits: [limit('7D', 70, observedAt + 1)],
    modelLimits: [],
    modelLimitsObservedAt: observedAt + 1,
  });

  assert.deepEqual(second.latest()!.modelLimits, []);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('a probe result newer than a reading shared during the probe replaces it', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const observedAt = Date.now() - 2000;
  const read = Promise.withResolvers<AccountReading>();
  second.agent.accountRead = () => read.promise;
  const probe = second.usage.refresh('b', '/w');

  first.usage.report('b', {
    limits: [limit('7D', 30, observedAt)],
    funding: { kind: 'unavailable', observedAt },
  });

  await tick(first, second);
  await tick(first, second);
  assert.deepEqual(percents(second.latest()), ['7D 30']);

  read.resolve({
    limits: [limit('7D', 35, observedAt + 1000)],
    funding: { kind: 'unavailable', observedAt: observedAt + 1000 },
  });

  await probe;
  assert.deepEqual(percents(second.latest()), ['7D 35']);
  assert.equal(second.latest()!.funding!.observedAt, observedAt + 1000);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

for (const during of ['report', 'probe'] as const)
  test(`a newer shared slot-less window kept over an older ${during} takes its slot, so a later duration change replaces it`, async () => {
    const dir = await scratch('shared-usage-');
    const first = await session(dir);
    const second = await session(dir);
    const observedAt = Date.now();
    const read = Promise.withResolvers<AccountReading>();
    second.agent.accountRead = () => read.promise;
    const probe = during === 'probe' && second.usage.refresh('b', '/w');
    first.usage.report('b', { limits: [limit('7D', 50, observedAt)] });
    await tick(first, second);
    await tick(first, second);

    const older = {
      limits: [
        { ...limit('7D', 20, observedAt - 1000), slot: 'primary' as const },
      ],
    };

    if (probe) {
      read.resolve(older);
      await probe;
    } else second.usage.report('b', older);

    assert.deepEqual(percents(second.latest()), ['7D 50']);
    vi.spyOn(Date, 'now').mockReturnValue(observedAt + 1000);

    second.usage.report('b', {
      limits: [{ ...limit('5H', 3, observedAt + 1000), slot: 'primary' }],
    });

    assert.deepEqual(percents(second.latest()), ['5H 3']);
    await Promise.all([first.usage.close({}), second.usage.close({})]);
  });

test('writes of different runtimes from two sessions both survive', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const second = await session(dir);
  const observedAt = Date.now();
  first.usage.report('b', { limits: [limit('7D', 1, observedAt)] });
  second.usage.report('c', { limits: [limit('7D', 2, observedAt)] });
  await tick(first, second);
  const file = await shared(dir);
  assert.deepEqual(percents(file.b), ['7D 1']);
  assert.deepEqual(percents(file.c), ['7D 2']);
  await Promise.all([first.usage.close({}), second.usage.close({})]);
});

test('close sends the last queued reading, and a failed write lands on a later tick', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const observedAt = Date.now() - 1000;
  first.failures.push(new Error('disk full'));
  first.usage.report('b', { limits: [limit('7D', 11, observedAt)] });
  await tick(first);
  await assert.rejects(readFile(join(dir, 'usage.json')), { code: 'ENOENT' });
  await tick(first);
  assert.deepEqual(percents((await shared(dir)).b), ['7D 11']);
  first.usage.report('b', { limits: [limit('7D', 12, observedAt + 1)] });
  await first.usage.close({});
  assert.deepEqual(percents((await shared(dir)).b), ['7D 12']);
});

test('close returns at its deadline with the earlier reading on disk while the write waits for the lock, and the write publishes after release', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const observedAt = Date.now() - 1000;
  first.usage.report('b', { limits: [limit('7D', 11, observedAt)] });
  await tick(first);
  const before = await readFile(join(dir, 'usage.json'), 'utf8');
  first.usage.report('b', { limits: [limit('7D', 12, observedAt + 1)] });
  // a descriptor closeSync releases, since the blocked update can hold the only threadpool worker
  const darwin = process.platform === 'darwin';

  const lock = openSync(
    join(dir, 'usage.json.lock'),
    constants.O_CREAT | constants.O_RDWR | (darwin ? 0x20 : 0),
  );

  if (!darwin) (await import('fs-ext')).flockSync(lock, 'ex');

  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    let closed = false;
    const started = first.calls.length;

    const closing = first.usage
      .close({ deadline: performance.now() + 200 })
      .then(() => {
        closed = true;
      });

    await vi.advanceTimersByTimeAsync(199);
    // the final update is waiting on the held lock before the deadline fires
    assert.equal(first.calls.length, started + 1);
    assert.equal(closed, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(closed, true);
    await closing;
    assert.equal(readFileSync(join(dir, 'usage.json'), 'utf8'), before);
  } finally {
    vi.useRealTimers();
    closeSync(lock);
  }

  await first.settled();
  assert.deepEqual(percents((await shared(dir)).b), ['7D 12']);
});

test('a local clear is not written back, and an unparseable file leaves readings as they are', async () => {
  const dir = await scratch('shared-usage-');
  const first = await session(dir);
  const observedAt = Date.now();
  first.usage.report('b', { limits: [limit('7D', 20, observedAt)] });
  await tick(first);
  const before = await readFile(join(dir, 'usage.json'), 'utf8');
  first.usage.report('b', { limits: [] });
  await tick(first);
  assert.equal(await readFile(join(dir, 'usage.json'), 'utf8'), before);
  await writeFile(join(dir, 'usage.json'), '{');
  const published = first.published.length;
  await tick(first);
  assert.equal(first.published.length, published);
  await first.usage.close({});
});

test('upgrading drops rounded Codex hours and preserves exact durations on the next read', async () => {
  const dir = await scratch('shared-usage-');
  const file = join(dir, 'usage.json');
  const store = new SharedUsageStore(file);
  const day = limit('7D', 70, 1000);
  const hour = limit('1H', 32, 1000);
  const permission = { allowed: false, observedAt: 1000 };

  await writeFile(
    file,
    JSON.stringify({
      codex: { limits: [hour, day], ordinaryUsage: permission },
      claude: { limits: [hour] },
    }),
  );

  const { readings } = await store.read();

  assert.deepEqual(readings.codex, {
    limits: [day],
    ordinaryUsage: permission,
  });

  assert.deepEqual(readings.claude?.limits, [hour]);
  const exact = [limit('30M', 15, 2000), hour, day];

  await store.update((data) => ({
    ...data,
    codex: { ...data.codex!, limits: exact },
  }));

  assert.deepEqual((await store.read()).readings.codex?.limits, exact);
});

test('sharing and reopening replaces a changed slot while retaining its omitted sibling', async () => {
  const store = new SharedUsageStore(
    join(await scratch('account-slots-'), 'usage.json'),
  );

  const old = { ...limit('30M', 100, 1000), slot: 'primary' as const };
  const sibling = { ...limit('7D', 20, 1001), slot: 'secondary' as const };
  const current = { ...limit('1H', 10, 2000), slot: 'primary' as const };
  await store.update(() => ({ codex: { limits: [old, sibling] } }));

  await store.update(({ codex }) => ({
    codex: mergeShared(codex, { limits: [current] }),
  }));

  assert.deepEqual((await store.read()).readings.codex?.limits, [
    current,
    sibling,
  ]);

  const legacy = { limits: [limit('30M', 100, 1000), limit('7D', 20, 1001)] };

  assert.deepEqual(
    mergeShared(legacy, { limits: [current, sibling] })
      .limits.map((x) => x.window)
      .sort(),
    ['1H', '7D'],
  );
});

test('a newer model list keeps a newer matching window without restoring its removed models', () => {
  const full = { ...limit('7D', 100, 2000), model: 'Fable' };
  const opus = { ...limit('7D', 15, 2000), model: 'Opus' };
  const stale = { ...limit('7D', 30, 1000), model: 'Fable' };
  const sonnet = { ...limit('7D', 15, 3000), model: 'Sonnet' };
  const base = { limits: [], modelLimits: [full, opus] };
  const next = { limits: [], modelLimits: [stale, sonnet] };
  assert.deepEqual(mergeShared(base, next).modelLimits, [full, sonnet]);
  assert.deepEqual(mergeShared(next, base).modelLimits, [full, sonnet]);
});

test('an older Codex request arriving later cannot restore room in a full shared window', () => {
  const full = { ...limit('7D', 100, 20), requestStartedAt: 15 };
  const older = { ...limit('7D', 40, 30), requestStartedAt: 10 };

  assert.deepEqual(
    mergeShared({ limits: [full] }, { limits: [older] }).limits,
    [full],
  );
});

test('clock repair keeps a window clear effective and intake returns while the file is locked', async () => {
  const dir = await scratch('shared-usage-');
  const file = join(dir, 'usage.json');
  const store = new SharedUsageStore(file);
  const now = Date.now();

  await writeFile(
    file,
    JSON.stringify({ b: { limits: [], limitsClearedAt: now + 60000 } }),
  );

  const lock = await openLocked(
    file + '.lock',
    constants.O_CREAT | constants.O_RDWR,
  );

  try {
    const snapshot = await store.read();
    const cleared = snapshot.readings.b!;
    assert.ok(cleared.limitsClearedAt! >= now);

    assert.deepEqual(
      mergeShared(cleared, { limits: [limit('7D', 50, now - 1)] }).limits,
      [],
    );
  } finally {
    await lock.close();
  }

  const repaired = (await store.read()).readings.b!;

  assert.equal(
    (await shared(dir)).b!.limitsClearedAt,
    repaired.limitsClearedAt,
  );
});

test('a local read after clock rollback can replace a future spending permission', async () => {
  const reader = await session(await scratch('shared-usage-'));
  const clock = vi.spyOn(Date, 'now');
  const now = Date.now();

  try {
    clock.mockReturnValue(now + 60000);

    reader.usage.report('b', {
      limits: [],
      ordinaryUsage: { allowed: true, observedAt: Date.now() },
    });

    clock.mockReturnValue(now);

    reader.usage.report('b', {
      limits: [],
      ordinaryUsage: { allowed: false, observedAt: now },
    });

    assert.equal(reader.latest()?.ordinaryUsage?.allowed, false);
  } finally {
    clock.mockRestore();
    await reader.usage.close({});
  }
});

for (const sparse of [false, true])
  test(`a local model window reported after clock repair keeps membership from the shared list${sparse ? ', with a sparse report between' : ''}`, async () => {
    const dir = await scratch('shared-usage-');
    const now = Date.now();
    const fable = { ...limit('7D', 20, now - 5000), model: 'Fable' };
    const sonnet = { ...limit('7D', 100, now - 1000), model: 'Sonnet' };
    const local = { ...fable, percent: 30, observedAt: now - 3000 };

    await new SharedUsageStore(join(dir, 'usage.json')).update(() => ({
      b: { limits: [], modelLimits: [fable, sonnet] },
    }));

    const reader = await session(dir);
    const clock = vi.spyOn(Date, 'now');

    try {
      clock.mockReturnValue(now + 60000);

      reader.usage.report('b', {
        limits: [],
        ordinaryUsage: { allowed: true, observedAt: Date.now() },
      });

      clock.mockReturnValue(now);

      // the sparse report stores the repaired copy of the shared list
      if (sparse) reader.usage.report('b', { limits: [] });

      reader.usage.report('b', { limits: [], modelLimits: [local] });
      assert.deepEqual(reader.latest()?.modelLimits, [local, sonnet]);
    } finally {
      clock.mockRestore();
      await reader.usage.close({});
    }
  });

test('clock repair moves a future empty model list to now, so an older model window stays cleared', async () => {
  const dir = await scratch('shared-usage-');
  const now = Date.now();

  await writeFile(
    join(dir, 'usage.json'),
    JSON.stringify({
      b: { limits: [], modelLimits: [], modelLimitsObservedAt: now + 60000 },
    }),
  );

  const cleared = (await new SharedUsageStore(join(dir, 'usage.json')).read())
    .readings.b!;

  const older = { ...limit('7D', 50, now - 1), model: 'Fable' };

  assert.deepEqual(
    mergeShared(cleared, { limits: [], modelLimits: [older] }).modelLimits,
    [],
  );
});
