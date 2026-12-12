import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import {
  commitAt,
  gitIn,
  isAncestor,
  unlessExit1,
} from '../repository/checkout-git.js';
import type { PullRequest } from '../repository/pull-requests.js';
import { readGitHubReviews } from './github-reviews.js';
import type { DiscoveryBlockers, Texts } from './review.js';

export interface ReviewExpansion {
  root: string;
  tip: string;
  corrected: Texts;
  discovery: DiscoveryBlockers & { texts: Texts };
}

export const reviewTip = (cwd: string, signal?: AbortSignal) =>
  commitAt(gitIn(cwd, signal), 'HEAD');

export async function checkPublishedHead(
  pr: PullRequest,
  cwd: string,
  signal: AbortSignal,
) {
  const { pullRequest, baseCommit } = await readGitHubReviews(pr, cwd, signal);

  if (
    pullRequest.state !== 'OPEN' ||
    pullRequest.branch !== pr.branch ||
    pullRequest.base !== pr.base ||
    pullRequest.commit !== pr.commit
  )
    throw new Error('The published pull request head changed.');

  return baseCommit;
}

export const checkoutTexts = (root: string, cwd: string, texts: Texts): Texts =>
  Object.fromEntries(
    Object.entries(texts).map(([path, text]) => [
      relative(root, resolve(cwd, path)),
      text,
    ]),
  );

interface Entry {
  oid: string;
  mode: string;
}

function treeEntries(tree: string): Map<string, Entry> {
  return new Map(
    tree
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf('\t');
        const [mode = '', , oid = ''] = entry.slice(0, tab).split(' ');

        return [entry.slice(tab + 1), { oid, mode }];
      }),
  );
}

async function committedEntries(
  git: ReturnType<typeof gitIn>,
  tip: string,
  paths: readonly string[],
) {
  return paths.length
    ? treeEntries(
        await git('--literal-pathspecs', 'ls-tree', '-rz', tip, '--', ...paths),
      )
    : new Map<string, Entry>();
}

export async function checkCommittedTexts(
  root: string,
  tip: string,
  texts: Texts,
  signal: AbortSignal,
) {
  const git = gitIn(root, signal, 'C');
  const entries = await committedEntries(git, tip, Object.keys(texts));
  checkTexts(entries, texts);
}

function checkTexts(entries: Map<string, Entry>, texts: Texts) {
  for (const [path, text] of Object.entries(texts)) {
    const entry = entries.get(path);

    const matches = (value: string) =>
      createHash(entry?.oid.length === 64 ? 'sha256' : 'sha1')
        .update(`blob ${Buffer.byteLength(value)}\0`)
        .update(value)
        .digest('hex') === entry?.oid;

    if (
      !entry ||
      !/^100(?:644|755)$/.test(entry.mode) ||
      (!matches(text) && !matches(text.replaceAll('\r\n', '\n')))
    )
      throw new Error(
        `The reviewed bytes do not match the prepared commit: ${path}`,
      );
  }
}

/** include a changed path even when a later outgoing commit restores its original blob. */
export async function expandedTargets(
  root: string,
  pr: PullRequest,
  originalTip: string,
  tip: string,
  files: readonly string[],
  signal: AbortSignal,
) {
  const git = gitIn(root, signal, 'C');

  const [current, extendsOriginal, extendsPublished, publishedBase] =
    await Promise.all([
      reviewTip(root, signal),
      isAncestor(git, originalTip, tip),
      isAncestor(git, pr.commit, originalTip),
      checkPublishedHead(pr, root, signal),
    ]);

  if (current !== tip) throw new Error('The prepared review commit changed.');

  if (!extendsOriginal || !extendsPublished || tip === originalTip)
    throw new Error('The expanded fix must extend the original review commit.');

  const base = publishedBase
    ? await unlessExit1(
        git('rev-parse', '--verify', '--quiet', `${publishedBase}^{commit}`),
        '',
      )
    : '';

  const changes = await git(
    'log',
    '--diff-merges=remerge',
    '--format=',
    '--name-only',
    '--no-renames',
    '-z',
    `${pr.commit}..${tip}`,
    ...(base ? ['--not', base] : []),
  );

  const paths = [...new Set(changes.split('\0').filter(Boolean))];
  const tree = await committedEntries(git, tip, paths);
  const live = paths.filter((path) => tree.has(path));
  const deleted = paths.filter((path) => !tree.has(path));

  if (
    (!live.length && !deleted.length) ||
    new Set(files).size !== files.length ||
    live.length !== files.length ||
    live.some((path) => !files.includes(path))
  )
    throw new Error('The successor review must cover every outgoing file.');

  const removals = deleted.length
    ? await git(
        '--literal-pathspecs',
        'log',
        '--format=',
        '--full-history',
        '--diff-merges=separate',
        '--diff-filter=D',
        '--patch',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--no-renames',
        `${pr.commit}..${tip}`,
        ...(base ? ['--not', base] : []),
        '--',
        ...deleted,
      )
    : '';

  return {
    deleted,
    removals,
    checkTexts: (texts: Texts) => checkTexts(tree, texts),
  };
}
