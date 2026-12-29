import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { parseCommand } from '../../src/cli/cli-control.js';
import * as processes from '../../src/persistence/process.js';
import { detachedFamiliar } from '../fixtures/detached-familiar.js';
import { eventually, exists } from '../fixtures/within.js';

test('a familiar asked to detach leaves the process tree of its command and leads its own group, and its carrier relays the report and exit code', async ({
  signal,
}) => {
  const f = await detachedFamiliar('gated');
  const { action, pid } = await f.registered();
  assert.equal(action.detached, true);
  assert.equal(action.carrier, f.child.pid);
  const [row] = await processes.ps('ppid=,pgid=', [pid]);
  const [parent, group] = row!.trim().split(/\s+/).map(Number);
  assert.notEqual(pid, f.child.pid);
  assert.notEqual(parent, f.child.pid);
  assert.equal(group, pid);
  await f.finish(signal);
  assert.equal(await f.closed(), 0);
  assert.equal(f.statuses.at(-1), 'completed');
  const report = await readFile(join(f.root, 'report.txt'), 'utf8');
  assert.match(report, /Full review\./);
  assert.ok(f.output().stdout.includes(report.trim().slice(0, 200)));
});

test('teardown stops a native child that appeared after the first group snapshot', async ({
  signal,
  onTestFinished,
}) => {
  let child: processes.ProcessRow | undefined = undefined;

  // registered first so the check runs after fixture cleanup
  onTestFinished(async () => {
    if (!child) return;

    const alive = await processes.runsBefore(child, performance.now() + 30_000);
    assert.notEqual(alive, undefined, 'native child lookup timed out');

    if (alive) {
      process.kill(child.pid, 'SIGKILL');
      assert.fail('the native child survived teardown');
    }
  });

  // this child never writes to the runner, so losing its reader cannot end it.
  const f = await detachedFamiliar('claude-closes-input-on-stop');
  const { pid } = await f.registered();

  await eventually(signal, 'native launch', () =>
    exists(join(f.root, 'started')),
  );

  const group = (await processes.processTable()).filter(
    (row) => row.pgid === pid && !row.zombie,
  );

  child = group.find((row) => row.pid !== pid);
  assert.ok(child);

  vi.spyOn(processes, 'processTable').mockResolvedValueOnce(
    group.filter((row) => row.pid === pid),
  );
});

test('a detached familiar outlives its killed carrier and still reports', async ({
  signal,
}) => {
  const f = await detachedFamiliar('gated');
  const { identity } = await f.registered();
  f.child.kill('SIGKILL');
  await f.exited();
  assert.equal(await processes.runs(identity), true);
  await f.finish(signal);

  await eventually(
    signal,
    'runner exit',
    async () => !(await processes.runs(identity)),
  );

  assert.equal(f.statuses.at(-1), 'completed');

  assert.match(
    await readFile(join(f.root, 'report.txt'), 'utf8'),
    /Full review\./,
  );
});

test('a detached familiar whose terminal closed still finishes with its report and exit code', async ({
  signal,
}) => {
  const f = await detachedFamiliar('gated', undefined, { terminal: true });
  await f.registered();

  await eventually(signal, 'native launch', () =>
    exists(join(f.root, 'launched.json')),
  );

  await f.hangUp(signal);
  await f.finish(signal);
  assert.equal(await f.closed(), 0);
  assert.equal(f.statuses.at(-1), 'completed');

  assert.match(
    await readFile(join(f.root, 'report.txt'), 'utf8'),
    /Full review\./,
  );
});

test("a detached familiar's carrier exits with the failed run's code", async () => {
  const f = await detachedFamiliar('nonzero');
  await f.registered();
  assert.equal(await f.closed(), 1);
  assert.equal(f.statuses.at(-1), 'failed');
});

test('a detached familiar fails when Witch does not answer that it owns the run', async () => {
  const f = await detachedFamiliar('success', async () => ({
    kind: 'familiar-registered',
  }));

  assert.equal(await f.closed(), 1);

  assert.match(
    f.output().stderr,
    /This Witch cannot own a detached familiar\./,
  );

  assert.equal(await exists(join(f.root, 'launched.json')), false);
});

test('a familiar without the detach option runs in the process its command started', async () => {
  const f = await detachedFamiliar('success', undefined, { detach: false });
  const { action } = await f.registered();
  assert.equal(action.pid, f.child.pid);
  assert.equal(action.detached, undefined);
  assert.equal(await f.closed(), 0);
});

test.for([
  ['--familiar-detach'],
  ['--familiar-run', '00000000-0000-4000-8000-000000000000'],
  ['--familiar-carrier', '1'],
])('%s alone is an incomplete familiar invocation', (args) => {
  assert.throws(() => parseCommand(args), /familiar mode requires/);
});
