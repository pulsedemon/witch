import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import type { Socket } from 'node:net';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../errors.js';
import { openLocked } from '../../persistence/lock.js';
import { openWithoutSymlinks } from '../../persistence/open-file.js';
import { trackRestartChild } from '../../restart-children.js';
import { orphanLauncher } from '../repository/lock-guard.js';
import type { ReviewHost } from './review-host.js';
import { interruptibleDirectory, interruptibleRead } from './review-files.js';

/** the least age, since its last change, at which pruning removes a record whose owner has exited. */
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

/**
 * appends a review's rounds and outcome to its record's `summary.txt`, in order, in the background, so a
 * stalled write holds neither the review nor queued work. a write still pending at exit or `/restart` is lost.
 */
export class ReviewLog {
  private directory?: string;
  private writes: Promise<unknown> = Promise.resolve();
  private failure?: unknown;

  constructor(private readonly host: Pick<ReviewHost, 'notice'>) {}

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

  /**
   * notices a write that has already failed, called while the review still holds its conversation, since a later
   * notice could land in another conversation's transcript. a write that fails after this goes unreported.
   */
  report(): void {
    if (this.failure !== undefined)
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

    // unlike `write`, `writeFile` finishes a short write or rejects
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
}

/**
 * prunes the directory it enters, which stays its working directory when that directory's path is replaced.
 * entering any other directory than the one the caller checked removes nothing.
 * argv[1] is the JSON of the records path, the checked root's device and inode, the record name pattern and the cutoff.
 * descriptor 3 holds the root's lock until this process exits, and keeps the checked inode from naming another directory.
 */
const prune = `
const fs = require('node:fs');
const [records, root, names, cutoff] = JSON.parse(process.argv[1]);
process.chdir(records);
const here = fs.statSync('.', { bigint: true });
if (here.dev + ':' + here.ino !== root) process.exit(1);
const name = new RegExp(names);
// only ESRCH means gone: EPERM is another user's live process.
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};
// a record that can't be read or removed rejects alone and waits for the next start
void Promise.allSettled(
  fs.readdirSync('.').map(async (record) => {
    const owner = name.exec(record)?.[1];
    if (!owner || running(Number(owner))) return;
    const stats = await fs.promises.lstat(record);
    if (!stats.isDirectory()) return;
    const entries = await fs.promises.readdir(record);
    const times = await Promise.all(
      entries.map(
        async (entry) =>
          (await fs.promises.lstat(record + '/' + entry)).mtimeMs,
      ),
    );
    if (Math.max(stats.mtimeMs, ...times) < cutoff)
      await fs.promises.rm(record, { recursive: true, force: true });
  }),
);
`;

/**
 * removes records whose newest entry changed more than `reviewRecordDays` ago, leaving those whose saved pid is live,
 * even when another process reuses it. a records root that isn't a real directory is left alone.
 * one that can't be read or removed waits for the next start.
 * the sweep runs in a process that is not Witch's child, so one that stalls holds up neither a quit nor a `/restart`.
 * a sweep holds the root's lock until it exits, and while one does, no other starts, so restarts can't pile sweeps
 * up behind one stalled read. once `stopped` aborts no further launcher starts, so a `/restart` reaps none started
 * after its wait began. a sweep already launched can continue across that `/restart`.
 */
export async function pruneReviewRecords(
  records: string,
  { now = Date.now(), stopped }: { now?: number; stopped?: AbortSignal } = {},
): Promise<void> {
  const cutoff = now - reviewRecordDays * 24 * 60 * 60 * 1000;

  const root = await openLocked(
    records,
    constants.O_RDONLY |
      constants.O_DIRECTORY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
  ).catch(() => undefined);

  if (!root) return;

  try {
    const { dev, ino } = await root.stat({ bigint: true });

    if (stopped?.aborted) return;

    // the sweep enters `records` itself, since a `cwd` here is looked up while spawn holds this thread
    const launcher = spawn(
      '/usr/bin/perl',
      [
        '-e',
        orphanLauncher,
        process.execPath,
        prune,
        JSON.stringify([records, `${dev}:${ino}`, recordName.source, cutoff]),
      ],
      // settings such as `PERL5OPT` or `NODE_OPTIONS` would change what runs. the sweep closes the pipe by exiting
      // and inherits the lock
      {
        env: {},
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore', root.fd],
      },
    );

    trackRestartChild(launcher, 'review record prune launcher');
    const swept = launcher.stdout as Socket;
    // neither the launcher nor the sweep's pipe keeps Witch open at quit
    launcher.unref();
    swept.unref();
    await Promise.all([once(launcher, 'exit'), once(swept.resume(), 'close')]);
  } catch {
    // a launcher that can't start leaves the sweep to the next start
  } finally {
    await root.close().catch(() => {});
  }
}
