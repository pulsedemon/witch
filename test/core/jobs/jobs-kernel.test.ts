import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, vi } from 'vitest';
import { promisify } from 'node:util';
import { JobWatch } from '../../../src/core/jobs/jobs.js';
import { processArguments } from '../../../src/persistence/process.js';
import { holdPs } from '../../fixtures/processes.js';

const run = promisify(execFile);

test.runIf(process.platform === 'darwin')(
  'jobs list at 0% for a pid whose ps never answers, with at most 4 ps reads at once, name a process whose arguments are refused, and stop while every ps is stopped',
  async (t) => {
    const sleepers = Array.from({ length: 6 }, () =>
      spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }),
    );

    t.onTestFinished(() => {
      for (const sleeper of sleepers) sleeper.kill('SIGKILL');
    });

    await Promise.all(sleepers.map((sleeper) => once(sleeper, 'spawn')));
    const first = sleepers[0]!.pid!;

    const { stdout } = await run(
      '/bin/ps',
      ['-p', String(first), '-o', 'lstart='],
      {
        env: { ...process.env, LC_ALL: undefined, LC_TIME: 'C', TZ: 'UTC' },
      },
    );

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

      assert.equal(
        list.find(({ group }) => group === first)?.startedAt,
        Date.parse(`${stdout.trim()} UTC`),
      );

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
