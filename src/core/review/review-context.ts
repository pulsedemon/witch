import { isUtf8 } from 'node:buffer';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../../errors.js';
import { gone, unlessGone } from '../../persistence/json.js';
import { openWithoutSymlinks } from '../../persistence/open-file.js';
import { gitIn, outsideRepository } from '../repository/checkout-git.js';
import type { RetainedReview } from './retained-review.js';
import {
  stageCommit,
  gitRecords,
  reviewTip,
  type RepairHistory,
} from './expanded-review.js';
import {
  contextBudget,
  contextWriter,
  ExpandedReviewRefusal,
  stagingFailure,
  type StagingKind,
} from './review-staging.js';
import { localReferences, reviewRoot } from './review-checks.js';
import {
  insideDirectory,
  interruptibleRead,
  reviewTargets,
  ReviewInputError,
  snapshotTargets,
  targetDigests,
} from './review-files.js';
import { reviewNames } from './review.js';

type Snapshot = Awaited<ReturnType<typeof snapshotTargets>>;

type Listing = Map<string, string>;

export class CheckoutChanged extends ExpandedReviewRefusal {
  constructor() {
    super(
      'The working tree changed after the review was requested. Screen the inputs again and request a fresh review.',
    );
  }
}

export async function gitDirectories(root: string, signal: AbortSignal) {
  const git = gitIn(root, signal, 'C');
  let directory: string;

  try {
    directory = await git('rev-parse', '--absolute-git-dir');
  } catch (error) {
    if (outsideRepository(error)) return [];

    throw error;
  }

  const common = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  );

  return interruptibleRead(
    () =>
      Promise.all(
        [...new Set([directory, common])].map((path) => realpath(path)),
      ),
    signal,
  );
}

const identity = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs, stat.nlink].join(
    ':',
  );

const hidden = (file: string, excluded: readonly string[]) =>
  excluded.some((dir) => file === dir || insideDirectory(dir, file));

async function checkoutStat(file: string, parents?: Map<string, boolean>) {
  const parent = dirname(file);
  let direct = parents?.get(parent);

  if (direct === undefined) {
    direct = (await unlessGone(realpath(parent))) === parent;
    parents?.set(parent, direct);
  }

  if (direct) return unlessGone(lstat(file, { bigint: true }));
}

interface ReviewSource {
  root: string;
  git: readonly string[];
  control: string;
}

/** outside Git, dotfiles and files named by ignore rules are review inputs too. */
async function* directoryEntries(
  root: string,
  control: string,
  signal: AbortSignal,
) {
  const directories = [root];

  for (const directory of directories) {
    // a directory replaced or removed mid-scan is a changed tree, like a vanished file.
    const names = await interruptibleRead(async () => {
      if ((await unlessGone(realpath(directory))) === directory)
        return unlessGone(readdir(directory, { encoding: 'buffer' }));
    }, signal);

    if (!names) throw new CheckoutChanged();

    for (const bytes of names) {
      if (!isUtf8(bytes))
        throw new ExpandedReviewRefusal('A review path is not valid UTF-8.');

      const name = bytes.toString();
      const file = join(directory, name);

      if (name.toLowerCase() === '.git' || file === control) continue;

      const stat = await interruptibleRead(
        () => unlessGone(lstat(file, { bigint: true })),
        signal,
      );

      if (stat?.isDirectory()) directories.push(file);
      else yield { path: relative(root, file), file, stat };
    }
  }
}

/** Git lists every unmerged index stage and can still list files under a replaced directory. */
async function* checkoutEntries(
  { root, git, control }: ReviewSource,
  signal: AbortSignal,
  track?: (finished: Promise<void>) => void,
  ignoredUnder?: string[],
) {
  if (!git.length) return yield* directoryEntries(root, control, signal);

  const excluded = [...git, control];
  const seen = new Set<string>();
  const parents = ignoredUnder ? undefined : new Map<string, boolean>();

  const args = ignoredUnder
    ? [
        '--literal-pathspecs',
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--',
        ...ignoredUnder,
      ]
    : ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];

  let finished: Promise<void> | undefined;

  const paths = gitRecords(root, args, signal, (done) => {
    finished = done;
    track?.(done);
  });

  try {
    for await (const path of paths) {
      if (seen.has(path)) continue;

      seen.add(path);
      const file = resolve(root, path);

      if (!insideDirectory(root, file))
        throw new ExpandedReviewRefusal(`Invalid working-tree path: ${path}`);

      if (
        hidden(file, excluded) ||
        path.split('/').some((part) => part.toLowerCase() === '.git')
      )
        continue;

      const stat = await interruptibleRead(
        () => checkoutStat(file, parents),
        signal,
      );

      yield { path, file, stat };
    }
  } finally {
    // a cancelled stat can mask a shutdown failure from the Git iterator's return().
    if (signal.aborted) await finished;
  }
}

