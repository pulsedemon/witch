import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';

/** whether `child` reads the kernel's process table, as opposed to the other perls, which locks and arguments use. */
function isKernelProcessRead(child: ChildProcess): boolean {
  return (
    child.spawnfile === '/usr/bin/perl' &&
    child.spawnargs.some((arg) => arg.includes('Cannot size processes'))
  );
}

/** an identity or process-table probe, whichever of `ps` and the kernel read the platform and pid count select. */
export function isProcessProbe(child: ChildProcess): boolean {
  return child.spawnfile === '/bin/ps' || isKernelProcessRead(child);
}

/** a lock or arguments probe, which is every perl that doesn't read the process table. */
export function isLockProbe(child: ChildProcess): boolean {
  return child.spawnfile === '/usr/bin/perl' && !isKernelProcessRead(child);
}

const counting = new AsyncLocalStorage<object>();

/**
 * `ps` counts `/bin/ps` spawns, `kernel` the perl reads of the process table, and `perl` every other perl, which locks and
 * arguments use. only spawns from `run`'s own async context count, so work an earlier test left running is excluded.
 */
export async function countProbes<T>(run: () => Promise<T>) {
  const probes = { ps: 0, kernel: 0, perl: 0, git: 0, sh: 0 };
  const own = {};

  const observe = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };

    if (counting.getStore() !== own) return;

    child.once('spawn', () => {
      if (child.spawnfile === '/bin/ps') probes.ps++;

      if (isKernelProcessRead(child)) probes.kernel++;
      else if (child.spawnfile === '/usr/bin/perl') probes.perl++;

      if (child.spawnfile === 'git') probes.git++;

      if (child.spawnfile === '/bin/sh') probes.sh++;
    });
  };

  subscribe('child_process', observe);

  try {
    return { value: await counting.run(own, run), ...probes };
  } finally {
    unsubscribe('child_process', observe);
  }
}
