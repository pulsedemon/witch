import { z } from 'zod';

/** LM Studio's on-demand context can truncate a familiar's prompt without warning. */
const localContext = 131_072;
const tokens = z.number().int().positive();

const configuration = z.object({
  max_context_length: tokens.nullish(),
  loaded_instances: z.array(
    z.object({
      id: z.string(),
      config: z.object({ context_length: tokens.nullish() }).nullish(),
    }),
  ),
});

/**
 * What a launch finds for `model` in LM Studio's listing: the context it would load or reuse, or why it refuses.
 * Only an explicitly empty instance list permits a load. A custom ID cannot establish what opencode will use.
 */
export function instanceState(
  models: readonly { key: string }[],
  model: string,
  minimum = 0,
): { loaded: boolean; wanted: number } | { refused: string } {
  const rows = models.filter(({ key }) => key === model);

  if (!rows.length)
    return {
      refused: `LM Studio has not downloaded ${model}; run \`lms get ${model}\``,
    };

  const parsed = configuration.safeParse(rows[0]);

  if (rows.length !== 1 || !parsed.success)
    return {
      refused: `LM Studio could not confirm the loaded instances of ${model}.`,
    };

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
    return {
      refused: `LM Studio reports ${context ?? 'an unknown number of'} context tokens for ${model}. Reload it under that ID with at least ${wanted} tokens when idle.`,
    };

  return { loaded: true, wanted };
}
