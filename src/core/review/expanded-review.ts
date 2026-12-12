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

export class ExpandedReviewRefusal extends Error {}

const literalGit = (cwd: string, signal?: AbortSignal) => {
  const git = gitIn(cwd, signal, 'C');

  return (...args: string[]) => git('--no-replace-objects', ...args);
};

export const reviewTip = (cwd: string, signal?: AbortSignal) =>
  commitAt(literalGit(cwd, signal), 'HEAD');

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
    throw new ExpandedReviewRefusal('The published pull request head changed.');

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
  const git = literalGit(root, signal);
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
      throw new ExpandedReviewRefusal(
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
  const git = literalGit(root, signal);

  const [current, extendsOriginal, extendsPublished, publishedBase] =
    await Promise.all([
      reviewTip(root, signal),
      isAncestor(git, originalTip, tip),
      isAncestor(git, pr.commit, originalTip),
      checkPublishedHead(pr, root, signal),
    ]);

  if (current !== tip)
    throw new ExpandedReviewRefusal('The prepared review commit changed.');

  if (!extendsOriginal || !extendsPublished || tip === originalTip)
    throw new ExpandedReviewRefusal(
      'The expanded fix must extend the original review commit.',
    );

  if (!publishedBase)
    throw new ExpandedReviewRefusal(
      'GitHub did not report the published base commit.',
    );

  const base = await unlessExit1(
    git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${publishedBase}^{commit}`,
    ),
    '',
  );

  if (base !== publishedBase)
    throw new ExpandedReviewRefusal(
      `The published base commit ${publishedBase} is unavailable locally.`,
    );

  const outgoing = [`${pr.commit}..${tip}`, '--not', base];

  if (await git('rev-list', '--min-parents=3', '--max-count=1', ...outgoing))
    throw new ExpandedReviewRefusal(
      'Expanded review cannot verify an outgoing merge with more than two parents.',
    );

  const changes = await git(
    'log',
    '--diff-merges=remerge',
    '--format=',
    '--name-only',
    '--no-renames',
    '-z',
    ...outgoing,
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
    throw new ExpandedReviewRefusal(
      'The successor review must cover every outgoing file.',
    );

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
        ...outgoing,
        '--',
        ...deleted,
      )
    : '';

  return {
    base,
    deleted,
    removals,
    checkTexts: (texts: Texts) => checkTexts(tree, texts),
  };
}
