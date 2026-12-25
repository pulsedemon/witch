import { nativeExecutable } from '../../agents/executable.js';
import { checkLocalConnection } from '../../agents/local/connection.js';
import { coldRefusals } from '../../agents/local/load.js';
import { localHost, type MemoryPressure } from '../../agents/local/host.js';
import {
  localFamilies,
  localListWait,
  localServer,
} from '../../agents/local/models.js';
import {
  checkOpencodeConnection,
  opencodeConnected,
} from '../../agents/opencode/connection.js';
import { opencodeFamilies } from '../../agents/opencode/models.js';
import { lmstudio, openrouter } from '../../agents/opencode/providers.js';
import type { Model } from '../../agents/types.js';
import { errorMessage } from '../../errors.js';
import { interruptibleRead } from '../review/review-files.js';
import type { Snapshot } from '../snapshot.js';
import type { ModelChoice } from './models.js';
import type { Catalog } from './routing.js';

/** a runtime that runs only read-only familiars on the models it lists, and never drives a conversation. */
interface FamiliarOnlyRuntime {
  id: 'opencode' | 'local';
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
}

const familiarOnlyRuntimes: readonly FamiliarOnlyRuntime[] = [
  {
    id: 'opencode',
    label: 'opencode',
    models: openrouter.models,
    latest: opencodeFamilies,
    unconnected:
      'OpenRouter is not connected. See Install in the Witch README to sign in.',
    checking:
      'the OpenRouter connection check has not finished; route again shortly',
    restriction: openrouter.restriction,
    cost: 'opencode bills OpenRouter credits',
  },
  {
    id: 'local',
    label: 'local',
    models: lmstudio.models,
    latest: localFamilies,
    unconnected:
      'Local familiars need LM Studio on port 1234 with Just in Time Model Loading off and a supported model downloaded with `lms get`',
    checking: 'the LM Studio check has not finished; route again shortly',
    restriction: lmstudio.restriction,
    cost: `local uses LM Studio at ${localServer} without a hosted account`,
  },
];

/** Missing means unfinished. An empty local list is a completed negative check. */
export interface Connections {
  readonly opencode?: boolean;
  readonly local?: readonly string[];
  /** why a launch would refuse a listed model, loaded instances and cold launch alike, which only the automatic cheap lookup avoids. */
  readonly localRefused?: Readonly<Record<string, string>>;
  readonly localPressure?: MemoryPressure;
}

/** `lookup` asks for the cold launch check that only an automatic cheap investigation reads. */
export async function checkConnections(
  signal?: AbortSignal,
  lookup = true,
): Promise<Connections> {
  // Give the optional probe its own budget starting alongside discovery.
  const deadline = AbortSignal.timeout(500);
  const wait = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // discovery and the cold-launch check share one budget, so a stalled CLI can't hold back the OpenRouter result
  const budget = AbortSignal.timeout(localListWait);

  const pressure = interruptibleRead(
    () => localHost.pressure(wait),
    wait,
  ).catch(() => undefined);

  const [opencode, local] = await Promise.all([
    checkOpencodeConnection(signal).catch(() => false),
    checkLocalConnection(signal).catch(() => ({
      models: [],
      refused: {},
      cold: [],
    })),
  ]);

  const localPressure = local?.models.length ? await pressure : undefined;

  const cold =
    lookup && localPressure === 'normal'
      ? (local?.cold.filter((id) => id === localFamilies.coder) ?? [])
      : [];

  return {
    opencode,
    local: local?.models,
    localRefused: local && {
      ...local.refused,
      ...(await coldRefusals(
        cold,
        signal ? AbortSignal.any([signal, budget]) : budget,
      )),
    },
    localPressure,
  };
}

/** OpenRouter remembers a positive check. LM Studio may have stopped or changed models since the last one. */
export function withSeen(checked: Connections): Connections {
  return { ...checked, opencode: opencodeConnected() || checked.opencode };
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

export const familiarOnlyIds: readonly string[] = familiarOnlyRuntimes.map(
  ({ id }) => id,
);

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
  const served = new Set(connected.local);

  const offered = ({ id, models }: FamiliarOnlyRuntime) =>
    refusal === undefined &&
    (id === 'local'
      ? models.some((model) => served.has(model.id))
      : connected[id]);

  const familiarOnly = pinned.filter(offered);

  const visible = (runtime: string, model: string) =>
    runtime !== 'local' || served.has(model);

  const catalog: Catalog = {
    localPressure: connected.localPressure,
    localRefused: connected.localRefused,
    models: [
      ...snapshot.models,
      ...familiarOnly.flatMap(({ id: agent, models }) =>
        models
          .filter(({ id }) => visible(agent, id))
          .map((model) => ({ ...model, agent })),
      ),
    ],
    latest: {
      ...snapshot.latest,
      ...Object.fromEntries(
        familiarOnly.map(({ id, latest }) => [
          id,
          Object.fromEntries(
            Object.entries(latest).filter(([, model]) => visible(id, model)),
          ),
        ]),
      ),
    },
    familiarOnly: familiarOnly.map(({ id }) => id),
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
