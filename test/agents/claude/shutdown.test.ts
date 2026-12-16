import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agents/types.js';
import { InputQueue } from '../../../src/agents/input-queue.js';
import { familiarMarker } from '../../../src/agents/familiar-report.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import { settled, within } from '../../fixtures/within.js';

function nativeEvents() {
  const events: AgentEvent[] = [];
  const skills = new Map<string, PromiseWithResolvers<true>>();

  function skill(name: string) {
    const seen = skills.get(name) ?? Promise.withResolvers<true>();
    skills.set(name, seen);

    return seen;
  }

  return {
    events,
    onEvent(event: AgentEvent) {
      events.push(event);

      if (event.type === 'skills' && event.skills[0])
        skill(event.skills[0].name).resolve(true);
    },
    received: (name: string) => skill(name).promise,
  };
}

for (const phase of ['dispatch', 'response', 'idle', 'late response'])
  test(`Claude interruption bounds missing input ${phase} without replaying uncertain input`, async () => {
    const f = await launcher('background');
    const { events, onEvent, received } = nativeEvents();
    const session = await f.connect({ onEvent });
    const exited = settled(session.checkoutStopped);

    try {
      const turn = session.send('initial');
      await received('result-1');
      assert.equal(exited(), false);

      if (phase !== 'idle') {
        assert.equal(await session.steer('uncertain follow-up'), true);
        await session.contextUsage();
        assert.equal((await jsonLines(join(f.cwd, 'inputs.jsonl'))).length, 2);
      }

      if (phase === 'dispatch')
        vi.spyOn(InputQueue.prototype, 'flush').mockReturnValue(
          new Promise(() => {}),
        );
      else
        await writeFile(
          join(f.cwd, phase === 'idle' ? 'hold-idle' : 'hold-interrupt'),
          '',
        );

      if (phase === 'late response')
        await writeFile(join(f.cwd, 'late-interrupt'), '');

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });

      const first = session.interrupt({ deadline: performance.now() + 3200 });
      const second = session.interrupt();

      if (phase !== 'dispatch') await session.contextUsage();

      await vi.advanceTimersByTimeAsync(201);
      vi.useRealTimers();

      await within(
        Promise.all([first, second]),
        2500,
        'bounded SDK interruption',
      );

      const result = await within(turn, 1000, 'interrupted turn');

      if (phase === 'late response')
        assert.equal(
          await readFile(join(f.cwd, 'late-response.json'), 'utf8'),
          'true',
        );

      assert.equal(result.status, 'interrupted');
      assert.match(result.text, /Initial reply/);
      assert.deepEqual(result.unread ?? [], []);
      assert.equal(result.inputUnsent, undefined);
      assert.equal(session.closed, true);
      assert.equal(exited(), true);

      assert.ok(
        f.children[0]!.exitCode !== null || f.children[0]!.signalCode !== null,
      );

      assert.equal(events.filter((event) => event.type === 'closed').length, 1);

      assert.equal(
        events.filter(
          (event) =>
            event.type === 'notice' && /did not stop in time/.test(event.text),
        ).length,
        1,
      );

      await within(session.close(), 1000, 'repeated close');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await session.close();
    }
  });

test('Claude closure bounds a missing familiar stop acknowledgment and resolves its request', async () => {
  const f = await launcher('background');
  const { events, onEvent, received } = nativeEvents();

  const binding = {
    directory: '/control',
    conversation: 'owner',
    activation: randomUUID(),
  };

  const session = await f.connect({
    familiarBinding: binding,
    onEvent,
  });

  const emit = frameWriter(f.cwd, received, f.children[0]!);
  const run = randomUUID();

  try {
    const turn = session.send('initial');
    await received('result-1');

    await emit({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
    });

    await turn;

    await writeFile(
      join(f.cwd, 'task-outputs.json'),
      JSON.stringify({
        reviewer: familiarMarker({
          version: 1,
          conversation: binding.conversation,
          activation: binding.activation,
          run,
        }),
      }),
    );

    await emit({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        {
          task_id: 'reviewer',
          run_id: '1',
          task_type: 'local_bash',
          description: 'Review',
        },
      ],
    });

    assert.equal(
      (
        await session.familiar!.report(
          { kind: 'familiar-register', run, name: 'review', runtime: 'codex' },
          Date.now() + 5000,
        )
      ).kind,
      'familiar-registered',
    );

    await session.familiar!.report(
      {
        kind: 'familiar-request',
        run,
        request: {
          id: 'approval',
          kind: 'approval',
          title: 'Write',
          detail: '',
        },
      },
      Date.now() + 5000,
    );

    const request = events.find((event) => event.type === 'request');
    assert.ok(request?.type === 'request');
    await writeFile(join(f.cwd, 'hold-stop'), '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const closing = session.close({ deadline: performance.now() + 3200 });
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    await within(closing, 2500, 'bounded familiar cleanup');
    assert.equal(session.closed, true);

    assert.ok(
      events.some(
        (event) =>
          event.type === 'subagent' && event.subagent.status === 'stopped',
      ),
    );

    assert.ok(
      events.some(
        (event) =>
          event.type === 'request-resolved' && event.id === request.request.id,
      ),
    );

    assert.ok(
      f.children[0]!.exitCode !== null || f.children[0]!.signalCode !== null,
    );
  } finally {
    vi.useRealTimers();
    await session.close();
  }
});
