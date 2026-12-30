import { randomUUID } from 'node:crypto';
import { escapeRegExp } from '../../regexp.js';
import {
  checkObjectId,
  gitIn,
  remoteGit,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import type { BaseTracking } from './head-retention.js';

/** the remote's own settings that decide where and what a fetch reads, not how it reaches the endpoint. */
const endpointSettings = new Set(['url', 'pushurl', 'fetch', 'push', 'mirror']);

/**
 * fetch a base with no upstream from the saved endpoint through a one-use remote. its URL is the resolved one, and an
 * identity rule keeps a shorter `insteadOf` rule from rewriting it again, so the fetch doesn't follow the live remote's
 * name or edits. only a rule whose prefix is the whole URL can still redirect it, and a change between the check and
 * the fetch's own resolution can too.
 */
export async function fetchPinnedBase(
  git: Git,
  from: BaseTracking,
  base: string,
): Promise<string> {
  const pin = `witch-pinned-${randomUUID()}`;

  const own = (
    await unlessExit1(
      git(
        'config',
        '--null',
        '--get-regexp',
        `^remote\\.${escapeRegExp(from.name)}\\.[^.]+$`,
      ),
      '',
    )
  )
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const split = entry.indexOf('\n');

      return [entry.slice(0, split), entry.slice(split + 1)] as const;
    })
    .flatMap(([key, value]) => {
      const name = key.slice(key.lastIndexOf('.') + 1);

      return endpointSettings.has(name.toLowerCase())
        ? []
        : [[`remote.${pin}.${name}`, value] as const];
    });

  // environment pairs keep a literal `=` in the URL out of a -c key
  const env = { ...(git.env ?? process.env) };
  const taken = Number(env.GIT_CONFIG_COUNT ?? 0);

  const pairs = [
    [`remote.${pin}.url`, from.url],
    [`url.${from.url}.insteadOf`, from.url],
    ...own,
  ];

  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${taken + index}`] = key;
    env[`GIT_CONFIG_VALUE_${taken + index}`] = value;
  });

  env.GIT_CONFIG_COUNT = String(taken + pairs.length);
  const pinned = gitIn(git.cwd, git.signal, undefined, env);

  const verify = async () => {
    if ((await git('remote', 'get-url', '--', from.name)) !== from.url)
      throw new Error('the head remote changed during cleanup');
  };

  // a custom refspec can map another branch to origin/main. use this fetch's result.
  const args = ['--porcelain', '--no-tags', '--no-prune', '--refmap=', '--'];
  const ref = `refs/heads/${base}`;
  await verify();

  // the command error can include credentials from the URL
  const row = await remoteGit(pinned, 'fetch', ...args, pin, ref).catch(() => {
    throw git.signal?.reason ?? new Error(`could not fetch ${ref}`);
  });

  await verify();
  const target = /^\* 0+ ([a-f0-9]+) FETCH_HEAD$/.exec(row)?.[1] ?? '';
  checkObjectId(target);

  return target;
}
