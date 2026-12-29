import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { ClaudeAdapter } from '../../../src/agents/claude/adapter.js';
import { CodexAdapter } from '../../../src/agents/codex/adapter.js';
import {
  CodexAccount,
  probeAccountUsage,
  rateLimits,
} from '../../../src/agents/codex/limits.js';
import {
  createTurn,
  requestInterrupt,
} from '../../../src/agents/codex/input.js';
import { JsonRpc } from '../../../src/agents/codex/json-rpc.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import { scratch } from '../../fixtures/scratch.js';
import { settled, within } from '../../fixtures/within.js';

function server(ignoreTerm = false) {
  return spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../fixtures/rpc-server.mjs', import.meta.url)),
      ...(ignoreTerm ? ['--ignore-term'] : []),
    ],
    { cwd: tmpdir(), stdio: 'pipe' },
  );
}

test('a synchronous write error rejects its request and clears the deadline', async () => {
  const rpc = new JsonRpc(server());
  const failure = new Error('cannot serialize');

  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timers = vi.getTimerCount();

    const params = {
      toJSON() {
        throw failure;
      },
    };

    const result = rpc.request('hold', params, {
      deadline: { milliseconds: 30, message: 'late' },
    });

    await assert.rejects(result, (error) => error === failure);
    assert.equal(vi.getTimerCount(), timers);
  } finally {
    vi.useRealTimers();
    await rpc.close();
  }
});

test('ended stdin skips writes while pending replies still reach strict RPC', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);

  try {
    const pending = rpc.request('hold', {});
    child.stdin.end();
    const write = vi.spyOn(child.stdin, 'write');
    const onWrite = vi.fn();
    rpc.notify('initialized');
    rpc.respond(91, {});
    rpc.reject(92, 'unsupported');

    await assert.rejects(
      rpc.request('thread/read', {}, { onWrite }),
      /input has ended/,
    );

    assert.equal(write.mock.calls.length, 0);
    assert.equal(onWrite.mock.calls.length, 0);
    child.stdout.emit('data', '{"id":1,"result":"late"}\n');
    assert.equal(await pending, 'late');
  } finally {
    await rpc.close();
  }
});

test('a familiar still checks stdout after a completed turn loses stdin', async () => {
  const child = server();
  const kill = vi.spyOn(child, 'kill');
  const failure = vi.fn();
  const inputClosed = vi.fn();

  const rpc = new JsonRpc(child, true, {
    onSignal: vi.fn(),
    onFailure: failure,
    onInputClosed: inputClosed,
  });

  const protocol = vi.fn();
  rpc.onProtocolError = protocol;

  try {
    rpc.drainOnBrokenPipe = true;
    const pending = assert.rejects(rpc.request('hold', {}), /write EPIPE/);
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    child.stdin.emit('error', error);
    await pending;
    assert.equal(inputClosed.mock.calls.length, 1);
    await assert.rejects(rpc.request('hold', {}), error);
    child.stdout.emit('data', '{"id":1,"result":{}}\n');
    assert.equal(kill.mock.calls.length, 0);
    assert.equal(failure.mock.calls.length, 0);
    child.stdout.emit('data', 'invalid JSON\n');
    assert.equal(protocol.mock.calls.length, 1);
    assert.ok(protocol.mock.calls[0]![0] instanceof SyntaxError);
    assert.deepEqual(failure.mock.calls, protocol.mock.calls);
  } finally {
    await rpc.close();
  }
});

test('a fatal frame suppresses later notifications in the same chunk', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const messages: RpcMessage[] = [];
  rpc.onMessage = (message) => messages.push(message);
  const failed = Promise.withResolvers<Error>();
  rpc.onExit = failed.resolve;

  try {
    child.stdout.emit('data', 'not json\n{"method":"after"}\n');
    assert.ok((await failed.promise) instanceof SyntaxError);
    assert.deepEqual(messages, []);
  } finally {
    await rpc.close();
  }
});

