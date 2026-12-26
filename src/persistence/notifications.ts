import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson, writeJson } from './json.js';
import { tryOpenLocked } from './lock.js';
import { bootSession } from './process.js';

const recordSchema = z.object({
  boot: z.uuid(),
  sentAt: z.number().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

/** spaces actual writes across processes without persisting alerts that can become stale. */
export class NotificationSchedule {
  private readonly commits = new Set<Promise<void>>();

  private constructor(
    private readonly directory: string,
    private readonly boot: string,
  ) {}

  static async open(directory: string): Promise<NotificationSchedule> {
    const boot = z.uuid().parse(await bootSession());
    await mkdir(directory, { recursive: true, mode: 0o700 });

    return new NotificationSchedule(directory, boot);
  }

  /** settles once the record of every alert already sent is written; an attempt that hasn't sent yet isn't waited for. */
  async settled(): Promise<void> {
    while (this.commits.size) await Promise.all(this.commits);
  }

  async attempt(
    message: () => string | undefined,
    write: (data: string) => void,
  ): Promise<number | undefined> {
    const lock = await tryOpenLocked(
      join(this.directory, 'lock'),
      constants.O_RDWR | constants.O_CREAT,
      { mode: 0o600 },
    );

    if (!lock) return 25;

    try {
      const file = join(this.directory, 'schedule.json');
      const previous = await readJson(file, recordSchema);
      const data = message();

      if (data === undefined) return;

      const digest = createHash('sha256').update(data).digest('hex');

      if (previous?.boot === this.boot) {
        const interval = previous.digest === digest ? 6_200 : 1_200;

        const remaining =
          previous.sentAt + interval - Number(process.hrtime.bigint()) / 1e6;

        if (remaining > 0) return remaining;
      }

      write(data);

      const commit = writeJson(file, {
        boot: this.boot,
        sentAt: Number(process.hrtime.bigint()) / 1e6,
        digest,
      });

      const settled = commit.catch(() => {});
      this.commits.add(settled);
      void settled.finally(() => this.commits.delete(settled));
      await commit;
    } finally {
      await lock.close();
    }
  }
}
