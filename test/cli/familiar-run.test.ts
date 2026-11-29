import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import { test, vi } from 'vitest';
import { settlePlanReview } from '../../src/cli/familiar-run.js';
import type { PlanReview } from '../../src/cli/plan-review.js';

test('a stalled receipt sync cannot hold a stopped plan review open', async () => {
  const review = {
    finish: (progress: { status: string; report?: string }) => ({
      ...progress,
      report: JSON.stringify({ status: progress.status }),
    }),
    verifyReceipt: async () => {},
  } as unknown as PlanReview;

  const file = {
    write: async (_: Buffer, __: number, length: number) => ({
      bytesWritten: length,
    }),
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
  } finally {
    vi.useRealTimers();
  }
});