test('Codex emits only the balance reported by the native update or reply', async ({
  onTestFinished,
}) => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const account = new CodexAccount();
  const credits = { hasCredits: true, unlimited: false };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  onTestFinished(() => clock.mockRestore());

  try {
    const update = account.update({ credits: { ...credits, balance: '10' } });
    assert.deepEqual(update?.creditBalance, { amount: '10', observedAt: 1000 });
    clock.mockReturnValue(2000);

    for (const sparse of [credits, { ...credits, balance: null }]) {
      const reading = account.update({ credits: sparse });
      assert.ok(reading);
      assert.equal(Object.hasOwn(reading, 'creditBalance'), false);
    }

    const read = account.read(rpc);
    clock.mockReturnValue(3000);

    child.stdout.emit(
      'data',
      JSON.stringify({
        id: 1,
        result: { rateLimits: { credits: { ...credits, balance: '21' } } },
      }) + '\n',
    );

    assert.deepEqual((await read)?.creditBalance, {
      amount: '21',
      requestStartedAt: 2000,
      observedAt: 3000,
    });
  } finally {
    await rpc.close();
  }
});

test('credit flags and access delivered while a read is pending outrank its reply, which keeps its own balance', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const account = new CodexAccount();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);

  try {
    const read = account.read(rpc);
    clock.mockReturnValue(2000);

    account.update({
      credits: { hasCredits: true, unlimited: false, balance: '15' },
      spendControlReached: true,
    });

    clock.mockReturnValue(3000);

    child.stdout.emit(
      'data',
      JSON.stringify({
        id: 1,
        result: {
          rateLimits: {
            credits: { hasCredits: true, unlimited: true, balance: '40' },
            spendControlReached: false,
            rateLimitReachedType: null,
          },
        },
      }) + '\n',
    );

    const result = await read;

    assert.deepEqual(result?.creditBalance, {
      amount: '40',
      requestStartedAt: 1000,
      observedAt: 3000,
    });

    assert.deepEqual(result.funding, {
      kind: 'credits',
      available: true,
      unlimited: false,
      observedAt: 2000,
    });

    assert.deepEqual(result.creditAccess, {
      state: 'unavailable',
      observedAt: 2000,
    });
  } finally {
    await rpc.close();
  }
});

test('a sparse notification after an account switch updates the new account in wire order', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const account = new CodexAccount();
  const credits = { hasCredits: true, unlimited: false };
  account.update({ credits: { ...credits, balance: '1' } }, true, 'old');
  let notified;

  rpc.onMessage = ({ params }) => {
    notified = account.update(
      z.object({ rateLimits }).parse(params).rateLimits,
    );
  };

  try {
    const reading = account.read(rpc);

    const frames = [
      {
        id: 1,
        result: {
          accountId: 'new',
          ordinaryUsageAllowed: true,
          rateLimits: {
            credits: { ...credits, balance: '21' },
            primary: { usedPercent: 75 },
          },
        },
      },
      {
        method: 'account/rateLimits/updated',
        params: {
          rateLimits: {
            primary: { usedPercent: 92, windowDurationMins: 30 },
            credits,
            spendControlReached: true,
          },
        },
      },
    ];

    child.stdout.emit(
      'data',
      frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n',
    );

    const latest = await reading;
    assert.ok(latest);
    const { creditBalance, ...metadata } = latest;
    assert.deepEqual(notified, metadata);
    assert.equal(latest.identity, 'new:codex');
    assert.equal(latest.ordinaryUsage?.allowed, true);
    assert.equal(latest.creditAccess?.state, 'unavailable');
    assert.equal(creditBalance?.amount, '21');

    assert.deepEqual(
      latest.limits.map(({ window, percent }) => [window, percent]),
      [['30M', 92]],
    );

    const probe = probeAccountUsage(rpc, latest);

    child.stdout.emit(
      'data',
      '{"id":2,"result":{"accountId":"new","rateLimits":{"primary":{"usedPercent":7,"windowDurationMins":60}}}}\n',
    );

    const probed = await probe;
    assert.equal(Object.hasOwn(probed, 'creditBalance'), false);

    assert.deepEqual(
      probed.limits.map(({ window, percent }) => [window, percent]),
      [['1H', 7]],
    );

    const funded = probeAccountUsage(rpc, probed);

    child.stdout.emit(
      'data',
      '{"id":3,"result":{"accountId":"new","rateLimits":{"credits":{"hasCredits":true,"unlimited":false,"balance":"9"}}}}\n',
    );

    assert.equal((await funded).creditBalance?.amount, '9');
  } finally {
    await rpc.close();
  }
});

