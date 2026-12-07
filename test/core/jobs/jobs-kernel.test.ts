import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, vi } from 'vitest';
import { JobWatch } from '../../../src/core/jobs/jobs.js';
import * as processes from '../../../src/persistence/process.js';
import { processArguments } from '../../../src/persistence/process.js';
import { holdPs } from '../../fixtures/processes.js';

test.runIf(process.platform === 'darwin')(
  'jobs list at 0% for a pid whose ps never answers, with at most 4 ps reads at once, name a process whose arguments are refused, and stop while every ps is stopped',
  async (t) => {
    const before = Date.now();

    const sleepers = Array.from({ length: 6 }, () =>
      spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }),
    );

    t.onTestFinished(() => {
      for (const sleeper of sleepers) sleeper.kill('SIGKILL');
    });

    await Promise.all(sleepers.map((sleeper) => once(sleeper, 'spawn')));
    const after = Date.now();
    const first = sleepers[0]!.pid!;

    // the kernel refuses the first sleeper's arguments, as it does another user's
    const jobs = new JobWatch({
      interval: 60_000,
      arguments: async (pids) => {
        const args = await processArguments(pids);
        args.delete(first);

        return args;
      },
    });

    t.onTestFinished(() => jobs.close());

    for (const { pid } of sleepers) jobs.track(pid!);

    const hold = holdPs();

    try {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });

      const listing = jobs.list();
      await hold.started;
      // the 2 s the cpu reads share passes on the fake clock
      vi.advanceTimersByTime(2000);
      const list = await listing;
      vi.useRealTimers();

      assert.deepEqual(
        list
          .map(({ group, command, cpu }) => ({ group, command, cpu }))
          .sort((a, b) => a.group - b.group),
        sleepers
          .map(({ pid }) => ({
            group: pid!,
            command: pid === first ? '(sleep)' : '/bin/sleep 30',
            cpu: 0,
          }))
          .sort((a, b) => a.group - b.group),
      );

      // a start has whole seconds, so it can fall up to a second before the clock read ahead of the spawn
      const startedAt = list.find(({ group }) => group === first)!.startedAt;
      assert.ok(startedAt >= Math.floor(before / 1000) * 1000, `${startedAt}`);
      assert.ok(startedAt <= after, `${startedAt}`);
      assert.equal(hold.held.length, 4);
      const job = list.find(({ group }) => group === first)!;
      const exited = once(sleepers[0]!, 'exit');
      await jobs.stop(job);
      assert.deepEqual(await exited, [null, 'SIGTERM']);
    } finally {
      vi.useRealTimers();
      await hold.release();
    }
  },
);

test("a job's cpu is the %cpu ps reports for its process, read for tracked pids only", async (t) => {
  const sleepers = Array.from({ length: 2 }, () =>
    spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }),
  );

  t.onTestFinished(() => {
    for (const sleeper of sleepers) sleeper.kill('SIGKILL');
  });

  await Promise.all(sleepers.map((sleeper) => once(sleeper, 'spawn')));
  const [first, second] = sleepers.map(({ pid }) => pid!);

  const cpu = new Map([
    [first!, ' 12.5'],
    [second!, '  3.0'],
  ]);

  const read: number[] = [];

  const ps = vi
    .spyOn(processes, 'ps')
    .mockImplementation(async (format, pids) => {
      if (format !== '%cpu=') return [];

      read.push(pids![0]!);

      return [cpu.get(pids![0]!)!];
    });

  t.onTestFinished(() => ps.mockRestore());
  const jobs = new JobWatch({ interval: 60_000 });
  t.onTestFinished(() => jobs.close());

  for (const pid of [first!, second!]) jobs.track(pid);

  assert.deepEqual(
    (await jobs.list())
      .map(({ group, cpu }) => ({ group, cpu }))
      .sort((a, b) => a.group - b.group),
    [
      { group: first!, cpu: 12.5 },
      { group: second!, cpu: 3 },
    ].sort((a, b) => a.group - b.group),
  );

  // the table holds every process; only the tracked ones are read
  assert.deepEqual(
    read.toSorted((a, b) => a - b),
    [first!, second!].toSorted((a, b) => a - b),
  );
});
