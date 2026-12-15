import { isUtf8 } from 'node:buffer';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { joinStops, NativeStop, stopDeadline } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import {
  commitAt,
  gitIn,
  isAncestor,
  unlessExit1,
} from '../repository/checkout-git.js';
import { runCommand, streamCommand } from '../repository/command.js';
import type { PullRequest } from '../repository/pull-requests.js';
import type { ReviewBatch } from './feedback-receipts.js';
import { readPublishedRefs } from './github-reviews.js';
import { interruptibleRead, snapshotTargets } from './review-files.js';
import type { DiscoveryBlockers, Texts } from './review.js';

export interface ReviewExpansion {
  root: string;
  tip: string;
  corrected: Texts;
  discovery: DiscoveryBlockers & { texts: Texts };
}

export class ExpandedReviewRefusal extends Error {}

const reviewGitEnv = () => ({
  ...process.env,
  LC_ALL: 'C',
  GIT_GRAFT_FILE: '/dev/null',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
});

const literalGit = (cwd: string, signal?: AbortSignal) => {
  const git = gitIn(cwd, signal, 'C');

  return (...args: string[]) => git('--no-replace-objects', ...args);
};

const reviewGit =
  (cwd: string, signal: AbortSignal) =>
  async (...args: string[]) => {
    const { stdout } = await runCommand(
      'git',
      ['--no-replace-objects', ...args],
      { cwd, signal, timeout: 60_000, env: reviewGitEnv() },
    );

    return stdout.replace(/\n$/, '');
  };

export const reviewTip = (cwd: string, signal?: AbortSignal) =>
  commitAt(literalGit(cwd, signal), 'HEAD');

export interface OutgoingReviewCommits {
  base: string;
  head: string;
}

async function outgoingReviewCommits(
  root: string,
  revision: string,
  requestedHead: string,
  signal: AbortSignal,
): Promise<OutgoingReviewCommits> {
  const git = reviewGit(root, signal);

  const commit = (ref: string, description: string) =>
    commitAt(git, `${ref}^{commit}`).catch((error: unknown) => {
      if ((error as { code?: unknown } | undefined)?.code !== 128) throw error;

      throw new ExpandedReviewRefusal(
        `${description} does not name a commit.`,
        {
          cause: error,
        },
      );
    });

  const head = await commit('HEAD', 'Review HEAD');

  if (requestedHead !== head)
    throw new ExpandedReviewRefusal('HEAD changed since the review request.');

  return {
    base: await commit(revision, `Review base ${JSON.stringify(revision)}`),
    head,
  };
}

export async function checkReviewTip(
  cwd: string,
  expected: string,
  signal: AbortSignal,
) {
  try {
    if ((await reviewTip(cwd, signal)) !== expected)
      return 'the prepared review commit changed';
  } catch (error) {
    if (!signal.aborted) return errorMessage(error);

    if (
      error !== signal.reason &&
      !(error instanceof Error && error.cause === signal.reason)
    )
      throw error;
  }

  if (signal.aborted) return 'the prepared commit check was stopped';
}

/** let admission expire independently of Git, whose stop must still report cleanup failures. */
export function captureTip(
  cwd: string,
  timeout: AbortSignal,
  stop: AbortSignal,
) {
  const signal = AbortSignal.any([stop, timeout]);
  const git = new AbortController();

  const cancel = () =>
    git.abort(
      stop.aborted ? stop.reason : new NativeStop({ deadline: stopDeadline() }),
    );

  signal.addEventListener('abort', cancel, { once: true });

  const tip = reviewTip(cwd, git.signal).finally(() =>
    signal.removeEventListener('abort', cancel),
  );

  return {
    signal,
    tip,
    cleanup: tip
      .then(() => {})
      .catch((error: unknown) => {
        if (
          git.signal.aborted &&
          error !== git.signal.reason &&
          !(error instanceof Error && error.cause === git.signal.reason)
        )
          throw error;
      }),
  };
}

