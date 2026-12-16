import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { SessionLink } from '../../../src/core/session-link.js';
import { waitWhile } from '../../../src/core/snapshot.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { ConversationStore } from '../../../src/persistence/store.js';
import { exhaustion } from '../../fixtures/coordinator-exhaustion.js';

test.each(['none', 'native', 'background', 'connecting'] as const)(
  'a compact request joins automatic compaction during memory setup (exhaustion: %s)',
  async (exhaustionSource) => {
    const { coordinator, claude, codex } = await exhaustion();
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const begin = Workspace.prototype.begin;
    let release: (() => void) | undefined;

    try {
      await coordinator.send('seed');
      const native = claude.sessions.at(-1)!.session;
      native.contextUsage = async () => 100;

      vi.spyOn(Workspace.prototype, 'begin').mockImplementationOnce(
        async function (this: Workspace, ...args) {
          entered.resolve();
          await proceed.promise;

          return begin.apply(this, args);
        },
      );

      const sending = coordinator.send('Queued');
      await entered.promise;
      claude.exhaustCompaction = exhaustionSource === 'native';

      if (exhaustionSource === 'none')
        release = coordinator.holdPromptDelivery(() => false);

      const compact = coordinator.compact();

      if (exhaustionSource === 'connecting') {
        const connect = SessionLink.prototype.connect;

        vi.spyOn(SessionLink.prototype, 'connect').mockImplementationOnce(
          async function (this: SessionLink, ...args) {
            const session = await connect.apply(this, args);
            claude.sessions.at(-1)!.options.onEvent({ type: 'exhausted' });

            return session;
          },
        );
      }

      if (exhaustionSource === 'background') {
        await new Promise<void>((resolve) => setImmediate(resolve));
        claude.sessions.at(-1)!.options.onEvent({ type: 'exhausted' });
      }

      native.contextUsage = async () => 0;
      proceed.resolve();
      assert.equal(await compact, true);
      await sending;

      assert.equal(
        claude.compactions.length,
        exhaustionSource === 'none' || exhaustionSource === 'native' ? 1 : 0,
      );

      if (exhaustionSource !== 'none') {
        await waitWhile(
          coordinator.subscribe,
          () => !codex.inputs.some(({ prompt }) => prompt === 'Queued'),
        );

        assert.equal(codex.compactions.length, 1);
      } else assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
    } finally {
      proceed.resolve();
      release?.();
      await coordinator.close();
    }
  },
);

test('a queued turn rechecks a compaction hold after native setup', async () => {
  const { coordinator, claude, store } = await exhaustion();
  const { session } = claude.sessions.at(-1)!;
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  await coordinator.send('Completed work');
  const previous = (await store.records()).records[0]!.lastTurn;
  assert.equal(previous?.status, 'completed');
  const send = session.send.bind(session);
  let release: (() => void) | undefined;

  vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, options) => {
    entered.resolve();
    await proceed.promise;

    if (options?.canDispatch?.() === false)
      return { status: 'interrupted', text: '', inputUnsent: true };

    return send(prompt, options);
  });

  try {
    const sending = coordinator.send('Queued');
    await entered.promise;
    release = coordinator.holdPromptDelivery(() => true);
    proceed.resolve();
    await sending;
    assert.equal(claude.inputs.length, 1);
    assert.deepEqual((await store.records()).records[0]!.lastTurn, previous);
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
  } finally {
    proceed.resolve();
    release?.();
    await coordinator.close();
  }
});

test('a denial during the activation save leaves the saved destination active', async () => {
  const { coordinator, claude, codex, store } = await exhaustion();
  const save = ConversationStore.prototype.save;
  const entered = Promise.withResolvers<true>();
  const proceed = Promise.withResolvers<void>();
  const saving = vi.spyOn(ConversationStore.prototype, 'save');

  saving.mockImplementation(async function (this: ConversationStore, record) {
    if (!record.handoff?.activated || record.agent !== 'codex')
      return save.call(this, record);

    saving.mockRestore();
    await save.call(this, record);
    entered.resolve(true);
    await proceed.promise;
  });

  try {
    claude.exhaust = () => true;
    const sending = coordinator.send('Start');

    assert.equal(
      await Promise.race([entered.promise, sending]),
      true,
      'The turn ended before saving the activation.',
    );

    codex.sessions.at(-1)!.options.onEvent({
      type: 'usage',
      usage: {
        account: {
          limits: [],
          ordinaryUsage: { allowed: false, observedAt: Date.now() },
        },
      },
    });

    proceed.resolve();
    await sending;
    assert.equal(coordinator.snapshot.conversation?.agent, 'codex');
    assert.equal((await store.records()).records[0]?.agent, 'codex');

    assert.ok(
      !coordinator.snapshot.items.some(({ text }) =>
        text.includes('Continuing on codex'),
      ),
    );

    assert.equal(codex.inputs.length, 0);
  } finally {
    saving.mockRestore();
    proceed.resolve();
    await coordinator.close();
  }
});

test.each(['connection', 'activation'] as const)(
  'an automatic switch leaves input queued when a command holds delivery at %s',
  async (stage) => {
    const { coordinator, claude, codex } = await exhaustion();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let release: (() => void) | undefined;

    try {
      claude.exhaust = (prompt) => prompt === 'Start';

      const block = async () => {
        entered.resolve();
        await gate.promise;
      };

      if (stage === 'connection') codex.beforeConnect = block;
      else codex.beforeCheck = block;

      const sending = coordinator.send('Start');
      await entered.promise;
      release = coordinator.holdPromptDelivery();
      await coordinator.send('Keep queued');
      gate.resolve();
      await sending;
      assert.equal(coordinator.snapshot.conversation?.agent, 'claude');
      assert.equal(codex.inputs.length, 0);
      assert.deepEqual(coordinator.snapshot.queue, ['Keep queued']);
      assert.equal(coordinator.snapshot.queueOwned, false);
    } finally {
      gate.resolve();
      release?.();
      await coordinator.close();
    }
  },
);
