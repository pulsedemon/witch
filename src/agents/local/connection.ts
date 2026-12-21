import { z } from 'zod';
import { localModels, localServer } from './models.js';

const listSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
/** a stopped server refuses at once; one that stalls shouldn't hold a route. */
const answerWait = 1_500;
let connected = false;

/** whether the last finished check found LM Studio serving a listed model; synchronous readers take this. */
export function localConnected(): boolean {
  return connected;
}

/**
 * whether LM Studio's server answers and has at least one listed model downloaded, or `undefined` when the caller's
 * signal ended the wait first. asked again each time, since the server can stop while Witch runs.
 */
export async function checkLocalConnection(
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<boolean | undefined> {
  if (signal?.aborted) return undefined;

  const deadline = AbortSignal.timeout(answerWait);

  try {
    const response = await request(`${localServer}/v1/models`, {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });

    const listed = response.ok
      ? listSchema.parse(await response.json()).data.map(({ id }) => id)
      : [];

    connected = localModels.some(({ id }) => listed.includes(id));
  } catch {
    if (signal?.aborted) return undefined;

    connected = false;
  }

  return connected;
}