test('a sparse update during an initial read keeps reply metadata and newer usage', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const account = new CodexAccount();
  const reset = Math.floor(Date.now() / 1000) + 120;
  const credits = { hasCredits: true, unlimited: false };

  try {
    const read = account.read(rpc);
    account.update({ primary: { usedPercent: 84 }, credits });

    child.stdout.emit(
      'data',
      JSON.stringify({
        id: 1,
        result: {
          rateLimits: {
            primary: {
              usedPercent: 20,
              windowDurationMins: 60,
              resetsAt: reset,
            },
            credits: { ...credits, balance: '17' },
          },
        },
      }) + '\n',
    );

    const result = await read;
    assert.equal(result?.limits[0]?.window, '1H');
    assert.equal(result.limits[0]?.percent, 84);
    assert.equal(result.limits[0]?.resetsAt, reset);
    assert.equal(result.creditBalance?.amount, '17');
  } finally {
    await rpc.close();
  }
});

test('a probe replacing a native slot keeps a slot-less window that shares the new label', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const legacy = { window: '7D', percent: 100, observedAt: 1 };

  try {
    const probe = probeAccountUsage(rpc, {
      limits: [
        { slot: 'primary', window: '1H', percent: 40, observedAt: 1 },
        legacy,
      ],
    });

    child.stdout.emit(
      'data',
      JSON.stringify({
        id: 1,
        result: {
          rateLimits: {
            primary: { usedPercent: 10, windowDurationMins: 10080 },
          },
        },
      }) + '\n',
    );

    assert.deepEqual(
      (await probe).limits.map(({ slot, window, percent }) => [
        slot,
        window,
        percent,
      ]),
      [
        ['primary', '7D', 10],
        [undefined, '7D', 100],
      ],
    );
  } finally {
    await rpc.close();
  }
});

test('rolling updates preserve metadata only for the same window and refresh reported credit flags', ({
  onTestFinished,
}) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  onTestFinished(() => clock.mockRestore());
  const account = new CodexAccount();
  const credits = { hasCredits: false, unlimited: true, balance: null };

  account.update(
    {
      primary: { windowDurationMins: 30, usedPercent: 10, resetsAt: 120 },
      secondary: { windowDurationMins: 60, usedPercent: 20, resetsAt: 240 },
      credits,
    },
    true,
  );

  clock.mockReturnValue(2000);

  const updated = account.update({
    primary: { usedPercent: 55 },
    secondary: { usedPercent: 60, resetsAt: null },
    credits,
  })!;

  assert.deepEqual(updated.limits, [
    {
      slot: 'primary',
      window: '30M',
      percent: 55,
      resetsAt: 120,
      observedAt: 2000,
    },
    {
      slot: 'secondary',
      window: '1H',
      percent: 60,
      resetsAt: 240,
      observedAt: 2000,
    },
  ]);

  assert.equal(updated.funding?.observedAt, 2000);
  clock.mockReturnValue(121000);

  assert.equal(
    account.update({ primary: { usedPercent: 5 } })?.limits[0]?.resetsAt,
    undefined,
  );

  const replaced = account.update({
    primary: { usedPercent: 7, windowDurationMins: 15 },
  })!;

  assert.equal(replaced.limits[0]?.resetsAt, undefined);
});

