import { spawnSync } from 'node:child_process';
import { constants, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openLocked } from './lock.js';

/**
 * this process's directory under `parent`, named after its pid and removed when it exits. those a killed process
 * or a replaced quit left, named after one that's gone or after an earlier process with this pid, go first; `keep`
 * retains this pid's, which a `/restart` replacement inherits through `execve`.
 */
export async function instanceDirectory(
  parent: string,
  { keep = false }: { keep?: boolean } = {},
): Promise<string> {
  mkdirSync(parent, { recursive: true });

  // serialize the sweep with creation so pid reuse cannot replace a directory during removal.
  const lock = await openLocked(
    parent,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );

  try {
    for (const name of readdirSync(parent))
      if (
        /^\d+$/.test(name) &&
        (Number(name) === process.pid ? !keep : !processRunning(Number(name)))
      )
        removeDirectory(join(parent, name));

    const directory = join(parent, String(process.pid));
    mkdirSync(directory, { recursive: true });
    process.once('exit', () => removeDirectory(directory));

    return directory;
  } finally {
    await lock.close();
  }
}

/** only ESRCH means gone: EPERM is another user's live process. */
export function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** what can't be removed stays for a later launch, since a throw here would end launch or skip later exit listeners. */
function removeDirectory(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // a read-only directory an agent's command left stops rm until it's made writable
    spawnSync('/bin/chmod', ['-R', 'u+rwx', directory]);

    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // a later launch removes it
    }
  }
}
