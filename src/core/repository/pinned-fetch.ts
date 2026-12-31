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

/** Git rewrites the one-use URL once, so even a rule matching the whole resolved URL cannot redirect this fetch. */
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
    [`remote.${pin}.url`, pin],
    [`url.${from.url}.insteadOf`, pin],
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
