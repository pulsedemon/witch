import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { resolve } from 'node:path';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { errorMessage } from '../../errors.js';
import {
  interruptibleRead,
  openReviewFile,
  type reviewDirectory,
} from './review-files.js';
import type { Texts } from './review.js';

export interface RetainedReview {
  reportFile: string;
  checkTargets(
    signal: AbortSignal,
  ): Promise<string | undefined | (() => Promise<string | undefined>)>;
}

type ReviewDirectory = Awaited<ReturnType<typeof reviewDirectory>>;

export async function verifyReviewDirectories(
  directory: ReviewDirectory,
  checkout: ReviewDirectory,
) {
  await directory.verify();

  if (directory.path !== checkout.path) await checkout.verify();
}

/** keep one digest per target for later delivery attempts. */
export async function retainedTargetCheck(
  directory: ReviewDirectory,
  checkout: ReviewDirectory,
  control: string,
  texts: Texts,
  workers: AbortSignal,
): Promise<RetainedReview['checkTargets']> {
  const targets: { path: string; size: number; digest: string }[] = [];

  for (const [name, text] of Object.entries(texts)) {
    const hash = createHash('sha256');
    let size = 0;

    // keep the UI responsive when a completed report outlives a large review.
    for (const [chunk] of text.matchAll(/.{1,16384}/gsu)) {
      await yieldToEvents();
      workers.throwIfAborted();
      hash.update(chunk);
      size += Buffer.byteLength(chunk);
    }

    targets.push({
      path: resolve(directory.path, name),
      size,
      digest: hash.digest('hex'),
    });
  }

  return (signal) =>
    interruptibleRead(async () => {
      await verifyReviewDirectories(directory, checkout);
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const changed = 'has a report from before the targets changed';
      const verified: { path: string; before: BigIntStats }[] = [];

      for (const target of targets) {
        signal.throwIfAborted();

        const { file, size } = await openReviewFile(
          target.path,
          [checkout.path],
          control,
        );

        try {
          if (size !== target.size) return changed;

          const before = await file.stat({ bigint: true });
          const hash = createHash('sha256');
          let remaining = size;

          for (;;) {
            signal.throwIfAborted();

            const { bytesRead } = await file.read(
              buffer,
              0,
              Math.min(buffer.length, remaining + 1),
            );

            if (!bytesRead) break;

            if (bytesRead > remaining) return changed;

            hash.update(buffer.subarray(0, bytesRead));
            remaining -= bytesRead;
          }

          if (remaining || hash.digest('hex') !== target.digest) return changed;

          verified.push({ path: target.path, before });
        } finally {
          await file.close();
        }
      }

      // recheck names after every review in the outgoing batch has finished hashing.
      return () =>
        interruptibleRead(async () => {
          for (const { path, before } of verified) {
            signal.throwIfAborted();

            const { file } = await openReviewFile(
              path,
              [checkout.path],
              control,
            );

            try {
              const after = await file.stat({ bigint: true });

              if (
                after.dev !== before.dev ||
                after.ino !== before.ino ||
                after.ctimeNs !== before.ctimeNs
              )
                return changed;
            } finally {
              await file.close();
            }
          }

          await verifyReviewDirectories(directory, checkout);
        }, signal).catch((error: unknown) => {
          if (!signal.aborted)
            return `could not verify the targets: ${errorMessage(error)}`;
        });
    }, signal).catch((error: unknown) => {
      if (!signal.aborted)
        return `could not verify the targets: ${errorMessage(error)}`;
    });
}
