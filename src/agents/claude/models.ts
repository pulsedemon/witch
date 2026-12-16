import { z } from 'zod';
import type { ModelInfo, Query } from '@anthropic-ai/claude-agent-sdk';
import type { Model, SessionInfo } from '../types.js';

/** Claude Code's model list as picker models. */
export function modelsOf(models: readonly ModelInfo[]): Model[] {
  return models.map((model) => ({
    id: model.value,
    label: model.displayName,
    efforts: model.supportedEffortLevels ?? [],
    ...(model.resolvedModel && { resolved: model.resolvedModel }),
  }));
}

export function aliases(models: readonly ModelInfo[]): Record<string, string> {
  return Object.fromEntries(
    models.flatMap(({ value, resolvedModel }) =>
      value !== 'default' && !value.startsWith('claude-') && resolvedModel
        ? [[value, resolvedModel]]
        : [],
    ),
  );
}

export function fallbackModel(change: {
  direction: string;
  scope?: string;
  original_model: string;
  fallback_model: string;
}): string | undefined {
  if (change.scope === 'local') return;

  return change.direction === 'revert'
    ? change.original_model
    : change.fallback_model;
}

export function reportedModel(model: string | undefined): string | undefined {
  return model === '<synthetic>' ? undefined : model;
}

const appliedSettings = z.object({
  applied: z.object({
    model: z.string().min(1),
    effort: z.string().min(1).nullable(),
  }),
});

/** getSettings is present on the pinned SDK query but absent from its public type. */
export async function appliedModel(
  query: Query,
): Promise<
  Pick<SessionInfo, 'model' | 'nativeEffort' | 'effortModel'> | undefined
> {
  const control = query as Query & { getSettings(): Promise<unknown> };

  const settings = appliedSettings.safeParse(
    await control.getSettings().catch(() => undefined),
  );

  if (!settings.success) return;

  const { model, effort } = settings.data.applied;

  return { model, nativeEffort: effort, effortModel: model };
}
