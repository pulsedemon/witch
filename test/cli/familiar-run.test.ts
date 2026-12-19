import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  closeReport,
  FamiliarReports,
  settlePlanReview,
} from '../../src/cli/familiar-run.js';
import type { PlanReview } from '../../src/cli/plan-review.js';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import { scratch } from '../fixtures/scratch.js';
import { standInHost } from '../fixtures/stand-in-host.js';
import { until } from '../fixtures/within.js';

vi.mock('../../src/persistence/control.js', { spy: true });

test('held progress waits for release, and a terminal report still goes out while held', async () => {
  const directory = join(await scratch('witch-familiar-reports-'), 'control');
  const statuses: string[] = [];

  const host = await ControlHost.open(
    directory,
    async ({ action }) => {
      statuses.push(
        (action as { progress: { status: string } }).progress.status,
      );

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  try {
    const reports = new FamiliarReports(
      { directory, conversation: 'conversation', activation: randomUUID() },
      randomUUID(),
      () => {},
    );

    reports.hold();
    reports.push({ status: 'running', tools: 1 });
    assert.equal(vi.mocked(callControl).mock.calls.length, 0);
    assert.deepEqual(statuses, []);
    reports.release();
    await until('the released progress', () => statuses.length === 1);
    reports.hold();
    reports.push({ status: 'running', tools: 2 });
    await reports.finish({ status: 'completed', tools: 2, report: 'Done.' });
    assert.deepEqual(statuses, ['running', 'completed']);
  } finally {
    await host.close();
  }
});

test("a lost host fails reporting once, and its error outlasts the abandoned update's own failure", async ({
  signal,
}) => {
  const directory = join(await scratch('witch-familiar-reports-'), 'control');
  const witch = await standInHost();

  const host = await ControlHost.open(
    directory,
    async (request) => {
      await witch.answer(request, true);

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  const failures: Error[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  try {
    const reports = new FamiliarReports(
      { directory, conversation: 'conversation', activation: randomUUID() },
      randomUUID(),
      (error) => failures.push(error),
    );

    reports.watch(witch.pid);
    reports.push({ status: 'running', tools: 1 });
    await witch.held('familiar-update', signal);
    await witch.kill();
    vi.advanceTimersByTime(1000);

    await assert.rejects(
      reports.finish({ status: 'completed', tools: 1, report: 'Done.' }),
      /Witch exited/,
    );

    assert.deepEqual(failures, [reports.error]);
    assert.match(reports.error!.message, /Witch exited/);
  } finally {
    vi.useRealTimers();
    witch.release();
    await host.close();
  }
});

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
