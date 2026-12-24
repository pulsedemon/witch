import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import { interruptibleRead } from '../../core/review/review-files.js';
import { launchable } from '../executable.js';
import { instanceState } from './instances.js';
import { localListWait, localModels, localServer } from './models.js';

const listing = z.object({
  models: z.array(z.looseObject({ type: z.string(), key: z.string() })),
});

const manualLoading = z.object({
  port: z.literal(Number(new URL(localServer).port)),
  justInTimeModelLoading: z.literal(false),
});

/** With JIT enabled the canonical ID can silently reload with a shorter context after the last check. */
async function requireManualLoading(signal: AbortSignal) {
  const path = join(
    process.env.HOME ?? homedir(),
    '.lmstudio',
    '.internal',
    'http-server-config.json',
  );

  try {
    const text = await interruptibleRead(
      () => readFile(path, { encoding: 'utf8', signal }),
      signal,
    );

    if (manualLoading.safeParse(JSON.parse(text)).success) return;
  } catch {
    signal.throwIfAborted();
  }

  throw new Error(
    'Witch could not verify that Just in Time Model Loading is off. Turn it off in LM Studio Server Settings for port 1234 so an expired model cannot reload with a shorter context.',
  );
}

async function listedModels(request: typeof fetch, signal: AbortSignal) {
  signal.throwIfAborted();
  const path = '/api/v1/models';

  const response = await request(`${localServer}${path}`, {
    signal,
    redirect: 'error',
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

  const { models } = listing.parse(await response.json());

  return models.filter(({ type }) => type === 'llm');
}

/** the usage row reports LM Studio's inventory independently of Witch's launch policy. */
export async function localAvailable(signal: AbortSignal, request = fetch) {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(localListWait)]);
  const models = await listedModels(request, wait).catch(() => []);

  return models.length > 0;
}

export async function localDownloads(
  request: typeof fetch,
  signal: AbortSignal,
) {
  const models = await listedModels(request, signal);
  await requireManualLoading(signal);

  return models;
}

/** The allowlisted models LM Studio lists, in allowlist order, and why a launch would refuse each one. */
export interface LocalDiscovery {
  models: readonly string[];
  refused: Readonly<Record<string, string>>;
}

/** A fresh intersection in allowlist order. Only a caller that ended the wait gets no answer. */
export async function checkLocalConnection(
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<LocalDiscovery | undefined> {
  if (signal?.aborted) return undefined;

  const deadline = AbortSignal.timeout(localListWait);
  const wait = signal ? AbortSignal.any([signal, deadline]) : deadline;

  try {
    const listed = await localDownloads(request, wait);
    wait.throwIfAborted();
    const available = new Set(listed.map(({ key }) => key));

    const models = localModels
      .filter(({ id }) => available.has(id))
      .map(({ id }) => id);

    const cli = (process.env.PATH ?? '')
      .split(delimiter)
      .some((directory) => directory && launchable(join(directory, 'lms')));

    const refused = Object.fromEntries(
      models.flatMap((id) => {
        const state = instanceState(listed, id);

        if ('refused' in state) return [[id, state.refused]];

        return state.loaded || cli
          ? []
          : [[id, 'A cold local launch needs the LM Studio CLI on PATH.']];
      }),
    );

    return { models, refused };
  } catch {
    return signal?.aborted ? undefined : { models: [], refused: {} };
  }
}
