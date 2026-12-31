import type { Memory } from './memory.js';

/**
 * saves in `original` that `latest` lacks, skipping one only when an accepted commit carries the same patch, hunk
 * positions included, and no earlier replayed save touched the same notes. git's patch ids ignore whitespace and positions.
 */
export async function unpublishedSaves(
  memory: Memory,
  root: string,
  latest: string,
  original: string,
): Promise<string[]> {
  const git = (args: string[]) => memory.git(root, args);
  const range = latest + '...' + original;

  const marked = (
    await git([
      'rev-list',
      '--cherry-mark',
      '--left-right',
      '--no-merges',
      '--reverse',
      range,
    ])
  )
    .split('\n')
    .filter(Boolean);

  const equivalent = marked
    .filter((line) => line.startsWith('='))
    .map((line) => line.slice(1));

  const patches = new Map<string, string>();

  for (const commit of equivalent)
    patches.set(
      commit,
      await git(['diff-tree', '-p', '--no-commit-id', commit]).then((text) =>
        text.replace(/^index .*\n/gm, ''),
      ),
    );

  const left = (await git(['rev-list', '--left-only', '--no-merges', range]))
    .split('\n')
    .filter(Boolean);

  const accepted = new Set(left.flatMap((commit) => patches.get(commit) ?? []));
  const replayed = new Set<string>();
  const saves: string[] = [];

  for (const line of marked) {
    const commit = line.slice(1);

    if (left.includes(commit)) continue;

    const files = (
      await git(['diff-tree', '-r', '--name-only', '--no-commit-id', commit])
    )
      .split('\n')
      .filter(Boolean);

    // a save after a replayed one on the same notes builds on what that replay changed, so it replays too
    if (
      accepted.has(patches.get(commit) ?? '\0') &&
      !files.some((file) => replayed.has(file))
    )
      continue;

    for (const file of files) replayed.add(file);

    saves.push(commit);
  }

  return saves;
}
