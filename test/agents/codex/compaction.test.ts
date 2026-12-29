import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scratch } from '../../fixtures/scratch.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test, vi } from 'vitest';
import { CodexCommands } from '../../../src/agents/codex/commands.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import {
  automatic,
  growth,
  item,
  output,
  resumeUsage,
  userInput,
} from '../../fixtures/codex-compaction.js';
import { close, commandFrame, fixture } from '../../fixtures/codex-adapter.js';
import {
  settled,
  unlessAborted,
  until,
  within,
} from '../../fixtures/within.js';

async function scripted() {
  const f = await fixture(undefined, { mode: 'compaction' });

  const compact = async () => {
    const result = f.session.compact();
    const isSettled = settled(result);
    await f.written('compact.json');
    const request = await readFile(join(f.cwd, 'compact.json'), 'utf8');
    assert.deepEqual(JSON.parse(request), { threadId: 'native-thread' });
    await f.emit();

    return { result, settled: isSettled };
  };

  return { ...f, compact };
}

const turn = (
  method: string,
  id: string,
  status = 'completed',
  error: { message: string; codexErrorInfo: string } | null = null,
): RpcMessage => ({
  method,
  params: { threadId: 'native-thread', turn: { id, status, error } },
});

const started = (id: string, type: string, kind?: string) =>
  item('item/started', id, 'turn-1', 'native-thread', type, kind);

const completed = (id: string, type: string, kind?: string) =>
  item('item/completed', id, 'turn-1', 'native-thread', type, kind);

const fakeTimers = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

/** the stop deadline less the reserve kept for terminating the process. */
const stopWait = 5100;

/** frames as one stdout chunk, which dispatches them without a microtask between. */
const chunk = (...frames: RpcMessage[]) =>
  frames.map((frame) => `${JSON.stringify(frame)}\n`).join('');

/** records each interrupt Witch asks for, so a test can answer one the fixture holds. */
function interrupts() {
  const asked: RpcMessage[] = [];

  return {
    asked,
    onClient: (message: RpcMessage) => {
      if (message.method === 'turn/interrupt') asked.push(message);
    },
    refuse: (request: RpcMessage): RpcMessage => ({
      id: request.id,
      error: { code: -32600, message: 'no active turn to interrupt' },
    }),
  };
}

