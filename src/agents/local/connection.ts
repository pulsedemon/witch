import { z } from 'zod';
import { localListWait, localModels, localServer } from './models.js';

const listSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** A fresh intersection in allowlist order. Only a caller that ended the wait gets no answer. */
export async function checkLocalConnection(
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<readonly string[] | undefined> {
  if (signal?.aborted) return undefined;

  const deadline = AbortSignal.timeout(localListWait);
  const wait = signal ? AbortSignal.any([signal, deadline]) : deadline;

  try {
    const response = await request(`${localServer}/v1/models`, {
      signal: wait,
      redirect: 'error',
    });

    const listed = response.ok
      ? listSchema.parse(await response.json()).data
      : [];

    wait.throwIfAborted();
    const available = new Set(listed.map(({ id }) => id));

    return localModels
      .filter(({ id }) => available.has(id))
      .map(({ id }) => id);
  } catch {
    return signal?.aborted ? undefined : [];
  }
}
