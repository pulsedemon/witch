import { nativeExecutable } from '../../agents/executable.js';
import {
  opencodeFamilies,
  opencodeModels,
} from '../../agents/opencode/models.js';
import type { Model } from '../../agents/types.js';
import type { Snapshot } from '../snapshot.js';
import type { Catalog } from './routing.js';

/** a runtime that runs only read-only familiars on the models it lists, and never drives a conversation. */
interface FamiliarOnlyRuntime {
  id: string;
  label: string;
  models: readonly Model[];
  latest: Readonly<Record<string, string>>;
}

const familiarOnlyRuntimes: readonly FamiliarOnlyRuntime[] = [
  {
    id: 'opencode',
    label: 'opencode',
    models: opencodeModels,
    latest: opencodeFamilies,
  },
];

/**
 * the runtimes and catalog routing reads: the snapshot's conversation runtimes, which `/model` also reads, plus each
 * familiar-only runtime whose pinned binary resolves.
 */
export function routingView(
  snapshot: Pick<Snapshot, 'agents' | 'models' | 'latest'>,
  installed: (runtime: string) => boolean = (runtime) =>
    !!nativeExecutable(runtime),
) {
  const familiarOnly = familiarOnlyRuntimes.filter(({ id }) => installed(id));

  const catalog: Catalog = {
    models: [
      ...snapshot.models,
      ...familiarOnly.flatMap(({ id, models }) =>
        models.map((model) => ({ ...model, agent: id })),
      ),
    ],
    latest: {
      ...snapshot.latest,
      ...Object.fromEntries(familiarOnly.map(({ id, latest }) => [id, latest])),
    },
    familiarOnly: familiarOnly.map(({ id }) => id),
  };

  return {
    installed: [
      ...snapshot.agents.filter((agent) => agent.installed).map(({ id }) => id),
      ...(catalog.familiarOnly ?? []),
    ],
    catalog,
    agents: [
      ...snapshot.agents,
      ...familiarOnly.map(({ id, label }) => ({ id, label, installed: true })),
    ],
  };
}
