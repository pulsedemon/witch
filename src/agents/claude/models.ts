import { z } from 'zod';
import type { ModelInfo, Query } from '@anthropic-ai/claude-agent-sdk';
import type { Model, SessionInfo } from '../types.js';

/** Claude Code's model list as picker models. */
export function modelsOf(models: readonly ModelInfo[]): Model[] {
  return models.map((model) => {
    const resolved = fullId.test(model.value)
      ? concrete(model)
      : model.resolvedModel;

    return {
      id: model.value,
      label: model.displayName,
      efforts: model.supportedEffortLevels ?? [],
      ...(resolved && { resolved }),
    };
  });
}

/** a full Claude id: its family, major, optional minor and snapshot date, and the `[1m]` a row's id can carry. */
const fullId = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?(?:\[1m\])?$/;

/** the model a full-id row runs, without the `[1m]` its id or resolution can carry: the API reports it bare, and a route must match that report. */
function concrete({ value, resolvedModel }: ModelInfo): string {
  return (resolvedModel ?? value).replace(/\[1m\]$/, '');
}

/** Claude Code's family aliases; a family it reports no alias for falls back to the newest version it lists by full id. */
export function aliases(models: readonly ModelInfo[]): Record<string, string> {
  const newest = new Map<string, { model: string; version: number[] }>();

  for (const model of models) {
    const [, family, major, minor, date] = fullId.exec(model.value) ?? [];

    if (!family) continue;

    // an undated id names its version's current snapshot, so it outranks the dated ones
    const version = [
      Number(major),
      Number(minor ?? 0),
      Number(date ?? Infinity),
    ];

    const best = newest.get(family)?.version;

    if (!best || later(version, best))
      newest.set(family, { model: concrete(model), version });
  }

  return {
    ...Object.fromEntries(
      [...newest].map(([family, { model }]) => [family, model]),
    ),
    ...Object.fromEntries(
      models.flatMap(({ value, resolvedModel }) =>
        value !== 'default' && !value.startsWith('claude-') && resolvedModel
          ? [[value, resolvedModel]]
          : [],
      ),
    ),
  };
}

function later(a: readonly number[], b: readonly number[]): boolean {
  const at = a.findIndex((part, index) => part !== b[index]);

  return at >= 0 && a[at]! > b[at]!;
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
