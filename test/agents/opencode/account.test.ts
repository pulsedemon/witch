import assert from 'node:assert/strict';
import { onTestFinished, test, vi } from 'vitest';
import { readOpencodeAccount } from '../../../src/agents/opencode/account.js';

const signal = new AbortController().signal;

const entry = (integrationID: string, active: boolean, key: string) => ({
  id: `cred_${key}`,
  integrationID,
  label: 'API key',
  active,
  value: { type: 'key', key },
});

const stored = async () =>
  JSON.stringify([
    entry('ainode', true, 'other-key'),
    entry('openrouter', false, 'old-key'),
    entry('openrouter', true, 'live-key'),
  ]);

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

test('the balance is what the account bought less what it used, read with the active OpenRouter key and stamped from its request', async () => {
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

  assert.deepEqual(reading.creditBalance, { amount: '21.87', ...evidence });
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
  assert.equal(creditBalance?.amount, '0.00');
  assert.equal(funding.available, false);
});

test('a refused request, a malformed answer or no active OpenRouter key gives no reading', async () => {
  const answered = { credits: credits(45, 10), key: key(null) };

  for (const [credentials, { request }] of [
    [stored, openRouter(answered, { credits: 403 })],
    [stored, openRouter({ ...answered, credits: { data: {} } })],
    [
      async () =>
        JSON.stringify([
          entry('ainode', true, 'other-key'),
          entry('openrouter', false, 'old-key'),
        ]),
      openRouter(answered),
    ],
  ] as const)
    await assert.rejects(readOpencodeAccount(signal, credentials, request));
});
