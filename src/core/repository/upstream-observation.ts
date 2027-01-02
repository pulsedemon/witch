import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdir, rmdir, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { errorMessage } from '../../errors.js';
import type { Repository, Run } from './repository.js';
import { tryOpenLocked } from '../../persistence/lock.js';
import { pullRequestIdentity, type PullRequest } from './pull-requests.js';

export function upstreamObservation(directory: string, request: PullRequest) {
  const reference = pullRequestIdentity(request);

  if (reference)
    return join(
      directory,
      'witch-upstream-seen.' +
        createHash('sha256').update(reference).digest('hex'),
    );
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

export const lockUpstreamObservation = (marker: string) =>
  tryOpenLocked(
    marker + '.lock',
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    { mode: 0o600 },
  );

interface TrackingSample {
  branch: string;
  commit: string;
  common?: string;
  /** device and inode of the common directory `identity` was seen in. */
  directory?: string;
  firstRead: number;
  tracked: boolean;
  identity?: string;
  recorded?: string;
}

interface PendingObservation {
  request: PullRequest;
  lock?: FileHandle;
  failure?: string;
}

export class UpstreamObservations {
  private readonly observations = new Set<string>();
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
    return this.observations.has(identity);
  }

  async sample(
    repository: Repository | undefined,
    firstRead: number,
    known?: PullRequest,
  ): Promise<boolean> {
    if (!repository) return false;

    const { branch, commit, upstream } = repository;
    const tracked = upstream !== undefined;
    let current = this.tracking?.branch === branch ? this.tracking : undefined;

    if (
      !branch ||
      branch === 'HEAD' ||
      !commit ||
      (!tracked && (!current?.identity || current.recorded))
    ) {
      this.tracking = undefined;

      return false;
    }

    if (current?.commit !== commit) {
      const identity = tracked ? undefined : current?.identity;
      const directory = identity && current?.directory;
      current = { branch, commit, firstRead, tracked, identity, directory };
    } else current.tracked = tracked;

    if (tracked && known?.state === 'OPEN' && known.branch === branch)
      current.identity ??= pullRequestIdentity(known);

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

          // another clone can be at the watched path by now
          if (current.directory && current.directory !== directory)
            current.identity = undefined;

          current.directory = directory;
          current.common = common;

          return true;
        }
      } catch {
        // the sample stays pending through an unset while the common directory is unavailable.
      }
    }

    return false;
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
      !sample?.common ||
      !identity ||
      request.state === 'CLOSED' ||
      (sample.identity !== identity &&
        (!sample.tracked || request.state !== 'OPEN')) ||
      sample.branch !== request.branch ||
      sample.commit !== snapshot?.commit ||
      sample.branch !== snapshot?.branch ||
      read < sample.firstRead
    )
      return;

    const marker = upstreamObservation(sample.common, request);

    if (!marker || sample.recorded === identity) return;

    sample.identity = identity;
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
          } finally {
            // a full disk can still lock an existing file, which stops a fallback until a retry can write
            pending.lock ??= await lockUpstreamObservation(marker);
          }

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
