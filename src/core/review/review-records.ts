import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { errorMessage } from '../../errors.js';
import type { ReviewHost } from './review-host.js';

/** how long a review's record outlives the Witch that ran it. */
const reviewRecordDays = 30;

/**
 * copies a review's briefs and reports, its top-level regular files, into a new record under `records` beside a
 * `summary.txt` of `lines`. the working-tree copies reviewers read are subdirectories and stay behind.
 */
export async function saveReviewRecord(
  records: string,
  staged: string,
  lines: readonly string[],
  now = new Date(),
): Promise<void> {
  const record = join(
    records,
    `${now.toISOString().replace(/[:.]/g, '-')}-${basename(staged)}`,
  );

  await mkdir(record, { recursive: true, mode: 0o700 });

  for (const name of await readdir(staged)) {
    const file = join(staged, name);

    if ((await lstat(file)).isFile()) await copyFile(file, join(record, name));
  }

  await writeFile(join(record, 'summary.txt'), lines.join('\n') + '\n', {
    mode: 0o600,
  });
}

/** removes records last changed more than `reviewRecordDays` ago. one that can't be read or removed waits for the next start. */
export async function pruneReviewRecords(
  records: string,
  now = Date.now(),
): Promise<void> {
  const cutoff = now - reviewRecordDays * 24 * 60 * 60 * 1000;
  const names = await readdir(records).catch(() => []);

  await Promise.allSettled(
    names.map(async (name) => {
      const record = join(records, name);

      if ((await lstat(record)).mtimeMs < cutoff)
        await rm(record, { recursive: true, force: true });
    }),
  );
}

/** a record that can't be kept says so and leaves the review's result alone. */
export async function keepReviewRecord(
  host: Pick<ReviewHost, 'records' | 'notice'> & {
    lifetime: Pick<ReviewHost['lifetime'], 'signal'>;
  },
  { directory, log }: { directory: string; log: readonly string[] },
): Promise<void> {
  if (!host.records) return;

  await saveReviewRecord(host.records, directory, log).catch(
    (error: unknown) => {
      if (!host.lifetime.signal.aborted)
        host.notice(`The review's record wasn't kept: ${errorMessage(error)}`);
    },
  );
}