test('a timed-out optional account read permits one late reply on a strict connection', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const errors: Error[] = [];
  rpc.onProtocolError = (error) => errors.push(error);

  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const account = new CodexAccount();
    const timeout = assert.rejects(account.read(rpc), /account read timed out/);
    await vi.advanceTimersByTimeAsync(30_000);
    await timeout;
    vi.useRealTimers();
    const reply = Buffer.from('{"id":1,"result":{}}\n');
    await write(child, rpc, reply);
    assert.equal(errors.length, 0);
    const retry = account.read(rpc);

    await write(
      child,
      rpc,
      Buffer.from(
        '{"id":2,"result":{"rateLimits":{},"ordinaryUsageAllowed":false}}\n',
      ),
    );

    assert.equal((await retry)?.ordinaryUsage?.allowed, false);
    await write(child, rpc, reply);
    assert.equal(errors.length, 1);
  } finally {
    vi.useRealTimers();
    await rpc.close();
  }
});

test('a deadline that ends with a promise drops the request and permits one late reply on a strict connection', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const errors: Error[] = [];
  rpc.onProtocolError = (error) => errors.push(error);
  const ended = Promise.withResolvers<void>();
  const accept = vi.fn();

  try {
    const request = rpc.request(
      'hold',
      {},
      {
        accept,
        deadline: {
          until: ended.promise,
          message: 'gave up',
          optionalReply: true,
        },
      },
    );

    ended.resolve();
    await assert.rejects(within(request, 2000, 'expiry'), /gave up/);
    const reply = '{"id":1,"result":{}}\n';
    child.stdout.emit('data', reply);
    assert.equal(accept.mock.calls.length, 0);
    assert.equal(errors.length, 0);
    child.stdout.emit('data', reply);
    assert.equal(errors.length, 1);
  } finally {
    await rpc.close();
  }
});

test('a promise deadline that settles after the reply leaves no late-reply allowance', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const errors: Error[] = [];
  rpc.onProtocolError = (error) => errors.push(error);
  const ended = Promise.withResolvers<void>();

  try {
    const request = rpc.request(
      'hold',
      {},
      {
        deadline: {
          until: ended.promise,
          message: 'gave up',
          optionalReply: true,
        },
      },
    );

    const reply = '{"id":1,"result":{"ok":true}}\n';
    child.stdout.emit('data', reply);
    assert.deepEqual(await request, { ok: true });
    ended.resolve();
    await ended.promise;
    child.stdout.emit('data', reply);
    assert.equal(errors.length, 1);
  } finally {
    await rpc.close();
  }
});

test('an interrupt Codex never answers expires when its turn ends, and a strict connection ignores the late reply', async () => {
  const child = server();
  const rpc = new JsonRpc(child, true);
  const errors: Error[] = [];
  rpc.onProtocolError = (error) => errors.push(error);

  try {
    const held = { ...createTurn(), id: 'turn-1' };
    const asked = requestInterrupt(rpc, 'native-thread', held);
    held.finished.resolve({ status: 'completed', text: '' });
    await within(asked, 2000, 'the unanswered interrupt');
    assert.equal(held.interruptRequest, undefined);
    child.stdout.emit('data', '{"id":1,"result":{}}\n');
    assert.equal(errors.length, 0);
  } finally {
    await rpc.close();
  }
});

