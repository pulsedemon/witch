import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdir, rmdir, stat, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../../errors.js';
import { gitIn } from './checkout-git.js';
import { statusEnv, type Repository, type Run } from './repository.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { pullRequestIdentity, type PullRequest } from './pull-requests.js';
import {
  readRegisteredHead,
  samePublication,
  type RestoredUpstream,
} from './registered-head.js';

const keyFor = (identity: string) =>
  createHash('sha256').update(identity).digest('hex');

export function observationKey(request: PullRequest) {
  const reference = pullRequestIdentity(request);

  if (reference) return keyFor(reference);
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

// the watch can lose the common directory between two tips. until it can
// identify the clone, hold the fallback for this pr without writing a marker.
const verifying = new Set<TrackingSample>();

function awaitingVerification(marker: string) {
  const matches = (identity: string) =>
    observationPath(dirname(marker), keyFor(identity)) === marker;

  for (const sample of verifying) {
    for (const { admitted, tentative } of sample.carried)
      if ([...admitted, ...tentative.keys()].some(matches)) return true;

    // cleanup could already have its registration when the lookup succeeds.
    if (sample.common === dirname(marker))
      for (const identity of sample.admitted)
        if (identity !== sample.recorded && matches(identity)) return true;
  }

  return false;
}

export async function unrecordedObservation(marker: string) {
  if (awaitingVerification(marker)) return true;

  const refs = await lockRefs(marker, false);

  if (!refs) return true;

  await refs.close();

  return false;
}

export async function observationsBusy(markers: string[]) {
  if (!markers.length) return false;

  for (const marker of markers) {
    if (awaitingVerification(marker)) return true;

    const lock = await lockUpstreamObservation(marker);

    if (!lock) return true;

    await lock.close();
  }

  return unrecordedObservation(markers[0]!);
}

interface Publication extends RestoredUpstream {
  key: string;
}

interface Unclassified {
  upstream: string;
  before?: Publication;
  invalidated: boolean;
}

interface Sightings {
  commit: string;
  directory?: string;
  tentative: Map<string, Unclassified[]>;
  admitted: Set<string>;
}

interface TrackingSample extends Sightings {
  branch: string;
  common?: string;
  carried: Sightings[];
  firstRead: number;
  source: 'independent' | 'restored' | 'unset' | Unclassified;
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

    return couldRestore(restored.branch, upstream);
  });
}

/** without a binding, only a name impossible for this branch rules out a restore. */
function couldRestore(branch: string, upstream: string) {
  const suffix = '/' + branch;

  return upstream.endsWith(suffix) || (upstream + '/HEAD').endsWith(suffix);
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
  // an unset can end the sample before a later sighting needs the invalidated proof.
  private last?: Publication;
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
      !!this.tracking?.tentative.has(identity)
    );
  }

  private track(sample?: TrackingSample) {
    if (this.tracking === sample) return;

    if (this.tracking) verifying.delete(this.tracking);

    this.tracking = sample;

    if (sample?.carried.length && !this.closed) verifying.add(sample);
  }

  private async confirm(current: TrackingSample, prior: Sightings) {
    prior.directory ??= current.directory;

    if (prior.directory !== current.directory) return;

    for (const identity of prior.admitted) current.admitted.add(identity);

    if (!prior.tentative.size) return;

    // a restore at the new tip says nothing about tracking at the old one.
    const env = await statusEnv(this.run, this.cwd);
    const git = gitIn(this.cwd, AbortSignal.timeout(1000), undefined, env);

    const binding = await readRegisteredHead(
      git,
      current.branch,
      prior.commit,
      undefined,
      'fresh',
    );

    const independent = async (seen: Unclassified) => {
      if (binding === undefined || !couldRestore(current.branch, seen.upstream))
        return true;

      const { before } = seen;

      return (
        !!before && !explained(seen, before) && samePublication(git, before)
      );
    };

    for (const [identity, pending] of prior.tentative) {
      for (const seen of pending) {
        if (!(await independent(seen))) continue;

        current.admitted.add(identity);

        break;
      }
    }
  }

  async sample(
    repository: Repository | undefined,
    firstRead: number,
    known?: PullRequest,
    restored?: RestoredUpstream | 'unknown',
  ): Promise<boolean> {
    if (!repository) return false;

    const { branch, commit, upstream } = repository;

    if (this.last?.branch !== branch || this.last.commit !== commit)
      this.last = undefined;

    if (!branch || branch === 'HEAD' || !commit) {
      this.track();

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
            carried: [],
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

      current.carried = [...sample.carried];
      const { commit, directory, admitted, tentative } = sample;

      if (admitted.size || tentative.size)
        current.carried.push({ commit, directory, admitted, tentative });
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

    const publication =
      matched && key
        ? {
            ...matched,
            key,
            ref:
              matched.ref ??
              (this.last?.key === key ? this.last.ref : undefined),
          }
        : undefined;

    if (restored && (!matched || matched.changed)) {
      const before = publication ?? this.last;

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
      this.last = publication;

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
      !current.carried.length
    ) {
      this.track();

      return false;
    }

    this.track(current);

    if (!current.common || current.carried.length) {
      try {
        const { stdout } = await this.run(
          'git',
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          { cwd: this.cwd, timeout: 1000 },
        );

        const common = stdout.replace(/\n$/, '');

        if (!isAbsolute(common)) return refresh;

        const { dev, ino } = await stat(common, { bigint: true });
        current.directory = `${dev}:${ino}`;
        refresh ||= !current.common;
        current.common = common;
      } catch {
        // the sample stays pending through an unset while the common directory is unavailable.
        return refresh;
      }
    }

    if (current.carried.length) {
      const remaining = [];

      for (const prior of current.carried) {
        try {
          await this.confirm(current, prior);
          refresh = true;
        } catch {
          // retry the original tip's proof on the next status read.
          remaining.push(prior);
        }
      }

      current.carried = remaining;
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

    if (this.tracking) verifying.delete(this.tracking);
  }
}