export async function checkPublishedHead(
  pr: PullRequest,
  cwd: string,
  signal: AbortSignal,
) {
  const { pullRequest, baseCommit } = await readPublishedRefs(pr, cwd, signal);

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

export function verificationInstruction({
  batch,
  tip,
  base,
}: ReviewVerification) {
  return base
    ? `Witch settled expanded verification of commit ${tip} against published head ${batch.pullRequest.commit} and published base ${base}. Recheck authorization, the published head and base, destination repository and the local tip immediately before pushing. Any permitted final non-blocking correction must pass the digest and coverage checks before using its exact commit ID. Use the verified commit ID and the literal ${JSON.stringify(`refs/heads/${batch.pullRequest.branch}`)} as the push refspec. Prove the published head is an ancestor of the exact pushed commit with GIT_GRAFT_FILE=/dev/null git --no-replace-objects merge-base --is-ancestor. Use --force-with-lease=<destination-ref>:<verified-published-head> only as the expected-old-value guard for that proven fast-forward. If any check or the lease fails, leave the push blocked and give the reason.`
    : `${tip ? 'Witch did not settle expanded verification.' : 'Witch could not verify the prepared commit.'} Do not push or post fix replies. Record the affected findings as blocked with the reason in the report.`;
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

    if ((await reviewTip(cwd, signal)) !== tip)
      return 'the prepared review commit changed';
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
      env: reviewGitEnv(),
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
    output,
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

/** how Witch reads the patch it shows reviewers, so a requester can read the same bytes first. */
export const patchOptions = [
  '--patch',
  '--text',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--ignore-submodules=none',
];

const outgoingPatchKiB = 512;

export async function readOutgoingPatch(
  root: string,
  revision: string,
  requestedHead: string,
  signal: AbortSignal,
) {
  const commits = await outgoingReviewCommits(
    root,
    revision,
    requestedHead,
    signal,
  );

  const { input, output, finished, close } = rawGit(
    root,
    ['diff', ...patchOptions, commits.base, commits.head, '--'],
    signal,
  );

  input.end();

  try {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of output) {
      size += chunk.byteLength;

      if (size > outgoingPatchKiB * 1024)
        return {
          commits,
          reason: `The patch exceeds ${outgoingPatchKiB} KiB.`,
        };

      chunks.push(chunk);
    }

    await finished;
    const bytes = Buffer.concat(chunks, size);

    if (!isUtf8(bytes) || bytes.includes(0))
      return {
        commits,
        reason: 'The patch contains invalid UTF-8 or a NUL byte.',
      };

    return { commits, patch: bytes.toString('utf8') };
  } catch (error) {
    if (pipeInterrupted(error, signal)) await finished;

    throw error;
  } finally {
    await close();
  }
}

async function* gitRecords(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
  track?: (finished: Promise<void>) => void,
) {
  const { input, output, finished, close } = rawGit(root, args, signal);
  const stdout = new GitBytes(output[Symbol.asyncIterator]());
  track?.(finished);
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

async function* treeEntries(
  root: string,
  tip: string,
  signal: AbortSignal,
  track?: (finished: Promise<void>) => void,
  paths: readonly string[] = [],
) {
  for await (const record of gitRecords(
    root,
    [
      '--literal-pathspecs',
      'ls-tree',
      '-rz',
      tip,
      ...(paths.length ? ['--', ...paths] : []),
    ],
    signal,
    track,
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
  track?: (finished: Promise<void>) => void,
) {
  signal.throwIfAborted();
  await mkdir(directory, { mode: 0o700 });
  let remainingBytes = 256 * 1024 * 1024;

  await withGitBlobs(
    root,
    signal,
    async (read) => {
      for await (const [path, { oid, mode }] of treeEntries(
        root,
        tip,
        signal,
        track,
      )) {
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

        const { size, bytes } = await read(oid, path);

        if (size > remainingBytes)
          throw new ExpandedReviewRefusal(
            'The staged review tree exceeds the 256 MiB limit.',
          );

        remainingBytes -= size;
        const file = resolve(directory, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, bytes, { flag: 'wx', mode: 0o400, signal });
      }
    },
    track,
  );
}

async function withGitBlobs<T>(
  root: string,
  signal: AbortSignal,
  consume: (
    read: (
      oid: string,
      path: string,
    ) => Promise<{ size: number; bytes: AsyncIterable<Buffer> }>,
  ) => Promise<T>,
  track?: (finished: Promise<void>) => void,
): Promise<T> {
  const { input, output, finished, close } = rawGit(
    root,
    ['cat-file', '--batch'],
    signal,
  );

  const stdout = new GitBytes(output[Symbol.asyncIterator]());
  track?.(finished);

  try {
    const result = await consume(async (oid, path) => {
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

      return { size, bytes: stdout.blob(size) };
    });

    input.end();
    await finished;

    return result;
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
  include?: ReadonlySet<string>,
): Promise<void> {
  let modes: string[] | undefined;

  for await (const record of gitRecords(root, args, signal)) {
    if (modes) {
      if (include && !include.has(record)) {
        modes = undefined;

        continue;
      }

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
  const paths = Object.keys(texts);
  const entries = new Map<string, Entry>();

  // listed by path, so an unrelated path Git can't give as UTF-8 doesn't stop the check
  if (paths.length)
    for await (const [path, entry] of treeEntries(
      root,
      tip,
      signal,
      undefined,
      paths,
    ))
      if (Object.hasOwn(texts, path)) entries.set(path, entry);

  return checkTexts(root, entries, texts, signal);
}

/** checks Git's effective text attributes and index before accepting the CRLF checkout form. */
async function normalizesCrlf(
  root: string,
  path: string,
  oid: string,
  signal: AbortSignal,
) {
  const git = literalGit(root, signal);

  const row = await git(
    '--literal-pathspecs',
    'ls-files',
    '--stage',
    '--eol',
    '-z',
    '--',
    path,
  );

  const indexEnd = row.indexOf('\t');
  const stateEnd = row.indexOf('\t', indexEnd + 1);

  const state = /^i\/lf +w\/(?:crlf|mixed) +attr\/(.*)$/.exec(
    row.slice(indexEnd + 1, stateEnd),
  );

  if (
    row.slice(stateEnd + 1) !== `${path}\0` ||
    !row.slice(0, indexEnd).endsWith(` ${oid} 0`) ||
    !state
  )
    return false;

  const attributes = await git(
    'check-attr',
    '-z',
    'filter',
    'working-tree-encoding',
    'ident',
    '--',
    path,
  );

  const values = attributes.split('\0');

  if (
    values.length !== 10 ||
    [2, 5, 8].some(
      (index) => !['unspecified', 'unset'].includes(values[index]!),
    )
  )
    return false;

  const text = state[1]!.trim();

  if (/^text(?:=auto)?(?: eol=(?:lf|crlf))?$/.test(text)) return true;

  if (text) return false;

  const autocrlf = await unlessExit1(
    git('config', '--get', 'core.autocrlf'),
    '',
  );

  return /^(?:true|yes|on|1|input)$/i.test(autocrlf);
}

async function checkTexts(
  root: string,
  entries: Map<string, Entry>,
  texts: Texts,
  signal: AbortSignal,
): Promise<Texts> {
  if (!Object.keys(texts).length) return {};

  return withGitBlobs(root, signal, async (read) => {
    const exact: [string, string][] = [];

    for (const [path, text] of Object.entries(texts)) {
      const entry = entries.get(path);

      const mismatch = () =>
        new ExpandedReviewRefusal(
          `The reviewed bytes do not match the prepared commit: ${path}`,
        );

      if (!entry || !/^100(?:644|755)$/.test(entry.mode)) throw mismatch();

      const raw = Buffer.from(text);
      const chunks: Buffer[] = [];
      const blobRead = await read(entry.oid, path);

      if (blobRead.size > raw.length) throw mismatch();

      for await (const part of blobRead.bytes) chunks.push(part);

      const blob = Buffer.concat(chunks);

      if (
        !blob.equals(raw) &&
        (!blob.equals(Buffer.from(text.replaceAll('\r\n', '\n'))) ||
          !(await normalizesCrlf(root, path, entry.oid, signal)))
      )
        throw mismatch();

      exact.push([path, blob.toString('utf8')]);
    }

    return Object.fromEntries(exact);
  });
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
  const git = reviewGit(root, signal);

  const reads = [
    reviewTip(root, signal),
    isAncestor(git, originalTip, tip),
    isAncestor(git, pr.commit, originalTip),
    checkPublishedHead(pr, root, signal),
    git('rev-parse', '--is-shallow-repository'),
  ] as const;

  const [current, extendsOriginal, extendsPublished, publishedBase, shallow] =
    await Promise.all(reads).catch(async (error: unknown) => {
      await joinStops(
        reads.map((read) =>
          read.catch((failure: unknown) => {
            if (
              signal.aborted &&
              failure !== signal.reason &&
              !(failure instanceof Error && failure.cause === signal.reason)
            )
              throw failure;
          }),
        ),
      );

      throw error;
    });

  if (current !== tip)
    throw new ExpandedReviewRefusal('The prepared review commit changed.');

  if (shallow !== 'false')
    throw new ExpandedReviewRefusal(
      'Expanded review requires complete Git history.',
    );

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
      '--root',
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
  const ancestors = mergeBases.split('\n');

  for (const ancestor of ancestors)
    await addChangedPaths(
      root,
      ['diff', ...names, ancestor, tip, '--'],
      touched,
      signal,
    );

  const publishedPaths = new Set<string>();

  if (pr.commit !== base) {
    const bases = await git('merge-base', '--all', base, pr.commit);

    for (const ancestor of bases.split('\n'))
      for await (const path of gitRecords(
        root,
        [
          'diff',
          '--name-only',
          '-z',
          '--no-renames',
          '--ignore-submodules=none',
          ancestor,
          pr.commit,
          '--',
        ],
        signal,
      ))
        publishedPaths.add(path);

    await addChangedPaths(
      root,
      ['diff', ...names, pr.commit, tip, '--'],
      touched,
      signal,
      publishedPaths,
    );
  }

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
      'The successor review must cover exactly the changed paths still present at the prepared tip, or cover a deletion-only change.',
    );

  let remainingPatchBytes = 64 * 1024 * 1024;

  const readPatch = async (args: string[]) => {
    const { input, output, finished, close } = rawGit(root, args, signal);
    input.end();

    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let patch = '';

      for await (const chunk of output) {
        remainingPatchBytes -= chunk.byteLength;

        if (remainingPatchBytes < 0)
          throw new ExpandedReviewRefusal(
            'Expanded review patches exceed the combined 64 MiB limit.',
          );

        patch += decoder.decode(chunk, { stream: true });
      }

      patch += decoder.decode();
      await finished;

      if (patch.includes('\0'))
        throw new ExpandedReviewRefusal(
          'Expanded review cannot represent a binary patch.',
        );

      return patch.replace(/\n$/, '');
    } catch (error) {
      if (pipeInterrupted(error, signal)) await finished;

      throw error;
    } finally {
      await close();
    }
  };

  const history = await readPatch([
    'log',
    '--root',
    '--format=commit %H',
    '--no-show-signature',
    '--diff-merges=combined',
    ...patchOptions,
    ...outgoing,
  ]);

  const comparisons = new Set<string>();

  for (const from of new Set([...ancestors, pr.commit])) {
    const selected = ancestors.includes(from)
      ? live
      : live.filter((path) => publishedPaths.has(path));

    if (!selected.length) continue;

    const patch = await readPatch([
      '--literal-pathspecs',
      'diff',
      ...patchOptions,
      from,
      tip,
      '--',
      ...selected,
    ]);

    if (patch) comparisons.add(`diff ${from}..${tip}\n${patch}`);
  }

  const removals = new Set<string>();

  if (deleted.length) {
    const patch = ['--diff-filter=D', ...patchOptions];

    const forDeleted = (args: string[]) =>
      readPatch(['--literal-pathspecs', ...args, '--', ...deleted]);

    removals.add(
      await forDeleted([
        'log',
        '--format=',
        '--full-history',
        '--diff-merges=separate',
        '--no-show-signature',
        ...patch,
        ...outgoing,
      ]),
    );

    for (const ancestor of new Set([...ancestors, pr.commit]))
      removals.add(await forDeleted(['diff', ...patch, ancestor, tip]));
  }

  return {
    base,
    deleted,
    history: [history, ...comparisons].filter(Boolean).join('\n\n'),
    removals: [...removals]
      .filter((patch) => patch && !history.includes(patch))
      .join('\n\n'),
    checkTexts: (texts: Texts) => checkTexts(root, tree, texts, signal),
  };
}
