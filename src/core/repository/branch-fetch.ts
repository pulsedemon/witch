import { readFile } from 'node:fs/promises';
import { checkObjectId, fetchRemote, gitPath } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import type { BaseTracking } from './head-retention.js';

/**
 * `refs/heads/<branch>` on the named remote, since a custom refspec can map another branch to its tracking ref. a bound
 * remote keeps its URL across the fetch. FETCH_HEAD keeps submodule recursion, but a concurrent fetch can overwrite it.
 */
export async function fetchBranch(
  git: Git,
  remote: string | BaseTracking,
  branch: string,
): Promise<string> {
  const { name, url } =
    typeof remote === 'string' ? { name: remote, url: undefined } : remote;

  const verify = async () => {
    if (url && (await git('remote', 'get-url', '--', name)) !== url)
      throw new Error('the head remote changed during cleanup');
  };

  const ref = `refs/heads/${branch}`;
  await verify();
  const args = ['--write-fetch-head', '--no-tags', '--no-prune', '--refmap='];
  await fetchRemote(git, ...args, '--', name, ref);
  await verify();
  const written = await readFile(await gitPath(git, 'FETCH_HEAD'), 'utf8');
  const row = /^([a-f0-9]+)\t\tbranch '(.*)' of [^\n]*\n$/.exec(written);

  if (row?.[2] !== branch) throw new Error(`could not read the fetched ${ref}`);

  checkObjectId(row[1]!);

  return row[1]!;
}
