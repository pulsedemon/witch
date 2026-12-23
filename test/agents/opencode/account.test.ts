import assert from 'node:assert/strict';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { readOpencodeAccount } from '../../../src/agents/opencode/account.js';
import { fundingText } from '../../../src/core/runtime/usage.js';
import { SharedUsageStore } from '../../../src/persistence/account-usage.js';
import { scratch } from '../../fixtures/scratch.js';

const signal = new AbortController().signal;
const stored = () => 'live-key';

/** answers each OpenRouter path with its body, recording the path and bearer of every request. */
function openRouter(
  bodies: Record<string, unknown>,
  statuses: Record<string, number> = {},
) {
  const requests: string[] = [];

  const request = (async (url: string, init: RequestInit) => {
    const path = url.replace('https://openrouter.ai/api/v1/', '');
    requests.push(`${path} ${new Headers(init.headers).get('authorization')}`);

    return new Response(JSON.stringify(bodies[path]), {
      status: statuses[path] ?? 200,
    });
  }) as typeof fetch;

  return { request, requests };
}

const credits = (total_credits: number, total_usage: number) => ({
  data: { total_credits, total_usage },
});

const key = (
  limit_remaining: number | null,
  effective_budget: { remaining_usd: number } | null = null,
) => ({ data: { limit_remaining, effective_budget } });

test('the balance is what the account bought less what it used, read with the stored OpenRouter key and stamped from its request', async () => {
  let clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);

  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const { request: respond, requests } = openRouter({
    credits: credits(45, 23.131202426),
    key: key(null),
  });

  const request = (async (url: string, init: RequestInit) => {
    clock += 1000;

    return respond(url, init);
  }) as typeof fetch;

  const reading = await readOpencodeAccount(signal, stored, request);

  assert.deepEqual(requests.sort(), [
    'credits Bearer live-key',
    'key Bearer live-key',
  ]);

  assert.deepEqual(reading.limits, []);
  const evidence = { requestStartedAt: 1_000_000, observedAt: 1_002_000 };

  assert.deepEqual(reading.funding, {
    kind: 'credits',
    unlimited: false,
    available: true,
    ...evidence,
  });

  assert.deepEqual(reading.creditBalance, {
    amount: '21.868797574',
    displayDecimals: 2,
    ...evidence,
  });

  assert.deepEqual(reading.creditAccess, { state: 'available', ...evidence });
});

test('a spent key limit or budget denies spending, and a spent balance is unavailable', async () => {
  for (const limits of [key(0), key(5, { remaining_usd: 0 })]) {
    const { request } = openRouter({ credits: credits(45, 10), key: limits });
    const reading = await readOpencodeAccount(signal, stored, request);
    assert.equal(reading.creditAccess?.state, 'unavailable');
  }

  const { request } = openRouter({
    credits: credits(45, 45),
    key: key(5, { remaining_usd: 5 }),
  });

  const { funding, creditBalance, creditAccess } = await readOpencodeAccount(
    signal,
    stored,
    request,
  );

  assert.equal(creditAccess?.state, 'available');
  assert.ok(funding?.kind === 'credits');
  assert.equal(creditBalance?.amount, '0');
  assert.equal(fundingText(funding, creditBalance), '0.00 credits');
  assert.equal(funding.available, false);
});

test('a refused request, a malformed answer or no stored OpenRouter key gives no reading', async () => {
  const answered = { credits: credits(45, 10), key: key(null) };

  for (const [credentials, { request }] of [
    [stored, openRouter(answered, { credits: 403 })],
    [stored, openRouter({ ...answered, credits: { data: {} } })],
    [() => undefined, openRouter(answered)],
  ] as const)
    await assert.rejects(readOpencodeAccount(signal, credentials, request));
});

test('sharing a balance below one dollar preserves its precision while displaying cents', async () => {
  const { request } = openRouter({
    credits: credits(1, 0.004),
    key: key(null),
  });

  const reading = await readOpencodeAccount(signal, stored, request);

  const store = new SharedUsageStore(
    join(await scratch('openrouter-'), 'usage.json'),
  );

  await store.update(() => ({ opencode: reading }));
  const { readings } = await store.read();
  const { funding, creditBalance } = readings.opencode!;
  assert.equal(creditBalance?.amount, '0.996');
  assert.equal(fundingText(funding!, creditBalance), '1.00 credits');
});
