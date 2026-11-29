import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import { test, vi } from 'vitest';
import { closeReport, settlePlanReview } from '../../src/cli/familiar-run.js';
import type { PlanReview } from '../../src/cli/plan-review.js';

test('a stalled receipt sync cannot hold a stopped plan review open', async () => {
  const review = {
    finish: (progress: { status: string; report?: string }) => ({
      ...progress,
      report: JSON.stringify({ status: progress.status }),
    }),
    verifyReceipt: async () => {},
  } as unknown as PlanReview;

  let writes = 0;

  const file = {
    write: async (_: Buffer, __: number, length: number) => {
      writes += 1;

      return { bytesWritten: length };
    },
    truncate: async () => {},
    sync: () => new Promise<never>(() => {}),
  } as unknown as FileHandle;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    const settling = settlePlanReview(
      file,
      review,
      { status: 'failed', report: 'Native failure.', tools: 0 },
      '',
      () => true,
    ).then(
      () => 'resolved',
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(60_000);
    const settled = await Promise.race([settling, Promise.resolve('pending')]);
    assert.ok(settled instanceof Error, String(settled));
    assert.match(settled.message, /Could not save the plan review receipt/);
    // a later write, even by a retried settlement, could interleave with the stalled one
    assert.equal(writes, 1);

    await assert.rejects(
      settlePlanReview(
        file,
        review,
        { status: 'failed', tools: 0 },
        '',
        () => true,
      ),
      /still pending/,
    );

    assert.equal(writes, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('a close held by a stalled operation cannot hold the wrapper open', async () => {
  const file = {
    close: () => new Promise<never>(() => {}),
  } as unknown as FileHandle;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    let closed = false;
    void closeReport(file).then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(closed, true);
  } finally {
    vi.useRealTimers();
  }
});
