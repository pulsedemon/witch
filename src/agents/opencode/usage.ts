import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getSystemErrorName } from 'node:util';
import { z } from 'zod';

const count = z.number().int().nonnegative();
const usd = z.number().nonnegative().finite();
export const usageFile = 'usage.jsonl';
const requireNative = createRequire(import.meta.url);

const measured = {
  at: z.string(),
  model: z.string(),
  requests: count,
  uncached: count,
  read: count,
  write: count,
  output: count,
  thinking: count,
  unmeasured: count,
};

/** a local run costs nothing, so its row has no cost fields and a report that predates it skips the row. rows from before `runtime` existed are opencode's. */
export const usageRecord = z.union([
  z.object({
    ...measured,
    runtime: z.literal('opencode').default('opencode'),
    missingCosts: count,
    usd,
  }),
  z.object({ ...measured, runtime: z.literal('local') }),
]);

const reported = ({
  input,
  output,
  reasoning,
  cache,
}: {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}) => input + output + reasoning + cache.read + cache.write > 0;

// opencode fills absent provider counters with zeros.
const tokens = z
  .object({
    input: count,
    output: count,
    reasoning: count,
    cache: z.object({ read: count, write: count }),
  })
  .refine(reported);

/** the counters a local step still has when others are missing. */
const partial = z.object({
  tokens: z
    .object({
      input: count.catch(0),
      output: count.catch(0),
      reasoning: count.catch(0),
      cache: z
        .object({ read: count.catch(0), write: count.catch(0) })
        .catch({ read: 0, write: 0 }),
    })
    .refine(reported)
    .optional()
    .catch(undefined),
});

const step = z.object({
  sessionID: z.string(),
  tokens: tokens.optional().catch(undefined),
  cost: usd.optional().catch(undefined),
});

export class OpencodeUsage {
  private readonly totals = {
    requests: 0,
    uncached: 0,
    read: 0,
    write: 0,
    output: 0,
    thinking: 0,
    unmeasured: 0,
    missingCosts: 0,
    usd: 0,
  };

  constructor(
    private readonly session: string,
    private readonly runtime: 'opencode' | 'local',
  ) {}

  add(data: unknown): void {
    const result = step.safeParse(data);

    if (!result.success || result.data.sessionID !== this.session) return;

    const { cost } = result.data;
    let { tokens } = result.data;
    const totals = this.totals;

    if (cost === undefined) totals.missingCosts++;
    else totals.usd += cost;

    if (!tokens) {
      totals.unmeasured++;

      // a local step keeps the counters it has, and the unmeasured mark shows the total runs low
      tokens =
        this.runtime === 'local'
          ? partial.safeParse(data).data?.tokens
          : undefined;

      if (!tokens) return;
    }

    totals.requests++;
    totals.uncached += tokens.input;
    totals.read += tokens.cache.read;
    totals.write += tokens.cache.write;
    totals.output += tokens.output + tokens.reasoning;
    totals.thinking += tokens.reasoning;
  }

  /** `ended` dates the run, so publication and the append can't move it to the next day. */
  record(model: string, ended: Date): z.infer<typeof usageRecord> {
    const at = ended.toISOString();
    const { usd, missingCosts, ...tokens } = this.totals;

    return this.runtime === 'local'
      ? { at, runtime: 'local', model, ...tokens }
      : { at, runtime: 'opencode', model, ...tokens, missingCosts, usd };
  }
}

/** how every record, and so the ledger, starts. */
const ledgerHead = Buffer.from('\n{"at":');

/**
 * appends one record in one write, which other familiars' appends never split; a short one is a failure, not a retry.
 * the first record is written beside the ledger and moved into place only if no ledger exists, so the path never holds a
 * partial one. `cancelled` stops the save before it changes the ledger.
 */
export async function saveUsage(
  homes: string,
  record: z.infer<typeof usageRecord>,
  cancelled?: AbortSignal,
): Promise<void> {
  // each line starts with a newline, so a line a crash cut short can't swallow the next one
  const line = Buffer.from('\n' + JSON.stringify(record));

  try {
    return await append(homes, line, cancelled);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const draft = join(homes, `${usageFile}.${randomUUID()}`);
  const file = await open(draft, 'wx', 0o600);

  try {
    try {
      await write(file, line);
    } finally {
      await file.close();
    }

    cancelled?.throwIfAborted();

    if (await publish(draft, homes)) return;

    // another familiar published first
    await append(homes, line, cancelled);
  } finally {
    // a draft whose removal fails stays as a stray file, not a ledger problem
    await rm(draft, { force: true }).catch(() => {});
  }
}

/** false when a ledger already exists, which the exclusive rename leaves in place. */
async function publish(draft: string, homes: string): Promise<boolean> {
  // a review worker never saves usage, and loading fs-ext in another V8 isolate resets its process-wide handles
  const { moveLeafSync } = requireNative('fs-ext') as {
    moveLeafSync(from: Buffer, directory: number, name: Buffer): void;
  };

  const directory = await open(
    homes,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );

  try {
    moveLeafSync(Buffer.from(draft), directory.fd, Buffer.from(usageFile));

    return true;
  } catch (error) {
    const { errno } = error as NodeJS.ErrnoException;

    if (errno !== undefined && getSystemErrorName(-errno) === 'EEXIST')
      return false;

    throw error;
  } finally {
    await directory.close();
  }
}

async function append(
  homes: string,
  line: Buffer,
  cancelled?: AbortSignal,
): Promise<void> {
  // a FIFO fails at once and a symlink is refused rather than followed
  const ledger = await open(
    join(homes, usageFile),
    constants.O_RDWR |
      constants.O_APPEND |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW,
  );

  try {
    const status = await ledger.stat();

    if (!status.isFile())
      throw new Error('the usage ledger is not a regular file');

    // a hard link would carry the append into another file
    if (status.nlink > 1)
      throw new Error('the usage ledger has another hard link');

    // any other file at the path, such as a report, keeps its contents
    if (status.size) {
      const head = Buffer.alloc(ledgerHead.length);
      await ledger.read(head, 0, head.length, 0);

      if (!head.equals(ledgerHead))
        throw new Error('usage.jsonl is not a usage ledger');
    }

    cancelled?.throwIfAborted();
    await write(ledger, line);
  } finally {
    await ledger.close();
  }
}

async function write(file: FileHandle, line: Buffer): Promise<void> {
  const { bytesWritten } = await file.write(line);

  if (bytesWritten < line.length)
    throw new Error(`wrote ${bytesWritten} of ${line.length} bytes`);
}
