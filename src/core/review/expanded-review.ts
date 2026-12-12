import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { NativeStop, stopDeadline } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import {
  commitAt,
  gitIn,
  isAncestor,
  unlessExit1,
} from '../repository/checkout-git.js';
import type { PullRequest } from '../repository/pull-requests.js';
import type { ReviewBatch } from './feedback-receipts.js';
import { readGitHubReviews } from './github-reviews.js';
import { interruptibleRead, snapshotTargets } from './review-files.js';
import type { DiscoveryBlockers, Texts } from './review.js';

export interface ReviewExpansion {
  root: string;
  tip: string;
  corrected: Texts;
  discovery: DiscoveryBlockers & { texts: Texts };
}

export class ExpandedReviewRefusal extends Error {}

const execute = promisify(execFile);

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

export interface ReviewVerification {
  batch: ReviewBatch;
  tip: string;
  base?: string;
}

export async function checkExpandedReviewBinding(
  {
    cwd,
    expansion,
    verification,
    control,
  }: {
    cwd: string;
    expansion?: ReviewExpansion;
    verification?: ReviewVerification;
    control?: string;
  },
  stop: AbortSignal,
): Promise<string | undefined> {
  const timeout = new AbortController();

  const timer = setTimeout(
    () => timeout.abort(new NativeStop({ deadline: stopDeadline() })),
    30_000,
  );

  const signal = AbortSignal.any([stop, timeout.signal]);

  try {
    const tip = await reviewTip(cwd, signal);

    if (tip !== (expansion?.tip ?? verification?.tip))
      return 'the prepared review commit changed';

    if (expansion) {
      const { root, corrected } = expansion;

      const current = await interruptibleRead(
        () =>
          snapshotTargets(
            root,
            Object.keys(corrected),
            [root],
            signal,
            control,
          ),
        signal,
      );

      if (
        Object.entries(corrected).some(
          ([path, text]) => current.texts[path] !== text,
        )
      )
        return 'the correction targets changed before expansion';
    } else if (verification) {
      const currentBase = await checkPublishedHead(
        verification.batch.pullRequest,
        cwd,
        signal,
      );

      if (currentBase !== verification.base)
        return 'the published base changed after verification';
    }
  } catch (error) {
    if (
      stop.aborted &&
      error !== signal.reason &&
      !(error instanceof Error && error.name === 'AbortError')
    )
      throw error;

    return `the expanded review binding could not be checked: ${errorMessage(error)}`;
  } finally {
    clearTimeout(timer);
  }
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

/** stage raw regular blobs without checkout filters, archive attributes or links outside the commit. */
export async function committedReviewContext(
  root: string,
  tip: string,
  directory: string,
  signal: AbortSignal,
) {
  const git = literalGit(root, signal);

  const entries = [...treeEntries(await git('ls-tree', '-rz', tip))].filter(
    ([, { mode }]) => /^100(?:644|755)$/.test(mode),
  );

  await mkdir(directory, { mode: 0o700 });

  if (!entries.length) return;

  signal.throwIfAborted();

  const reading = execute(
    'git',
    ['--no-replace-objects', 'cat-file', '--batch'],
    {
      cwd: root,
      encoding: 'buffer',
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60_000,
      signal,
    },
  );

  // the command's result reports a closed stdin, including failure to start
  reading.child.stdin!.on('error', () => {});
  reading.child.stdin!.end(entries.map(([, { oid }]) => `${oid}\n`).join(''));
  const { stdout } = await reading;
  let at = 0;

  for (const [path, { oid }] of entries) {
    signal.throwIfAborted();
    const header = stdout.indexOf(10, at);

    const [object, type, length] = stdout
      .toString('ascii', at, header)
      .split(' ');

    const size = Number(length);
    const end = header + 1 + size;

    if (
      header < at ||
      object !== oid ||
      type !== 'blob' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      stdout[end] !== 10
    )
      throw new ExpandedReviewRefusal(
        `The committed review context could not read ${path}.`,
      );

    if (
      isAbsolute(path) ||
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            part.toLowerCase() === '.git',
        )
    )
      throw new ExpandedReviewRefusal(
        `Invalid path in the committed review context: ${path}`,
      );

    const file = resolve(directory, path);
    await mkdir(dirname(file), { recursive: true });

    await writeFile(file, stdout.subarray(header + 1, end), {
      flag: 'wx',
      mode: 0o400,
      signal,
    });

    at = end + 1;
  }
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

  const names = [
    '--name-only',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '-z',
  ];

  const changes = await git(
    'log',
    '--diff-merges=combined',
    '--format=',
    ...names,
    ...outgoing,
  );

  const mergeBases = await unlessExit1(
    git('merge-base', '--all', base, tip),
    '',
  );

  if (!mergeBases)
    throw new ExpandedReviewRefusal(
      'The prepared commit has no common ancestor with the published base.',
    );

  const touched = new Set(changes.split('\0').filter(Boolean));

  // a merge can keep one parent's blob while restoring a path removed by the base
  for (const ancestor of mergeBases.split('\n')) {
    const final = await git('diff', ...names, ancestor, tip, '--');

    for (const path of final.split('\0')) if (path) touched.add(path);
  }

  const paths = [...touched];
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
