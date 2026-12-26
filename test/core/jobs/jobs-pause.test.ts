import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { JobWatch } from '../../../src/core/jobs/jobs.js';
import type { Row } from '../../../src/core/jobs/jobs.js';
import { leaders, orphanRow } from '../../fixtures/jobs.js';
import { scratch } from '../../fixtures/scratch.js';
import { until } from '../../fixtures/within.js';

const fakeClock = () =>
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'performance'],
  });

/** one interval tick and the read it starts. */
async function tick(jobs: JobWatch) {
  await vi.advanceTimersByTimeAsync(20);
  await jobs['polling'];
}

/** ticks the fake clock until a tick adds no read after one has happened, which only a paused watch does. */
async function stopped(jobs: JobWatch, reads: () => number): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const count = reads();
    await tick(jobs);

    if (count && reads() === count) return count;
  }

  assert.fail('the reads never stopped');
}

test('an inactive watch stops reading once a fresh read finds nothing it tracks, and activity resumes it', async () => {
  fakeClock();
  let reads = 0;

  const jobs = new JobWatch({
    interval: 20,
    settle: 0,
    processes: async () => {
      if (!reads++) throw new Error('ps failed');

      return [];
    },
  });

  try {
    jobs.setActive(false);
    // the failed read leaves no baseline, so only the read after it pauses
    const count = await stopped(jobs, () => reads);
    assert.equal(count, 2);
    jobs.setActive(true);
    await tick(jobs);
    assert.ok(reads > count);
  } finally {
    jobs.close();
  }
});

test('an active watch keeps reading with nothing tracked', async () => {
  let reads = 0;

  const jobs = new JobWatch({
    interval: 20,
    settle: 0,
    processes: async () => {
      reads++;

      return [];
    },
  });

  try {
    await until('five reads', () => reads >= 5);
  } finally {
    jobs.close();
  }
});

test('an inactive watch keeps reading for settle after activity or its last job ends', async () => {
  fakeClock();
  const reads: number[] = [];
  let rows: Row[] = [];

  const jobs = new JobWatch({
    interval: 20,
    settle: 200,
    processes: async () => {
      reads.push(performance.now());

      return rows;
    },
  });

  try {
    const ended = performance.now();
    jobs.setActive(false);
    await stopped(jobs, () => reads.length);
    assert.ok(reads.at(-1)! - ended >= 150);
    const job = orphanRow(5100951);
    rows = [job];
    const before = reads.length;
    jobs.track(job.pgid);
    await tick(jobs);
    assert.ok(reads.length > before);
    rows = [];
    const gone = reads.length;
    await stopped(jobs, () => reads.length);
    assert.ok(reads.at(-1)! - reads[gone]! >= 150);
  } finally {
    jobs.close();
  }
});

test('a read that began before activity ended does not pause the watch', async () => {
  // with the clock frozen, only the activity count tells the held read from a later one
  vi.useFakeTimers({ toFake: ['performance'] });
  const held = Promise.withResolvers<void>();
  let reads = 0;

  const jobs = new JobWatch({
    interval: 20,
    settle: 0,
    processes: async () => {
      reads++;
      await held.promise;

      return [];
    },
  });

  try {
    await until('a held read', () => reads > 0);
    jobs.setActive(false);
    held.resolve();
    await until('a read after the held one', () => reads > 1);
  } finally {
    jobs.close();
  }
});

test('a tracked group keeps an inactive watch reading', async () => {
  const job = orphanRow(5100961);
  let reads = 0;

  const jobs = new JobWatch({
    interval: 20,
    settle: 0,
    processes: async () => {
      reads++;

      return [job];
    },
  });

  try {
    jobs.track(job.pgid);
    jobs.setActive(false);
    const count = reads;

    // waits on the count, not a fixed window, so a loaded machine cannot fail it
    await until(
      'three reads after the watch went inactive',
      () => reads >= count + 3,
    );
  } finally {
    jobs.close();
  }
});

test('a job list while paused finds an orphan and resumes the reads', async () => {
  fakeClock();
  let rows: Row[] = [];
  let reads = 0;

  const jobs = new JobWatch({
    directory: await scratch('witch-jobs-'),
    interval: 20,
    settle: 0,
    processes: async () => {
      reads++;

      return rows;
    },
    describe: leaders,
    marked: async (pids) => new Map(pids.map((pid) => [pid, undefined])),
    arguments: async () => new Map(),
  });

  try {
    jobs.setActive(false);
    const count = await stopped(jobs, () => reads);
    rows = [orphanRow(5100971)];

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100971],
    );

    await tick(jobs);
    assert.ok(reads > count + 1);
  } finally {
    jobs.close();
  }
});

test('a watch is live while a group is tracked and from the end of activity until a read after it', async () => {
  const job = orphanRow(5004242);
  let rows: Row[] = [];
  let held: Promise<void> | undefined;

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => {
      await held;

      return rows;
    },
    describe: leaders,
  });

  let changes = 0;
  jobs.subscribe(() => changes++);
  const state = () => [jobs.live, changes];

  try {
    assert.deepEqual(state(), [false, 0]);
    jobs.track(job.pgid);
    rows = [job];

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [job.pgid],
    );

    assert.deepEqual(state(), [true, 1]);
    rows = [];
    await jobs.list();
    assert.deepEqual(state(), [false, 2]);
    // tmux keeps the watch reading without giving it a job
    rows = [{ ...orphanRow(5004300), name: 'tmux' }];
    await jobs.list();
    assert.deepEqual(state(), [false, 2]);
    rows = [];
    jobs.setActive(false);
    assert.deepEqual(state(), [true, 3]);
    await jobs.list();
    assert.deepEqual(state(), [false, 4]);
    // a read already running when activity ends has not looked since
    jobs.setActive(true);
    const release = Promise.withResolvers<void>();
    held = release.promise;
    const reading = jobs.list();
    jobs.setActive(false);
    held = undefined;
    release.resolve();
    await reading;
    assert.deepEqual(state(), [true, 5]);
    await jobs.list();
    assert.deepEqual(state(), [false, 6]);
  } finally {
    jobs.close();
  }
});

test('a git fsmonitor daemon outside every tracked group adds no exclusion, so the watch pauses', async () => {
  fakeClock();
  let reads = 0;

  const jobs = new JobWatch({
    interval: 20,
    settle: 0,
    processes: async () => {
      reads++;

      return [{ ...orphanRow(5100301), name: 'git' }];
    },
    arguments: async () => {
      throw new Error('a daemon outside every tracked group was read');
    },
  });

  try {
    jobs.setActive(false);
    await stopped(jobs, () => reads);
  } finally {
    jobs.close();
  }
});
