import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { join, sep } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import type { FamiliarProgress } from '../../src/agents/familiar-report.js';
import { FamiliarReports } from '../../src/cli/familiar-run.js';
import { ControlHost } from '../../src/persistence/control.js';
import { controlWindow } from '../../src/persistence/control-window.js';
import { serveControlRequests } from '../fixtures/coordination.js';
import { scratch } from '../fixtures/scratch.js';

const start = 1_000_000;

const failure =
  /Familiar reporting failed: .*did not reply before the deadline/;

/** step the deadline only after the host enters the handler, so it sees an unexpired request. */
async function reporting() {
  serveControlRequests();

  // the last millisecond belongs to the fake clock, including the timer on the mailbox read.
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
    now: start,
  });

  const directory = join(await scratch('witch-final-report-'), 'control');
  const statuses: string[] = [];
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let polled = Promise.withResolvers<void>();
  const read = files.readFile;

  // the client checks its deadline in the same tick as each read of its reply
  vi.spyOn(files, 'readFile').mockImplementation((...args) => {
    if (String(args[0]).includes(`${sep}replies${sep}`)) polled.resolve();

    return read(...args);
  });

  const host = await ControlHost.open(
    directory,
    async ({ action }) => {
      const { status } = (action as { progress: FamiliarProgress }).progress;
      statuses.push(status);
      entered.resolve();
      await answer.promise;

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  onTestFinished(async () => {
    answer.resolve();
    await host.close();
  });

  const reports = new FamiliarReports(
    { directory, conversation: 'conversation', activation: randomUUID() },
    randomUUID(),
    () => {},
  );

  /** moves the clock to `time` and settles at the client's next read of its reply. */
  const step = (time: number) => {
    polled = Promise.withResolvers<void>();
    vi.setSystemTime(time);

    return polled.promise;
  };

  return {
    reports,
    statuses,
    entered: entered.promise,
    answer: answer.resolve,
    step,
  };
}

const waiting = (polled: Promise<void>, finishing: Promise<void>) =>
  Promise.race([
    polled,
    finishing.then(
      () => assert.fail('the report settled before its deadline'),
      () => assert.fail('the report failed before its deadline'),
    ),
  ]);

const failed = (polled: Promise<void>, finishing: Promise<void>) =>
  Promise.race([
    assert.rejects(finishing, failure),
    polled.then(() => assert.fail('the report outlived its deadline')),
  ]);

test('a completed report is answered just before three control windows', async () => {
  const { reports, statuses, entered, answer, step } = await reporting();
  const finishing = reports.finish({ status: 'completed', report: 'Done.' });
  await entered;
  await waiting(step(start + 3 * controlWindow - 1), finishing);
  answer();
  await finishing;
  assert.deepEqual(statuses, ['completed']);
});

test('a completed report to a host that never answers fails at three control windows', async () => {
  const { reports, entered, step } = await reporting();
  const finishing = reports.finish({ status: 'completed', report: 'Done.' });
  await entered;
  await failed(step(start + 3 * controlWindow), finishing);
});

test('a failed report to a host that never answers fails at one control window', async () => {
  const { reports, entered, step } = await reporting();
  const finishing = reports.finish({ status: 'failed', report: 'Broke.' });
  await entered;
  await waiting(step(start + controlWindow - 1), finishing);
  await failed(step(start + controlWindow), finishing);
});
