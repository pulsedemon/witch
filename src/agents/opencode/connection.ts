import { execFile } from 'node:child_process';
import type { PromiseWithChild } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { nativeExecutable } from '../executable.js';
import { nativeLaunch } from '../native-launch.js';
import { opencodeProvider } from './models.js';
import { emptyConfigHome, launchEnvironment } from './server.js';

const run = promisify(execFile);

const integrationsSchema = z.array(
  z.object({ id: z.string(), connections: z.array(z.unknown()) }),
);

/** `opencode auth list --format json`'s output, which names each integration and how it connects but never its secret. */
export type ListIntegrations = (signal: AbortSignal) => Promise<string>;

/** runs a pinned `opencode auth` command with its familiar servers' empty config home, on the data directory where opencode stores the user's credentials. */
export async function opencodeAuth(
  args: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  const executable = nativeExecutable('opencode');

  if (!executable) throw new Error('Native executable not found: opencode');

  const configHome = await emptyConfigHome();

  try {
    // execFile spawns its child even when the signal has already aborted
    signal.throwIfAborted();
    let output!: PromiseWithChild<{ stdout: string }>;

    nativeLaunch(executable, (command) => {
      output = run(command, ['auth', ...args, '--standalone'], {
        env: launchEnvironment(configHome),
        signal,
      });

      return output.child;
    });

    return (await output).stdout;
  } finally {
    await rm(configHome, { recursive: true, force: true });
  }
}

const listIntegrations: ListIntegrations = (signal) =>
  opencodeAuth(['list', '--format', 'json'], signal);

let connected = false;

/** whether this process has seen opencode's provider connected; synchronous readers take this. */
export function opencodeConnected(): boolean {
  return connected;
}

/** a read's own bound, since a caller giving up must not kill a read another caller is waiting on. */
const readDeadline = 10_000;
let reading: Promise<boolean> | undefined;

async function read(list: ListIntegrations): Promise<boolean> {
  try {
    const integrations = integrationsSchema.parse(
      JSON.parse(await list(AbortSignal.timeout(readDeadline))),
    );

    connected = integrations.some(
      ({ id, connections }) => id === opencodeProvider && connections.length,
    );
  } catch {
    return false;
  }

  return connected;
}

/**
 * whether opencode's provider has a stored connection, or `undefined` when the caller's signal ended its wait first.
 * a positive answer holds for the process; callers share the one read in flight, and a negative or failed read is
 * asked again next time.
 */
export async function checkOpencodeConnection(
  signal?: AbortSignal,
  list: ListIntegrations = listIntegrations,
): Promise<boolean | undefined> {
  if (connected) return true;

  reading ??= read(list).finally(() => {
    reading = undefined;
  });

  if (!signal) return reading;

  const givenUp = new Promise<undefined>((resolve) => {
    if (signal.aborted) resolve(undefined);
    else
      signal.addEventListener('abort', () => resolve(undefined), {
        once: true,
      });
  });

  return Promise.race([reading, givenUp]);
}
