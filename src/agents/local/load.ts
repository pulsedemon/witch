import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { interruptibleRead } from '../../core/review/review-files.js';
import { errorMessage } from '../../errors.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { localDownloads } from './connection.js';
import { instanceState } from './instances.js';
import {
  inventoryCommand,
  lmsInstall,
  localHost,
  runStudio,
  type LocalHost,
} from './host.js';
import { localFamilies, localListWait } from './models.js';

const idleSeconds = 600;

const downloads = z.array(
  z.object({
    type: z.string(),
    modelKey: z.string(),
    path: z.string(),
  }),
);

const running = z.array(
  z.object({
    identifier: z.string(),
    modelKey: z.string().optional(),
    ttlMs: z.number().nullish(),
  }),
);

async function inspect(
  model: string,
  signal: AbortSignal,
  request: typeof fetch,
  minimum = 0,
) {
  const state = instanceState(
    await localDownloads(request, signal),
    model,
    minimum,
  );

  if ('refused' in state) throw new Error(state.refused);

  return state;
}

/** Check the selected instance without loading or replacing anything, even before a format resend. */
export async function verifyLoaded(
  model: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  minimum = 0,
): Promise<void> {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(localListWait),
  ]);

  try {
    const { loaded } = await inspect(model, deadline, request, minimum);
    deadline.throwIfAborted();

    if (!loaded) throw new Error(`LM Studio no longer has ${model} loaded.`);
  } catch (error) {
    signal.throwIfAborted();

    if (!deadline.aborted) throw error;

    throw new Error(
      `LM Studio did not answer /api/v1/models within ${localListWait} ms.`,
      { cause: error },
    );
  }
}

async function inventory(
  host: LocalHost,
  signal: AbortSignal,
  command: 'ls' | 'ps',
): Promise<unknown> {
  const output = await runStudio(host, signal, command, '--json');
  signal.throwIfAborted();

  try {
    return JSON.parse(output);
  } catch {
    throw new Error(
      `LM Studio returned invalid JSON from ${inventoryCommand(command)}. Check the model before retrying.`,
    );
  }
}

async function downloadRows(host: LocalHost, signal: AbortSignal) {
  return downloads.safeParse(await inventory(host, signal, 'ls')).data;
}

/** lms --exact matches a downloaded path, which can differ from the model key. */
function exactPath(rows: Rows, model: string) {
  const matches = rows?.filter((row) => row.modelKey === model);
  const match = matches?.[0];

  if (
    !match ||
    matches?.length !== 1 ||
    match.type !== 'llm' ||
    !match.path.trim() ||
    rows?.some((row) => row !== match && row.path === match.path)
  )
    throw new Error(
      `Cannot identify one exact path for ${model} in ${inventoryCommand('ls')}. Check the available downloads before retrying.`,
    );

  return match.path;
}

type Rows = Awaited<ReturnType<typeof downloadRows>>;

/**
 * Why a cold launch of each model would stop before loading it: LM Studio's own `lms` is missing, which is the
 * only binary every familiar shell finds, or its inventory doesn't name one exact download. Reads the inventory
 * the launch reads, so a stalled or failing CLI refuses every model asked.
 */
export async function coldRefusals(
  models: readonly string[],
  signal: AbortSignal,
  host: LocalHost = localHost,
): Promise<Record<string, string>> {
  if (!models.length) return {};

  try {
    const installed = await interruptibleRead(
      () =>
        access(lmsInstall(), constants.X_OK).then(
          () => true,
          () => false,
        ),
      signal,
    );

    if (!installed)
      return Object.fromEntries(
        models.map((model) => [
          model,
          `A cold launch needs LM Studio's own CLI at ${lmsInstall()}.`,
        ]),
      );

    const rows = await interruptibleRead(
      () => downloadRows(host, signal),
      signal,
    );

    return Object.fromEntries(
      models.flatMap((model) => {
        try {
          exactPath(rows, model);

          return [];
        } catch (error) {
          return [[model, errorMessage(error)]];
        }
      }),
    );
  } catch (error) {
    return Object.fromEntries(
      models.map((model) => [model, errorMessage(error)]),
    );
  }
}

/** A suitable instance can be reused even when pressure rules out a new load. */
async function inspectForLoad(
  model: string,
  signal: AbortSignal,
  request: typeof fetch,
  host: LocalHost,
) {
  const state = await inspect(model, signal, request);
  signal.throwIfAborted();

  if (state.loaded) return state;

  const pressure = await host.pressure(signal);
  signal.throwIfAborted();

  if (
    pressure === 'critical' ||
    (pressure === 'warning' && model !== localFamilies['qwen-small'])
  )
    throw new Error(
      `Cannot load ${model} at ${pressure} memory pressure. Retry when pressure drops.`,
    );

  return state;
}

/** The explicit REST load has no documented idle timeout. Set it on the new instance only. */
async function loadForSession(
  model: string,
  path: string,
  wanted: number,
  signal: AbortSignal,
  host: LocalHost,
) {
  await runStudio(
    host,
    signal,
    'load',
    '--exact',
    '--context-length',
    String(wanted),
    '--identifier',
    model,
    '--ttl',
    String(idleSeconds),
    '--',
    path,
  );

  const loaded = running
    .safeParse(await inventory(host, signal, 'ps'))
    .data?.filter((row) => row.identifier === model);

  if (
    loaded?.length !== 1 ||
    loaded[0]!.modelKey !== model ||
    loaded[0]!.ttlMs !== idleSeconds * 1000
  )
    throw new Error(
      `LM Studio did not confirm ${model} with a ${idleSeconds}-second idle timeout. Check ${inventoryCommand('ps')} before retrying.`,
    );
}

/** Refuse unsuitable existing instances. Load only when none exists, then verify the actual context. */
export async function ensureLoaded(
  model: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  host: LocalHost = localHost,
): Promise<void> {
  const initial = await inspectForLoad(model, signal, request, host);

  if (initial.loaded) return;

  const path = exactPath(await downloadRows(host, signal), model);
  // During inventory another client may load the model or memory pressure may rise.
  const { loaded, wanted } = await inspectForLoad(model, signal, request, host);

  if (loaded) return;

  await loadForSession(model, path, wanted, signal, host);
  await verifyLoaded(model, signal, request, wanted);
}

/** Serialize preparation across Witch wrappers sharing a state directory. Never unlink the shared lock. */
export async function prepareLocal(
  model: string,
  signal: AbortSignal,
  homes: string,
  request: typeof fetch = fetch,
  host: LocalHost = localHost,
): Promise<void> {
  await interruptibleRead(
    () => mkdir(homes, { recursive: true, mode: 0o700 }),
    signal,
  );

  const key = createHash('sha256').update(model).digest('hex');
  const path = join(homes, `lmstudio-${key}.lock`);

  for (;;) {
    signal.throwIfAborted();

    const opening = tryOpenLocked(path, constants.O_CREAT | constants.O_RDWR, {
      mode: 0o600,
    });

    const handle = await interruptibleRead(() => opening, signal).catch(
      (error: unknown) => {
        // The filesystem operation itself can finish after cancellation.
        void opening.then((late) => late?.close()).catch(() => {});

        throw error;
      },
    );

    if (!handle) {
      await delay(25, undefined, { signal });

      continue;
    }

    try {
      signal.throwIfAborted();
      await ensureLoaded(model, signal, request, host);

      return;
    } finally {
      const closing = handle.close();
      // Even if the deadline already elapsed, start and observe the close.
      void closing.catch(() => {});
      await interruptibleRead(() => closing, signal);
    }
  }
}
