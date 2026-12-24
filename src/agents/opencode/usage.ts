import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const count = z.number().int().nonnegative();
const usd = z.number().nonnegative().finite();
export const usageFile = 'usage.jsonl';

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

  /** steps that reached the totals, measured or not. */
  get steps(): number {
    return this.totals.requests + this.totals.unmeasured;
  }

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

/** appends one record in one write, which other familiars' appends never split; a short one is a failure, not a retry. */
export async function saveUsage(
  homes: string,
  record: z.infer<typeof usageRecord>,
): Promise<void> {
  // each line starts with a newline, so a line a crash cut short can't swallow the next one
  const line = Buffer.from('\n' + JSON.stringify(record));

  // a FIFO fails at once and a symlink is refused rather than followed
  const ledger = await open(
    join(homes, usageFile),
    constants.O_RDWR |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW,
    0o600,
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

    const { bytesWritten } = await ledger.write(line);

    if (bytesWritten < line.length)
      throw new Error(`wrote ${bytesWritten} of ${line.length} bytes`);
  } finally {
    await ledger.close();
  }
}
