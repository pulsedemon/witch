import { glob, readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { onTestFinished, vi } from 'vitest';
import type { Run } from '../../src/core/repository/repository.js';
import { git } from './git.js';
import { merged, refreshStep } from './merged.js';

export async function installed() {
  const { root, origin, other } = await merged({ 'a.txt': 'a\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const calls: string[] = [];

  const run: Run = async (_, args) => {
    calls.push(refreshStep(args));

    return { stdout: '' };
  };

  const recorded = async () => {
    const cwd = join(install, '.git');
    const bases = [];

    for await (const name of glob('witch-refresh-pending.*', { cwd }))
      bases.push((await readFile(join(cwd, name), 'utf8')).split('\n')[0]);

    return bases.sort();
  };

  const rebuilt = async () =>
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`;

  return { root, origin, other, install, calls, run, recorded, rebuilt };
}

export const skipped = (install: string, base = 'main') =>
  `Witch's checkout at ${install} isn't clean on ${base}, so it wasn't rebuilt. Witch rebuilds it once it is clean on ${base}.`;

/** wake a waiting refresh when the builder publishes, without waiting out its poll interval. */
export function pollAfterPublication(builder: Promise<unknown>) {
  const delay = timers.setTimeout;

  const poll = vi
    .spyOn(timers, 'setTimeout')
    .mockImplementation((ms, value, options) =>
      ms === 100 ? builder.then(() => value) : delay(ms, value, options),
    );

  syncBuiltinESMExports();

  onTestFinished(() => {
    poll.mockRestore();
    syncBuiltinESMExports();
  });
}
