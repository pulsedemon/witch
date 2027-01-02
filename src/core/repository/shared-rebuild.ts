import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import {
  gone,
  readJson,
  unlessGone,
  writeJson,
} from '../../persistence/json.js';
import { openLocked, tryOpenLocked } from '../../persistence/lock.js';
import { FetchRefConflict, isFetchRefConflict } from './checkout-git.js';

const attemptSchema = z.object({
  id: z.uuid(),
  base: z.string().optional(),
});

const resultSchema = z.object({
  text: z.string(),
  built: z.boolean(),
  head: z.string().optional(),
  retrying: z.boolean().optional(),
});

const receiptSchema = z.union([
  z.object({ result: resultSchema }),
  z.object({
    error: z.string(),
    fetchRefConflict: z.literal(true).optional(),
    interrupted: z.literal(true).optional(),
  }),
]);

export class InterruptedRebuild extends Error {}

export type RebuildResult = z.infer<typeof resultSchema>;

type Attempt = z.infer<typeof attemptSchema>;

async function pause(signal?: AbortSignal): Promise<void> {
  await delay(100, undefined, { signal }).catch((error: unknown) => {
    throw signal?.aborted ? signal.reason : error;
  });
}

export const tryRebuildAdmission = (directory: string) =>
  tryOpenLocked(
    join(directory, 'witch-rebuild.lock'),
    constants.O_RDWR | constants.O_CREAT,
  );

async function admission(directory: string, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    const lock = await tryRebuildAdmission(directory);

    if (lock) return lock;

    await pause(signal);
  }
}

/** shared probes cannot mistake one another for the builder's exclusive lifetime lock. */
async function rebuilding(path: string): Promise<boolean> {
  try {
    const probe = await tryOpenLocked(path, constants.O_RDONLY, {
      shared: true,
    });

    if (!probe) return true;

    await probe.close();

    return false;
  } catch (error) {
    if (gone(error)) return false;

    throw error;
  }
}

/** readers retain this attempt's inode after completion unlinks it and a later attempt starts. */
async function waitForResult(
  receipt: FileHandle,
  path: string,
  signal?: AbortSignal,
): Promise<z.infer<typeof receiptSchema>> {
  let ended = false;

  for (;;) {
    signal?.throwIfAborted();
    const { size, nlink } = await receipt.stat();

    const { buffer, bytesRead } = await receipt.read(
      Buffer.alloc(size),
      0,
      size,
      0,
    );

    const text = buffer.toString('utf8', 0, bytesRead);

    if (text.endsWith('\n')) return receiptSchema.parse(JSON.parse(text));

    if (ended)
      throw new Error(
        'Another Witch stopped rebuilding without reporting a result; the rebuild outcome is unconfirmed.',
      );

    ended = nlink === 0 || !(await rebuilding(path));

    if (!ended) await pause(signal);
  }
}

export async function sharedRebuild(
  directory: string,
  rebuild: () => Promise<RebuildResult>,
  {
    base,
    accept,
    signal,
    closing,
    waiting,
    failure,
    record,
    settle,
  }: {
    base?: string;
    /** false releases the receipt so the caller can seek a fresh attempt. */
    accept?(result: RebuildResult | undefined): Promise<boolean>;

    signal?: AbortSignal;
    /** Witch's close, after which an interrupted attempt publishes its receipt without waiting for admission. */
    closing?: AbortSignal;
    waiting(): void;

    failure(error: unknown): Error;

    /** recording and settling share the admission lock so a newer write cannot race a removal. */
    record?(): Promise<void>;

    settle?(): Promise<void>;
  },
): Promise<RebuildResult | undefined> {
  const state = join(directory, 'witch-rebuild.json');
  const pathFor = (id: string) => join(directory, `witch-rebuild-${id}.json`);
  let lock: FileHandle | undefined;
  let receipt: FileHandle | undefined;
  let lifetime: FileHandle | undefined;
  let created: string | undefined;

  const completion = await perform().then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );

  const errors: unknown[] = [];

  if (created)
    for (const path of [state, created])
      await rm(path, { force: true }).catch((error: unknown) => {
        errors.push(error);
      });

  for (const handle of [receipt, lifetime, lock])
    await handle?.close().catch((error: unknown) => {
      errors.push(error);
    });

  if ('error' in completion) throw completion.error;

  if (errors.length) throw errors[0];

  return completion.result;

  async function perform(): Promise<RebuildResult | undefined> {
    let attempt: Attempt;
    let joined = false;

    try {
      // a stopped caller still has to record its request before it leaves
      lock = await admission(
        directory,
        record ? AbortSignal.timeout(5000) : signal,
      );

      await record?.();
      signal?.throwIfAborted();
      const active = await readJson(state, attemptSchema);

      if (active) receipt = await unlessGone(open(pathFor(active.id), 'r'));

      if (active && receipt && (await rebuilding(pathFor(active.id)))) {
        attempt = active;
        joined = true;
      } else {
        await receipt?.close();
        receipt = undefined;

        if (active) {
          await rm(pathFor(active.id), { force: true });
          await rm(state, { force: true });
        }

        attempt = { id: randomUUID(), base };
        const path = pathFor(attempt.id);
        receipt = await open(path, 'wx+', 0o600);
        created = path;
        lifetime = await openLocked(path, constants.O_RDWR);
        await writeJson(state, attempt);
      }
    } catch (error) {
      throw failure(error);
    }

    await lock.close();
    lock = undefined;

    if (joined) {
      waiting();
      const path = pathFor(attempt.id);

      if (attempt.base !== base) {
        while (await rebuilding(path)) await pause(signal);

        return;
      }

      const outcome = await waitForResult(receipt, path, signal);
      signal?.throwIfAborted();

      if (
        accept &&
        !(await accept('result' in outcome ? outcome.result : undefined))
      )
        return;

      if ('result' in outcome) return outcome.result;

      if (outcome.interrupted) throw new InterruptedRebuild(outcome.error);
      if (outcome.fetchRefConflict) throw new FetchRefConflict(outcome.error);

      throw new Error(outcome.error);
    }

    let outcome: z.infer<typeof receiptSchema>;
    let error: unknown;

    try {
      outcome = { result: await rebuild() };
    } catch (cause) {
      error = cause === signal?.reason ? cause : failure(cause);

      outcome =
        cause === signal?.reason
          ? {
              error: "Another Witch's rebuild was interrupted.",
              interrupted: true,
            }
          : {
              error: errorMessage(error),
              ...(isFetchRefConflict(cause) && { fetchRefConflict: true }),
            };
    }

    try {
      // a close can't wait for another Witch's admission, so an interrupted attempt publishes without it
      const closed = 'interrupted' in outcome ? closing : undefined;

      lock = await admission(directory, closed).catch((cause: unknown) => {
        if (closed?.aborted) return undefined;

        throw cause;
      });

      if (lock) await settle?.();

      // the final newline publishes a complete receipt. already-open readers survive its unlink.
      await receipt.writeFile(`${JSON.stringify(outcome)}\n`);
    } catch (cause) {
      throw 'error' in outcome ? error : cause;
    }

    if ('error' in outcome) throw error;

    return outcome.result;
  }
}
