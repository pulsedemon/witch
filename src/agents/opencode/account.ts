import { z } from 'zod';
import type { AccountReading } from '../types.js';
import { opencodeAuth } from './connection.js';
import { opencodeProvider } from './models.js';

/** `opencode auth export`'s output, which holds every stored secret. */
type ExportCredentials = (signal: AbortSignal) => Promise<string>;

const credentialsSchema = z.array(
  z.object({
    integrationID: z.string(),
    active: z.boolean(),
    value: z.object({ key: z.string() }).partial(),
  }),
);

// OpenRouter documents /credits as needing a management key, but it answers the ordinary key opencode stores
const creditsSchema = z.object({
  data: z.object({ total_credits: z.number(), total_usage: z.number() }),
});

const keySchema = z.object({
  data: z.object({
    limit_remaining: z.number().nullable(),
    effective_budget: z.object({ remaining_usd: z.number() }).nullable(),
  }),
});

const exportCredentials: ExportCredentials = (signal) =>
  opencodeAuth(['export'], signal);

/** the active OpenRouter key opencode stores. */
export async function openrouterKey(
  signal: AbortSignal,
  credentials: ExportCredentials = exportCredentials,
): Promise<string> {
  let stored: z.infer<typeof credentialsSchema>;

  try {
    stored = credentialsSchema.parse(JSON.parse(await credentials(signal)));
  } catch {
    signal.throwIfAborted();

    // the command's error carries its output and a parse error quotes its input, either of which can hold a key
    throw new Error("Could not read opencode's stored credentials");
  }

  const key = stored.find(
    ({ integrationID, active }) => integrationID === opencodeProvider && active,
  )?.value.key;

  if (!key) throw new Error('OpenRouter has no active stored key');

  return key;
}

/**
 * the OpenRouter account balance opencode's familiars bill, and whether the stored key may still spend it. the key
 * stays in this call; any failure rejects, so no reading replaces the last one.
 */
export async function readOpencodeAccount(
  signal: AbortSignal,
  credentials: ExportCredentials = exportCredentials,
  request: typeof fetch = fetch,
): Promise<AccountReading> {
  const key = await openrouterKey(signal, credentials);

  const get = async (path: string): Promise<unknown> => {
    const response = await request(`https://openrouter.ai/api/v1/${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });

    if (!response.ok)
      throw new Error(`OpenRouter ${path} answered ${response.status}`);

    return response.json();
  };

  const requestStartedAt = Date.now();
  const [credits, limits] = await Promise.all([get('credits'), get('key')]);
  const { total_credits, total_usage } = creditsSchema.parse(credits).data;
  const { limit_remaining, effective_budget } = keySchema.parse(limits).data;
  const left = total_credits - total_usage;
  const observation = { requestStartedAt, observedAt: Date.now() };

  const spent = [limit_remaining, effective_budget?.remaining_usd].some(
    (remaining) => typeof remaining === 'number' && remaining <= 0,
  );

  return {
    limits: [],
    funding: {
      kind: 'credits',
      unlimited: false,
      available: left > 0,
      ...observation,
    },
    creditBalance: { amount: left.toFixed(2), ...observation },
    creditAccess: {
      state: spent ? 'unavailable' : 'available',
      ...observation,
    },
  };
}