test('Codex stops a turn whose compactions repeat with no model item between them', async () => {
  const sent: (string | undefined)[] = [];

  const f = await fixture(undefined, {
    mode: 'brews',
    onClient: ({ method }) => sent.push(method),
  });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');

    await f.emit(
      started('command', 'commandExecution'),
      ...automatic('first'),
      completed('context-1', 'userMessage'),
      ...automatic('second'),
      item('item/completed', 'first', 'turn-1'),
      completed('thinking', 'reasoning'),
      ...automatic('third'),
      ...automatic('fourth'),
      started('spawn', 'subAgentActivity', 'started'),
      ...automatic('fifth'),
      completed('context-2', 'userMessage'),
      ...automatic('sixth'),
    );

    assert.equal(sent.includes('turn/interrupt'), false);

    // none of these is new output: the command was counted at its start, and the report is its child's
    await f.emit(
      completed('command', 'commandExecution'),
      completed('report', 'subAgentActivity', 'completed'),
      completed('hook', 'hookPrompt'),
      ...automatic('seventh'),
    );

    await f.written('interrupt.json');
    assert.equal(await f.session.steer('late input'), false);
    await writeMarker(f.cwd, 'allow-interrupt');
    const result = await within(running, 2000, 'stopped turn');
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /compacted 3 times in a row/);
    assert.ok(f.events.filter((e) => e.type === 'compacted').length >= 7);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('a Codex turn that completes as its compactions reach the limit keeps its result', async () => {
  const f = await fixture(undefined, { mode: 'brews' });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
      turn('turn/completed', 'turn-1'),
    );

    assert.equal((await within(running, 2000, 'turn')).status, 'completed');
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test("a user's stop of a Codex turn outranks the stop for its repeated compactions", async () => {
  const { asked, onClient } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');
    await f.emit(...automatic('first'), ...automatic('second'));
    const stopped = f.session.interrupt();
    await f.written('interrupt.json');
    await f.emit(...automatic('third'));
    assert.equal(asked.length, 1);
    await writeMarker(f.cwd, 'allow-interrupt');

    const [, result] = await within(
      Promise.all([stopped, running]),
      2000,
      'stopped turn',
    );

    assert.deepEqual([result.status, result.error], ['interrupted', undefined]);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('a Codex turn interrupted before its stall interrupt is answered keeps that result, and the session stays open', async ({
  signal,
}) => {
  const f = await fixture(undefined, { mode: 'brews' });

  try {
    const stalled = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json', signal);
    await f.emit(turn('turn/completed', 'turn-1', 'interrupted'));
    const result = await unlessAborted(stalled, signal);
    assert.deepEqual([result.status, result.error], ['interrupted', undefined]);
    // the interrupt is still unanswered when the whole stop deadline passes
    await vi.advanceTimersByTimeAsync(8100);
    vi.useRealTimers();
    const next = f.session.send('again');
    await f.written('turn-2.json');
    await f.emit(turn('turn/completed', 'turn-2'));
    assert.equal((await within(next, 2000, 'later turn')).status, 'completed');
  } finally {
    vi.useRealTimers();
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test("a user's stop that shares an unanswered interrupt settles when the turn ends", async ({
  signal,
}) => {
  const { asked, onClient } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json', signal);
    const stopped = f.session.interrupt();
    const isStopped = settled(stopped);
    await f.emit(turn('turn/completed', 'turn-1', 'interrupted'));
    await f.emit();
    assert.equal(asked.length, 1);
    assert.equal(isStopped(), true);
    await stopped;
    assert.equal((await unlessAborted(running, signal)).status, 'interrupted');
    // the interrupt is still unanswered when the user's whole stop deadline passes
    await vi.advanceTimersByTimeAsync(8100);
    vi.useRealTimers();
    const next = f.session.send('again');
    await f.written('turn-2.json');
    await f.emit(turn('turn/completed', 'turn-2'));
    assert.equal((await within(next, 2000, 'later turn')).status, 'completed');
  } finally {
    vi.useRealTimers();
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test("the stop for repeated compactions asks again when Codex refuses the user's interrupt it joined", async () => {
  const { asked, onClient, refuse } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');
    await f.emit(...automatic('first'), ...automatic('second'));

    const stopped = assert.rejects(
      f.session.interrupt(),
      /no active turn to interrupt/,
    );

    await f.written('interrupt.json');
    await f.emit(...automatic('third'));
    assert.equal(asked.length, 1);
    await f.emit(refuse(asked[0]!));
    await within(stopped, 2000, 'refused stop');
    await until('the second interrupt', () => asked.length === 2);
    await writeMarker(f.cwd, 'allow-interrupt');
    const result = await within(running, 2000, 'stopped turn');
    assert.equal(result.status, 'interrupted');
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('the stop for repeated compactions does not ask again once the turn has ended', async () => {
  const { asked, onClient, refuse } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');
    await f.emit(...automatic('first'), ...automatic('second'));
    const stopped = f.session.interrupt();
    await f.written('interrupt.json');
    await f.emit(...automatic('third'));

    // one stdout chunk, so the refusal settles the request before the turn's end can expire it
    f.child.stdout.emit(
      'data',
      chunk(turn('turn/completed', 'turn-1', 'interrupted'), refuse(asked[0]!)),
    );

    await within(stopped, 2000, 'stop');
    await f.emit();
    assert.equal(asked.length, 1);
    assert.equal((await running).status, 'interrupted');
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

for (const order of ['after', 'before'])
  test(`a Codex interruption reported ${order} its refusal of the interrupt for repeated compactions stands`, async () => {
    const { asked, onClient, refuse } = interrupts();
    const f = await fixture(undefined, { mode: 'brews', onClient });

    try {
      const running = f.session.send('work');
      await f.written('turn-1.json');

      await f.emit(
        ...automatic('first'),
        ...automatic('second'),
        ...automatic('third'),
      );

      await f.written('interrupt.json');

      const frames = [
        refuse(asked[0]!),
        turn('turn/completed', 'turn-1', 'interrupted'),
      ];

      // one stdout chunk, so the second frame is dispatched before any continuation of the first runs
      f.child.stdout.emit(
        'data',
        chunk(...(order === 'after' ? frames : frames.reverse())),
      );

      const result = await within(running, 2000, 'interrupted turn');

      assert.deepEqual(
        [result.status, result.error],
        ['interrupted', undefined],
      );

      assert.equal(asked.length, 1);
    } finally {
      await writeMarker(f.cwd, 'exit');
      await close(f.session, f.cwd);
    }
  });

test('an interrupt Codex accepts in the chunk that ends the turn reports the repeated compactions', async () => {
  const { asked, onClient } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json');

    // one stdout chunk, so the completion is dispatched before any continuation of the reply runs
    f.child.stdout.emit(
      'data',
      chunk(
        { id: asked[0]!.id, result: {} },
        turn('turn/completed', 'turn-1', 'interrupted', {
          message: 'usage limit reached',
          codexErrorInfo: 'usageLimitExceeded',
        }),
      ),
    );

    const result = await within(running, 2000, 'stopped turn');
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /compacted 3 times in a row/);
    assert.equal(result.nativeErrorCode, undefined);
    assert.equal(result.exhausted, undefined);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('the stop for repeated compactions asks for no interrupt once the session is closing', async () => {
  const { asked, onClient } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');
    await f.emit(...automatic('first'), ...automatic('second'));
    const closed = f.session.close();
    // delivered before the close reaches its own interrupt
    f.child.stdout.emit('data', chunk(...automatic('third')));
    assert.equal(asked.length, 0);
    await f.written('interrupt.json');
    await writeMarker(f.cwd, 'allow-interrupt');
    await within(closed, 2000, 'close');
    const result = await running;
    assert.deepEqual([result.status, result.error], ['interrupted', undefined]);
    assert.equal(asked.length, 1);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('a close that times out collecting commands keeps its process exit even after three compactions', async ({
  signal,
}) => {
  const f = await fixture(undefined, { mode: 'brews' });
  const held = Promise.withResolvers<void>();

  const cleanup = vi
    .spyOn(CodexCommands.prototype, 'close')
    .mockReturnValueOnce(held.promise);

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();
    const closed = f.session.close();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await vi.advanceTimersByTimeAsync(stopWait);
    vi.useRealTimers();
    await within(closed, 2500, 'close');
    const result = await running;
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /Agent process exited/);
  } finally {
    held.resolve();
    cleanup.mockRestore();
    vi.useRealTimers();
    await close(f.session, f.cwd);
  }
});

test("a session closed while Witch stops its stalled turn keeps the close's own deadline", async ({
  signal,
}) => {
  const f = await fixture(undefined, { mode: 'brews' });

  try {
    await writeFile(join(f.cwd, 'hold-interrupt'), '');
    const running = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json', signal);
    await vi.advanceTimersByTimeAsync(2000);
    const closed = f.session.close();
    // past the deadline of the stop for repeated compactions, 2000 ms short of the close's
    await vi.advanceTimersByTimeAsync(stopWait - 2000);

    assert.equal(
      f.events.some(
        (event) =>
          event.type === 'notice' &&
          event.text === 'Codex did not stop in time.',
      ),
      false,
    );

    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    await within(closed, 2500, 'close');
    assert.equal((await running).status, 'interrupted');
  } finally {
    vi.useRealTimers();
    await close(f.session, f.cwd);
  }
});

test('Codex closes a session that refuses to interrupt a turn stopped for repeated compactions', async ({
  signal,
}) => {
  const f = await fixture(undefined, { mode: 'compaction' });

  try {
    const running = f.session.send('refuse interrupt');
    await f.written('prompt.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('replied', signal);
    await vi.advanceTimersByTimeAsync(stopWait);
    vi.useRealTimers();
    const result = await within(running, 2500, 'stopped turn');
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /compacted 3 times in a row/);
    assert.equal(f.session.closed, true);
  } finally {
    vi.useRealTimers();
    await close(f.session, f.cwd);
  }
});

test('a Codex process that exits under a stalled turn before Witch gives up reports its exit', async () => {
  const f = await fixture(undefined, { mode: 'brews' });

  try {
    const running = f.session.send('work');
    await f.written('turn-1.json');

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json');
    await writeMarker(f.cwd, 'exit');
    const result = await within(running, 2000, 'ended turn');
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /Agent process exited/);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('an interruption Codex reports once Witch gives up on its stalled turn reports the repeated compactions', async ({
  signal,
}) => {
  let report = () => {};

  const f = await fixture(
    (event) => {
      if (
        event.type === 'notice' &&
        event.text === 'Codex did not stop in time.'
      )
        report();
    },
    { mode: 'brews' },
  );

  report = () =>
    f.child.stdout.emit(
      'data',
      chunk(turn('turn/completed', 'turn-1', 'interrupted')),
    );

  try {
    await writeFile(join(f.cwd, 'hold-interrupt'), '');
    const running = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json', signal);
    await vi.advanceTimersByTimeAsync(stopWait);
    vi.useRealTimers();
    const result = await within(running, 2500, 'stopped turn');
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /compacted 3 times in a row/);
  } finally {
    vi.useRealTimers();
    await close(f.session, f.cwd);
  }
});

test('a user stop after the compaction guard ends stdin waits for the native result', async ({
  signal,
}) => {
  const { asked, onClient } = interrupts();
  const f = await fixture(undefined, { mode: 'brews', onClient });

  try {
    await writeFile(join(f.cwd, 'hold-interrupt'), '');
    const running = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json', signal);
    await f.emit({ id: asked[0]!.id, result: {} });
    let stopped: Promise<void> | undefined;
    let stoppedEarly: boolean | undefined;

    f.child.stdin.once('finish', () => {
      stopped = f.session.interrupt();
      const done = settled(stopped);

      queueMicrotask(() => {
        stoppedEarly = done();
        f.child.stdout.emit('data', chunk(turn('turn/completed', 'turn-1')));
      });
    });

    await vi.advanceTimersByTimeAsync(stopWait);
    vi.useRealTimers();
    const result = await within(running, 2500, 'completed turn');
    assert.equal(stoppedEarly, false);
    assert.ok(stopped);
    await within(stopped, 2500, 'stop');
    assert.equal(asked.length, 1);
    assert.equal(result.status, 'completed');
  } finally {
    vi.useRealTimers();
    await close(f.session, f.cwd);
  }
});

test('a Codex turn that completes while its stalled session closes keeps its result', async ({
  signal,
}) => {
  const f = await fixture(undefined, { mode: 'brews' });

  try {
    await writeFile(join(f.cwd, 'hold-interrupt'), '');
    await writeFile(join(f.cwd, 'late-interrupt'), '');
    const running = f.session.send('work');
    await f.written('turn-1.json', signal);
    fakeTimers();

    await f.emit(
      ...automatic('first'),
      ...automatic('second'),
      ...automatic('third'),
    );

    await f.written('interrupt.json', signal);
    await vi.advanceTimersByTimeAsync(stopWait);
    vi.useRealTimers();
    const result = await within(running, 2500, 'completed turn');
    assert.equal(result.status, 'completed');
  } finally {
    vi.useRealTimers();
    await close(f.session, f.cwd);
  }
});

test('Codex compaction waits for its matching item and turn after acknowledgement', async () => {
  const f = await scripted();

  try {
    const pending = await f.compact();
    assert.equal(pending.settled(), false);

    await f.emit(
      turn('turn/started', 'compact-1', 'inProgress'),
      item('item/started', 'summary'),
    );

    assert.equal(await f.session.steer('must wait'), false);

    await f.emit(
      item('item/completed', 'foreign', 'child-turn', 'child-thread'),
      turn('turn/completed', 'earlier-turn'),
    );

    assert.equal(pending.settled(), false);
    assert.equal(f.events.filter((e) => e.type === 'compacted').length, 0);
    await f.emit(item('item/completed', 'summary'));
    assert.equal(pending.settled(), false);
    await f.emit(turn('turn/completed', 'compact-1'));

    assert.deepEqual(await within(pending.result, 2000, 'compaction'), {
      status: 'completed',
      text: '',
    });

    assert.equal(f.events.filter((e) => e.type === 'compacted').length, 1);
    assert.equal(f.events.filter((e) => e.type === 'tool').length, 0);

    assert.deepEqual(
      f.events.filter((e) => e.type === 'compacting').map((e) => e.compacting),
      [true, false],
    );
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('Codex does not accept another compaction item as its own completion', async () => {
  const f = await scripted();

  try {
    const pending = await f.compact();

    await f.emit(
      turn('turn/started', 'compact-1', 'inProgress'),
      item('item/started', 'expected'),
      item('item/completed', 'other'),
      turn('turn/completed', 'compact-1'),
    );

    assert.equal((await pending.result).status, 'failed');
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('Codex compaction that runs out of usage reports exhaustion', async () => {
  const f = await scripted();

  try {
    const pending = await f.compact();

    const error = {
      message: 'Error running remote compact task: usage limit reached',
      codexErrorInfo: 'usageLimitExceeded',
    };

    await f.emit(turn('turn/started', 'compact-1', 'inProgress'), {
      method: 'turn/completed',
      params: {
        threadId: 'native-thread',
        turn: { id: 'compact-1', status: 'failed', error },
      },
    });

    assert.deepEqual(await within(pending.result, 2000, 'compaction'), {
      status: 'failed',
      text: '',
      error: error.message,
      nativeErrorCode: error.codexErrorInfo,
      exhausted: true,
    });
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('Codex replacement is reported even when a later hook interrupts the compact turn', async () => {
  const f = await scripted();

  try {
    const pending = await f.compact();

    await f.emit(
      turn('turn/started', 'compact-1', 'inProgress'),
      item('item/started', 'summary'),
      item('item/completed', 'summary'),
      turn('turn/completed', 'compact-1', 'interrupted'),
    );

    assert.equal((await pending.result).status, 'interrupted');
    assert.equal(f.events.filter((e) => e.type === 'compacted').length, 1);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('Codex reports automatic replacement and drops context sampled for another model', async () => {
  const f = await scripted();

  try {
    await f.emit(item('item/completed', 'auto', 'ordinary-turn'), {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'native-thread',
        tokenUsage: {
          last: { totalTokens: 80 },
          total: { totalTokens: 80 },
          modelContextWindow: 100,
        },
      },
    });

    assert.equal(f.events.filter((e) => e.type === 'compacted').length, 1);
    assert.equal(await f.session.contextUsage(), 80);
    await f.session.selectModel('model-b');
    assert.equal(await f.session.contextUsage(), undefined);
    assert.equal(f.session.usage.contextWindow, undefined);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

test('Codex process closure settles a compact request that never started', async () => {
  const f = await scripted();
  const pending = await f.compact();
  await writeMarker(f.cwd, 'exit');

  assert.equal(
    (await within(pending.result, 2000, 'closed compaction')).status,
    'failed',
  );

  await close(f.session, f.cwd);
});

test('Codex automatic compaction ignores other threads, items and turns when clearing its activity', async () => {
  const f = await scripted();

  try {
    await f.emit(item('item/started', 'child', 'child-turn', 'child-thread'));
    assert.ok(!f.events.some((e) => e.type === 'compacting'));
    await f.emit(item('item/started', 'auto', 'ordinary-turn'));

    for (const other of [
      item('item/completed', 'auto', 'ordinary-turn', 'child-thread'),
      item('item/completed', 'other', 'ordinary-turn'),
      item('item/completed', 'auto', 'other-turn'),
      turn('turn/completed', 'other-turn'),
    ]) {
      await f.emit(other);

      assert.deepEqual(
        f.events
          .filter((e) => e.type === 'compacting')
          .map((e) => e.compacting),
        [true],
      );
    }

    await f.emit(item('item/completed', 'auto', 'ordinary-turn'));

    assert.deepEqual(
      f.events.filter((e) => e.type === 'compacting').map((e) => e.compacting),
      [true, false],
    );

    assert.equal(f.events.filter((e) => e.type === 'tool').length, 0);
  } finally {
    await writeMarker(f.cwd, 'exit');
    await close(f.session, f.cwd);
  }
});

for (const status of ['completed', 'interrupted', 'failed']) {
  test(`Codex clears automatic compaction when its turn ${status} without a completion item`, async () => {
    const f = await scripted();

    try {
      await f.emit(
        item('item/started', 'auto', 'ordinary-turn'),
        turn('turn/completed', 'ordinary-turn', status),
      );

      assert.deepEqual(
        f.events
          .filter((e) => e.type === 'compacting')
          .map((e) => e.compacting),
        [true, false],
      );

      assert.ok(!f.events.some((e) => e.type === 'compacted'));
    } finally {
      await writeMarker(f.cwd, 'exit');
      await close(f.session, f.cwd);
    }
  });
}

test('Codex clears automatic compaction when its process closes without a turn end', async () => {
  const f = await scripted();

  try {
    await f.emit(item('item/started', 'auto', 'ordinary-turn'));
    await writeMarker(f.cwd, 'exit');
    await f.received((event) => event.type === 'closed');
    assert.equal(f.session.closed, true);

    assert.deepEqual(
      f.events.filter((e) => e.type === 'compacting').map((e) => e.compacting),
      [true, false],
    );

    assert.ok(!f.events.some((e) => e.type === 'compacted'));
  } finally {
    await close(f.session, f.cwd);
  }
});

for (const [initial, usable] of [
  [272_000, 258_400],
  [600_000, 570_000],
] as const)
  test(`Codex continues once from ${initial} at maximum without replaying input`, async () => {
    const f = await growth({ initial });

    try {
      const { running } = await f.stall();
      await f.written('turn-2.json');
      const [reload] = f.reloads();
      assert.equal(f.reloads().length, 1);

      const { config, threadId } = reload!.params as {
        config: Record<string, unknown>;
        threadId: string;
      };

      assert.equal(threadId, 'native-thread');
      assert.equal(config.model_context_window, 872_000);
      assert.equal(config.model_auto_compact_token_limit, 400_000);
      assert.equal(f.session.usage.contextWindow, 828_400);
      assert.equal(f.session.info.contextWindow, undefined);
      assert.equal(f.session.info.grownFor, 'model-a');
      assert.deepEqual(f.writes, ['input', 'restored']);

      const second = f.starts()[1]!.params as {
        input: { type: string; text: string }[];
        additionalContext?: unknown;
      };

      assert.equal(second.additionalContext, undefined);
      assert.equal(second.input.length, 1);
      assert.match(second.input[0]!.text, /^restored rules\n\nContinue/);
      assert.doesNotMatch(second.input[0]!.text, /original work/);
      await f.emit(turn('turn/completed', 'turn-2'));
      const result = await running;
      assert.equal(result.text, 'first answer');
      assert.equal(result.final, 'first answer');
      assert.equal(result.status, 'completed');
      assert.equal(result.inputUnsent, undefined);
      assert.equal(result.familiarReportDelivery, 'consumed');
      await f.session.selectModel('model-a', 'high');
      const later = f.session.send('later');
      await f.written('turn-3.json');
      await f.emit(turn('turn/completed', 'turn-3'));
      assert.equal((await later).status, 'completed');
      assert.equal(f.reloads().length, 1);
      await f.session.selectModel('model-a', 'high', 'default');
      assert.equal(f.session.info.grownFor, undefined);
      assert.equal(f.session.usage.contextWindow, usable);
    } finally {
      await f.shutdown();
    }
  });

test('a second compaction loop fails the submitted send at maximum', async () => {
  const f = await growth();

  try {
    const { running } = await f.stall();
    await f.written('turn-2.json');

    await f.emit(
      ...['a', 'b', 'c'].map((id) => item('item/completed', id, 'turn-2')),
    );

    const result = await running;
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /compacted 3 times/);
    assert.equal(result.familiarReportDelivery, 'consumed');
    assert.equal(f.starts().length, 2);
    assert.equal(f.reloads().length, 1);
  } finally {
    await f.shutdown();
  }
});

for (const reason of ['no larger window', 'resume refused'] as const)
  test(`Codex keeps the stall failure with ${reason}`, async () => {
    const f = await growth(
      reason === 'no larger window' ? { maximum: 272_000 } : {},
    );

    try {
      if (reason === 'resume refused') await writeMarker(f.cwd, 'resume-fail');

      const { running } = await f.stall();
      const result = await running;
      assert.equal(result.status, 'failed');
      assert.match(result.error ?? '', /compacted 3 times/);
      assert.equal(f.starts().length, 1);
      assert.equal(f.session.info.grownFor, undefined);
      assert.equal(result.text, 'first answer');
      assert.equal(result.final, 'first answer');

      if (reason === 'resume refused')
        assert.match(result.error ?? '', /resume refused/);

      assert.equal(f.reloads().length, reason === 'no larger window' ? 0 : 1);
    } finally {
      await f.shutdown();
    }
  });

test.for(['thread/unsubscribe', 'thread/resume'] as const)(
  'Stop at %s keeps the restored subscription and any replayed usage',
  async (stage) => {
    const sent = Promise.withResolvers<RpcMessage>();

    const f = await growth({
      onClient: (message) => {
        if (message.method === stage) {
          f.child.stdout.pause();
          sent.resolve(message);
        }
      },
    });

    try {
      const { running } = await f.stall();
      const { id } = await sent.promise;

      if (stage === 'thread/resume')
        f.child.stdout.emit('data', chunk(...resumeUsage(id)));

      const stopped = f.session.interrupt();
      f.child.stdout.resume();
      await stopped;

      if (stage === 'thread/resume')
        assert.equal(await f.session.contextUsage(), 50);

      assert.equal((await running).status, 'interrupted');
      assert.equal(f.starts().length, 1);
      assert.equal(f.reloads().length, 1);
      assert.equal(f.session.usage.contextWindow, 828_400);
      const later = f.session.send('new prompt');
      await f.written('turn-2.json');
      await f.emit(turn('turn/completed', 'turn-2'));
      assert.equal((await later).status, 'completed');
      assert.equal(f.reloads().length, 1);
    } finally {
      await f.shutdown();
    }
  },
);

test('Stop releases a suspended recovery context read without a late write', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await growth();

  try {
    const { running } = await f.stall(async () => {
      entered.resolve();
      await release.promise;

      return {
        text: 'late context',
        written: () => assert.fail('late context sent'),
      };
    });

    await entered.promise;
    await f.session.interrupt();
    assert.equal((await running).status, 'interrupted');
    release.resolve();
    await f.emit();
    assert.equal(f.starts().length, 1);
  } finally {
    release.resolve();
    await f.shutdown();
  }
});

for (const when of ['before', 'immediately after'] as const)
  test(`a user stop ${when} guard completion prevents the replacement write`, async () => {
    const f = await growth({ hold: true });

    try {
      const { running } = await f.stall();
      const stop = when === 'before' ? f.session.interrupt() : undefined;

      const interrupt = f.calls.find(
        (call) => call.method === 'turn/interrupt',
      )!;

      f.child.stdout.emit(
        'data',
        chunk(
          { id: interrupt.id, result: {} },
          turn('turn/completed', 'turn-1', 'interrupted'),
        ),
      );

      await (stop ?? f.session.interrupt());
      assert.equal((await running).status, 'interrupted');
      assert.equal(f.starts().length, 1);
      assert.equal(f.reloads().length, 0);
    } finally {
      await f.shutdown();
    }
  });

test('a command still running when the guard stops the turn prevents growth', async () => {
  const f = await growth({ hold: true });

  try {
    const { running } = await f.stall();
    await f.emit(commandFrame('busy', 'another'));
    assert.equal(f.session.backgroundActive, true);
    await writeMarker(f.cwd, 'allow-interrupt');
    assert.match((await running).error ?? '', /compacted 3 times/);
    assert.equal(f.reloads().length, 0);
    assert.equal(f.starts().length, 1);
  } finally {
    await f.shutdown();
  }
});

test('reopening a grown Codex thread retains maximum without changing the manual choice', async () => {
  const f = await growth();

  try {
    const { running } = await f.stall();
    await f.written('turn-2.json');
    await f.emit(turn('turn/completed', 'turn-2'));
    await running;
    const { id, model, grownFor } = f.session.info;
    await f.shutdown();
    // the old fixture directory holds the previous process's exit and event markers.
    const cwd = await scratch('witch-codex-resume-');

    const resumed = await f.adapter.connect({
      cwd,
      executable: 'codex',
      resume: id,
      model,
      grownFor,
      contextWindow: 'default',
      automaticCompaction: true,
      onEvent: () => {},
      onProcess: async () => {},
      memoryDirectories: [],
    });

    try {
      const reload = f.reloads().at(-1)!.params as {
        config: Record<string, unknown>;
      };

      assert.equal(reload.config.model_context_window, 872_000);
      assert.equal(resumed.info.contextWindow, 'default');
      assert.equal(resumed.usage.contextWindow, 828_400);
      assert.equal(resumed.info.grownFor, model);
    } finally {
      await writeMarker(cwd, 'exit');
      await close(resumed, cwd);
    }
  } finally {
    if (!f.session.closed) await f.shutdown();
  }
});

test('a context steer during a pre-input loop cannot authorize continuation', async () => {
  const f = await growth();

  try {
    const running = f.session.send('new work', {
      recoverCompaction: () => ({
        current: () => true,
        build: async () => ({ text: 'context', written: () => {} }),
      }),
    });

    await f.written('turn-1.json');

    await f.emit(
      ...automatic('one'),
      userInput(
        null,
        'Witch context, sent again after the conversation compacted',
      ),
      ...automatic('two'),
      ...automatic('three'),
    );

    await f.written('interrupt.json');
    await writeMarker(f.cwd, 'allow-interrupt');
    assert.match((await running).error ?? '', /compacted 3 times/);
    assert.equal(f.reloads().length, 0);
    assert.equal(f.starts().length, 1);
  } finally {
    await f.shutdown();
  }
});

test('a stalled reload retires the connection without another start', async ({
  signal,
}) => {
  const sent = Promise.withResolvers<void>();

  const f = await growth({
    hold: true,
    onClient: ({ method }) => {
      if (method === 'thread/unsubscribe') {
        f.child.stdout.pause();
        sent.resolve();
      }
    },
  });

  try {
    const { running } = await f.stall();
    fakeTimers();
    await writeMarker(f.cwd, 'allow-interrupt');
    await unlessAborted(sent.promise, signal);
    await vi.advanceTimersByTimeAsync(stopWait);
    vi.useRealTimers();
    const result = await unlessAborted(running, signal);
    assert.match(result.error ?? '', /compacted 3 times/);
    await assert.rejects(f.session.send('too early'), /closed/);
    assert.equal(f.starts().length, 1);
  } finally {
    vi.useRealTimers();
    await f.shutdown();
  }
});

test('a pending model change can enable growth on a thread that was at maximum', async () => {
  const f = await growth({ hold: true });
  const pending = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();

  const settings = (model: string, effort: string) => ({
    method: 'thread/settings/updated',
    params: { threadId: 'native-thread', threadSettings: { model, effort } },
  });

  try {
    await f.emit(settings('model-b', 'low'));
    const { running } = await f.stall();

    const saved = vi
      .spyOn(f.session['settings'], 'saved', 'get')
      .mockImplementationOnce(() => {
        read.resolve();

        return pending.promise;
      });

    await writeMarker(f.cwd, 'allow-interrupt');
    await read.promise;
    assert.equal(f.reloads().length, 0);
    saved.mockRestore();
    await f.emit(settings('model-a', 'high'));
    f.session.info.effort = 'high';
    pending.resolve();
    await f.written('turn-2.json');
    assert.equal((f.starts()[1]!.params as { effort?: string }).effort, 'high');
    assert.equal(f.session.info.grownFor, 'model-a');

    await f.emit(
      output('turn-2', 'second answer'),
      turn('turn/completed', 'turn-2'),
    );

    const result = await running;
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'first answer\n\nsecond answer');
    assert.equal(result.final, 'second answer');
  } finally {
    pending.resolve();
    await f.shutdown();
  }
});

test('Stop during settings save leaves the subscription and process intact', async () => {
  const f = await growth({ hold: true });
  const pending = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();

  try {
    const { running } = await f.stall();

    vi.spyOn(f.session['settings'], 'saved', 'get').mockImplementationOnce(
      () => {
        read.resolve();

        return pending.promise;
      },
    );

    await writeMarker(f.cwd, 'allow-interrupt');
    await read.promise;
    await within(f.session.interrupt(), 2000, 'cancel pending settings wait');
    assert.equal((await running).status, 'interrupted');
    pending.resolve();
    await f.emit();
    assert.equal(f.session.closed, false);
    assert.equal(f.unsubscribed(), false);
    assert.equal(f.starts().length, 1);
  } finally {
    pending.resolve();
    await f.shutdown();
  }
});

test('a cross-model rollback restores the grown capacity separately from Default', async () => {
  const f = await growth();

  try {
    await f.session.selectModel('model-a', undefined, 'default');
    const { running } = await f.stall();
    await f.written('turn-2.json');
    await f.emit(turn('turn/completed', 'turn-2'));
    await running;
    await f.session.selectModel('model-b', 'high');
    assert.equal(f.session.info.grownFor, undefined);
    assert.equal(f.session.usage.contextWindow, 258400);
    await f.session.selectModel('model-a', 'low', 'default', true);
    assert.equal(f.session.info.grownFor, 'model-a');
    assert.equal(f.session.info.contextWindow, 'default');
    assert.equal(f.session.usage.contextWindow, 828400);

    const { config } = f.reloads().at(-1)!.params as {
      config: Record<string, unknown>;
    };

    assert.equal(config.model_context_window, 872000);
  } finally {
    await f.shutdown();
  }
});

for (const action of [
  'cancel',
  'timeout',
  'answer',
  'receipt',
  'review',
] as const)
  test(`permission discovery before growth keeps the thread on ${action}`, async ({
    signal,
  }) => {
    const pending = Promise.withResolvers<RpcMessage>();
    let hold = false;
    let arrived = false;

    const f = await growth({
      hold: true,
      autoReview: true,
      hasResult: async () => arrived && action === 'receipt',
      waitingForReview: () => arrived && action === 'review',
      onClient(message) {
        if (hold && message.method === 'permissionProfile/list')
          pending.resolve(message);
      },
    });

    try {
      const { running } = await f.stall();

      await writeFile(
        join(f.cwd, 'permissions.json'),
        JSON.stringify({ mute: ['permissionProfile/list'] }),
      );

      hold = true;
      fakeTimers();
      await writeMarker(f.cwd, 'allow-interrupt');
      const read = await unlessAborted(pending.promise, signal);
      await vi.advanceTimersByTimeAsync(stopWait);
      assert.equal(f.unsubscribed(), false);

      if (action === 'cancel') await f.session.interrupt();

      if (action === 'review' || action === 'receipt')
        await writeMarker(f.cwd, 'resume-fail');

      arrived = true;

      if (action === 'timeout')
        await vi.advanceTimersByTimeAsync(10000 - stopWait);
      else
        f.child.stdout.emit(
          'data',
          chunk({
            id: read.id,
            result: { data: [{ id: ':workspace', allowed: true }] },
          }),
        );

      vi.useRealTimers();

      if (action === 'cancel' || action === 'receipt' || action === 'review') {
        const result = await unlessAborted(running, signal);

        assert.equal(
          result.status,
          action === 'receipt' ? 'failed' : 'interrupted',
        );

        assert.equal(result.familiarReportDelivery, 'consumed');

        if (action === 'cancel') await f.emit();

        assert.equal(f.unsubscribed(), false);
        assert.equal(f.starts().length, 1);
      } else {
        await f.written('turn-2.json');
        const params = f.reloads()[0]!.params as { approvalsReviewer?: string };

        assert.equal(
          params.approvalsReviewer,
          action === 'timeout' ? undefined : 'auto_review',
        );

        await f.emit(turn('turn/completed', 'turn-2'));
        assert.equal((await running).status, 'completed');
      }

      assert.equal(f.session.closed, false);
    } finally {
      vi.useRealTimers();
      await f.shutdown();
    }
  });

test('a written feedback result prevents permission discovery and reload after a stall', async () => {
  const f = await growth({ autoReview: true, hasResult: async () => true });

  const permissions = () =>
    f.calls.filter((c) => c.method === 'permissionProfile/list').length;

  try {
    await writeMarker(f.cwd, 'resume-fail');
    const before = permissions();
    const { running } = await f.stall();
    const result = await running;
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /compacted 3 times/);
    assert.equal(result.text, 'first answer');
    assert.equal(result.final, 'first answer');
    assert.equal(result.familiarReportDelivery, 'consumed');
    assert.equal(result.inputUnsent, undefined);
    assert.equal(permissions(), before);
    assert.equal(f.unsubscribed(), false);
    assert.equal(f.reloads().length, 0);
    assert.equal(f.starts().length, 1);
    assert.equal(f.session.closed, false);
  } finally {
    await f.shutdown();
  }
});

test('a refused shrink keeps growth until the next send applies Default', async (t) => {
  const f = await growth();
  t.onTestFinished(() => f.shutdown());
  await f.session.selectModel('model-a', undefined, 'default');
  const { running } = await f.stall();
  await f.written('turn-2.json');
  await f.emit(turn('turn/completed', 'turn-2'));
  await running;
  const fail = join(f.cwd, 'resume-fail');
  await writeMarker(f.cwd, 'resume-fail');

  await assert.rejects(
    f.session.selectModel('model-a', undefined, 'default'),
    /resume refused/,
  );

  assert.equal(f.session.info.grownFor, 'model-a');
  assert.equal(f.session.usage.contextWindow, 828400);
  await rename(fail, join(f.cwd, 'refused'));
  const retry = f.session.send('retry');
  await f.written('turn-3.json');
  assert.equal(f.session.info.grownFor, undefined);
  assert.equal(f.session.usage.contextWindow, 258400);
  await f.emit(turn('turn/completed', 'turn-3'));
  assert.equal((await retry).status, 'completed');
});
