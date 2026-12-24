import { constants } from 'node:fs';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../errors.js';
import { processRunning } from '../../persistence/instance.js';
import { openWithoutSymlinks } from '../../persistence/open-file.js';
import type { ReviewHost } from './review-host.js';
import { interruptibleDirectory, interruptibleRead } from './review-files.js';

/** how long a review's record outlives the Witch that ran it. */
const reviewRecordDays = 30;

/** the names `recordDirectory` gives, with the owner's pid and mkdtemp's six-character suffix, so pruning never removes anything else. */
const recordName =
  /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-(\d+)-review-[A-Za-z0-9]{6}$/;

/**
 * a review writes its briefs and reports in its record when the host keeps records, so late reports land there too.
 * a record that can't be made, or a records root that isn't a real directory, which pruning would skip, leaves the
 * review in staging, as a host without records has it.
 */
export async function recordDirectory(
  host: Pick<ReviewHost, 'staging' | 'records' | 'notice'>,
  signal: AbortSignal,
  now = new Date(),
): Promise<{ staged: string; recorded: boolean }> {
  const { records } = host;

  if (records)
    try {
      await interruptibleRead(
        () => mkdir(records, { recursive: true, mode: 0o700 }),
        signal,
      );

      if (
        !(await interruptibleRead(() => lstat(records), signal)).isDirectory()
      )
        throw new Error(`${records} is not a directory`);

      const stamp = now.toISOString().replace(/[:.]/g, '-');
      const prefix = join(records, `${stamp}-${process.pid}-review-`);

      return {
        staged: await interruptibleDirectory(prefix, signal),
        recorded: true,
      };
    } catch (error) {
      signal.throwIfAborted();
      host.notice(`This review keeps no record: ${errorMessage(error)}`);
    }

  return {
    staged: await interruptibleDirectory(join(host.staging, 'review-'), signal),
    recorded: false,
  };
}

/** appends a review's round reviewers and outcome to its record's `summary.txt`, in order. */
export class ReviewLog {
  private directory?: string;
  private writes: Promise<unknown> = Promise.resolve();
  private failure?: unknown;

  constructor(
    private readonly host: Pick<ReviewHost, 'notice'> & {
      lifetime: Pick<ReviewHost['lifetime'], 'signal'>;
    },
  ) {}

  /** a review in staging gets no summary, since exit removes it. */
  open(directory: string, recorded: boolean): void {
    if (recorded) this.directory = directory;
  }

  add(line: string): void {
    const directory = this.directory;

    if (!directory) return;

    this.writes = this.writes.then(() =>
      append(join(directory, 'summary.txt'), `${line}\n`).catch(
        (error: unknown) => (this.failure ??= error),
      ),
    );
  }

  /** a summary that can't be written says so and leaves the review's result alone. a stop doesn't wait for a stalled write. */
  async settled(): Promise<void> {
    const { signal } = this.host.lifetime;
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();

    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });

    await Promise.race([this.writes, stopped.promise]);
    signal.removeEventListener('abort', stop);

    if (this.failure !== undefined && !signal.aborted)
      this.host.notice(
        `The review's summary wasn't kept: ${errorMessage(this.failure)}`,
      );

    this.failure = undefined;
  }
}

/** a FIFO or link planted at the summary path fails at once instead of holding the write, and with it Witch's exit. */
async function append(file: string, text: string): Promise<void> {
  const handle = await openWithoutSymlinks(
    file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NONBLOCK,
    0o600,
  );

  try {
    if (!(await handle.stat()).isFile())
      throw new Error(`${file} is not a regular file`);

    await handle.write(text);
  } finally {
    await handle.close();
  }
}

/**
 * removes records whose newest entry changed more than `reviewRecordDays` ago, leaving those whose saved pid is live,
 * even when another process reuses it.
 * one that can't be read or removed waits for the next start.
 */
export async function pruneReviewRecords(
  records: string,
  now = Date.now(),
): Promise<void> {
  const cutoff = now - reviewRecordDays * 24 * 60 * 60 * 1000;
  const root = await lstat(records).catch(() => undefined);

  if (!root?.isDirectory()) return;

  const names = await readdir(records).catch(() => []);

  await Promise.allSettled(
    names.map(async (name) => {
      const owner = recordName.exec(name)?.[1];
      const record = join(records, name);

      if (!owner || processRunning(Number(owner))) return;

      const stats = await lstat(record);

      if (!stats.isDirectory()) return;

      const entries = await readdir(record);

      const times = await Promise.all(
        entries.map(
          async (entry) => (await lstat(join(record, entry))).mtimeMs,
        ),
      );

      if (Math.max(stats.mtimeMs, ...times) < cutoff)
        await rm(record, { recursive: true, force: true });
    }),
  );
}
