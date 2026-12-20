import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'vitest';
import { MemorySettlement } from '../../src/core/memory-settlement.js';

/** a gate over a host whose native run and shutdown state the test sets, publishing each change as the coordinator does. */
function gate() {
  const listeners = new Set<() => void>();
  const state = { running: false, independent: true, abandoned: false };

  const settlement = new MemorySettlement({
    running: () => state.running,
    independent: () => state.independent,
    abandoned: () => state.abandoned,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  });

  const publish = (update: Partial<typeof state>) => {
    Object.assign(state, update);

    for (const listener of [...listeners]) listener();
  };

  /** starts a settlement whose work records the gate's mark and whether it runs beside a native run, so both say whether it has run yet. */
  const settle = () => {
    const marks: boolean[] = [];
    const beside: boolean[] = [];
    const overlapped: boolean[] = [];

    const settled = settlement.run((active, overlap) => {
      marks.push(settlement.active);
      beside.push(active);
      overlapped.push(overlap);

      return Promise.resolve('settled');
    });

    return { settled, marks, beside, overlapped };
  };

  return { settlement, publish, settle, listeners };
}

test('work runs at once under the mark when no native run is active, and the mark clears when it throws', async () => {
  const g = gate();
  const { settled, marks } = g.settle();
  assert.deepEqual(marks, [true]);
  assert.equal(await settled, 'settled');
  assert.equal(g.settlement.active, false);

  await assert.rejects(
    g.settlement.run(() => Promise.reject(new Error('git failed'))),
    /git failed/,
  );

  assert.equal(g.settlement.active, false);
});

test('work waits for an active native run through unrelated updates, then runs once it ends', async () => {
  const g = gate();
  g.publish({ running: true });
  const { settled, marks, beside } = g.settle();
  g.publish({});
  await tick();
  assert.deepEqual(marks, []);
  assert.equal(g.settlement.active, false);
  g.publish({ running: false });
  assert.equal(await settled, 'settled');
  assert.deepEqual(marks, [true]);
  assert.deepEqual(beside, [false]);
  assert.equal(g.listeners.size, 0);
});

test('a run that ends and another that starts before the wait resumes is waited on too', async () => {
  const g = gate();
  g.publish({ running: true });
  const { settled, marks } = g.settle();
  g.publish({ running: false });
  g.publish({ running: true });
  await tick();
  assert.deepEqual(marks, []);
  g.publish({ running: false });
  assert.equal(await settled, 'settled');
});

test('an interrupt releases every settlement that meets the run it was asked under, each told it runs beside that run, and none that meets a later run', async () => {
  const g = gate();
  g.publish({ running: true });
  const first = g.settle();
  assert.equal(g.settlement.release(), true);
  assert.equal(g.settlement.release(), true);
  assert.equal(await first.settled, 'settled');
  assert.deepEqual(first.beside, [true]);
  const second = g.settle();
  assert.deepEqual(second.marks, [true]);
  assert.deepEqual(second.beside, [true]);
  g.publish({ running: false });
  g.publish({ running: true });
  const later = g.settle();
  await tick();
  assert.deepEqual(later.marks, []);
  g.publish({ running: false });
  assert.equal(await later.settled, 'settled');
  assert.deepEqual(later.beside, [false]);
  assert.equal(g.listeners.size, 0);
});

test("an interrupt under a run a Witch turn started releases nothing, and that run's end leaves the notes the turn's alone", async () => {
  const g = gate();
  g.publish({ running: true, independent: false });
  const { settled, marks, beside, overlapped } = g.settle();
  assert.equal(g.settlement.release(), false);
  await tick();
  assert.deepEqual(marks, []);
  g.publish({ running: false });
  assert.equal(await settled, 'settled');
  assert.deepEqual(beside, [false]);
  assert.deepEqual(overlapped, [false]);
});

test('a settlement that waited for, or runs beside, a run no turn started is told that run overlapped it', async () => {
  const g = gate();
  assert.deepEqual(g.settle().overlapped, [false]);
  g.publish({ running: true });
  const waited = g.settle();
  g.publish({ running: false });
  await waited.settled;
  assert.deepEqual(waited.overlapped, [true]);
  g.publish({ running: true });
  const released = g.settle();
  g.settlement.release();
  await released.settled;
  assert.deepEqual(released.overlapped, [true]);
});

test('an interrupt with no native run active releases nothing', async () => {
  const g = gate();
  assert.equal(g.settlement.release(), false);
  g.publish({ running: true });
  const { settled, marks } = g.settle();
  await tick();
  assert.deepEqual(marks, []);
  g.publish({ running: false });
  assert.equal(await settled, 'settled');
});

test('a stop waiting on an operation is over once a settlement waits for a native run, or once the operation ends', async () => {
  const g = gate();
  const operation = Promise.withResolvers<void>();
  let over = false;

  void g.settlement.reached(operation.promise).then(() => {
    over = true;
  });

  await tick();
  assert.equal(over, false);
  g.publish({ running: true });
  const { settled, marks } = g.settle();
  await tick();
  assert.equal(over, true);
  assert.deepEqual(marks, []);
  // a stop asked during the wait is over at once
  await g.settlement.reached(operation.promise);
  g.publish({ running: false });
  await settled;
  const ended = g.settlement.reached(operation.promise);
  operation.resolve();
  await ended;

  await assert.rejects(
    g.settlement.reached(Promise.reject(new Error('the turn failed'))),
    /the turn failed/,
  );
});

test('a wait gives up without running its work once settlement is off, and so does a settlement that starts then', async () => {
  const g = gate();
  g.publish({ running: true });
  const waiting = g.settle();
  g.publish({ abandoned: true });
  assert.equal(await waiting.settled, undefined);
  assert.deepEqual(waiting.marks, []);
  g.publish({ running: false });
  const late = g.settle();
  assert.equal(await late.settled, undefined);
  assert.deepEqual(late.marks, []);
});
