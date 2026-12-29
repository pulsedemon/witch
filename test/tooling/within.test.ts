import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import type * as timers from 'node:timers/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeEach, describe, test, vi } from 'vitest';
import {
  eventLog,
  follow,
  onChange,
  settled,
  until,
  within,
} from '../fixtures/within.js';

test('a wait that names no bound outlasts the fixed one', async () => {
  vi.useFakeTimers();
  vi.resetModules();
  // a file that resets its modules waits through a fresh copy of the fixture
  const fresh = await import('../fixtures/within.js');
  const held = Promise.withResolvers<string>();
  const log = fresh.eventLog<string>();
  const waiting = fresh.within(held.promise, 'the held promise');
  const received = log.received((event) => event === 'ready', 'the event');
  const done = settled(Promise.all([waiting, received]));
  await vi.advanceTimersByTimeAsync(4000);
  assert.equal(done(), false);
  held.resolve('value');
  log.record('ready');
  assert.deepEqual(await Promise.all([waiting, received]), ['value', true]);
});

test('a settled wait stops listening to the bound signal, and an ended one to its event source', async () => {
  const ended = new AbortController();
  const log = eventLog<string>();
  const failure = new Error('rejected first');
  const source = new EventTarget();
  follow(ended.signal);

  try {
    log.record('ready');
    assert.equal(await within(Promise.resolve('value'), 'the value'), 'value');
    assert.equal(await log.received(() => true, 'the event'), true);

    await assert.rejects(
      within(Promise.reject(failure), 'the rejection'),
      (error) => error === failure,
    );

    await assert.rejects(
      within(Promise.reject(undefined), 'the empty rejection'),
      (error) => error === undefined,
    );

    assert.equal(getEventListeners(ended.signal, 'abort').length, 0);

    const waiting = assert.rejects(
      onChange(
        (notify) => {
          source.addEventListener('change', notify);

          return () => source.removeEventListener('change', notify);
        },
        () => false,
        'the source',
      ),
      /the source timed out/,
    );

    assert.equal(getEventListeners(source, 'change').length, 1);
    ended.abort();
    await waiting;
    assert.equal(getEventListeners(source, 'change').length, 0);
  } finally {
    ended.abort();
  }
});

test('until ends when the bound signal aborts', async () => {
  const ended = new AbortController();
  let polls = 0;
  follow(ended.signal);

  await assert.rejects(
    until('the condition', () => {
      polls++;
      ended.abort();

      return false;
    }),
    /timed out waiting for the condition/,
  );

  assert.equal(polls, 1);
});

test('a wait that starts after the bound signal aborts keeps a fixed bound', async () => {
  const ended = new AbortController();
  const failure = new Error('rejected first');
  ended.abort();
  follow(ended.signal);
  vi.useFakeTimers();
  const waiting = within(new Promise<never>(() => {}), 'the cleanup');
  const failed = assert.rejects(waiting, /the cleanup timed out/);
  const done = settled(waiting);
  await vi.advanceTimersByTimeAsync(2999);
  assert.equal(done(), false);
  await vi.advanceTimersByTimeAsync(1);
  await failed;

  await assert.rejects(
    within(Promise.reject(failure), 3000, 'the rejection'),
    (error) => error === failure,
  );

  assert.equal(vi.getTimerCount(), 0);
});

test('until that starts after the bound signal aborts keeps its poll count', async () => {
  const ended = new AbortController();
  let polls = 0;
  ended.abort();
  follow(ended.signal);

  vi.doMock('node:timers/promises', async (original) => ({
    ...(await original<typeof timers>()),
    setTimeout: async () => {},
  }));

  vi.resetModules();

  try {
    const fresh = await import('../fixtures/within.js');

    await assert.rejects(
      fresh.until('the cleanup', () => (polls++, false)),
      /timed out waiting for the cleanup/,
    );

    assert.equal(polls, 150);
  } finally {
    vi.doUnmock('node:timers/promises');
    vi.resetModules();
  }
});

test('until ends while its predicate is still running when the signal aborts', async () => {
  const ended = new AbortController();
  const read = Promise.withResolvers<boolean>();
  follow(ended.signal);

  const waiting = assert.rejects(
    until('the read', () => read.promise),
    /timed out waiting for the read/,
  );

  ended.abort();
  read.resolve(true);
  await waiting;
});

test(
  'a wait that names no bound ends before the runner times the case out',
  { timeout: 300 },
  async () => {
    await assert.rejects(
      within(new Promise<never>(() => {}), 'the held promise'),
      /the held promise timed out/,
    );
  },
);

describe('a case without a runner timeout', () => {
  let held: Promise<never>;

  // starts before the case, so it is running when a watchdog set for zero milliseconds would fire
  beforeEach(() => {
    vi.useFakeTimers();
    held = within(new Promise<never>(() => {}), 'the held promise');
    held.catch(() => {});
  });

  test('keeps the fixed bounds', { timeout: 0 }, async () => {
    const done = settled(held);
    await delay(50);
    assert.equal(done(), false);
  });
});

test(
  'a runner timeout that is not a whole tenth of a second still binds the case',
  { timeout: 1001 },
  () => {},
);
