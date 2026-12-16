import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agents/types.js';
import { fixture, close } from '../../fixtures/codex-adapter.js';
import { settled, within } from '../../fixtures/within.js';

/** subscribe before sending. the child publishes prompt and interrupt records by renaming them into place. */
function markers(cwd: string) {
  const prompt = Promise.withResolvers<void>();
  const interrupt = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<void>();

  const watcher = watch(cwd, (_, name) => {
    if (name === 'prompt.json') prompt.resolve();

    if (name === 'interrupt.json') interrupt.resolve();

    if (name === 'replied') replied.resolve();
  });

  onTestFinished(() => watcher.close());

  return {
    prompt: prompt.promise,
    interrupt: interrupt.promise,
    replied: replied.promise,
  };
}

for (const phase of ['start', 'response', 'completion', 'late response'])
  test(`Codex interruption closes a session stuck waiting for turn ${phase}`, async () => {
    const events: AgentEvent[] = [];

    const { session, cwd, child } = await fixture((event) =>
      events.push(event),
    );

    try {
      if (phase !== 'completion')
        await writeFile(
          join(cwd, phase === 'start' ? 'hold-start' : 'hold-interrupt'),
          '',
        );

      if (phase === 'late response')
        await writeFile(join(cwd, 'late-interrupt'), '');

      const seen = markers(cwd);
      const exited = settled(session.checkoutStopped);
      const turn = session.send('hold');
      await seen.prompt;
      assert.equal(exited(), false);

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });

      const started = performance.now();
      const interruption = session.interrupt({ deadline: started + 3200 });

      if (phase === 'completion') await seen.replied;
      else if (phase !== 'start') await seen.interrupt;

      if (phase === 'late response') child.stdin.end();

      await vi.advanceTimersByTimeAsync(200);
      vi.useRealTimers();
      await within(interruption, 2500, 'bounded interrupt');
      assert.equal((await turn).status, 'interrupted');

      if (phase === 'late response')
        assert.deepEqual(
          JSON.parse(await readFile(join(cwd, 'late-response.json'), 'utf8')),
          { sent: true },
        );

      assert.equal(session.closed, true);
      assert.equal(exited(), true);
      assert.ok(child.exitCode !== null || child.signalCode !== null);
      assert.equal(events.filter((event) => event.type === 'closed').length, 1);

      assert.equal(
        events.filter(
          (event) =>
            event.type === 'notice' && /did not stop in time/.test(event.text),
        ).length,
        1,
      );

      await assert.rejects(session.send('too late'), /closed/);
      await within(session.close(), 1000, 'close after timeout');
    } finally {
      vi.useRealTimers();
      await close(session, cwd);
    }
  });

test('Codex restart does not acquire the interrupt escalation deadline', async () => {
  const { session, cwd, child } = await fixture();

  try {
    const seen = markers(cwd);
    const turn = session.send('hold');
    await seen.prompt;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const interrupting = session.interrupt({
      restart: true,
      deadline: performance.now() + 50,
    });

    const done = settled(interrupting);
    await seen.replied;
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    assert.equal(done(), false);
    assert.equal(child.killed, false);
    assert.equal(session.closed, false);
    await writeFile(join(cwd, 'release'), '');
    await within(interrupting, 2000, 'released restart interrupt');
    assert.equal((await turn).status, 'interrupted');
  } finally {
    await close(session, cwd);
  }
});

test('a successful Codex interruption leaves a fresh budget for the next turn', async () => {
  const { session, cwd, child } = await fixture();

  try {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });

    const seen = markers(cwd);
    const first = session.send('hold');
    await seen.prompt;

    const interrupting = session.interrupt({
      deadline: performance.now() + 3200,
    });

    await writeFile(join(cwd, 'release'), '');
    await interrupting;
    assert.equal((await first).status, 'interrupted');
    await unlink(join(cwd, 'release'));
    await vi.advanceTimersByTimeAsync(250);
    const second = session.send('hold');
    assert.equal(await session.steer('second turn'), true);
    const stopping = session.interrupt({ deadline: performance.now() + 3200 });
    await vi.advanceTimersByTimeAsync(50);
    vi.useRealTimers();
    assert.equal(child.killed, false);
    assert.equal(session.closed, false);
    await writeFile(join(cwd, 'release'), '');
    await within(stopping, 2000, 'second interrupt');
    assert.equal((await second).status, 'interrupted');
    assert.equal(session.closed, false);
  } finally {
    await close(session, cwd);
  }
});
