import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { joinStops, NativeStop, stopDeadline } from '../../agents/shutdown.js';
import { aborted, errorMessage } from '../../errors.js';
import { unlessGone } from '../../persistence/json.js';
import {
  commitAt,
  gitIn,
  isAncestor,
  unlessExit1,
} from '../repository/checkout-git.js';
import { runCommand, streamCommand } from '../repository/command.js';
import {
  outgoingPatchBytes,
  repairHead,
} from '../coordination/coordination-state.js';
import type { ConflictReview } from '../repository/pr-repair.js';
import type { PullRequest } from '../repository/pull-requests.js';
import type { ReviewBatch } from './feedback-receipts.js';
import type { ReviewContinuation } from './review-continuation.js';
import { readPublishedRefs } from './github-reviews.js';
import {
  interruptibleRead,
  snapshotTargets,
  type TargetDigests,
} from './review-files.js';
import {
  contextBudget,
  contextWriter,
  ExpandedReviewRefusal,
  stagingFailure,
} from './review-staging.js';
import type { DiscoveryBlockers, Texts } from './review.js';

export interface ReviewExpansion {
  root: string;
  tip: string;
  corrected: Texts;
  discovery: DiscoveryBlockers & { texts: Texts };
}

export const reviewGitEnv = () => ({
  ...process.env,
  LC_ALL: 'C',
  GIT_GRAFT_FILE: '/dev/null',
  GIT_NO_LAZY_FETCH: '1',
  // older Git ignores GIT_NO_LAZY_FETCH, so transports stay disabled too
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
});

const historyGit =
  (root: string, signal: AbortSignal) =>
  async (...args: string[]) => {
    const { stdout } = await runCommand(
      'git',
      ['--no-replace-objects', ...args],
      {
        cwd: root,
        signal,
        timeout: 60_000,
        env: reviewGitEnv(),
      },
    );

    return stdout.replace(/\n$/, '');
  };

