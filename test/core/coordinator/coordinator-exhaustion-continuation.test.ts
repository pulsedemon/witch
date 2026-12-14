import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  includedPermission,
  refused,
} from '../../../src/core/runtime/usage.js';
import type { ConversationRecord } from '../../../src/core/state.js';
import {
  continuation,
  exhaustion,
  models,
} from '../../fixtures/coordinator-exhaustion.js';
import { png } from '../../fixtures/png.js';
import { scratch } from '../../fixtures/scratch.js';

test.each(['failed', 'completed'] as const)(
  'a destination refusal holds the queue after a %s continuation even when the source regains usage',
  async (status) => {
    const { coordinator, claude, codex } = await exhaustion();

    try {
      await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
      const connect = claude.connect.bind(claude);
      let recoveredBeforeReturn = false;

      vi.spyOn(claude, 'connect').mockImplementationOnce(async (options) => {
        const session = await connect(options);
        const send = session.send.bind(session);

        session.send = async (prompt, opts) => {
          if (prompt !== continuation) return send(prompt, opts);

          await coordinator.send('Keep queued');

          if (status === 'completed')
            await writeFile(
              join(options.memoryDirectories[1]!, 'MEMORY.md'),
              'Destination note.',
            );

          options.onEvent({ type: 'exhausted' });

          codex.accountRead = async () => ({
            limits: [],
            ordinaryUsage: { allowed: true, observedAt: Date.now() },
          });

          const refusal = coordinator.snapshot.accounts.codex?.exhausted?.[0];
          assert.ok(refusal);

          await coordinator.accountUsage.refresh('codex', options.cwd, {
            force: true,
            after: refusal.at,
          });

          const recovered = coordinator.snapshot.accounts.codex;
          assert.equal(includedPermission(recovered, Date.now()), true);
          recoveredBeforeReturn = !recovered?.exhausted?.length;

          if (status === 'completed') return { status, text: 'Done' };

          return {
            status,
            text: '',
            error: 'Input consumption could not be verified',
          };
        };

        return session;
      });

      codex.exhaust = (prompt) => prompt === 'Start';
      await coordinator.send('Start');
      assert.ok(recoveredBeforeReturn);

      if (status === 'completed') {
        assert.equal(coordinator.snapshot.phase, 'recovery');
        assert.match(coordinator.snapshot.recovery!.diff, /Destination note/);
        await coordinator.recoverMemory('accept');
      }

      assert.equal(coordinator.snapshot.phase, 'idle');
      assert.equal(coordinator.snapshot.conversation?.agent, 'claude');
      assert.deepEqual(coordinator.snapshot.queue, ['Keep queued']);
      assert.equal(coordinator.snapshot.queueOwned, false);

      assert.deepEqual(
        codex.inputs.map(({ prompt }) => prompt),
        ['Start'],
      );
    } finally {
      await coordinator.close();
    }
  },
);

test('an unsent continuation preserves the original turn and images', async () => {
  const { coordinator, claude, codex, store } = await exhaustion();
  const connect = codex.connect.bind(codex);
  let original: ConversationRecord['lastTurn'];

  vi.spyOn(codex, 'connect').mockImplementationOnce(async (options) => {
    const native = await connect(options);

    native.send = async (_, opts) => {
      original = (await store.records()).records[0]!.lastTurn;

      options.onEvent({
        type: 'usage',
        usage: {
          account: {
            limits: [],
            ordinaryUsage: { allowed: false, observedAt: Date.now() },
          },
        },
      });

      assert.equal(opts?.canDispatch?.(), false);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };

    return native;
  });

  try {
    const image = join(await scratch('continuation-image-'), 'image.png');
    await writeFile(image, png(2, 2));
    claude.exhaust = () => true;
    await coordinator.send('Inspect ' + coordinator.paste(image, ''));
    assert.equal(original?.images?.length, 1);
    assert.deepEqual((await store.records()).records[0]!.lastTurn, original);
  } finally {
    await coordinator.close();
  }
});

test('an unread prompt recovers behind a scoped background refusal without creating an account-wide block', async () => {
  const fable = 'claude-fable-5-2';

  const { coordinator, claude, codex, store } = await exhaustion((claude) => {
    claude.catalog.push(...models([fable]));
  });

  try {
    const image = join(await scratch('witch-exhaustion-image-'), 'image.png');
    await writeFile(image, png(2, 2));
    await coordinator.send(coordinator.paste(image, 'Review schema changes')!);
    await coordinator.selectModel({ agent: 'claude', id: fable });
    const { session, options } = claude.sessions.at(-1)!;

    vi.spyOn(session, 'send').mockImplementationOnce(async () => {
      options.onEvent({
        type: 'exhausted',
        limit: { window: '7D', model: 'Fable' },
      });

      return { status: 'failed', text: '', exhausted: true, inputUnread: true };
    });

    const connect = codex.connect.bind(codex);
    let resumed: ConversationRecord['lastTurn'];

    vi.spyOn(codex, 'connect').mockImplementationOnce(async (options) => {
      const native = await connect(options);
      const send = native.send.bind(native);

      native.send = async (prompt, opts) => {
        if (prompt === continuation)
          resumed = (await store.records()).records[0]!.lastTurn;

        return send(prompt, opts);
      };

      return native;
    });

    await coordinator.send('Recover this prompt');

    assert.equal(
      refused(coordinator.snapshot.accounts.claude, fable, Date.now()),
      true,
    );

    assert.equal(
      refused(
        coordinator.snapshot.accounts.claude,
        'claude-opus-5-5',
        Date.now(),
      ),
      false,
    );

    assert.equal(coordinator.snapshot.conversation?.agent, 'codex');

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'Recover this prompt'],
    );

    // the unread prompt left the completed turn in place, and a completed turn's images aren't resent
    assert.equal(resumed?.status, 'completed');
    assert.deepEqual(resumed.images, claude.inputs[0]!.images);
    assert.equal(resumed.images?.length, 1);
    assert.equal(codex.inputs[0]!.images, undefined);
    assert.equal(codex.inputs[1]!.images, undefined);
  } finally {
    await coordinator.close();
  }
});
