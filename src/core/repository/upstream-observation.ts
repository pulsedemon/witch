import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import {
  mkdir,
  realpath,
  rmdir,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../../errors.js';
import { gitIn } from './checkout-git.js';
import { statusEnv, type Repository, type Run } from './repository.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { pullRequestIdentity, type PullRequest } from './pull-requests.js';
import {
  restoredUpstreamAt,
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

async function directoryId(path: string) {
  const { dev, ino } = await stat(path, { bigint: true });

  return `${dev}:${ino}`;
}

const verifying = new Set<TrackingSample>();

async function awaitingVerification(marker: string) {
  const common = dirname(marker);

  const matches = (identity: string) =>
    observationPath(common, keyFor(identity)) === marker;

  let directory: string | undefined;

  for (const sample of verifying) {
    const pending = sample.carried.some(({ admitted, tentative }) =>
      [...admitted, ...tentative.keys()].some(matches),
    );

    // cleanup could already have its registration when the lookup succeeds.
    const unrecorded = [...sample.admitted].some(
      (identity) => identity !== sample.recorded && matches(identity),
    );

    if (!pending && !unrecorded) continue;

    // only an unresolved lookup needs to hold the pr across clones.
    if (!sample.directory) return true;

    directory ??= await directoryId(common);

    if (sample.directory === directory) return true;
  }

  return false;
}

export async function unrecordedObservation(marker: string) {
  if (await awaitingVerification(marker)) return true;

  const refs = await lockRefs(marker, false);

  if (!refs) return true;

  await refs.close();

  return false;
}

export async function observationsBusy(markers: string[]) {
  if (!markers.length) return false;

  for (const marker of markers) {
    if (await awaitingVerification(marker)) return true;

    const lock = await lockUpstreamObservation(marker);

    if (!lock) return true;

    await lock.close();
  }

  return unrecordedObservation(markers[0]!);
}

interface Publication {
  branch: string;
  commit: string;
  key: string;
  ref?: string;
}

interface Unclassified {
  upstream: string;
  before?: Publication;
  invalidated: boolean;
}

interface Checkout {
  cwd: string;
  common: string;
  directory: string;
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

    // without a binding, only a name impossible for this branch rules out a restore.
    const suffix = '/' + restored.branch;

    return upstream.endsWith(suffix) || (upstream + '/HEAD').endsWith(suffix);
  });
}

function admitIndependent(
  sample: TrackingSample,
  tentative: Sightings['tentative'],
  restored?: RestoredUpstream,
) {
  let refresh = false;

  for (const [identity, pending] of tentative) {
    if (pending.some((seen) => !explained(seen, restored))) {
      sample.admitted.add(identity);
      refresh = true;
    }
  }

  tentative.clear();

  return refresh;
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

  private async locate(
    resolveCheckout: boolean,
  ): Promise<Checkout | undefined> {
    try {
      const cwd = resolveCheckout ? await realpath(this.cwd) : this.cwd;

      const { stdout } = await this.run(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd, timeout: 1000 },
      );

      const common = stdout.replace(/\n$/, '');

      if (isAbsolute(common))
        return { cwd, common, directory: await directoryId(common) };
    } catch {
      // retry on the next status read, even after an unset.
    }
  }

  private async confirm(current: TrackingSample, checkout: Checkout) {
    const { cwd, directory } = checkout;

    current.carried = current.carried.filter((prior) => {
      prior.directory ??= directory;

      return prior.directory === directory;
    });

    const pending = current.carried.filter((prior) => prior.tentative.size);
    const proofs = new Map<Sightings, RestoredUpstream>();

    if (pending.length) {
      const worktree = await directoryId(cwd).catch(() => undefined);

      if (!worktree) return false;

      for (const prior of pending) {
        try {
          // a restore at the new tip says nothing about tracking at the old one.
          const env = await statusEnv(this.run, cwd);
          const git = gitIn(cwd, AbortSignal.timeout(1000), undefined, env);

          proofs.set(
            prior,
            await restoredUpstreamAt(git, current.branch, prior.commit),
          );
        } catch {
          // retry the original tip's proof on the next status read.
        }
      }

      const after = await this.locate(false);

      if (
        after?.directory !== directory ||
        (await directoryId(this.cwd).catch(() => undefined)) !== worktree
      )
        return false;
    }

    for (const prior of current.carried) {
      for (const identity of prior.admitted) current.admitted.add(identity);

      prior.admitted.clear();
      const proof = proofs.get(prior);

      if (proof) admitIndependent(current, prior.tentative, proof);
    }

    current.carried = pending.filter((prior) => !proofs.has(prior));

    return true;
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

    const fresh = (): TrackingSample => ({
      branch,
      commit,
      firstRead,
      source: 'unset',
      carried: [],
      tentative: new Map(),
      admitted: new Set(),
    });

    let current = sample?.commit === commit ? sample : fresh();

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

    let checkout: Checkout | undefined;

    if (current.carried.length) {
      this.track(current);
      checkout = await this.locate(true);

      // a retry can find another clone at the same branch and commit.
      if (
        checkout &&
        current.directory &&
        checkout.directory !== current.directory
      ) {
        current = fresh();
        this.last = undefined;
        this.invalidated.clear();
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

    const publication =
      matched && key
        ? {
            branch,
            commit,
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
      refresh = admitIndependent(current, current.tentative, matched);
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
      if (!current.carried.length) checkout ??= await this.locate(false);

      const hadCommon = !!current.common;
      current.common = undefined;

      if (!checkout) return refresh;

      current.directory = checkout.directory;
      const carried = current.carried.length;

      if (carried && !(await this.confirm(current, checkout))) return refresh;

      current.common = checkout.common;
      refresh ||= !hadCommon || current.carried.length < carried;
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
