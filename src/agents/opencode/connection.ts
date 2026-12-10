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

/** runs a pinned `opencode auth` command in the environment its familiar servers get, so it sees exactly the credentials they will. */
export async function opencodeAuth(
  args: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  const executable = nativeExecutable('opencode');

  if (!executable) throw new Error('Native executable not found: opencode');

  const configHome = await emptyConfigHome();

  try {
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

/**
 * whether opencode's provider has a stored connection. a positive answer holds for the process; a negative or failed
 * read is asked again next time.
 */
export async function checkOpencodeConnection(
  signal: AbortSignal,
  list: ListIntegrations = listIntegrations,
): Promise<boolean> {
  if (connected) return true;

  try {
    const integrations = integrationsSchema.parse(
      JSON.parse(await list(signal)),
    );

    connected = integrations.some(
      ({ id, connections }) => id === opencodeProvider && connections.length,
    );
  } catch {
    return false;
  }

  return connected;
}
