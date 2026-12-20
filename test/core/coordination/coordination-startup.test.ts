import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { onTestFinished, test, vi } from 'vitest';
import { SessionCoordination } from '../../../src/core/coordination/coordination.js';
import { ControlHost } from '../../../src/persistence/control.js';
import { CoordinationStore } from '../../../src/persistence/coordination.js';
import type { QueuedWrite } from '../../../src/persistence/coordination.js';
import { StateStore } from '../../../src/persistence/store.js';
import { holdLedgerUntilDeadline } from '../../fixtures/coordination.js';
import { EmptyMemory } from '../../fixtures/empty-memory.js';
import { scratch } from '../../fixtures/scratch.js';

const savedWrites = async (registry: CoordinationStore) =>
  (await registry.savedQueuedWrites()).flatMap(({ writes }) => writes);

const pauseWrites = (): QueuedWrite[] => [
  { conversation: 'a', kind: 'confirm', pauses: [randomUUID()] },
  { conversation: 'b', kind: 'resume', pauses: [randomUUID()] },
];

async function startup() {
  const root = await scratch('witch-coordination-startup-');
  const store = await StateStore.open(root);
  const registry = await CoordinationStore.open(store);
  const memory = new EmptyMemory(join(root, 'memory.git'));
  const directory = join(root, 'control');
  const closed = new Set<string>();
  const open = ControlHost.open;

  vi.spyOn(ControlHost, 'open').mockImplementation(async (...args) => {
    const host = await open(...args);
    const close = host.close.bind(host);

    onTestFinished(async () => {
      if (!closed.has(host.directory)) await close();
    });

    host.close = async () => {
      // keep an unawaited close from finishing before the startup rejection
      await setImmediate();
      await close();
      closed.add(host.directory);
    };

    return host;
  });

  return {
    store,
    registry,
    directory,
    closed,
    start: () => SessionCoordination.open(store, memory, directory, () => ''),
  };
}

for (const mailbox of ['task', 'familiar'])
  test(`a failed ${mailbox} mailbox open leaves saved writes for the next start`, async () => {
    const { store, registry, directory, closed, start } = await startup();

    const folder =
      mailbox === 'task' ? directory : join(directory, 'familiars');

    const inbox = join(folder, 'inbox');
    await mkdir(folder, { recursive: true });
    await writeFile(inbox, 'occupied');
    const answer = { id: randomUUID(), message: 'Port 4321' };

    const writes: QueuedWrite[] = [
      { conversation: 'a', kind: 'answer', answers: [answer] },
      { conversation: 'b', kind: 'confirm', pauses: [randomUUID()] },
      { conversation: 'c', kind: 'resume', pauses: [randomUUID()] },
    ];

    await registry.keepQueuedWrites(writes);
    await assert.rejects(start(), { code: 'EEXIST', path: inbox });
    assert.deepEqual(closed, new Set(mailbox === 'task' ? [] : [directory]));
    const next = await CoordinationStore.open(store);
    assert.deepEqual(await savedWrites(next), writes);
  });

test('a failed queue read closes both mailboxes before startup rejects', async () => {
  const { store, directory, closed, start } = await startup();
  const queue = join(store.root, 'coordination', 'queued-writes');
  await writeFile(join(queue, 'malformed.json'), '{');
  await assert.rejects(start(), SyntaxError);
  assert.deepEqual(closed, new Set([directory, join(directory, 'familiars')]));
});

test('a saved batch too large to spread into one call is queued whole', async () => {
  const { registry, start } = await startup();
  const answers = [{ id: randomUUID(), message: 'Port 4321' }];

  const writes = Array.from({ length: 200_000 }, (_, i): QueuedWrite => ({
    conversation: `c${i}`,
    kind: 'answer',
    answers,
  }));

  await registry.keepQueuedWrites(writes);
  // the held ledger stops the first replay, so the queue keeps every write
  const release = await holdLedgerUntilDeadline(registry);

  try {
    const coordination = await start();
    onTestFinished(() => coordination.close());
    await coordination['writes']['flushing'];
    assert.equal(coordination['writes']['queued'].length, writes.length);
  } finally {
    await release();
  }
});

/** a pause issued to `a` and `b`, with a saved batch that confirms it for `a` and resumes it for `b`. */
async function savedPauseWrites(registry: CoordinationStore) {
  const pause = await registry.issuePause(
    { conversation: 'i', project: 'p' },
    'turn-1',
    ['a', 'b'],
    Date.now() + 1000,
    async () => [
      { conversation: 'a', project: 'p' },
      { conversation: 'b', project: 'p' },
    ],
  );

  await registry.keepQueuedWrites([
    { conversation: 'a', kind: 'confirm', pauses: [pause.id] },
    { conversation: 'b', kind: 'resume', pauses: [pause.id] },
  ]);

  return {
    id: pause.id,
    saved: await registry.savedQueuedWrites(),
    recorded: async () => {
      const { recipients } = await registry.pause('i', pause.id);

      return recipients.map(({ confirmedAt, resumedAt }) => [
        confirmedAt !== undefined,
        resumedAt !== undefined,
      ]);
    },
  };
}

