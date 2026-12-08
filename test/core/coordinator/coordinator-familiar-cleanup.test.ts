import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type * as Process from '../../../src/persistence/process.js';
import { terminateBefore } from '../../../src/persistence/process.js';
import { ConversationStore } from '../../../src/persistence/store.js';
import { notices, unitFixture } from '../../fixtures/coordinator.js';
import { orphan } from '../../fixtures/familiar-orphan.js';
import { until } from '../../fixtures/within.js';

vi.mock('../../../src/persistence/process.js', { spy: true });

const actual = await vi.importActual<typeof Process>(
  '../../../src/persistence/process.js',
);

const stubbornChild =
  "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";

/** a child that ignores SIGTERM makes its stop's clock run straight to the deadline. */
function skipToDeadline(onTestFinished: (fn: () => void) => void) {
  vi.useFakeTimers({ toFake: ['performance'], shouldAdvanceTime: true });

  vi.mocked(terminateBefore).mockImplementation((recorded, deadline) => {
    const exited = actual.terminateBefore(recorded, deadline);
    vi.advanceTimersByTime(deadline - performance.now());

    return exited;
  });

  onTestFinished(() => {
    vi.mocked(terminateBefore).mockImplementation(actual.terminateBefore);
    vi.useRealTimers();
  });
}

const unconfirmed = (name: string, pid: number) =>
  `Witch could not confirm cleanup of ${name}: its native process ${pid} was still running at the 5 s cleanup deadline`;

test('closing Witch waits for a lost familiar’s cleanup and saves a notice when it could not stop the child', async ({
  onTestFinished,
}) => {
  skipToDeadline(onTestFinished);
  const { coordinator, a, root } = await unitFixture();
  const id = coordinator.snapshot.conversation!.id;
  await using stubborn = await orphan(stubbornChild);

  a.sessions
    .at(-1)!
    .options.familiarCleanup!.watch('stubborn', stubborn.processes);

  await coordinator.close();

  const history = await readFile(
    join(root, 'state', 'conversations', id, 'history.jsonl'),
    'utf8',
  );

  assert.ok(history.includes(unconfirmed('stubborn', stubborn.child.pid)));
});

test('a cleanup notice arriving while a conversation switch replaces the store lands in the next conversation', async ({
  onTestFinished,
}) => {
  skipToDeadline(onTestFinished);
  const { coordinator, a } = await unitFixture();
  const cleanup = a.sessions.at(-1)!.options.familiarCleanup!;
  await using stubborn = await orphan(stubbornChild);
  const close = ConversationStore.prototype.close;
  let held = false;

  vi.spyOn(ConversationStore.prototype, 'close').mockImplementationOnce(
    async function (this: ConversationStore) {
      // the store counts as closed from here until the switch installs the next one
      const closing = close.call(this);
      cleanup.watch('stubborn', stubborn.processes);

      // the watch's first tick finds the wrapper gone and its stop gives up at once
      await until(
        'the cleanup notice waiting for the switch',
        () => cleanup['pending'].length === 1,
        400,
      );

      held = true;

      return closing;
    },
  );

  try {
    await coordinator.newConversation();
    assert.ok(held);
    assert.notEqual(coordinator.snapshot.phase, 'error');

    await until(
      'the notice in the new conversation',
      () =>
        notices(coordinator).includes(
          unconfirmed('stubborn', stubborn.child.pid),
        ),
      5,
    );
  } finally {
    await coordinator.close();
  }
});
