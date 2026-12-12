import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { NativeStop, stopDeadline } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import {
  commitAt,
  gitIn,
  isAncestor,
  unlessExit1,
} from '../repository/checkout-git.js';
import { streamCommand } from '../repository/command.js';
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

class GitBytes {
  private chunk: Buffer = Buffer.alloc(0);

  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async fill(): Promise<boolean> {
    const next = await this.source.next();

    if (next.done) return false;

    this.chunk = next.value;

    return true;
  }

  async field(delimiter: number): Promise<Buffer | undefined> {
    const fragments: Buffer[] = [];
    let size = 0;

    while (this.chunk.length || (await this.fill())) {
      const end = this.chunk.indexOf(delimiter);

      if (end >= 0) {
        const tail = this.chunk.subarray(0, end);
        this.chunk = this.chunk.subarray(end + 1);

        return fragments.length ? Buffer.concat([...fragments, tail]) : tail;
      }

      fragments.push(this.chunk);
      size += this.chunk.length;

      if (size > 64 * 1024)
        throw new ExpandedReviewRefusal('A Git tree record exceeded 64 KiB.');

      this.chunk = Buffer.alloc(0);
    }

    if (size) throw new Error('Git returned an incomplete tree record.');
  }

  async *blob(size: number): AsyncIterable<Buffer> {
    while (size > 0) {
      if (!this.chunk.length && !(await this.fill()))
        throw new Error('Git returned an incomplete blob.');

      const length = Math.min(size, this.chunk.length);
      const part = this.chunk.subarray(0, length);
      this.chunk = this.chunk.subarray(length);
      size -= length;
      yield part;
    }

    if (this.chunk.length === 0) await this.fill();

    if (this.chunk[0] !== 10)
      throw new Error('Git returned an incomplete blob.');

    this.chunk = this.chunk.subarray(1);
  }
}

function rawGit(root: string, args: readonly string[], signal: AbortSignal) {
  const { input, output, finished, close } = streamCommand(
    'git',
    ['--no-replace-objects', ...args],
    {
      cwd: root,
      env: {
        ...process.env,
        LC_ALL: 'C',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: 60_000,
      signal,
    },
  );

  // write's callback or the child's exit reports a closed stdin
  input.on('error', () => {});

  return {
    input,
    finished,
    close,
    stdout: new GitBytes(output[Symbol.asyncIterator]()),
  };
}

function pipeInterrupted(error: unknown, signal: AbortSignal) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;

  return (
    signal.aborted ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'EPIPE' ||
    code === 'ERR_STREAM_DESTROYED'
  );
}

async function* gitRecords(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
) {
  const { input, stdout, finished, close } = rawGit(root, args, signal);
  input.end();

  try {
    for (let record; (record = await stdout.field(0));) {
      signal.throwIfAborted();

      if (!isUtf8(record))
        throw new ExpandedReviewRefusal(
          'A committed Git path is not valid UTF-8.',
        );

      yield record.toString('utf8');
    }

    await finished;
  } catch (error) {
    if (pipeInterrupted(error, signal)) await finished;

    throw error;
  } finally {
    await close();
  }
}

async function* treeEntries(root: string, tip: string, signal: AbortSignal) {
  for await (const record of gitRecords(
    root,
    ['ls-tree', '-rz', tip],
    signal,
  )) {
    const tab = record.indexOf('\t');
    const [mode = '', , oid = ''] = record.slice(0, tab).split(' ');
    yield [record.slice(tab + 1), { oid, mode }] as const;
  }
}

/** stage raw regular blobs without checkout filters, archive attributes or links outside the commit. */
export async function committedReviewContext(
  root: string,
  tip: string,
  directory: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  await mkdir(directory, { mode: 0o700 });

  const { input, stdout, finished, close } = rawGit(
    root,
    ['cat-file', '--batch'],
    signal,
  );

  try {
    for await (const [path, { oid, mode }] of treeEntries(root, tip, signal)) {
      if (!/^100(?:644|755)$/.test(mode)) continue;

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

      await new Promise<void>((resolve, reject) =>
        input.write(`${oid}\n`, (error) => (error ? reject(error) : resolve())),
      );

      const header = await stdout.field(10);
      const [object, type, length] = header?.toString('ascii').split(' ') ?? [];
      const size = Number(length);

      if (
        object !== oid ||
        type !== 'blob' ||
        !Number.isSafeInteger(size) ||
        size < 0
      )
        throw new ExpandedReviewRefusal(
          `The committed review context could not read ${path}.`,
        );

      const file = resolve(directory, path);
      await mkdir(dirname(file), { recursive: true });

      await writeFile(file, stdout.blob(size), {
        flag: 'wx',
        mode: 0o400,
        signal,
      });
    }

    input.end();
    await finished;
  } catch (error) {
    if (pipeInterrupted(error, signal)) await finished;

    throw error;
  } finally {
    await close();
  }
}

async function committedEntries(
  root: string,
  tip: string,
  paths: Set<string>,
  signal: AbortSignal,
) {
  const entries = new Map<string, Entry>();

  if (paths.size)
    for await (const [path, entry] of treeEntries(root, tip, signal))
      if (paths.has(path)) entries.set(path, entry);

  return entries;
}

async function addChangedPaths(
  root: string,
  args: readonly string[],
  paths: Set<string>,
  signal: AbortSignal,
): Promise<void> {
  let modes: string[] | undefined;

  for await (const record of gitRecords(root, args, signal)) {
    if (modes) {
      if (modes.includes('160000'))
        throw new ExpandedReviewRefusal(
          `Expanded review cannot represent a changed submodule: ${record}`,
        );

      paths.add(record);
      modes = undefined;

      continue;
    }

    const parents = /^:+/.exec(record)?.[0].length;

    if (!parents) throw new Error('Git returned an invalid raw diff record.');

    modes = record.slice(parents).split(' ', parents + 1);
  }

  if (modes) throw new Error('Git returned an incomplete raw diff record.');
}

export async function checkCommittedTexts(
  root: string,
  tip: string,
  texts: Texts,
  signal: AbortSignal,
) {
  const entries = await committedEntries(
    root,
    tip,
    new Set(Object.keys(texts)),
    signal,
  );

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
    '--raw',
    '--ignore-submodules=none',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '-z',
  ];

  const touched = new Set<string>();

  await addChangedPaths(
    root,
    [
      'log',
      '--diff-merges=combined',
      '--no-show-signature',
      '--format=',
      ...names,
      ...outgoing,
    ],
    touched,
    signal,
  );

  const mergeBases = await unlessExit1(
    git('merge-base', '--all', base, tip),
    '',
  );

  if (!mergeBases)
    throw new ExpandedReviewRefusal(
      'The prepared commit has no common ancestor with the published base.',
    );

  // a merge can keep one parent's blob while restoring a path removed by the base
  for (const ancestor of mergeBases.split('\n'))
    await addChangedPaths(
      root,
      ['diff', ...names, ancestor, tip, '--'],
      touched,
      signal,
    );

  const paths = [...touched];
  const tree = await committedEntries(root, tip, touched, signal);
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
        '--no-show-signature',
        '--diff-filter=D',
        '--ignore-submodules=none',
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
