import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitIn } from '../../src/core/repository/checkout-git.js';
import type { Git } from '../../src/core/repository/checkout-git.js';
import { checkoutUpstream } from '../../src/core/repository/checkout-upstream.js';
import { retryRefresh } from '../../src/core/repository/install-refresh.js';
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

export const retried = (install: string, run: Run, posted: string[] = []) =>
  retryRefresh(
    install,
    'main',
    new AbortController().signal,
    (text) => posted.push(text),
    { run },
  );

export async function prefetched(
  root: string,
  target: string,
  upstream = 'origin/main',
) {
  const tracking = await checkoutUpstream(gitIn(root), 'main');
  assert.ok(tracking);

  return {
    upstream,
    target,
    async verifyUpstream(runner: Git) {
      assert.equal(await checkoutUpstream(runner, 'main'), tracking);
    },
  };
}