/** `commit` when the checkout holds it as a commit, or an empty string. */
const localCommit = (git: ReturnType<typeof historyGit>, commit: string) =>
  unlessExit1(
    git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${commit}^{commit}`,
    ),
    '',
  );

const literalGit = (cwd: string, signal?: AbortSignal) => {
  const git = gitIn(cwd, signal, 'C');

  return (...args: string[]) => git('--no-replace-objects', ...args);
};

export const reviewTip = (cwd: string, signal?: AbortSignal) =>
  commitAt(literalGit(cwd, signal), 'HEAD');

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

/** let admission expire independently of the Git `read`, whose stop must still report cleanup failures. */
export function captureRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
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

  const value = read(git.signal).finally(() =>
    signal.removeEventListener('abort', cancel),
  );

  return {
    signal,
    value,
    cleanup: value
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

async function checkPublishedHead(
  pr: PullRequest,
  cwd: string,
  signal: AbortSignal,
  checkout?: ExpandedCheckout,
) {
  const { pullRequest, baseCommit } = await readPublishedRefs(pr, cwd, signal);
  const published = pullRequest.commit === checkout?.tip;

  if (
    pullRequest.state !== 'OPEN' ||
    pullRequest.branch !== pr.branch ||
    pullRequest.base !== pr.base ||
    (pullRequest.commit !== pr.commit && !published) ||
    (checkout?.published !== undefined && checkout.published !== published)
  )
    throw new ExpandedReviewRefusal('The published pull request head changed.');

  // dispatch must see the same head that determined the retry instruction.
  if (checkout) checkout.published ??= published;

  return baseCommit;
}

export interface ReviewVerification {
  batch: ReviewBatch;
  tip: string;
  base?: string;
}

/** the interrupted follow-up can have committed work. its original verification evidence stays unchanged. */
export interface ExpandedCheckout {
  tip: string;
  targets?: ReadonlyMap<string, string | undefined>;
  published?: boolean;
  pendingCorrection?: boolean;
}

async function expansionTargets(
  { root, corrected }: ReviewExpansion,
  signal: AbortSignal,
  control?: string,
) {
  const targets = new Map<string, string | undefined>();

  for (const path of Object.keys(corrected)) {
    signal.throwIfAborted();
    const entry = await unlessGone(lstat(resolve(root, path)));

    // a directory replaces the old file with new paths the successor reviews separately.
    const current =
      !entry || entry.isDirectory()
        ? undefined
        : await snapshotTargets(root, [path], [root], signal, control);

    targets.set(path, current?.texts[path]);
  }

  return targets;
}

async function checkCheckout(
  stop: AbortSignal,
  subject: string,
  check: (signal: AbortSignal) => Promise<string | undefined>,
) {
  const timeout = new AbortController();

  const timer = setTimeout(
    () => timeout.abort(new NativeStop({ deadline: stopDeadline() })),
    30_000,
  );

  const signal = AbortSignal.any([stop, timeout.signal]);

  try {
    return await check(signal);
  } catch (error) {
    if (stop.aborted && error !== signal.reason && !aborted(error)) throw error;

    return `the ${subject} could not be checked: ${errorMessage(error)}`;
  } finally {
    clearTimeout(timer);
  }
}

class CommittedTextMismatch extends ExpandedReviewRefusal {}

async function checkedCorrectionTexts(
  root: string,
  digests: TargetDigests,
  signal: AbortSignal,
  control?: string,
) {
  const { texts } = await interruptibleRead(
    () => snapshotTargets(root, Object.keys(digests), [root], signal, control),
    signal,
  ).catch((error: unknown) => {
    if (signal.aborted) throw error;

    throw new ExpandedReviewRefusal(
      `The correction requires a fresh /review because verification failed: ${errorMessage(error)}`,
    );
  });

  for (const [path, text] of Object.entries(texts))
    if (createHash('sha256').update(text).digest('hex') !== digests[path])
      throw new ExpandedReviewRefusal(
        'The checked correction changed and requires a fresh /review.',
      );

  return texts;
}

/** every edited path must match. the other digests cover both unchanged targets and fixes still in the checkout. */
async function checkCorrection(
  cwd: string,
  original: string,
  checkout: ExpandedCheckout,
  digests: TargetDigests,
  signal: AbortSignal,
  control?: string,
) {
  const { tip } = checkout;

  if (tip === original) {
    checkout.pendingCorrection = true;

    return;
  }

  const root = await literalGit(cwd, signal)('rev-parse', '--show-toplevel');
  const paths = await correctionPaths(root, original, tip, digests, signal);

  if (!paths?.length)
    return 'the commit changed outside the checked final correction';

  const texts = await checkedCorrectionTexts(root, digests, signal, control);
  const edited = Object.fromEntries(paths.map((path) => [path, texts[path]!]));
  await checkCommittedTexts(root, tip, edited, signal);

  const remaining = Object.fromEntries(
    Object.entries(texts).filter(([path]) => !Object.hasOwn(edited, path)),
  );

  try {
    await checkCommittedTexts(root, tip, remaining, signal);
  } catch (error) {
    if (!(error instanceof CommittedTextMismatch)) throw error;

    checkout.pendingCorrection = true;
  }
}

export function captureExpandedCheckout(
  continuation: ReviewContinuation,
  cwd: string,
  control: string | undefined,
  stop: AbortSignal,
) {
  return checkCheckout(stop, 'interrupted review checkout', async (signal) => {
    const { expansion, verification, correctionDigests } = continuation;
    const tip = await reviewTip(cwd, signal);
    const original = expansion?.tip ?? verification!.tip;
    const checkout: ExpandedCheckout = { tip };

    if (
      tip !== original &&
      (!(expansion || correctionDigests) ||
        !(await isAncestor(historyGit(cwd, signal), original, tip)))
    )
      return 'the prepared review commit changed';

    if (expansion)
      checkout.targets = await interruptibleRead(
        () => expansionTargets(expansion, signal, control),
        signal,
      );
    else if (correctionDigests) {
      const why = await checkCorrection(
        cwd,
        original,
        checkout,
        correctionDigests,
        signal,
        control,
      );

      if (why) return why;
    }

    continuation.handoff = { kind: 'retry', checkout };

    return checkReviewTip(cwd, tip, signal);
  });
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

export function checkExpandedReviewBinding(
  {
    cwd,
    expansion,
    verification,
    handoff,
    control,
  }: {
    cwd: string;
    expansion?: ReviewExpansion;
    verification?: ReviewVerification;
    handoff?: ReviewContinuation['handoff'];
    control?: string;
  },
  stop: AbortSignal,
  dispatchDigests?: TargetDigests,
): Promise<string | undefined> {
  return checkCheckout(stop, 'expanded review binding', async (signal) => {
    const tip = await reviewTip(cwd, signal);
    const checkout = handoff?.kind === 'retry' ? handoff.checkout : undefined;

    if (tip !== (checkout?.tip ?? expansion?.tip ?? verification?.tip))
      return 'the prepared review commit changed';

    if (expansion && checkout?.targets) {
      const current = await interruptibleRead(
        () => expansionTargets(expansion, signal, control),
        signal,
      );

      for (const [path, text] of checkout.targets)
        if (current.get(path) !== text)
          return 'the expansion targets changed during the runtime switch';
    } else if (expansion) {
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
      let recheck: (() => Promise<Texts>) | undefined;

      // a queued prompt can edit a pending correction without moving HEAD, and the remote read can outlast another edit.
      if (dispatchDigests && (!checkout || checkout.pendingCorrection)) {
        const root = await literalGit(cwd, signal)(
          'rev-parse',
          '--show-toplevel',
        );

        recheck = () =>
          checkedCorrectionTexts(root, dispatchDigests, signal, control);

        await recheck();
      }

      const currentBase = await checkPublishedHead(
        verification.batch.pullRequest,
        cwd,
        signal,
        checkout,
      );

      if (currentBase !== verification.base)
        return 'the published base changed after verification';

      if (recheck) await recheck();
    }

    if ((await reviewTip(cwd, signal)) !== tip)
      return 'the prepared review commit changed';
  });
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
      size += end < 0 ? this.chunk.length : end;

      if (size > 64 * 1024)
        throw new ExpandedReviewRefusal('A Git tree record exceeded 64 KiB.');

      if (end >= 0) {
        const tail = this.chunk.subarray(0, end);
        this.chunk = this.chunk.subarray(end + 1);

        return fragments.length ? Buffer.concat([...fragments, tail]) : tail;
      }

      fragments.push(this.chunk);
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

/** `release` gives a stop its own deadline even after an earlier stop without one. */
type CommitSource = {
  kind: 'committed review context' | 'build source';
  release?: AbortSignal;
};

function rawGit(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
  source?: CommitSource,
) {
  const { input, output, finished, close } = streamCommand(
    'git',
    ['--no-replace-objects', ...args],
    {
      cwd: root,
      env:
        source?.kind === 'build source'
          ? { ...process.env, GIT_TERMINAL_PROMPT: '0' }
          : reviewGitEnv(),
      timeout: 60_000,
      signal,
      ...(source?.release && { release: source.release }),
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

export const patchOptions = [
  '--patch',
  '--text',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--ignore-submodules=none',
];

export const repairHistory = [
  'rev-list',
  '--reverse',
  '--first-parent',
  '--parents',
];

export const repairDiff = [...patchOptions, '--no-relative', '--unified=0'];

/** compare raw Git bytes locally. only the requester's screened text may reach a reviewer. */
async function matchDiff(
  root: string,
  args: string[],
  bytes: Buffer | undefined,
  signal: AbortSignal,
) {
  const { input, output, finished, close } = rawGit(
    root,
    ['diff', ...args],
    signal,
  );

  input.end();

  try {
    let size = 0;

    for await (const part of output) {
      if (!bytes) {
        size += part.length;

        continue;
      }

      if (!bytes.subarray(0, part.length).equals(part))
        throw new ExpandedReviewRefusal(
          'The repair comparison does not match Git.',
        );

      bytes = bytes.subarray(part.length);
    }

    await finished;

    if (!bytes && size <= outgoingPatchBytes)
      throw new ExpandedReviewRefusal(
        'A base-merge push must include --outgoing when the patch fits.',
      );

    return bytes;
  } catch (error) {
    if (pipeInterrupted(error, signal)) await finished;

    throw error;
  } finally {
    await close();
  }
}

/** the last merged commit. a repair starts with its merge, and a push can commit before it. */
async function matchComparisons(
  root: string,
  { published, head, context, push }: ConflictReview,
  outgoing: string | undefined,
  signal: AbortSignal,
) {
  const git = historyGit(root, signal);

  const invalid = () =>
    new ExpandedReviewRefusal(
      push
        ? 'The push must hold a two-parent merge on a first-parent history from the published head.'
        : 'The repair must start with a two-parent merge onto the published head.',
    );

  if (!repairHead.safeParse(published).success) throw invalid();

  // a push's published head is Witch's read of the pull request, which can name a commit pushed since the last fetch
  if ((await localCommit(git, published)) !== published)
    throw new ExpandedReviewRefusal(
      'The checkout does not have the published head.',
    );

  const history = await git(...repairHistory, `${published}..${head}`, '--');
  let previous = published;
  let base: string | undefined;
  let lastMerge: string | undefined;
  const merged: string[] = [];

  let remaining: Buffer | undefined =
    context === undefined ? undefined : Buffer.from(context);

  const compare = async (role: string, from: string, to: string) => {
    if (!remaining) return;

    const header = Buffer.from(`${role} ${from} ${to}\n`);

    if (!remaining.subarray(0, header.length).equals(header))
      throw new ExpandedReviewRefusal(
        'The repair comparison is missing or out of order.',
      );

    remaining = await matchDiff(
      root,
      [...repairDiff, from, to, '--'],
      remaining.subarray(header.length),
      signal,
    );
  };

  for (const row of history.split('\n')) {
    const [commit, first, second, extra] = row.split(' ');

    if (!commit || first !== previous || extra || (!push && !base && !second))
      throw invalid();

    if (previous !== published || outgoing === undefined)
      await compare('first-parent', first, commit);

    if (second) {
      base = second;
      lastMerge = commit;
      merged.push(second);
      await compare('merged-base', second, commit);
    }

    previous = commit;
  }

  if (!base || previous !== head) throw invalid();

  // GitHub confirms only the last merged commit, so each earlier one must be an older tip of the same branch
  for (const earlier of push ? merged : []) {
    if (earlier === base) continue;

    const rows = await git(
      'rev-list',
      '--first-parent',
      '--parents',
      `${earlier}..${base}`,
      '--',
    );

    if (rows.split('\n').at(-1)?.split(' ')[1] !== earlier)
      throw new ExpandedReviewRefusal(
        `The push merges ${earlier}, which is not on the first-parent history of the last merged commit ${base}.`,
      );
  }

  if (lastMerge !== head) await compare('latest-base', base, head);

  if (remaining?.length)
    throw new ExpandedReviewRefusal(
      'The repair comparison contains unexpected data.',
    );

  if (outgoing !== undefined || push) {
    const rest = await matchDiff(
      root,
      [...patchOptions, '--no-relative', published, head, '--'],
      outgoing === undefined ? undefined : Buffer.from(outgoing),
      signal,
    );

    if (rest?.length)
      throw new ExpandedReviewRefusal(
        'The outgoing repair patch does not match Git.',
      );
  }

  return base;
}

/** checks the requester's comparisons and patch against Git, then a push's pull request against GitHub. */
export async function checkRepairComparisons(
  root: string,
  review: ConflictReview,
  outgoing: string | undefined,
  signal: AbortSignal,
) {
  const { published, push } = review;

  const merged = await matchComparisons(root, review, outgoing, signal).catch(
    (error: unknown) => {
      if (!push || !(error instanceof ExpandedReviewRefusal)) throw error;

      // the requester built its inputs from its own read of the remote head
      throw new ExpandedReviewRefusal(
        `${error.message} Witch compared from published head ${published}, its read of the pull request when the review was requested.`,
      );
    },
  );

  const reason = await push?.confirm(merged, signal);

  if (reason) throw new ExpandedReviewRefusal(reason);
}

export async function* gitRecords(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
  track?: (finished: Promise<void>) => void,
  source?: CommitSource,
) {
  const { input, output, finished, close } = rawGit(root, args, signal, source);
  const stdout = new GitBytes(output[Symbol.asyncIterator]());
  track?.(finished);
  input.end();

  try {
    for (let record; (record = await stdout.field(0));) {
      signal.throwIfAborted();

      if (!isUtf8(record))
        throw new ExpandedReviewRefusal('A Git path is not valid UTF-8.');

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
  source?: CommitSource,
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
    source,
  )) {
    const tab = record.indexOf('\t');
    const [mode = '', , oid = ''] = record.slice(0, tab).split(' ');
    yield [record.slice(tab + 1), { oid, mode }] as const;
  }
}

export const regular = (mode: string) => /^100(?:644|755)$/.test(mode);

/** pin the original repair targets and the regular files visible beside them in both passes. */
export async function checkRepairTree(
  root: string,
  tip: string,
  texts: Texts,
  signal: AbortSignal,
  refused?: () => void,
) {
  const entries = new Map<string, Entry>();
  const directories = new Set<string>();

  try {
    for await (const [path, entry] of treeEntries(root, tip, signal)) {
      entries.set(path, entry);

      if (!regular(entry.mode)) continue;

      for (
        let dir = dirname(path);
        dir !== '.' && !directories.has(dir);
        dir = dirname(dir)
      )
        directories.add(dir);
    }

    await checkTexts(root, entries, texts, signal);
  } catch (error) {
    // changed target bytes need a fresh review, not the spell fallback
    if (error instanceof CommittedTextMismatch) throw error;

    stagingFailure(error, signal, refused);
  }

  // a check passes `failed` only before its pass's reviewers launch, so later read failures grant no spell fallback
  return (failed?: () => void) => {
    const account = contextBudget();

    return async (path: string, content: boolean) => {
      signal.throwIfAborted();

      if (directories.has(path)) return content ? null : '';

      const entry = entries.get(path);

      if (!entry) return;

      if (!regular(entry.mode)) return null;

      if (!content) return '';

      return withGitBlobs(root, signal, async (read) => {
        const { size, bytes } = await read(entry.oid, path);
        account(size);

        return (await buffer(bytes)).toString('utf8');
      }).catch((error: unknown) => stagingFailure(error, signal, failed));
    };
  };
}

/** stage raw regular blobs without checkout filters, archive attributes or links outside the commit. */
export async function stageCommit(
  root: string,
  tip: string,
  directory: string,
  signal: AbortSignal,
  source: CommitSource,
  track?: (finished: Promise<void>) => void,
) {
  const write = await contextWriter(directory, source.kind, signal);

  await withGitBlobs(
    root,
    signal,
    async (read) => {
      for await (const [path, { oid, mode }] of treeEntries(
        root,
        tip,
        signal,
        track,
        [],
        source,
      )) {
        if (!regular(mode)) continue;

        const { size, bytes } = await read(oid, path);
        await write(path, size, bytes, mode === '100755');
      }
    },
    track,
    source,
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
  source: CommitSource = { kind: 'committed review context' },
): Promise<T> {
  const { input, output, finished, close } = rawGit(
    root,
    ['cat-file', '--batch'],
    signal,
    source,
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
          `The ${source.kind} could not read ${path}.`,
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

async function* rawChanges(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
) {
  let commit: string | undefined;
  let header: string | undefined;

  for await (const record of gitRecords(root, args, signal)) {
    if (header === undefined) {
      if (record.startsWith('commit ')) commit = record;
      else header = record.trimStart();

      continue;
    }

    const parents = /^:+/.exec(header)?.[0].length;

    if (!parents) throw new Error('Git returned an invalid raw diff record.');

    const modes = header.slice(parents).split(' ', parents + 1);
    yield { path: record, modes, commit, header };
    header = undefined;
  }

  if (header !== undefined)
    throw new Error('Git returned an incomplete raw diff record.');
}

/** the final digest covers one content edit per path. a merge can report that edit against several identical parents. */
async function correctionPaths(
  root: string,
  original: string,
  tip: string,
  digests: TargetDigests,
  signal: AbortSignal,
) {
  const history = [
    'log',
    '--root',
    '--diff-merges=separate',
    '--no-show-signature',
    '--format=commit %H',
    '--no-abbrev',
    ...rawNames,
    `${original}..${tip}`,
    '--',
  ];

  const edits = new Map<string, string>();

  for await (const { path, modes, commit, header } of rawChanges(
    root,
    history,
    signal,
  )) {
    if (!commit || modes[0] !== modes[1] || !Object.hasOwn(digests, path))
      return;

    const edit = commit + header;
    const previous = edits.get(path);

    if (previous && previous !== edit) return;

    edits.set(path, edit);
  }

  return [...edits.keys()];
}

async function addChangedPaths(
  root: string,
  args: readonly string[],
  paths: Set<string>,
  signal: AbortSignal,
  include?: ReadonlySet<string>,
): Promise<void> {
  for await (const { path, modes } of rawChanges(root, args, signal)) {
    if (include && !include.has(path)) continue;

    if (modes.includes('160000'))
      throw new ExpandedReviewRefusal(
        `Expanded review cannot represent a changed submodule: ${path}`,
      );

    paths.add(path);
  }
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
        new CommittedTextMismatch(
          `The reviewed bytes do not match the prepared commit: ${path}`,
        );

      if (!entry || !regular(entry.mode)) throw mismatch();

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

const rawNames = [
  '--raw',
  '--ignore-submodules=none',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '-z',
];

/** include a changed path even when a later outgoing commit restores its original blob. */
export async function expandedTargets(
  root: string,
  pr: PullRequest,
  { tip: originalTip, base: screenedBase }: { tip: string; base: string },
  tip: string,
  files: readonly string[],
  signal: AbortSignal,
) {
  const git = historyGit(root, signal);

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

  if (publishedBase !== screenedBase)
    throw new ExpandedReviewRefusal(
      'The published base changed after screening.',
    );

  const base = await localCommit(git, publishedBase);

  if (base !== publishedBase)
    throw new ExpandedReviewRefusal(
      `The published base commit ${publishedBase} is unavailable locally.`,
    );

  const outgoing = [`${pr.commit}..${tip}`, '--not', base];

  if (await git('rev-list', '--min-parents=3', '--max-count=1', ...outgoing))
    throw new ExpandedReviewRefusal(
      'Expanded review cannot verify an outgoing merge with more than two parents.',
    );

  const touched = new Set<string>();

  await addChangedPaths(
    root,
    [
      'log',
      '--root',
      '--diff-merges=combined',
      '--no-show-signature',
      '--format=',
      ...rawNames,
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
      ['diff', ...rawNames, ancestor, tip, '--'],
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
      ['diff', ...rawNames, pr.commit, tip, '--'],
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
    deleted,
    history: [history, ...comparisons].filter(Boolean).join('\n\n'),
    removals: [...removals]
      .filter((patch) => patch && !history.includes(patch))
      .join('\n\n'),
    checkTexts: (texts: Texts) => checkTexts(root, tree, texts, signal),
  };
}
