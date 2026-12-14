import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { ConversationRecord } from '../../../src/core/state.js';
import {
  continuation,
  exhaustion,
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
