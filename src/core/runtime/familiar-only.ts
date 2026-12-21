import { nativeExecutable } from '../../agents/executable.js';
import {
  checkLocalConnection,
  localConnected,
} from '../../agents/local/connection.js';
import { localFamilies } from '../../agents/local/models.js';
import {
  checkOpencodeConnection,
  opencodeConnected,
} from '../../agents/opencode/connection.js';
import { opencodeFamilies } from '../../agents/opencode/models.js';
import { lmstudio, openrouter } from '../../agents/opencode/providers.js';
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
  /** why it runs only the models it lists. */
  restriction: string;
  /** what a run on it costs, for a route's reason. */
  cost: string;
  /** takes work only by name or by a `/delegation` rule, never by automatic placement, a capacity shift or a review seat. */
  explicit?: true;
  /** whether its provider can be reached, or `undefined` when `signal` ended the wait. */
  check(signal?: AbortSignal): Promise<boolean | undefined>;

  /** what this process last saw of its provider, without asking. */
  seen(): boolean;
}

const familiarOnlyRuntimes: readonly FamiliarOnlyRuntime[] = [
  {
    id: 'opencode',
    label: 'opencode',
    models: openrouter.models,
    latest: opencodeFamilies,
    unconnected:
      'OpenRouter is not connected; run `pnpm exec opencode auth login`',
    checking:
      'the OpenRouter connection check has not finished; route again shortly',
    restriction: openrouter.restriction,
    cost: 'opencode bills OpenRouter credits',
    check: checkOpencodeConnection,
    seen: opencodeConnected,
  },
  {
    id: 'local',
    label: 'local',
    models: lmstudio.models,
    latest: localFamilies,
    unconnected:
      'LM Studio is not serving a listed model; run `lms server start` and download one with `lms get`',
    checking: 'the LM Studio check has not finished; route again shortly',
    restriction: lmstudio.restriction,
    cost: 'local runs on this machine at no charge',
    // a local model is slower and weaker than a hosted one, so it never takes work the user didn't send it
    explicit: true,
    check: checkLocalConnection,
    seen: localConnected,
  },
];

/** each familiar-only runtime's provider state: connected, not, or `undefined` while its check hasn't answered. */
export type Connections = Readonly<Record<string, boolean | undefined>>;

/** asks every familiar-only runtime's provider; a check that fails counts as not connected. */
export async function checkConnections(
  signal?: AbortSignal,
): Promise<Connections> {
  return Object.fromEntries(
    await Promise.all(
      familiarOnlyRuntimes.map(
        async ({ id, check }) =>
          [id, await check(signal).catch(() => false)] as const,
      ),
    ),
  );
}

/** `checked` with what this process has already seen connected, which stands in for a check that hasn't answered. */
export function withSeen(checked: Connections = {}): Connections {
  return Object.fromEntries(
    familiarOnlyRuntimes.map(({ id, seen }) => [id, seen() || checked[id]]),
  );
}

/** why `runtime` runs only the models it lists. */
export function restriction(runtime: string): string {
  return (
    familiarOnlyRuntimes.find(({ id }) => id === runtime)?.restriction ??
    'the models it lists'
  );
}

/** what a run on `runtime` costs. */
export function cost(runtime: string): string {
  return (
    familiarOnlyRuntimes.find(({ id }) => id === runtime)?.cost ??
    `${runtime} bills its own account`
  );
}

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
    explicitOnly: listed.filter(({ explicit }) => explicit).map(({ id }) => id),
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
 * familiar-only runtime whose pinned binary resolves, whose provider `connected` reports reachable and whose familiar
 * can start in the launch directory. `refusal` says why it can't, and is shown over the provider's state, which wouldn't change it.
 */
export function routingView(
  snapshot: Pick<Snapshot, 'agents' | 'models' | 'latest'>,
  connected: Connections,
  installed: (runtime: string) => boolean = (runtime) =>
    !!nativeExecutable(runtime),
  refusal?: string,
) {
  const pinned = familiarOnlyRuntimes.filter(({ id }) => installed(id));

  const offered = ({ id }: FamiliarOnlyRuntime) =>
    !!connected[id] && refusal === undefined;

  const familiarOnly = pinned.filter(offered);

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
    explicitOnly: pinned.filter(({ explicit }) => explicit).map(({ id }) => id),
    unavailable: Object.fromEntries(
      pinned
        .filter((runtime) => !offered(runtime))
        .map(({ id, unconnected, checking }) => [
          id,
          refusal ?? (connected[id] === undefined ? checking : unconnected),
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