async function waitForReplay(coordination: SessionCoordination) {
  await coordination['writes']['flushing'];
  await coordination['writes']['removing'];
}

test('a saved batch is removed once its writes are recorded', async () => {
  const { registry, start } = await startup();
  const { recorded } = await savedPauseWrites(registry);

  const remove = vi
    .spyOn(CoordinationStore.prototype, 'removeQueuedWrites')
    .mockImplementationOnce(async function (
      this: CoordinationStore,
      file: string,
    ) {
      assert.deepEqual(await recorded(), [
        [true, false],
        [false, true],
      ]);

      remove.mockRestore();
      await this.removeQueuedWrites(file);
    });

  const coordination = await start();
  onTestFinished(() => coordination.close());
  await waitForReplay(coordination);
  assert.equal(coordination['failures'].get('queued-writes'), undefined);
  assert.deepEqual(await registry.savedQueuedWrites(), []);
});

test('a stalled removal lets a later resume reach the ledger and the session close', async () => {
  const { registry, start } = await startup();
  const { id, saved, recorded } = await savedPauseWrites(registry);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const unlink = registry.removeQueuedWrites.bind(registry);

  const remove = vi
    .spyOn(CoordinationStore.prototype, 'removeQueuedWrites')
    .mockImplementation(async (file) => {
      entered.resolve();
      await release.promise;
      await unlink(file);
    });

  const coordination = await start();

  onTestFinished(async () => {
    release.resolve();
    await coordination['writes']['removing'];
  });

  await entered.promise;
  coordination.resumePauses('a', [id]);
  await coordination['writes']['flushing'];
  await coordination.close();

  assert.deepEqual(await recorded(), [
    [true, true],
    [false, true],
  ]);

  assert.deepEqual(await registry.savedQueuedWrites(), saved);
  assert.equal(remove.mock.calls.length, 1);
});

test('a close before a saved batch is applied leaves that one batch for the next start', async () => {
  const { store, registry, start } = await startup();
  const writes = pauseWrites();
  await registry.keepQueuedWrites(writes);
  const [saved] = await registry.savedQueuedWrites();
  const release = await holdLedgerUntilDeadline(registry);

  try {
    const coordination = await start();
    await coordination['writes']['flushing'];
    await coordination.close();
  } finally {
    await release();
  }

  const next = await CoordinationStore.open(store);
  assert.deepEqual(await next.savedQueuedWrites(), [saved]);
  assert.deepEqual(saved?.writes, writes);
});

test('a failed removal keeps the recorded batch on disk without holding back later writes, and a retry removes it', async () => {
  const { registry, start } = await startup();
  const { id, saved, recorded } = await savedPauseWrites(registry);

  const remove = vi
    .spyOn(CoordinationStore.prototype, 'removeQueuedWrites')
    .mockRejectedValue(new Error('removal failed'));

  const coordination = await start();
  onTestFinished(() => coordination.close());
  await waitForReplay(coordination);
  assert.deepEqual(await registry.savedQueuedWrites(), saved);

  assert.equal(
    coordination['failures'].get('queued-write-removal')?.message,
    'removal failed',
  );

  coordination.confirmPause('b', id);
  await waitForReplay(coordination);

  assert.deepEqual(await recorded(), [
    [true, false],
    [true, true],
  ]);

  assert.deepEqual(await registry.savedQueuedWrites(), saved);
  remove.mockRestore();
  await coordination['writes'].flush();
  await coordination['writes']['removing'];
  assert.deepEqual(await registry.savedQueuedWrites(), []);
  assert.equal(coordination['failures'].get('queued-write-removal'), undefined);
});

test('an empty saved batch is removed at the first flush', async () => {
  const { registry, start } = await startup();
  await registry.keepQueuedWrites([]);
  assert.equal((await registry.savedQueuedWrites()).length, 1);
  const coordination = await start();
  onTestFinished(() => coordination.close());
  await waitForReplay(coordination);
  assert.deepEqual(await registry.savedQueuedWrites(), []);
});

test('a failed batch removal leaves a close to succeed and a failed write to be reported as the queued-write failure', async () => {
  const { registry, start } = await startup();
  const { saved } = await savedPauseWrites(registry);

  vi.spyOn(CoordinationStore.prototype, 'removeQueuedWrites').mockRejectedValue(
    new Error('removal failed'),
  );

  const coordination = await start();
  await waitForReplay(coordination);

  vi.spyOn(CoordinationStore.prototype, 'resumeByUser').mockRejectedValueOnce(
    new Error('resume failed'),
  );

  coordination['writes'].push({
    conversation: 'a',
    kind: 'resume',
    pauses: [],
  });

  await coordination['writes'].flush();

  assert.equal(
    coordination['failures'].get('queued-writes')?.message,
    'resume failed',
  );

  assert.equal(
    coordination['failures'].get('queued-write-removal')?.message,
    'removal failed',
  );

  await coordination.close();
  const kept = (await registry.savedQueuedWrites()).map(({ file }) => file);
  assert.equal(kept.length, 2);
  assert.ok(kept.includes(saved[0]!.file));
});
