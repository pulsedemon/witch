import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test, vi } from 'vitest';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import {
  automatic,
  chunk,
  interrupts,
  stopWait,
  turn,
} from '../../fixtures/codex-compaction.js';
import {
  fixture,
  close,
  replyTo,
  turnFrame,
} from '../../fixtures/codex-adapter.js';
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

test('a Codex restart still gets a refusal that arrives long after it asked', async ({
  signal,
}) => {
  const asked: RpcMessage[] = [];

  const f = await fixture(undefined, {
    mode: 'brews',
    onClient: (message) => {
      if (message.method === 'turn/interrupt') asked.push(message);
    },
  });

  try {
    const turn = f.session.send('work');
    await f.written('turn-1.json', signal);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const refused = assert.rejects(
      f.session.interrupt({ restart: true }),
      /no active turn to interrupt/,
    );

    await f.written('interrupt.json', signal);
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();

    await f.emit({
      id: asked[0]!.id,
      error: { code: -32600, message: 'no active turn to interrupt' },
    });

    await within(refused, 2000, 'refused restart');
    await writeMarker(f.cwd, 'allow-interrupt');
    assert.equal((await within(turn, 2000, 'turn')).status, 'interrupted');
  } finally {
    vi.useRealTimers();
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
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

for (const accepted of [true, false]) {
  test(`a user stop ${accepted ? 'keeps' : 'retries'} the guard interrupt after ${accepted ? 'acceptance' : 'refusal'}`, async ({
    signal,
  }) => {
    const { asked, onClient, refuse } = interrupts();
    const f = await fixture(undefined, { mode: 'brews', onClient });

    try {
      await writeFile(join(f.cwd, 'hold-interrupt'), '');
      const running = f.session.send('work');
      await f.written('turn-1.json', signal);
      await f.emit(...automatic('a'), ...automatic('b'), ...automatic('c'));
      await f.written('interrupt.json', signal);
      const first = asked[0]!;
      await f.emit(accepted ? { id: first.id, result: {} } : refuse(first));
      const stop = f.session.interrupt();
      const done = settled(stop);
      await f.emit();
      assert.equal(done(), false);
      assert.equal(asked.length, accepted ? 1 : 2);
      await f.emit(turn('turn/completed', 'turn-1', 'interrupted'));
      await unlessAborted(stop, signal);
      assert.equal((await running).status, 'interrupted');
    } finally {
      await close(f.session, f.cwd);
    }
  });
}

test('ended Codex input leaves approvals and questions unanswered without resuming a replayed turn', async () => {
  const { session, cwd, child, emit, events } = await fixture(undefined, {
    mode: 'brews',
  });

  try {
    const turn = { threadId: 'native-thread', turnId: 'old' };

    await emit(
      {
        id: 91,
        method: 'item/commandExecution/requestApproval',
        params: {
          ...turn,
          itemId: 'command',
          kind: 'humanCommand',
          command: 'ls',
          availableDecisions: ['accept', 'decline'],
        },
      },
      {
        id: 92,
        method: 'item/tool/requestUserInput',
        params: {
          ...turn,
          itemId: 'question',
          questions: [
            {
              id: 'target',
              header: 'Target',
              question: 'Which target?',
              isOther: false,
              isSecret: false,
              options: null,
            },
          ],
        },
      },
    );

    assert.partialDeepStrictEqual(
      events.filter((event) => event.type === 'request'),
      [
        { request: { id: '91', kind: 'approval', replayed: true } },
        { request: { id: '92', kind: 'question' } },
      ],
    );

    child.stdin.end();
    const before = events.length;
    assert.doesNotThrow(() => session.respond('91', { decision: 'cancel' }));

    assert.throws(
      () => session.respond('91', { decision: 'accept' }),
      /input has ended/,
    );

    assert.throws(
      () =>
        session.respond('92', {
          decision: 'accept',
          answers: { target: ['preview'] },
        }),
      /input has ended/,
    );

    assert.deepEqual(events.slice(before), []);
  } finally {
    await close(session, cwd);
  }
});

for (const { joinAt, frame } of [
  { joinAt: 'restart', frame: 'completed' },
  { joinAt: 'restart', frame: 'failed' },
  { joinAt: 'restart', frame: undefined },
  { joinAt: 'restart with refusal', frame: undefined },
  { joinAt: 'stdin end', frame: 'interrupted' },
  { joinAt: 'stdin end', frame: undefined },
  { joinAt: 'broken pipe', frame: 'completed' },
  { joinAt: 'guard only', frame: undefined },
] as const) {
  test(`guard shutdown timeout with ${joinAt} and ${frame ?? 'no terminal'} frame`, async ({
    signal,
  }) => {
    const { asked, onClient, refuse } = interrupts();
    let closedStop: Promise<void> | undefined;

    const f = await fixture(
      (event) => {
        if (event.type === 'closed') closedStop = f.session.interrupt();
      },
      { mode: 'brews', onClient },
    );

    const { child, session } = f;
    const closeEvent = Promise.withResolvers<void>();
    const emit = child.emit;
    let held: { mockRestore(): void } | undefined;
    let release: (() => void) | undefined;

    try {
      await writeFile(join(f.cwd, 'hold-interrupt'), '');
      const pendingStart = joinAt === 'guard only';

      if (pendingStart) await writeFile(join(f.cwd, 'hold-start'), '');

      const running = session.send('work');
      await f.written(pendingStart ? 'prompt.json' : 'turn-1.json', signal);

      if (pendingStart) await f.emit(turnFrame('turn-1', 'inProgress'));

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });

      await f.emit(...automatic('a'), ...automatic('b'), ...automatic('c'));
      await f.written('interrupt.json', signal);

      // hold the real close event past the guard's final deadline.
      held = vi
        .spyOn(child, 'emit')
        .mockImplementation((event: string | symbol, ...args) => {
          if (event !== 'close')
            return Reflect.apply(emit, child, [event, ...args]);

          release = () => Reflect.apply(emit, child, [event, ...args]);
          closeEvent.resolve();

          return false;
        });

      const exited = settled(session.checkoutStopped);
      const restart = joinAt === 'restart' || joinAt === 'restart with refusal';
      let stop = restart ? session.interrupt({ restart: true }) : undefined;
      let stopped = stop && settled(stop);

      child.stdin.once('finish', () => {
        if (joinAt === 'stdin end') {
          stop = session.interrupt();
          stopped = settled(stop);
        }

        if (joinAt === 'restart with refusal')
          child.stdout.emit('data', chunk(refuse(asked[0]!)));

        if (!frame) return;

        const error =
          frame === 'failed'
            ? { message: 'native failure', codexErrorInfo: 'other' }
            : null;

        child.stdout.emit(
          'data',
          chunk(turn('turn/completed', 'turn-1', frame, error)),
        );

        if (joinAt === 'broken pipe') {
          child.stdin.emit(
            'error',
            Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
          );

          stop = closedStop;
          assert.ok(stop);
          stopped = settled(stop);
        }
      });

      await vi.advanceTimersByTimeAsync(stopWait);
      await unlessAborted(closeEvent.promise, signal);
      const sent = settled(running);
      await vi.advanceTimersByTimeAsync(0);
      const sentEarly = sent();
      const stoppedEarly = stopped?.();
      await vi.advanceTimersByTimeAsync(3000);

      if (stop)
        await assert.rejects(unlessAborted(stop, signal), /shutdown timed out/);

      assert.equal(sentEarly, !!frame);

      if (joinAt !== 'guard only') assert.equal(stoppedEarly, false);

      const result = await unlessAborted(running, signal);

      assert.equal(
        result.status,
        frame ?? (restart ? 'interrupted' : 'failed'),
      );

      if (frame === 'failed') assert.equal(result.error, 'native failure');

      if (!frame)
        assert.match(
          result.error ?? '',
          /compacted 3 times.*shutdown timed out/,
        );

      assert.equal(exited(), false);
      assert.equal(session.closed, joinAt === 'broken pipe');
    } finally {
      vi.useRealTimers();
      held?.mockRestore();
      release?.();

      if (release) {
        await unlessAborted(session.checkoutStopped, signal);
        // a stop asked from the close event itself finds the process gone.
        assert.ok(closedStop);

        if (joinAt !== 'broken pipe') await unlessAborted(closedStop, signal);

        await assert.rejects(close(session, f.cwd), /shutdown timed out/);
      } else await close(session, f.cwd);
    }

    await session.interrupt();
  });
}
