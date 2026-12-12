import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { commitAt, gitIn, isAncestor } from '../repository/checkout-git.js';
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
  const { pullRequest } = await readGitHubReviews(pr, cwd, signal);

  if (
    pullRequest.state !== 'OPEN' ||
    pullRequest.branch !== pr.branch ||
    pullRequest.commit !== pr.commit
  )
    throw new Error('The published pull request head changed.');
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

  const [current, extendsOriginal, extendsPublished] = await Promise.all([
    reviewTip(root, signal),
    isAncestor(git, originalTip, tip),
    isAncestor(git, pr.commit, originalTip),
    checkPublishedHead(pr, root, signal),
  ]);

  if (current !== tip) throw new Error('The prepared review commit changed.');

  if (!extendsOriginal || !extendsPublished || tip === originalTip)
    throw new Error('The expanded fix must extend the original review commit.');

  const changes = await git(
    'log',
    '--first-parent',
    '--diff-merges=remerge',
    '--format=',
    '--name-only',
    '--no-renames',
    '-z',
    `${pr.commit}..${tip}`,
  );

  const paths = [...new Set(changes.split('\0').filter(Boolean))];

  const tree = paths.length
    ? treeEntries(
        await git('--literal-pathspecs', 'ls-tree', '-rz', tip, '--', ...paths),
      )
    : new Map<string, Entry>();

  const live = paths.filter((path) => tree.has(path));
  const deleted = paths.filter((path) => !tree.has(path));

  if (
    (!live.length && !deleted.length) ||
    new Set(files).size !== files.length ||
    live.length !== files.length ||
    live.some((path) => !files.includes(path))
  )
    throw new Error('The successor review must cover every outgoing file.');

  return {
    deleted,
    checkTexts(texts: Texts) {
      for (const path of live) {
        const entry = tree.get(path)!;
        const text = texts[path]!;

        const matches = (value: string) =>
          createHash(entry.oid.length === 64 ? 'sha256' : 'sha1')
            .update(`blob ${Buffer.byteLength(value)}\0`)
            .update(value)
            .digest('hex') === entry.oid;

        if (
          !/^100(?:644|755)$/.test(entry.mode) ||
          (!matches(text) && !matches(text.replaceAll('\r\n', '\n')))
        )
          throw new Error(
            `The reviewed bytes do not match the prepared commit: ${path}`,
          );
      }
    },
  };
}
