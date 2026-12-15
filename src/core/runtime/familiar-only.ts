import { nativeExecutable } from '../../agents/executable.js';
import {
  opencodeFamilies,
  opencodeModels,
} from '../../agents/opencode/models.js';
import type { Model } from '../../agents/types.js';
import type { Snapshot } from '../snapshot.js';
import type { ModelChoice } from './models.js';
import type { Catalog } from './routing.js';

/** a runtime that runs only read-only familiars on the models it lists, and never drives a conversation. */
interface FamiliarOnlyRuntime {
  id: string;
  label: string;
  models: readonly Model[];
  latest: Readonly<Record<string, string>>;
  /** why routing leaves it out while its provider isn't connected, and how to connect it. */
  unconnected: string;
  /** why routing leaves it out while the connection check hasn't answered. */
  checking: string;
}

const familiarOnlyRuntimes: readonly FamiliarOnlyRuntime[] = [
  {
    id: 'opencode',
    label: 'opencode',
    models: opencodeModels,
    latest: opencodeFamilies,
    unconnected:
      'OpenRouter is not connected; run `pnpm exec opencode auth login`',
    checking:
      'the OpenRouter connection check has not finished; route again shortly',
  },
];

export const familiarOnlyIds = familiarOnlyRuntimes.map(({ id }) => id);

/** a familiar-only runtime's models and families whatever its provider's state, for asking what it could run once offered. */
export function allowlistCatalog(runtime: string): Catalog {
  const listed = familiarOnlyRuntimes.filter(({ id }) => id === runtime);

  return {
    models: listed.flatMap(({ id, models }) =>
      models.map((model) => ({ ...model, agent: id })),
    ),
    latest: Object.fromEntries(listed.map(({ id, latest }) => [id, latest])),
    familiarOnly: listed.map(({ id }) => id),
  };
}

/** every familiar-only model, connected or not, since a running familiar names its model whatever the provider's state is now. */
export const familiarOnlyModels: readonly ModelChoice[] =
  familiarOnlyRuntimes.flatMap(({ id, models }) =>
    models.map((model) => ({ ...model, agent: id })),
  );

/**
 * the runtimes and catalog routing reads: the snapshot's conversation runtimes, which `/model` also reads, plus each
 * familiar-only runtime whose pinned binary resolves and whose provider is connected.
 */
export function routingView(
  snapshot: Pick<Snapshot, 'agents' | 'models' | 'latest'>,
  connected: boolean | undefined,
  installed: (runtime: string) => boolean = (runtime) =>
    !!nativeExecutable(runtime),
) {
  const pinned = familiarOnlyRuntimes.filter(({ id }) => installed(id));
  const familiarOnly = connected ? pinned : [];

  const catalog: Catalog = {
    models: [
      ...snapshot.models,
      ...familiarOnlyModels.filter(({ agent }) =>
        familiarOnly.some(({ id }) => id === agent),
      ),
    ],
    latest: {
      ...snapshot.latest,
      ...Object.fromEntries(familiarOnly.map(({ id, latest }) => [id, latest])),
    },
    familiarOnly: familiarOnly.map(({ id }) => id),
    unavailable: Object.fromEntries(
      connected
        ? []
        : pinned.map(({ id, unconnected, checking }) => [
            id,
            connected === undefined ? checking : unconnected,
          ]),
    ),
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
