import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import type { AgentSession } from '../../src/agents/types.js';
import { FixtureAgent } from '../fixtures/agent.js';
import { fixture as claude } from '../fixtures/claude-adapter.js';
import { fixture as codex } from '../fixtures/codex-adapter.js';

async function standIn() {
  const agent = new FixtureAgent('codex');

  const session = await agent.connect({
    cwd: process.cwd(),
    executable: 'fixture',
    memoryDirectories: [],
    onEvent() {},
    async onProcess() {},
  });

  return { agent, session };
}

test('the fixture honors a dispatch veto without a write observer', async (t) => {
  const { agent, session } = await standIn();
  t.onTestFinished(() => session.close());
  const veto = await session.send('veto', { canDispatch: () => false });
  assert.equal(veto.inputUnsent, true);
  assert.deepEqual(agent.inputs, []);
});

for (const operation of ['context', 'plain input', 'compact']) {
  const duringPlacement = async (
    t: TestContext,
    session: AgentSession,
    stop: () => Promise<void> | void,
  ) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    t.onTestFinished(() => release.resolve(false));
    const attempts: string[] = [];
    const onWrite = (kind: string) => attempts.push(kind);

    const canStart = () => {
      entered.resolve();

      return release.promise;
    };

    const pending =
      operation === 'compact'
        ? session.compact(canStart, onWrite)
        : session.send('request', {
            canStart,
            onWrite,
            context: operation === 'context' ? 'Prior work' : undefined,
          });

    await entered.promise;
    await stop();
    const result = await pending;
    assert.equal(result.inputUnsent, true);
    release.reject(new Error('late placement failure'));
    assert.deepEqual(attempts, []);
  };

  for (const stop of ['interrupt', 'close', 'exit'] as const) {
    for (const runtime of ['Claude', 'Codex'])
      test(`${runtime} ${stop} settles ${operation} before placement returns`, async (t) => {
        const writes: string[] = [];

        const f =
          runtime === 'Claude'
            ? await claude()
            : await codex(undefined, {
                onClient({ method }) {
                  if (
                    method === 'thread/inject_items' ||
                    method === 'thread/compact/start' ||
                    method === 'turn/start'
                  )
                    writes.push(method);
                },
              });

        const { session, child } = f;
        t.onTestFinished(() => session.close());

        await duringPlacement(t, session, () => {
          if (stop === 'exit') {
            child.kill();

            return;
          }

          return stop === 'interrupt'
            ? session.interrupt({ restart: true })
            : session.close();
        });

        assert.deepEqual(writes, []);

        if (stop === 'interrupt') {
          assert.equal((await session.send('turn text')).status, 'completed');

          if ('inputs' in child)
            assert.equal(
              (await child.inputs(1))[0]!.message.content,
              'turn text',
            );
          else assert.deepEqual(writes, ['turn/start']);
        }
      });

    if (stop === 'exit') continue;

    test(`the fixture suppresses ${operation} when ${stop} overtakes placement`, async (t) => {
      const { agent, session } = await standIn();
      t.onTestFinished(() => session.close());
      await duringPlacement(t, session, () => session[stop]());
      assert.deepEqual(agent.inputs, []);
      assert.deepEqual(agent.compactions, []);
    });
  }
}
