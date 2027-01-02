import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdir, rmdir, stat, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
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

/** survives a rename and tells apart two clones that take turns at one path. */
const inode = (path: string) =>
  stat(path, { bigint: true }).then(
    ({ dev, ino }) => `${dev}:${ino}`,
    () => undefined,
  );

/** the clone at the watched path. `checkout` identifies it while the lookup of its common directory fails. */
interface Clone {
  checkout?: string;
  common?: string;
  /** inode of `common`. */
  directory?: string;
}

interface TrackingSample {
  branch: string;
  commit: string;
  common?: string;
  firstRead: number;
  tracked: boolean;
  identity?: string;
  recorded?: string;
}

interface PendingObservation {
  marker: string;
  /** inode of the marker's directory. */
  directory: string;
  request: PullRequest;
  lock?: FileHandle;
  failure?: string;
}

export class UpstreamObservations {
  /** keyed by clone and PR, like `pending`. */
  private readonly observations = new Set<string>();
  private readonly pending = new Map<string, PendingObservation>();
  private clone: Clone = {};
  private tracking?: TrackingSample;
  private writing?: Promise<void>;
  private closed = false;

  constructor(
    private readonly cwd: string,
    private readonly run: Run,
  ) {}

  observed(identity: string): boolean {
    return this.observations.has(this.key(identity));
  }

  private key(identity: string): string {
    return `${this.clone.directory} ${identity}`;
  }

  /** a link or a move can put another clone at the watched path between reads. */
  private async locate(): Promise<void> {
    const { checkout, common, directory } = this.clone;
    const found = await inode(this.cwd);

    if (found === checkout && (!common || (await inode(common)) === directory))
      return;

    this.clone = { checkout: found };
    this.tracking = undefined;
  }

  async sample(
    repository: Repository | undefined,
    firstRead: number,
    known?: PullRequest,
  ): Promise<boolean> {
    if (!repository) return false;

    await this.locate();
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
      current = { branch, commit, firstRead, tracked, identity };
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
        const directory = isAbsolute(common) && (await inode(common));
        const { clone } = this;

        // a clone that arrived during the lookup waits for the next sample
        if (directory && (await inode(this.cwd)) === clone.checkout) {
          // the checkout can be attached to another Git directory in place
          if (clone.directory && clone.directory !== directory)
            current.identity = undefined;

          clone.common = common;
          clone.directory = directory;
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
    const { directory } = this.clone;
    const identity = pullRequestIdentity(request);

    if (
      this.closed ||
      !sample?.common ||
      !directory ||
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
    const key = this.key(identity);
    this.observations.add(key);

    if (!this.pending.has(key))
      this.pending.set(key, { marker, directory, request });

    return this.flush();
  }

  flush(): Promise<void> {
    const previous = this.writing;

    const flush = async () => {
      for (const [key, pending] of this.pending) {
        try {
          const common = dirname(pending.marker);

          if ((await inode(common)) !== pending.directory)
            throw new Error(`the repository at ${common} moved`);

          const intent = intentPath(pending.marker);

          try {
            await mark(intent);
          } finally {
            // a full disk can still lock an existing file, which stops a fallback until a retry can write
            pending.lock ??= await lockUpstreamObservation(pending.marker);
          }

          if (!pending.lock) continue;

          await mark(pending.marker);

          await rmdir(intent).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          });

          await pending.lock.close();
          this.pending.delete(key);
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

    return identity ? this.pending.get(this.key(identity))?.failure : undefined;
  }

  close(): void {
    this.closed = true;
  }
}
