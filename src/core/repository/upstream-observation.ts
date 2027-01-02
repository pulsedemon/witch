import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdir, rmdir, stat, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../../errors.js';
import type { Repository, Run } from './repository.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { pullRequestIdentity, type PullRequest } from './pull-requests.js';
import type { RestoredUpstream } from './registered-head.js';

export function observationKey(request: PullRequest) {
  const reference = pullRequestIdentity(request);

  if (reference) return createHash('sha256').update(reference).digest('hex');
}

export const observationPath = (directory: string, key: string) =>
  join(directory, 'witch-upstream-seen.' + key);

export function upstreamObservation(directory: string, request: PullRequest) {
  const key = observationKey(request);

  if (key) return observationPath(directory, key);
}

/** made without the lock, so it can appear while a fallback holds one. */
export const intentPath = (marker: string) => marker + '.pending';

function absent(path: string): boolean {
  try {
    lstatSync(path);

    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** a pending marker already proves the observation, even if its writer exits. */
export function upstreamUnseen(marker: string): boolean {
  return absent(intentPath(marker)) && absent(marker);
}

const mark = (path: string) =>
  mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });

/** the lock needs no content writes. keep the inode even if another account owns it. */
export async function lockUpstreamObservation(marker: string) {
  const file = marker + '.lock';
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW;

  try {
    return await tryOpenLocked(file, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const directory = await stat(dirname(marker));
  const mode = 0o600 | ((directory.mode & 0o022) << 1);
  let lock: FileHandle | undefined;

  try {
    lock = await tryOpenLocked(
      file,
      flags | constants.O_CREAT | constants.O_EXCL,
      { mode },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

    return tryOpenLocked(file, flags);
  }

  if (lock && mode !== 0o600) {
    try {
      // a restrictive umask can remove read access for other Git writers.
      await lock.chmod(mode);
    } catch (error) {
      await lock.close();

      throw error;
    }
  }

  return lock;
}

/** refs exists even when a full disk prevents creating the first per-pr lock. */
const lockRefs = (marker: string, shared: boolean) =>
  tryOpenLocked(
    join(dirname(marker), 'refs'),
    constants.O_RDONLY | constants.O_DIRECTORY,
    { shared },
  );

export async function unrecordedObservation(marker: string) {
  const refs = await lockRefs(marker, false);

  if (!refs) return true;

  await refs.close();

  return false;
}

export async function observationsBusy(markers: string[]) {
  if (!markers.length) return false;

  for (const marker of markers) {
    const lock = await lockUpstreamObservation(marker);

    if (!lock) return true;

    await lock.close();
  }

  return unrecordedObservation(markers[0]!);
}

interface Publication {
  key: string;
  ref?: string;
}

interface Unclassified {
  upstream: string;
  before?: Publication;
  invalidated: boolean;
}

interface TrackingSample {
  branch: string;
  commit: string;
  common?: string;
  directory?: string;
  carried?: { directory: string; identities: Set<string> };
  firstRead: number;
  source: 'independent' | 'restored' | 'unset' | Unclassified;
  last?: Publication;
  tentative: Map<string, Unclassified[]>;
  admitted: Set<string>;
  recorded?: string;
}

/** porcelain can omit either prefix and can shorten a remote HEAD to its parent. */
function spells(ref: string, name: string) {
  const short = ref.slice('refs/remotes/'.length);

  return (
    name === ref ||
    name === ref.slice('refs/'.length) ||
    name === short ||
    name + '/HEAD' === short
  );
}

/** a same-tip restore can move to the archive between status and confirmation. */
function explained(
  { upstream, before, invalidated }: Unclassified,
  restored?: RestoredUpstream,
): boolean {
  if (!restored?.key) return false;

  const keys = [...(restored.earlier ?? []), restored.key];
  const start = before ? keys.indexOf(before.key) : 0;

  return keys.slice(Math.max(0, start)).some((key) => {
    if (key === before?.key && invalidated) return false;

    const ref =
      (key === before?.key ? before.ref : undefined) ??
      (key === restored.key ? restored.ref : undefined);

    if (ref) return spells(ref, upstream);

    // without a binding, only a name impossible for this branch rules out a restore.
    const suffix = '/' + restored.branch;

    return upstream.endsWith(suffix) || (upstream + '/HEAD').endsWith(suffix);
  });
}

function bind(sample: TrackingSample, identity: string) {
  const { source } = sample;

  if (source === 'independent') sample.admitted.add(identity);
  else if (typeof source === 'object' && !sample.admitted.has(identity)) {
    const pending = sample.tentative.get(identity) ?? [];

    if (pending.some((seen) => isDeepStrictEqual(seen, source))) return;

    pending.push(source);
    sample.tentative.set(identity, pending);
  }
}

interface PendingObservation {
  request: PullRequest;
  lock?: FileHandle;
  refs?: FileHandle;
  failure?: string;
}

export class UpstreamObservations {
  private readonly observations = new Set<string>();
  private readonly invalidated = new Set<string>();
  /** keyed by marker, since two clones can each await one for the same PR. */
  private readonly pending = new Map<string, PendingObservation>();
  private tracking?: TrackingSample;
  private writing?: Promise<void>;
  private closed = false;

  constructor(
    private readonly cwd: string,
    private readonly run: Run,
  ) {}

  observed(identity: string): boolean {
    return (
      this.observations.has(identity) ||
      !!this.tracking?.admitted.has(identity) ||
      !!this.tracking?.carried?.identities.has(identity) ||
      !!this.tracking?.tentative.has(identity)
    );
  }

  async sample(
    repository: Repository | undefined,
    firstRead: number,
    known?: PullRequest,
    restored?: RestoredUpstream | 'unknown',
  ): Promise<boolean> {
    if (!repository) return false;

    const { branch, commit, upstream } = repository;

    if (!branch || branch === 'HEAD' || !commit) {
      this.tracking = undefined;

      return false;
    }

    const sample = this.tracking?.branch === branch ? this.tracking : undefined;

    const current: TrackingSample =
      sample?.commit === commit
        ? sample
        : {
            branch,
            commit,
            firstRead,
            source: 'unset',
            tentative: new Map(),
            admitted: new Set(),
          };

    // cleanup can restore tracking before the first status at the new tip.
    if (
      sample &&
      sample !== current &&
      (!upstream || sample.source === 'unset')
    ) {
      if (sample.recorded) sample.admitted.delete(sample.recorded);

      if (sample.directory)
        current.carried = {
          directory: sample.directory,
          identities: sample.admitted,
        };
      else {
        current.carried = sample.carried;
        current.admitted = sample.admitted;
      }
    }

    let refresh = false;

    const matched =
      restored &&
      restored !== 'unknown' &&
      restored.branch === branch &&
      restored.commit === commit
        ? restored
        : undefined;

    const key = matched?.key;

    const publication = key
      ? {
          key,
          ref:
            matched?.ref ??
            (current.last?.key === key ? current.last.ref : undefined),
        }
      : undefined;

    if (restored && (!matched || matched.changed)) {
      const before = publication ?? current.last;

      if (upstream)
        current.source = {
          upstream,
          before,
          invalidated: !!before && this.invalidated.has(before.key),
        };
      else {
        current.source = 'unset';

        if (before) this.invalidated.add(before.key);
      }
    } else {
      // resolve the earlier sighting before an unset invalidates this restoration.
      for (const [identity, pending] of current.tentative) {
        if (pending.some((seen) => !explained(seen, matched))) {
          current.admitted.add(identity);
          refresh = true;
        }
      }

      current.tentative.clear();
      current.last = publication;

      if (key && (!upstream || upstream !== matched?.upstream))
        this.invalidated.add(key);

      current.source = !upstream
        ? 'unset'
        : key && !this.invalidated.has(key)
          ? 'restored'
          : 'independent';
    }

    if (known?.state === 'OPEN' && known.branch === branch) {
      const identity = pullRequestIdentity(known);

      if (identity) bind(current, identity);
    }

    if (
      !upstream &&
      !current.tentative.size &&
      !current.admitted.size &&
      !current.carried?.identities.size
    ) {
      this.tracking = undefined;

      return false;
    }

    this.tracking = current;

    if (!current.common) {
      try {
        const { stdout } = await this.run(
          'git',
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          { cwd: this.cwd, timeout: 1000 },
        );

        const common = stdout.replace(/\n$/, '');

        if (isAbsolute(common)) {
          const { dev, ino } = await stat(common, { bigint: true });
          const directory = `${dev}:${ino}`;

          if (current.carried?.directory === directory)
            for (const identity of current.carried.identities)
              current.admitted.add(identity);

          current.carried = undefined;
          current.directory = directory;
          current.common = common;

          return true;
        }
      } catch {
        // the sample stays pending through an unset while the common directory is unavailable.
      }
    }

    return refresh;
  }

  record(
    request: PullRequest,
    read: number,
    snapshot?: Repository,
  ): Promise<void> | undefined {
    const sample = this.tracking;
    const identity = pullRequestIdentity(request);

    if (
      this.closed ||
      !sample ||
      !identity ||
      request.state === 'CLOSED' ||
      sample.branch !== request.branch ||
      sample.commit !== snapshot?.commit ||
      sample.branch !== snapshot?.branch ||
      read < sample.firstRead
    )
      return;

    if (request.state === 'OPEN') bind(sample, identity);

    if (!sample.common || !sample.admitted.has(identity)) return;

    const marker = upstreamObservation(sample.common, request);

    if (!marker || sample.recorded === identity) return;

    sample.recorded = identity;
    this.observations.add(identity);

    if (!this.pending.has(marker)) this.pending.set(marker, { request });

    return this.flush();
  }

  flush(): Promise<void> {
    const previous = this.writing;

    const flush = async () => {
      for (const [marker, pending] of this.pending) {
        try {
          const intent = intentPath(marker);

          try {
            await mark(intent);
          } catch (error) {
            pending.lock ??= await lockUpstreamObservation(marker).catch(
              () => undefined,
            );

            if (!pending.lock) pending.refs ??= await lockRefs(marker, true);

            throw error;
          }

          await pending.refs?.close();
          pending.refs = undefined;
          pending.lock ??= await lockUpstreamObservation(marker);

          if (!pending.lock) continue;

          await mark(marker);

          await rmdir(intent).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          });

          await pending.lock.close();
          this.pending.delete(marker);
        } catch (error) {
          pending.failure ??= errorMessage(error).trim();
        }
      }
    };

    const writing = Promise.resolve(previous).then(flush);
    this.writing = writing;

    return writing.finally(() => {
      if (this.writing === writing) this.writing = undefined;
    });
  }

  async finish(): Promise<string[]> {
    await this.writing;
    await this.flush();
    const errors = [];

    for (const pending of this.pending.values()) {
      await pending.refs?.close();
      await pending.lock?.close();

      errors.push(
        `couldn't record upstream tracking for #${pending.request.number}: ${pending.failure ?? 'another process holds the observation lock'}`,
      );
    }

    this.pending.clear();

    return errors;
  }

  invalidate(request: PullRequest, firstRead: number): boolean {
    const sample = this.tracking;

    if (
      !sample ||
      sample.branch !== request.branch ||
      sample.recorded === pullRequestIdentity(request)
    )
      return false;

    sample.firstRead = firstRead;
    sample.recorded = undefined;

    return true;
  }

  failure(request?: PullRequest): string | undefined {
    const identity = request && pullRequestIdentity(request);

    if (!identity) return;

    const common = this.tracking?.common;

    if (common)
      return this.pending.get(upstreamObservation(common, request)!)?.failure;

    for (const pending of this.pending.values())
      if (pending.failure && pullRequestIdentity(pending.request) === identity)
        return pending.failure;
  }

  close(): void {
    this.closed = true;
  }
}
