import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { unlessGone } from '../../persistence/json.js';
import { unlessExit1 } from './checkout-git.js';
import type { Git } from './checkout-git.js';

/** include targets can gain their first setting during the checkout read. */
export async function configStamps(git: Git) {
  const files = new Set<string>();

  for (const name of ['config', 'config.worktree'])
    files.add(
      await git('rev-parse', '--path-format=absolute', '--git-path', name),
    );

  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const paths = await unlessExit1(git('var', name), '');

    for (const file of paths.split('\n'))
      if (file) files.add(resolve(git.cwd, file));
  }

  const includes = await unlessExit1(
    git(
      'config',
      '--null',
      '--show-origin',
      '--type=path',
      '--get-regexp',
      '^include(if\\..*)?\\.path$',
    ),
    '',
  );

  const entries = includes.split('\0');

  for (let i = 0; i + 1 < entries.length; i += 2) {
    const origin = entries[i]!.match(/^file:(.+)$/s)?.[1];
    const entry = entries[i + 1]!;
    const target = entry.slice(entry.indexOf('\n') + 1);

    if (origin && target) {
      const source = resolve(git.cwd, origin);
      files.add(source);
      files.add(resolve(dirname(source), target));
    }
  }

  return async () => {
    const stamps = [];

    for (const file of files) {
      const entry = await unlessGone(stat(file, { bigint: true }));

      stamps.push(
        entry?.isFile() ? `${entry.ino}:${entry.ctimeNs}:${entry.size}` : '',
      );
    }

    return stamps.join(',');
  };
}
