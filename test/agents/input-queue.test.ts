import assert from 'node:assert/strict';
import { test } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { InputQueue } from '../../src/agents/input-queue.js';
import { settled, within } from '../fixtures/within.js';

test('flush waits for queued inputs to finish consumer processing', async () => {
  const queue = new InputQueue<number>();
  const entered = [1, 2, 3].map(() => Promise.withResolvers<void>());
  const release = [1, 2, 3].map(() => Promise.withResolvers<void>());
  const processed: number[] = [];

  const reader = (async () => {
    for await (const value of queue) {
      entered[value - 1]!.resolve();
      await release[value - 1]!.promise;
      processed.push(value);
    }
  })();

  try {
    await within(queue.flush(), 1000, 'empty flush');
    queue.push(1);
    queue.push(2);
    let flushed = false;

    const drained = queue.flush().then(() => {
      flushed = true;
    });

    await entered[0]!.promise;
    await setImmediate();
    assert.equal(flushed, false);
    release[0]!.resolve();
    await entered[1]!.promise;
    await setImmediate();
    assert.equal(flushed, false, 'flush waits for the second consumer gate');
    assert.deepEqual(processed, [1]);
    release[1]!.resolve();
    await within(drained, 1000, 'processed inputs');
    assert.deepEqual(processed, [1, 2]);
    queue.push(3);
    let laterFlushed = false;

    const later = queue.flush().then(() => {
      laterFlushed = true;
    });

    await entered[2]!.promise;
    await setImmediate();
    assert.equal(flushed, true);
    assert.equal(laterFlushed, false);
    release[2]!.resolve();
    await within(later, 1000, 'later input');
    assert.deepEqual(processed, [1, 2, 3]);
  } finally {
    release.forEach((gate) => gate.resolve());
    queue.close();
    await reader;
  }
});

test('withdrawn inputs never reach the consumer and leave flush free', async () => {
  const queue = new InputQueue<number>();
  queue.push(1);
  queue.push(2);
  queue.push(3);
  queue.push(4);

  assert.deepEqual(
    queue.withdraw((value) => value % 2 === 0),
    [2, 4],
  );

  assert.deepEqual(
    queue.withdraw((value) => value === 2),
    [],
  );

  const consumed: number[] = [];

  const reader = (async () => {
    for await (const value of queue) consumed.push(value);
  })();

  await within(queue.flush(), 1000, 'flush after withdrawal');

  assert.deepEqual(
    queue.withdraw((value) => value === 1),
    [],
  );

  queue.close();
  await reader;
  assert.deepEqual(consumed, [1, 3]);
});

test('withdrawing the newest input leaves flush waiting for earlier input', async () => {
  const queue = new InputQueue<number>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const reader = (async () => {
    for await (const value of queue) {
      if (value !== 1) continue;

      entered.resolve();
      await release.promise;
    }
  })();

  try {
    queue.push(1);
    await entered.promise;
    queue.push(2);

    assert.deepEqual(
      queue.withdraw((value) => value === 2),
      [2],
    );

    let flushed = false;

    const drained = queue.flush().then(() => {
      flushed = true;
    });

    await setImmediate();
    assert.equal(flushed, false);
    release.resolve();
    await within(drained, 1000, 'flush after the first input');
  } finally {
    release.resolve();
    queue.close();
    await reader;
  }
});

test('a withdrawal whose match throws leaves the queue and its flush as they were', async () => {
  const queue = new InputQueue<number>();
  queue.push(1);
  const first = settled(queue.flush());
  queue.push(2);
  const flushed = settled(queue.flush());

  assert.throws(() =>
    queue.withdraw((value) => {
      if (value === 2) throw new Error('match failed');

      return true;
    }),
  );

  const fresh = settled(queue.flush());
  await setImmediate();
  assert.equal(first(), false, 'flush waits for the first input');
  assert.equal(fresh(), false, 'a later flush waits too');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const consumed: number[] = [];

  const reader = (async () => {
    for await (const value of queue) {
      consumed.push(value);

      if (value !== 2) continue;

      entered.resolve();
      await release.promise;
    }
  })();

  try {
    await entered.promise;
    await setImmediate();
    assert.deepEqual(consumed, [1, 2]);
    assert.equal(flushed(), false, 'flush waits for the second input');
    release.resolve();
    await within(queue.flush(), 1000, 'flush');
  } finally {
    release.resolve();
    queue.close();
    await reader;
  }
});
