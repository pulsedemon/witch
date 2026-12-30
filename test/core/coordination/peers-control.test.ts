import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  CoordinationStore,
  transactionBudget,
} from '../../../src/persistence/coordination.js';
import {
  callControl,
  type ControlBinding,
  type ControlRequest,
  NotHandled,
} from '../../../src/persistence/control.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { StateStore } from '../../../src/persistence/store.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import {
  beforeReply,
  pauseDiscovery,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';

const peers = { kind: 'peers' } as const;

function request(bound: ControlBinding, deadline: number): ControlRequest {
  return {
    version: 2,
    id: randomUUID(),
    conversation: bound.conversation,
    activation: bound.activation,
    deadline,
    action: peers,
  };
}

test('a version 2 --peers is answered while a claim holds the task mailbox', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const gate = Promise.withResolvers<void>();
  const assigning = Promise.withResolvers<void>();
  cleanup(() => gate.resolve());

  const f = await unitCoordinationFixture(cleanup, async () => {
    assigning.resolve();
    await gate.promise;

    return { assigned: [] };
  });

  const a = await f.start();
  const claim = a.claim('task:held');

  try {
    await beforeReply(claim, assigning.promise, 'assignment');
    const deadline = Date.now() + 5000;

    const result = await callControl(
      await a.binding(),
      peers,
      deadline,
      undefined,
      true,
    );

    assert.ok(Date.now() < deadline);

    if (result.kind !== 'peers') assert.fail(JSON.stringify(result));

    assert.equal(result.snapshot.ownClaim?.summary, 'A task');
  } finally {
    gate.resolve();
    await claim.catch(() => {});
  }

  assert.equal((await claim).kind, 'claimed');
});

test('a version 2 --peers that cannot get the ledger lock names the ledger read, holding it no longer than the tick does', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const bound = await a.binding();
  const budgets: number[] = [];
  const state = CoordinationStore.prototype.state;
  vi.useFakeTimers({ toFake: ['Date'] });

  // each attempt tries the held lock before the clock reaches its deadline
  const attempts = vi
    .spyOn(CoordinationStore.prototype, 'state')
    .mockImplementation(function (
      this: CoordinationStore,
      ...args: Parameters<typeof state>
    ) {
      const deadline = args[0] ?? Infinity;
      budgets.push(deadline - Date.now());
      const read = state.apply(this, args);
      vi.setSystemTime(deadline);

      return read;
    });

  const lock = await openLocked(
    join(f.store.root, 'coordination', 'lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK,
    { mode: 0o600 },
  );

  try {
    // bounded reads arm a real timer for the whole deadline, so it must outlast the attempts
    await assert.rejects(
      a.coordination['handle'](
        request(bound, Date.now() + 10 * transactionBudget),
      ),
      /the ledger read did not finish/,
    );
  } finally {
    // cleanup reads the ledger again after the clock has passed the deadline
    attempts.mockRestore();
    vi.useRealTimers();
    await lock.close();
  }

  assert.ok(budgets.length >= 2, `${budgets.length} ledger attempts`);

  assert.ok(
    budgets.every((budget) => budget <= transactionBudget),
    String(budgets),
  );
});

test('a version 2 --peers whose discovery is still pending at its deadline names session discovery', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const bound = await a.binding();
  const stalled = Promise.withResolvers<never>();
  const open = StateStore.prototype.openConversations;
  const state = CoordinationStore.prototype.state;

  vi.spyOn(StateStore.prototype, 'openConversations').mockImplementation(
    function (this: StateStore, ...args: Parameters<typeof open>) {
      return args[0] === undefined ? stalled.promise : open.apply(this, args);
    },
  );

  vi.useFakeTimers({ toFake: ['Date'] });
  const deadline = Date.now() + 30_000;

  // discovery's cutoff is armed after the ledger read, so it arms with a millisecond left
  const ledger = vi
    .spyOn(CoordinationStore.prototype, 'state')
    .mockImplementation(async function (
      this: CoordinationStore,
      ...args: Parameters<typeof state>
    ) {
      const read = await state.apply(this, args);
      vi.setSystemTime(deadline - 1);

      return read;
    });

  try {
    await assert.rejects(
      a.coordination['handle'](request(bound, deadline)),
      /session discovery did not finish/,
    );
  } finally {
    ledger.mockRestore();
    vi.useRealTimers();
  }
});

test('a version 2 --peers admitted after its deadline is not handled', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const bound = await a.binding();

  await assert.rejects(
    a.coordination['handle'](request(bound, Date.now() - 1)),
    NotHandled,
  );
});