function targetState(root: string, cwd: string, snapshot: Snapshot) {
  return {
    digests: targetDigests(root, cwd, snapshot.texts),
    files: new Map(
      Array.from(snapshot.resolved, ([name, path]) => [
        name,
        { path, identity: identity(snapshot.metadata.get(path)!) },
      ]),
    ),
  };
}

/** the local references mechanical checks read, which a working-tree copy can omit. */
export async function checkedReferences(
  cwd: string,
  root: string,
  control: string,
  snapshot: Snapshot,
  signal: AbortSignal,
) {
  return referenceState(
    await localReferences(cwd, root, snapshot, signal),
    root,
    control,
    snapshot.metadata,
    signal,
  );
}

/** references to targets use the target snapshot. other local links and citations may resolve to ignored files. */
async function referenceState(
  paths: Iterable<string>,
  root: string,
  control: string,
  targets: Snapshot['metadata'],
  signal: AbortSignal,
) {
  const inputs = new Map<
    string,
    { path: string; identity?: string } | null | undefined
  >();

  for (const file of paths) {
    const state = await interruptibleRead(async () => {
      const path = await unlessGone(realpath(file));

      if (!path) return;

      if (!insideDirectory(root, path) || insideDirectory(control, path))
        return null;

      if (targets.has(path)) return { path };

      const stat = await unlessGone(lstat(path, { bigint: true }));

      if (!stat) return;

      // saving a file inside a linked directory changes its size and ctime, not what a link to it checks
      return {
        path,
        identity: stat.isDirectory()
          ? [stat.dev, stat.ino, stat.mode].join(':')
          : identity(stat),
      };
    }, signal);

    inputs.set(file, state);
  }

  return inputs;
}

type References = Awaited<ReturnType<typeof referenceState>>;

async function checkReferences(
  references: References,
  root: string,
  control: string,
  targets: Snapshot['metadata'],
  signal: AbortSignal,
) {
  const current = await referenceState(
    references.keys(),
    root,
    control,
    targets,
    signal,
  );

  if (!isDeepStrictEqual(references, current)) throw new CheckoutChanged();
}

export interface ScreenedReview {
  root: string;
  git: string[];
  targets: ReturnType<typeof targetState>;
  references: References;
  listing?: Listing;
}

/** capture only the inputs the requester screened. a patch supplies committed context separately. */
export async function captureScreen(
  directory: string,
  argument: string,
  patch: boolean,
  mailbox: string,
  signal: AbortSignal,
): Promise<ScreenedReview | { refused: string; stagingFailed?: StagingKind }> {
  // release filesystem waits on cancellation. Git must still confirm its exit.
  const bounded = <T>(read: () => Promise<T>) =>
    interruptibleRead(read, signal);

  const cwd = await bounded(() => realpath(directory));
  const top = await reviewRoot(cwd, signal);
  const root = await bounded(() => realpath(top));
  const control = await bounded(() => realpath(mailbox));
  const git = await gitDirectories(root, signal);

  const files = await bounded(() =>
    reviewTargets(reviewNames(argument), cwd, [root], signal, control, git),
  );

  if ('refused' in files) return files;

  let listing: Listing | undefined;

  if (!patch) {
    listing = new Map();
    const account = contextBudget();

    for await (const { path, stat } of checkoutEntries(
      { root, git, control },
      signal,
    )) {
      listing.set(path, stat ? identity(stat) : '');

      if (!stat?.isFile() || stat.nlink !== 1n) continue;

      try {
        account(Number(stat.size));
      } catch (error) {
        if (!(error instanceof ExpandedReviewRefusal)) throw error;

        return { refused: error.message, stagingFailed: 'working-tree copy' };
      }
    }
  }

  // ignored targets and patch requests can have no entry in the copy.
  const snapshot = await bounded(() =>
    snapshotTargets(cwd, files, [root], signal, control, git, contextBudget()),
  );

  return {
    root,
    git,
    targets: targetState(root, cwd, snapshot),
    listing,
    references: await checkedReferences(cwd, root, control, snapshot, signal),
  };
}

export function checkScreen(
  screen: ScreenedReview,
  root: string,
  cwd: string,
  git: readonly string[],
  snapshot: Snapshot,
) {
  if (
    screen.root !== root ||
    !isDeepStrictEqual(screen.git, git) ||
    !isDeepStrictEqual(screen.targets, targetState(root, cwd, snapshot))
  )
    throw new CheckoutChanged();
}

