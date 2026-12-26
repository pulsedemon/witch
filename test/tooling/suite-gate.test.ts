import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import * as locks from '../../src/persistence/lock.js';
import { scratch } from '../fixtures/scratch.js';
import { acquireGate } from '../fixtures/suite-gate.js';

const unexpectedWait = async () => assert.fail('expected a free gate');

async function gate() {
  const directory = await scratch('suite-gate-');

  return { file: join(directory, 'gate'), queue: join(directory, 'queue') };
}

test('a busy queue reports the wait before retrying registration', async ({
  onTestFinished,
}) => {
  const { file, queue } = await gate();
  await mkdir(queue);
  const lock = await locks.openLocked(queue, constants.O_RDONLY);
  onTestFinished(() => lock.close());
  const wait = vi.fn(() => lock.close());
  const acquired = await acquireGate(file, wait, queue);
  await acquired.close();
  assert.equal(wait.mock.calls.length, 1);
});

test('the default gate requests a writable descriptor for exclusive NFS locks', async () => {
  const { file, queue } = await gate();
  const opens = vi.spyOn(locks, 'tryOpenLocked');
  const acquired = await acquireGate(file, unexpectedWait, queue);
  await acquired.close();
  const attempt = opens.mock.calls.find(([path]) => path === file);
  assert.ok(attempt);
  assert.equal(attempt[1] & constants.O_RDWR, constants.O_RDWR);
});

test('a later run cannot take a free gate ahead of a sleeping waiter', async ({
  onTestFinished,
}) => {
  const { file, queue } = await gate();
  const holder = await acquireGate(file, unexpectedWait, queue);
  const queued = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  const first = acquireGate(
    file,
    () => {
      queued.resolve();

      return resume.promise;
    },
    queue,
  );

  // the holder goes first, or a resumed waiter would retry the held gate without pause
  onTestFinished(async () => {
    await holder.close();
    resume.resolve();

    await first.then(
      (gate) => gate.close(),
      () => {},
    );
  });

  await Promise.race([
    queued.promise,
    first.then(() => assert.fail('the first waiter took a held gate')),
  ]);

  await holder.close();
  let waited = false;

  const second = await acquireGate(
    file,
    async () => {
      assert.equal(waited, false);
      waited = true;
      resume.resolve();
      await (await first).close();
    },
    queue,
  );

  await second.close();
  assert.equal(waited, true);
});

test('an interrupted waiter does not block the next run', async () => {
  const { file, queue } = await gate();
  const holder = await acquireGate(file, unexpectedWait, queue);

  await assert.rejects(
    acquireGate(
      file,
      async () => {
        throw new Error('interrupted');
      },
      queue,
    ),
    /interrupted/,
  );

  await holder.close();
  const next = await acquireGate(file, unexpectedWait, queue);
  await next.close();
});

// 0o277 strips owner write from new files and directories, 0o477 strips owner read
for (const [umask, existing] of [
  [0o277, false],
  [0o477, true],
] as const)
  test(`a run under umask ${umask.toString(8)} leaves its gate and a fresh queue usable to the next`, async () => {
    const { file, queue } = await gate();

    // a gate created under 0o477 is write-only, which later runs couldn't open before the queue either
    if (existing) await writeFile(file, '', { mode: 0o600 });

    const previous = process.umask(umask);

    const masked = await acquireGate(file, unexpectedWait, queue).finally(() =>
      process.umask(previous),
    );

    await masked.close();
    await (await acquireGate(file, unexpectedWait, queue)).close();
  });

test('a queue a run left half made admits the next run', async ({
  onTestFinished,
}) => {
  const { file, queue } = await gate();
  await mkdir(queue);
  // a run that exits between creating a ticket and making it readable leaves it pending, under a pid a later run can reuse
  await writeFile(join(queue, `pending-${process.pid}`), '', { mode: 0o000 });
  // and one that exits before repairing the directory leaves it as its umask made it
  await chmod(queue, 0o300);
  onTestFinished(() => chmod(queue, 0o700));
  await (await acquireGate(file, unexpectedWait, queue)).close();
});
