import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inject } from 'vitest';
import { openLocked } from '../../src/persistence/lock.js';
import { exists } from './within.js';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const compiled = buildCli();
// keep the shared build outside each CLI behavior check's deadline
await compiled;

export function compiledCli(): Promise<string> {
  return compiled;
}

async function buildCli(): Promise<string> {
  const root = inject('cliBuild');
  const dist = join(root, 'dist');

  const lock = await openLocked(
    join(root, 'lock'),
    constants.O_CREAT | constants.O_RDWR,
  );

  try {
    if (!(await exists(dist))) {
      await promisify(execFile)(process.execPath, [
        join(repository, 'scripts/build.mjs'),
        dist,
      ]).catch((error: Error & { stdout: string }) => {
        if (error.stdout.trim()) error.message += `\n${error.stdout.trim()}`;

        throw error;
      });
    }
  } finally {
    await lock.close();
  }

  return join(dist, 'cli.js');
}
