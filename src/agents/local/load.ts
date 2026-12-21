import { z } from 'zod';
import { localServer } from './models.js';

/**
 * the context a local familiar's model is loaded with. LM Studio loads a model on first use with a context of a few
 * thousand tokens, which a familiar's prompt alone can exceed, and then truncates without saying so.
 */
export const localContext = 131_072;

const modelsSchema = z.object({
  models: z.array(
    z.object({
      key: z.string(),
      max_context_length: z.number().optional(),
      loaded_instances: z
        .array(
          z.object({
            id: z.string(),
            config: z.object({ context_length: z.number().optional() }),
          }),
        )
        .default([]),
    }),
  ),
});

/**
 * has LM Studio hold `model` in memory with at least `localContext`, or the model's own limit when that is lower,
 * through its REST API. an instance loaded with less is unloaded first, since a second copy of the weights may not fit.
 */
export async function ensureLoaded(
  model: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<void> {
  const call = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await request(`${localServer}${path}`, {
      signal,
      ...(body !== undefined && {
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

    if (!response.ok)
      throw new Error(
        `LM Studio answered ${path} with ${response.status}: ${await response.text()}`,
      );

    return response.json();
  };

  const listed = modelsSchema
    .parse(await call('/api/v1/models'))
    .models.find(({ key }) => key === model);

  if (!listed)
    throw new Error(
      `LM Studio has not downloaded ${model}; run \`lms get ${model}\``,
    );

  const wanted = Math.min(
    localContext,
    listed.max_context_length ?? localContext,
  );

  const context = ({ config }: (typeof listed.loaded_instances)[number]) =>
    config.context_length ?? 0;

  if (listed.loaded_instances.some((instance) => context(instance) >= wanted))
    return;

  for (const { id } of listed.loaded_instances)
    await call('/api/v1/models/unload', { instance_id: id });

  await call('/api/v1/models/load', { model, context_length: wanted });
}
