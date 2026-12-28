import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test, vi } from 'vitest';
import { CodexCommands } from '../../../src/agents/codex/commands.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import { close, fixture } from '../../fixtures/codex-adapter.js';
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

const item = (
  method: string,
  id: string,
  turnId = 'compact-1',
  threadId = 'native-thread',
  type = 'contextCompaction',
  kind?: string,
): RpcMessage => ({
  method,
  params: { threadId, turnId, item: { id, type, ...(kind && { kind }) } },
});

const automatic = (id: string) => [
  item('item/started', id, 'turn-1'),
  item('item/completed', id, 'turn-1'),
];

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
