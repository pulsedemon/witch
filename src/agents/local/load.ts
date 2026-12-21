import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { interruptibleRead } from '../../core/review/review-files.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { localListWait, localServer } from './models.js';

/** LM Studio's on-demand context can truncate a familiar's prompt without warning. */
export const localContext = 131_072;
const tokens = z.number().int().positive();

const listing = z.object({
  models: z.array(z.looseObject({ key: z.string() })),
});

const configuration = z.object({
  max_context_length: tokens.nullish(),
  loaded_instances: z.array(
    z.object({
      id: z.string(),
      config: z.object({ context_length: tokens.nullish() }).nullish(),
    }),
  ),
});

const loadResult = z.object({
  status: z.literal('loaded'),
  instance_id: z.string(),
});

async function call(
  request: typeof fetch,
  signal: AbortSignal,
  body?: { model: string; context_length: number },
): Promise<unknown> {
  signal.throwIfAborted();
  const path = body ? '/api/v1/models/load' : '/api/v1/models';

  const response = await request(`${localServer}${path}`, {
    signal,
    redirect: 'error',
    ...(body && {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  }).catch((error: unknown) => {
    signal.throwIfAborted();

    throw new Error('LM Studio is not answering; run `lms server start`', {
      cause: error,
    });
  });

  signal.throwIfAborted();

  if (!response.ok)
    throw new Error(
      `LM Studio answered ${path} with ${response.status}: ${await response.text()}`,
    );

  return response.json();
}

/** Only an explicitly empty instance list permits a load. A custom ID cannot establish what opencode will use. */
async function inspect(
  model: string,
  signal: AbortSignal,
  request: typeof fetch,
  minimum = 0,
) {
  const { models } = listing.parse(await call(request, signal));
  const rows = models.filter(({ key }) => key === model);

  if (!rows.length)
    throw new Error(
      `LM Studio has not downloaded ${model}; run \`lms get ${model}\``,
    );

  const parsed = configuration.safeParse(rows[0]);

  if (rows.length !== 1 || !parsed.success)
    throw new Error(
      `LM Studio could not confirm the loaded instances of ${model}.`,
    );

  const { max_context_length, loaded_instances } = parsed.data;

  const wanted = Math.max(
    minimum,
    Math.min(localContext, max_context_length ?? localContext),
  );

  if (!loaded_instances.length) return { loaded: false, wanted };

  const matching = loaded_instances.filter(({ id }) => id === model);

  const context =
    matching.length === 1 ? matching[0]!.config?.context_length : undefined;

  if (!context || context < wanted)
    throw new Error(
      `LM Studio reports ${context ?? 'an unknown number of'} context tokens for ${model}. Reload it under that ID with at least ${wanted} tokens when idle.`,
    );

  return { loaded: true, wanted };
}

/** Check the selected instance without loading or replacing anything, even before a format resend. */
export async function verifyLoaded(
  model: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  minimum = 0,
): Promise<void> {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(localListWait),
  ]);

  try {
    const { loaded } = await inspect(model, deadline, request, minimum);
    deadline.throwIfAborted();

    if (!loaded) throw new Error(`LM Studio no longer has ${model} loaded.`);
  } catch (error) {
    signal.throwIfAborted();

    if (!deadline.aborted) throw error;

    throw new Error(
      `LM Studio did not answer /api/v1/models within ${localListWait} ms.`,
      { cause: error },
    );
  }
}

/** Refuse unsuitable existing instances. Load only when none exists, then verify the actual context. */
export async function ensureLoaded(
  model: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<void> {
  const { loaded, wanted } = await inspect(model, signal, request);

  if (loaded) return;

  const result = loadResult.safeParse(
    await call(request, signal, { model, context_length: wanted }),
  );

  if (!result.success || result.data.instance_id !== model)
    throw new Error(
      `LM Studio did not confirm loading ${model} under its requested ID.`,
    );

  await verifyLoaded(model, signal, request, wanted);
}

/** Serialize preparation across Witch wrappers sharing a state directory. Never unlink the shared lock. */
export async function prepareLocal(
  model: string,
  signal: AbortSignal,
  homes: string,
  request: typeof fetch = fetch,
): Promise<void> {
  await interruptibleRead(
    () => mkdir(homes, { recursive: true, mode: 0o700 }),
    signal,
  );

  const key = createHash('sha256').update(model).digest('hex');
  const path = join(homes, `lmstudio-${key}.lock`);

  for (;;) {
    signal.throwIfAborted();

    const opening = tryOpenLocked(path, constants.O_CREAT | constants.O_RDWR, {
      mode: 0o600,
    });

    const handle = await interruptibleRead(() => opening, signal).catch(
      (error: unknown) => {
        // The filesystem operation itself can finish after cancellation.
        void opening.then((late) => late?.close()).catch(() => {});

        throw error;
      },
    );

    if (!handle) {
      await delay(25, undefined, { signal });

      continue;
    }

    try {
      signal.throwIfAborted();
      await ensureLoaded(model, signal, request);

      return;
    } finally {
      const closing = handle.close();
      // Even if the deadline already elapsed, start and observe the close.
      void closing.catch(() => {});
      await interruptibleRead(() => closing, signal);
    }
  }
}
