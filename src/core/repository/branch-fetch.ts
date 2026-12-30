import {
  checkObjectId,
  fetchRemote,
  remoteGit,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import type { BaseTracking } from './head-retention.js';

/**
 * `refs/heads/<branch>` on the named remote, since a custom refspec can map another branch to its tracking ref. a bound
 * remote keeps its URL across the lookup. the commit comes from `ls-remote`, as FETCH_HEAD is shared with other fetches.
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
  const listed = await remoteGit(git, 'ls-remote', '--', name, ref);

  const id =
    listed
      .split('\n')
      .map((row) => row.split('\t'))
      .find((row) => row[1] === ref)?.[0] ?? '';

  if (!id) throw new Error(`${name} has no ${ref}`);

  checkObjectId(id);

  const args = [
    '--no-write-fetch-head',
    '--no-tags',
    '--no-prune',
    '--refmap=',
  ];

  await fetchRemote(git, ...args, '--', name, ref);
  await verify();
  // a branch rewritten between the lookup and the fetch leaves the listed commit unfetched
  await git('cat-file', '-e', `${id}^{commit}`);

  return id;
}

/** the ref the remote's default fetch writes `refs/heads/<branch>` to, if any of its refspecs maps it. */
export async function trackingRef(git: Git, remote: string, branch: string) {
  const specs = await unlessExit1(
    git('config', '--get-all', `remote.${remote}.fetch`),
    '',
  );

  const ref = `refs/heads/${branch}`;

  // a pattern holds at most one `*`, which matches any run of characters, `/` included
  const match = (pattern: string) => {
    const [prefix, suffix] = pattern.split('*');

    if (suffix === undefined) return pattern === ref ? '' : undefined;

    if (
      ref.length >= prefix!.length + suffix.length &&
      ref.startsWith(prefix!) &&
      ref.endsWith(suffix)
    )
      return ref.slice(prefix!.length, ref.length - suffix.length);
  };

  const lines = specs.split('\n').filter(Boolean);

  if (
    lines.some(
      (spec) => spec.startsWith('^') && match(spec.slice(1)) !== undefined,
    )
  )
    return;

  for (const spec of lines) {
    const [source, destination] = spec.replace(/^\+/, '').split(':');
    const matched = spec.startsWith('^') ? undefined : match(source!);

    if (destination && matched !== undefined)
      return destination.replaceAll('*', () => matched);
  }
}