/** before editing live files, check the dependencies of the findings and re-read every target by its requested name. */
export async function checkCorrectionInputs(
  snapshot: Snapshot,
  read: () => Promise<Snapshot>,
  {
    root,
    cwd,
    control,
    signal,
    references,
  }: {
    root: string;
    cwd: string;
    control: string;
    signal: AbortSignal;
    references?: References;
  },
) {
  if (references)
    await checkReferences(references, root, control, snapshot.metadata, signal);

  const live = await read().catch((error: unknown) => {
    if (!signal.aborted && (gone(error) || error instanceof ReviewInputError))
      throw new CheckoutChanged();

    throw error;
  });

  if (
    !isDeepStrictEqual(
      targetState(root, cwd, snapshot),
      targetState(root, cwd, live),
    )
  )
    throw new CheckoutChanged();

  return live;
}

/** a typed review has no admission listing. keep the identities observed while staging for its correction check. */
async function checkCheckout(
  source: ReviewSource,
  signal: AbortSignal,
  targets: Snapshot['metadata'],
  listing: Listing | undefined,
  copy?: {
    directory: string;
    track: (finished: Promise<void>) => void;
    canonical: Snapshot['canonical'];
  },
) {
  const write =
    copy && (await contextWriter(copy.directory, 'working-tree copy', signal));

  const sources = listing ?? new Map<string, string>();
  let count = 0;

  for await (const { path, file, stat } of checkoutEntries(
    source,
    signal,
    copy?.track,
  )) {
    count++;
    const observed = stat ? identity(stat) : '';

    if (!listing) sources.set(path, observed);
    else if (!listing.has(path)) throw new CheckoutChanged();

    // a correction may have replaced the target. use the same bytes and mode as the pass's read.
    const target = targets.get(file);

    if (target) {
      if (!write || !copy) continue;

      const text = copy.canonical[file]!;

      await write(
        path,
        Buffer.byteLength(text),
        text,
        !!(target.mode & 0o100n),
      );

      continue;
    }

    if (sources.get(path) !== observed) throw new CheckoutChanged();

    if (!write || !stat?.isFile() || stat.nlink !== 1n) continue;

    const handle = await openWithoutSymlinks(
      file,
      constants.O_RDONLY | constants.O_NONBLOCK,
    ).catch(async (error: unknown) => {
      if (listing) {
        // a replaced parent invalidates the directory cache too.
        const current = await interruptibleRead(
          () => checkoutStat(file),
          signal,
        );

        if (!current || identity(current) !== observed)
          throw new CheckoutChanged();
      }

      throw error;
    });

    try {
      if (identity(await handle.stat({ bigint: true })) !== observed)
        throw new CheckoutChanged();

      const bytes = handle.createReadStream({
        autoClose: false,
        end: Number(stat.size),
      });

      await write(path, Number(stat.size), bytes, !!(stat.mode & 0o100n));

      if (identity(await handle.stat({ bigint: true })) !== observed)
        throw new CheckoutChanged();
    } finally {
      await handle.close();
    }
  }

  if (sources.size !== count) throw new CheckoutChanged();

  return sources;
}

/** the paths and file identities a later working-tree copy must still match. */
export const checkoutListing = (source: ReviewSource, signal: AbortSignal) =>
  checkCheckout(source, signal, new Map(), undefined);

/** a rule change can hide or expose a file without changing its identity. */
async function correctionListing(
  source: ReviewSource,
  signal: AbortSignal,
  dirs: string[],
) {
  const listing = await checkoutListing(source, signal);

  if (dirs.length) {
    for await (const { path, stat } of checkoutEntries(
      source,
      signal,
      undefined,
      dirs,
    ))
      if (stat) listing.set(path, identity(stat));
  }

  return listing;
}

export async function watchCorrection(
  source: ReviewSource,
  signal: AbortSignal,
  targets: Snapshot['metadata'],
) {
  const dirs: string[] = [];

  if (source.git.length) {
    for (const [file, target] of targets) {
      const name = basename(file);

      if (name.toLowerCase() !== '.gitignore') continue;

      if (name !== '.gitignore') {
        const rules = await interruptibleRead(
          () =>
            unlessGone(
              lstat(join(dirname(file), '.gitignore'), { bigint: true }),
            ),
          signal,
        );

        if (rules?.dev !== target.dev || rules.ino !== target.ino) continue;
      }

      dirs.push(relative(source.root, dirname(file)) || '.');
    }
  }

  const before = await correctionListing(source, signal, dirs);

  return () => checkoutChanges(source, signal, before, targets, dirs);
}

