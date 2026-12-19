import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test, vi } from 'vitest';
import { fixture, close, replyTo } from '../../fixtures/codex-adapter.js';
import { settled, unlessAborted, within } from '../../fixtures/within.js';

for (const phase of ['start', 'response', 'completion', 'late response'])
  test(`Codex interruption closes a session stuck waiting for turn ${phase}`, async ({
    signal,
  }) => {
    const reply = replyTo('turn/interrupt');

    const { session, cwd, child, written, events } = await fixture(
      undefined,
      reply,
    );

    try {
      if (phase !== 'completion')
        await writeFile(
          join(cwd, phase === 'start' ? 'hold-start' : 'hold-interrupt'),
          '',
        );

      if (phase === 'late response')
        await writeFile(join(cwd, 'late-interrupt'), '');

      const exited = settled(session.checkoutStopped);
      const turn = session.send('hold');
      await written('prompt.json', signal);
      assert.equal(exited(), false);

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });

      const started = performance.now();
      const interruption = session.interrupt({ deadline: started + 3200 });

      if (phase === 'completion') await unlessAborted(reply.replied, signal);
      else if (phase !== 'start') await written('interrupt.json', signal);

      if (phase === 'late response') child.stdin.end();

      await vi.advanceTimersByTimeAsync(200);
      vi.useRealTimers();

      const [, result] = await within(
        Promise.all([interruption, turn]),
        2500,
        'bounded interrupt',
      );

      assert.equal(result.status, 'interrupted');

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

test('Codex restart does not acquire the interrupt escalation deadline', async ({
  signal,
}) => {
  const { session, cwd, child, written } = await fixture();

  try {
    const turn = session.send('hold');
    await written('prompt.json', signal);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const interrupting = session.interrupt({
      restart: true,
      deadline: performance.now() + 50,
    });

    const done = settled(interrupting);
    await written('replied', signal);
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    assert.equal(done(), false);
    assert.equal(child.killed, false);
    assert.equal(session.closed, false);
    await writeMarker(cwd, 'release');
    await within(interrupting, 2000, 'released restart interrupt');
    assert.equal((await turn).status, 'interrupted');
  } finally {
    vi.useRealTimers();
    await close(session, cwd);
  }
});

test('a successful Codex interruption leaves a fresh budget for the next turn', async ({
  signal,
}) => {
  const { session, cwd, child, written } = await fixture();

  try {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });

    const first = session.send('hold');
    await written('prompt.json', signal);

    const interrupting = session.interrupt({
      deadline: performance.now() + 3200,
    });

    await writeMarker(cwd, 'release');
    await unlessAborted(interrupting, signal);
    assert.equal((await first).status, 'interrupted');
    await unlink(join(cwd, 'release'));
    await vi.advanceTimersByTimeAsync(250);
    const second = session.send('hold');

    assert.equal(
      await unlessAborted(session.steer('second turn'), signal),
      true,
    );

    const stopping = session.interrupt({ deadline: performance.now() + 3200 });
    await vi.advanceTimersByTimeAsync(50);
    vi.useRealTimers();
    assert.equal(child.killed, false);
    assert.equal(session.closed, false);
    await writeMarker(cwd, 'release');
    await within(stopping, 2000, 'second interrupt');
    assert.equal((await second).status, 'interrupted');
    assert.equal(session.closed, false);
  } finally {
    vi.useRealTimers();
    await close(session, cwd);
  }
});