test('RPC close escalates an unresponsive child and rejects pending requests once', async () => {
  const child = server(true);
  const rpc = new JsonRpc(child);
  let exits = 0;

  rpc.onExit = () => {
    exits++;
  };

  try {
    await write(child, rpc, Buffer.from('{"method":"ready"}\n'));
    const rejected = assert.rejects(rpc.request('hold', {}), /exited/);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const kill = vi.spyOn(child, 'kill');
    const started = performance.now();
    const first = rpc.close({ deadline: started + 1200 });
    const second = rpc.close({ deadline: started + 4000 });
    await vi.advanceTimersByTimeAsync(199);
    assert.deepEqual(kill.mock.calls, [['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(kill.mock.calls, [['SIGTERM'], ['SIGKILL']]);
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    await rejected;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(exits, 1);
  } finally {
    vi.useRealTimers();

    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await rpc.close();
  }
});

test('RPC close waits for exit but reports no escalation when SIGKILL was not delivered', async () => {
  const child = server(true);
  const sent: NodeJS.Signals[] = [];

  const rpc = new JsonRpc(child, true, {
    onSignal: (signal) => sent.push(signal),
    onFailure: assert.fail,
    onInputClosed: assert.fail,
  });

  try {
    await write(child, rpc, Buffer.from('{"method":"ready"}\n'));
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const kill = child.kill.bind(child);

    vi.spyOn(child, 'kill').mockImplementation((signal) => {
      if (signal !== 'SIGKILL') return kill(signal);

      // the process exits before the wrapper can signal it, but Node hasn't delivered close yet.
      process.kill(child.pid!, 'SIGKILL');

      return false;
    });

    const closing = rpc.close({ deadline: performance.now() + 1200 });
    await vi.advanceTimersByTimeAsync(200);
    assert.equal(await closing, false);
    assert.deepEqual(sent, ['SIGTERM']);
    assert.equal(child.signalCode, 'SIGKILL');
  } finally {
    vi.useRealTimers();

    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await rpc.close();
  }
});

test('RPC restart closure retains the existing SIGTERM policy', async () => {
  const child = server(true);
  const rpc = new JsonRpc(child);
  let stopped = false;

  try {
    await write(child, rpc, Buffer.from('{"method":"ready"}\n'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const kill = vi.spyOn(child, 'kill');

    const closing = rpc
      .close({ restart: true, deadline: performance.now() + 50 })
      .then((escalated) => {
        stopped = true;

        return escalated;
      });

    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    assert.equal(stopped, false);
    assert.deepEqual(kill.mock.calls, [['SIGTERM']]);
    child.kill('SIGKILL');

    assert.equal(
      await within(closing, 2000, 'test-owned restart cleanup'),
      false,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await rpc.close();
  }
});

/** waits for each chunk to arrive so pipe buffering cannot hide a split. */
async function write(
  child: ReturnType<typeof server>,
  rpc: JsonRpc,
  bytes: Buffer,
) {
  const received = once(child.stdout, 'data');
  rpc.notify('write', { bytes: [...bytes] });
  await within(received, 2000, 'the output chunk');
}

test('preserves Unicode separators across fragmented UTF-8 messages', async () => {
  const child = server();
  const rpc = new JsonRpc(child);
  const messages: RpcMessage[] = [];
  rpc.onMessage = (message) => messages.push(message);
  const text = String.fromCodePoint(0x2028, 0x2029, 0x1f600);

  const frames = Buffer.from(
    `${JSON.stringify({ method: 'text', params: { text } })}\n` +
      `${JSON.stringify({ id: 1, result: { text: `reply ${text}` } })}\r\n` +
      `${JSON.stringify({ method: 'after', params: { value: 'last' } })}\n`,
  );

  const first = frames.indexOf(Buffer.from(String.fromCodePoint(0x2028))) + 1;
  const second = frames.indexOf(Buffer.from(String.fromCodePoint(0x1f600))) + 2;
  const reply = rpc.request('hold', {});
  void reply.catch(() => {});

  try {
    await write(child, rpc, frames.subarray(0, first));
    assert.deepEqual(messages, []);
    await write(child, rpc, frames.subarray(first, second));
    assert.deepEqual(messages, []);
    await write(child, rpc, frames.subarray(second));

    assert.deepEqual(await within(reply, 2000, 'the reply'), {
      text: `reply ${text}`,
    });

    assert.deepEqual(messages, [
      { method: 'text', params: { text } },
      { method: 'after', params: { value: 'last' } },
    ]);

    const next = rpc.request('hold', {});
    void next.catch(() => {});
    await write(child, rpc, Buffer.from('{"id":2,"result":"continued"}\n'));
    assert.equal(await within(next, 2000, 'the next reply'), 'continued');
  } finally {
    await rpc.close();
  }
});

test('reads a final reply without a newline when stdout ends', async () => {
  const child = server();
  const rpc = new JsonRpc(child);
  const reply = rpc.request('hold', {});
  const isSettled = settled(reply);

  try {
    await write(child, rpc, Buffer.from('{"id":1,"result":"final"}'));
    assert.equal(isSettled(), false);
    rpc.notify('end', {});
    assert.equal(await within(reply, 2000, 'the final reply'), 'final');
  } finally {
    await rpc.close();
  }
});

test('rejects a truncated reply when stdout ends', async () => {
  const child = server();
  const rpc = new JsonRpc(child);
  const rejected = assert.rejects(rpc.request('hold', {}), SyntaxError);

  try {
    await write(child, rpc, Buffer.from('{"id":1,"result":"partial'));
    rpc.notify('end', {});
    await within(rejected, 2000, 'the truncated reply');
    await within(once(child, 'close'), 2000, 'the failed agent');
    assert.equal(child.signalCode, 'SIGTERM');
  } finally {
    await rpc.close();
  }
});

test('pairs out-of-order replies with the original request', async () => {
  const rpc = new JsonRpc(server());

  try {
    const first = rpc.request('reverse', { value: 'first' });
    const second = rpc.request('reverse', { value: 'second' });

    assert.deepEqual(await Promise.all([first, second]), [
      { value: 'first' },
      { value: 'second' },
    ]);
  } finally {
    await rpc.close();
  }
});

test('returns the approval response to the native request id', async () => {
  const rpc = new JsonRpc(server());

  const observed = new Promise<unknown>((resolve, reject) => {
    rpc.onExit = reject;

    rpc.onMessage = (message) => {
      if (message.method === 'approve') {
        assert.deepEqual(message.params, { command: 'touch file' });
        rpc.respond(message.id!, { decision: 'decline' });
      } else if (message.method === 'approved') resolve(message.params);
    };
  });

  try {
    rpc.notify('approval', {});
    assert.deepEqual(await observed, { decision: 'decline' });
  } finally {
    await rpc.close();
  }
});

test('rejects pending requests with the native diagnostic when its process exits', async () => {
  const rpc = new JsonRpc(server());
  const pending = rpc.request('hold', {});
  rpc.notify('exit', {});
  await assert.rejects(pending, /exited.*7.*Native configuration is invalid/);
  await rpc.close();
});

test('a garbage line from the agent kills it', async () => {
  const child = server();
  const rpc = new JsonRpc(child);

  try {
    rpc.notify('garbage', {});
    await within(once(child, 'exit'), 1000, 'the agent exit');
  } finally {
    child.kill('SIGKILL');
    await rpc.close();
  }
});

for (const adapter of [new CodexAdapter(), new ClaudeAdapter()]) {
  test(`${adapter.label} refuses a missing executable before starting or reporting a process`, async () => {
    const cwd = await scratch('witch-missing-');
    const reports: (number | undefined)[] = [];

    await within(
      assert.rejects(
        adapter.connect({
          cwd,
          executable: `/nonexistent/witch-${adapter.id}`,
          memoryDirectories: [],
          onEvent: () => {},
          onProcess: async (pid) => {
            reports.push(pid);
          },
        }),
        /Native executable not found/,
      ),
      2000,
      'connect',
    );

    assert.deepEqual(reports, []);
  });
}

test('a failed spawn whose process report rejects at once signals no one', async () => {
  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(new URL('../../fixtures/failed-spawn.ts', import.meta.url)),
    ],
    { cwd: tmpdir(), detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
  );

  let output = '';

  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });

  const [code, signal] = (await once(child, 'exit')) as [
    number | null,
    NodeJS.Signals | null,
  ];

  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(output, 'rejected\n');
});
