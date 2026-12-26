import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'vitest';
import { scratch } from '../fixtures/scratch.js';
import { acquireGate } from '../fixtures/suite-gate.js';

const unexpectedWait = async () => assert.fail('expected a free gate');

test('a later run cannot take a free gate ahead of a sleeping waiter', async () => {
  const file = join(await scratch('suite-gate-'), 'gate');
  const holder = await acquireGate(file, unexpectedWait);
  const queued = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  const first = acquireGate(file, () => {
    queued.resolve();

    return resume.promise;
  });

  await queued.promise;
  await holder.close();
  let waited = false;

  const second = await acquireGate(file, async () => {
    assert.equal(waited, false);
    waited = true;
    resume.resolve();
    await (await first).close();
  });

  await second.close();
  assert.equal(waited, true);
});

test('an interrupted waiter does not block the next run', async () => {
  const file = join(await scratch('suite-gate-'), 'gate');
  const holder = await acquireGate(file, unexpectedWait);

  await assert.rejects(
    acquireGate(file, async () => {
      throw new Error('interrupted');
    }),
    /interrupted/,
  );

  await holder.close();
  const next = await acquireGate(file, unexpectedWait);
  await next.close();
});
