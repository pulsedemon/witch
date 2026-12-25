import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { errorMessage } from '../../errors.js';
import { localServer } from './models.js';

const execute = promisify(execFile);
const server = new URL(localServer);
/** Supplying both fields bypasses CLI instance discovery, including LMS_API_SERVER_INFO_PATH. */
const endpoint = ['--host', server.hostname, '--port', server.port];

export type MemoryPressure = 'normal' | 'warning' | 'critical';

export interface LocalHost {
  pressure(signal?: AbortSignal): Promise<MemoryPressure | undefined>;

  run(args: string[], signal: AbortSignal): Promise<string>;
}

/** Recovery commands must inspect the same server as the original request. */
export function inventoryCommand(command: 'ls' | 'ps') {
  return ['lms', command, ...endpoint, '--json'].join(' ');
}

export function runStudio(
  host: LocalHost,
  signal: AbortSignal,
  command: 'ls' | 'load' | 'ps',
  ...args: string[]
) {
  signal.throwIfAborted();

  return host.run([command, ...endpoint, ...args], signal);
}

/** where LM Studio's installer puts its CLI, whatever PATH a shell has. */
export const lmsInstall = () => join(homedir(), '.lmstudio', 'bin', 'lms');

/** macOS reports dispatch memory-pressure flags. An unavailable reading leaves routing based on the task. */
export const localHost: LocalHost = {
  async pressure(signal) {
    if (process.platform !== 'darwin' || signal?.aborted) return undefined;

    const result = await execute(
      '/usr/sbin/sysctl',
      ['-n', 'kern.memorystatus_vm_pressure_level'],
      { signal, timeout: 500 },
    ).catch(() => undefined);

    switch (result?.stdout.trim()) {
      case '1':
        return 'normal';

      case '2':
        return 'warning';

      case '4':
        return 'critical';

      default:
        return undefined;
    }
  },

  async run(args, signal) {
    const options = { cwd: homedir(), signal };

    try {
      try {
        // first, so the cold launch check and the launch run one binary whatever PATH each shell has
        return (await execute(lmsInstall(), args, options)).stdout;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

        return (await execute('lms', args, options)).stdout;
      }
    } catch (error) {
      signal.throwIfAborted();

      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error(
          'A cold local launch needs the LM Studio CLI. Install lms and put it on PATH.',
          { cause: error },
        );

      throw new Error(`LM Studio CLI failed: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  },
};
