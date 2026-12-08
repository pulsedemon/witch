import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, vi } from 'vitest';
import type { FamiliarProgress } from '../../src/agents/familiar-report.js';
import { FamiliarReports } from '../../src/cli/familiar-run.js';
import { ControlHost } from '../../src/persistence/control.js';
import { scratch } from '../fixtures/scratch.js';

const window = 1000;

vi.mock('../../src/persistence/control-window.js', () => ({
  controlWindow: 1000,
}));

/** a host that holds each terminal update until `answer` settles, recording the statuses it received. */
async function reporting(answer: () => Promise<void>) {
  const directory = join(await scratch('witch-final-report-'), 'control');
  const statuses: string[] = [];

  const host = await ControlHost.open(
    directory,
    async ({ action }) => {
      const { status } = (action as { progress: FamiliarProgress }).progress;
      statuses.push(status);

      if (status !== 'running') await answer();

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  const reports = new FamiliarReports(
    { directory, conversation: 'conversation', activation: randomUUID() },
    randomUUID(),
    () => {},
  );

  return { host, reports, statuses };
}

test('a completed report survives a host that answers after one control window', async () => {
  const { host, reports, statuses } = await reporting(() => delay(2 * window));

  try {
    await reports.finish({ status: 'completed', report: 'Done.' });
    assert.deepEqual(statuses, ['completed']);
  } finally {
    await host.close();
  }
});

test('a completed report to a host that never answers fails after three control windows', async () => {
  const gate = Promise.withResolvers<void>();
  const { host, reports } = await reporting(() => gate.promise);
  const started = Date.now();

  try {
    await assert.rejects(
      reports.finish({ status: 'completed', report: 'Done.' }),
      /Familiar reporting failed: .*did not reply before the deadline/,
    );

    // measured on Date.now, the clock that sets and checks the deadline; performance.now can read up to 1 ms longer
    assert.ok(Date.now() - started >= 3 * window);
  } finally {
    gate.resolve();
    await host.close();
  }
});

test('a failed report fails sooner than a completed one', async () => {
  const gate = Promise.withResolvers<void>();
  const { host, reports } = await reporting(() => gate.promise);
  const started = Date.now();

  try {
    await assert.rejects(
      reports.finish({ status: 'failed', report: 'Broke.' }),
      /Familiar reporting failed: .*did not reply before the deadline/,
    );

    assert.ok(Date.now() - started < 3 * window);
  } finally {
    gate.resolve();
    await host.close();
  }
});
