import { nativeExecutable } from '../../agents/executable.js';
import {
  opencodeFamilies,
  opencodeModels,
} from '../../agents/opencode/models.js';
import type { Model } from '../../agents/types.js';
import { errorMessage } from '../../errors.js';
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

/** asks why a familiar-only runtime's familiar can't start in a directory; an answer is the reason. */
export type LaunchCheck = (
  directory: string,
  signal: AbortSignal,
  denied?: readonly string[],
) => Promise<string | undefined>;

/** why routing leaves a familiar-only runtime out while the check of its launch directory hasn't answered. */
export const launchUnchecked =
  "the check of the launch directory against Witch's control directory has not finished; route again shortly";

/** the check's answer as a reason routing can show: a check `signal` cut short hasn't answered, and one that fails gives its error. */
export async function launchReason(
  check: LaunchCheck,
  directory: string,
  signal: AbortSignal,
  denied?: readonly string[],
): Promise<string | undefined> {
  try {
    return await check(directory, signal, denied);
  } catch (error) {
    return signal.aborted ? launchUnchecked : errorMessage(error);
  }
}

/** whether any familiar-only runtime's executable resolves, so its launch directory is worth checking. */
export function familiarOnlyInstalled(): boolean {
  return familiarOnlyIds.some((id) => !!nativeExecutable(id));
}

/**
 * the runtimes and catalog routing reads: the snapshot's conversation runtimes, which `/model` also reads, plus each
 * familiar-only runtime whose pinned binary resolves, whose provider is connected and whose familiar can start in the
 * launch directory. `refusal` says why it can't, and is shown over the provider's state, which wouldn't change it.
 */
export function routingView(
  snapshot: Pick<Snapshot, 'agents' | 'models' | 'latest'>,
  connected: boolean | undefined,
  installed: (runtime: string) => boolean = (runtime) =>
    !!nativeExecutable(runtime),
  refusal?: string,
) {
  const pinned = familiarOnlyRuntimes.filter(({ id }) => installed(id));
  const offered = connected && refusal === undefined;
  const familiarOnly = offered ? pinned : [];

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
      offered
        ? []
        : pinned.map(({ id, unconnected, checking }) => [
            id,
            refusal ?? (connected === undefined ? checking : unconnected),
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
