import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { CoordinationStore } from '../../../src/persistence/coordination.js';
import { callControl, NotHandled } from '../../../src/persistence/control.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { StateStore } from '../../../src/persistence/store.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import {
  pauseDiscovery,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { within } from '../../fixtures/within.js';

const peers = { kind: 'peers' } as const;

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
  await within(assigning.promise, 10_000, 'the claim reaching assignment');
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
  gate.resolve();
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

  vi.spyOn(CoordinationStore.prototype, 'state').mockImplementation(function (
    this: CoordinationStore,
    ...args: Parameters<typeof state>
  ) {
    budgets.push((args[0] ?? Infinity) - Date.now());

    return state.apply(this, args);
  });

  const lock = await openLocked(
    join(f.store.root, 'coordination', 'lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK,
    { mode: 0o600 },
  );

  try {
    const deadline = Date.now() + 6000;
    const result = await callControl(bound, peers, deadline, undefined, true);

    if (result.kind !== 'error') assert.fail(JSON.stringify(result));

    assert.match(result.message, /the ledger read did not finish/);
    assert.ok(budgets.length >= 2, `${budgets.length} ledger attempts`);

    assert.ok(
      budgets.every((budget) => budget <= 1000),
      String(budgets),
    );
  } finally {
    await lock.close();
  }
});

test('a version 2 --peers whose discovery is still pending at its deadline names session discovery', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const bound = await a.binding();
  const stalled = Promise.withResolvers<never>();
  const open = StateStore.prototype.openConversations;

  vi.spyOn(StateStore.prototype, 'openConversations').mockImplementation(
    function (this: StateStore, ...args: Parameters<typeof open>) {
      return args[0] === undefined ? stalled.promise : open.apply(this, args);
    },
  );

  const deadline = Date.now() + 5000;
  const result = await callControl(bound, peers, deadline, undefined, true);

  if (result.kind !== 'error') assert.fail(JSON.stringify(result));

  assert.match(result.message, /session discovery did not finish/);
});

test('a version 2 --peers admitted after its deadline is not handled', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const bound = await a.binding();

  await assert.rejects(
    a.coordination['handle']({
      version: 2,
      id: randomUUID(),
      conversation: bound.conversation,
      activation: bound.activation,
      deadline: Date.now() - 1,
      action: peers,
    }),
    NotHandled,
  );
});