export async function checkoutChanges(
  source: ReviewSource,
  signal: AbortSignal,
  listing: Listing,
  targets: Snapshot['metadata'],
  dirs: string[] = [],
) {
  const current = await correctionListing(source, signal, dirs);
  const changes: string[] = [];

  for (const path of new Set([...listing.keys(), ...current.keys()])) {
    if (targets.has(resolve(source.root, path))) continue;

    if (listing.get(path) !== current.get(path)) changes.push(path);
  }

  return changes.sort();
}

export function reviewContext({
  root,
  git,
  control,
  directory,
  number,
  tip,
  feedback,
  signal,
  listing,
  refused,
}: ReviewSource & {
  directory: string;
  number: number;
  tip?: string;
  feedback: boolean;
  signal: AbortSignal;
  listing?: Listing;
  refused?: (kind: StagingKind) => void;
}) {
  if (!tip && !git.length && !listing) return;

  const kind = tip ? 'committed review context' : 'working-tree copy';
  const denied = [root, ...git];
  const source = { root, git, control };

  const destination = join(
    directory,
    `${tip ? 'commit' : 'checkout'}-${number}`,
  );

  function failed(error: unknown): never {
    if (error instanceof CheckoutChanged || (feedback && tip)) throw error;

    // the push rule's staging exception applies only outside review-feedback turns
    stagingFailure(
      error,
      signal,
      feedback ? undefined : () => refused?.(kind),
      kind,
    );
  }

  if (hidden(directory, denied))
    failed(
      new ExpandedReviewRefusal(
        'The review staging directory is inside the checkout or its Git directories.',
      ),
    );

  let references: References | undefined;

  async function checkSources(
    targets: Snapshot['metadata'],
    checking: AbortSignal,
  ) {
    if (references)
      await checkReferences(references, root, control, targets, checking);

    if (!listing) return;

    await checkCheckout(source, checking, targets, listing);

    // corrections can change target text, but must preserve modes even for targets Git leaves out.
    for (const [path, { mode }] of targets) {
      const current = await interruptibleRead(
        () => checkoutStat(path),
        checking,
      );

      if (current?.mode !== mode) throw new CheckoutChanged();
    }
  }

  /** delivery may follow a stopped review. keep the file identities and use the new turn's signal. */
  function retained(
    targets: Snapshot['metadata'],
    check: RetainedReview['checkTargets'],
  ): RetainedReview['checkTargets'] {
    return async (checking) => {
      const problem = async () => {
        try {
          if (!tip) await checkSources(targets, checking);
          else if ((await reviewTip(root, checking)) !== tip) {
            if (feedback)
              throw new ExpandedReviewRefusal(
                'The prepared review commit changed.',
              );

            return 'has a report whose staged commit is no longer checked out';
          }
        } catch (error) {
          if (checking.aborted) {
            // a cancelled delivery leaves the report pending. a Git shutdown failure still surfaces.
            if (
              error === checking.reason ||
              (error as Error).cause === checking.reason
            )
              return;

            throw error;
          }

          if (error instanceof CheckoutChanged)
            return 'has a report from before the working tree changed';

          return `has a report whose ${tip ? 'prepared commit' : 'working tree'} could not be verified: ${errorMessage(error)}`;
        }
      };

      if (tip) {
        const changed = await problem();

        if (changed || checking.aborted) return changed;
      }

      const freshness = await check(checking);

      return typeof freshness === 'function'
        ? async () => (await problem()) ?? freshness()
        : freshness;
    };
  }

  return {
    directory: destination,
    denied,
    checkSources,
    retained,
    /** references a copy can omit, which every later source check compares too. */
    watchReferences(checked: References) {
      references = checked;
    },
    /** watched references found in the checkout whose linked path the staged copy lacks, relative to the root. */
    async uncopiedReferences(checking: AbortSignal) {
      const uncopied = new Set<string>();

      // a link through an omitted symbolic link is missing from the copy even when its destination is copied
      for (const [file, state] of references ?? []) {
        if (!state) continue;

        const path = relative(root, file);

        const copied = await interruptibleRead(
          () => unlessGone(lstat(join(destination, path))),
          checking,
        );

        if (!copied) uncopied.add(path);
      }

      return [...uncopied];
    },
    async stage(
      snapshot: Snapshot,
      track: (finished: Promise<void>) => void,
      history?: RepairHistory,
    ) {
      if (tip)
        return stageCommit(
          root,
          tip,
          destination,
          signal,
          { kind: 'committed review context' },
          track,
          history,
        ).catch(failed);

      listing = await checkCheckout(
        source,
        signal,
        snapshot.metadata,
        listing,
        {
          directory: destination,
          track,
          canonical: snapshot.canonical,
        },
      ).catch(failed);
    },
  };
}
