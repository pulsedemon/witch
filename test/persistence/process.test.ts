import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test, vi } from 'vitest';
import { promisify } from 'node:util';
import type { ProcessIdentity } from '../../src/core/state.js';
import {
  bootSession,
  identifyProcess,
  identifyProcesses,
  processArguments,
  processesWithEnvironment,
  ps,
  runs,
  settleBefore,
  stopLeftProcesses,
  terminateBefore,
} from '../../src/persistence/process.js';
import { countProbes } from '../fixtures/probes.js';
import { within } from '../fixtures/within.js';
import { pollOnExit, seenExited } from '../fixtures/processes.js';

test('only an exact environment entry identifies a process, even when argv contains the entry', async (t) => {
  const entry = 'WITCH_FAMILIAR_RUN=expected';

  const children = ['expected', 'expected-other'].map((run) =>
    spawn(process.execPath, ['-e', 'process.stdin.resume()', '--', entry], {
      env: { WITCH_FAMILIAR_RUN: run, OTHER: entry },
    }),
  );

  const closed = children.map((child) => once(child, 'close'));

  t.onTestFinished(async () => {
    for (const child of children) child.kill();

    await Promise.all(closed);
  });

  await Promise.all(children.map((child) => once(child, 'spawn')));
  const pids = children.map((child) => child.pid!);

  assert.deepEqual(
    await processesWithEnvironment(pids, entry, 30_000),
    new Set([pids[0]]),
  );
});

test('process arguments preserve boundaries and omit exited processes', async (t) => {
  const args = [
    '-e',
    'setInterval(() => {}, 1000)',
    '--',
    'two words',
    '',
    ' --daemon ',
    '雪\nline',
    '--batch',
    '',
  ];

  const child = spawn(process.execPath, args, {
    stdio: 'ignore',
    env: { ...process.env, WITCH_ARGUMENTS_PROBE: 'must stay out of argv' },
  });

  const ended = once(child, 'close');

  const empty = spawn('/bin/sleep', ['30'], {
    argv0: '',
    stdio: 'ignore',
    env: { WITCH_ARGUMENTS_PROBE: 'must stay out of argv' },
  });

  const emptyEnded = once(empty, 'close');

  t.onTestFinished(async () => {
    child.kill();
    empty.kill();
    await ended;
    await emptyEnded;
  });

  await Promise.all([once(child, 'spawn'), once(empty, 'spawn')]);

  assert.deepEqual(
    await processArguments([child.pid!, empty.pid!]),
    new Map([
      [child.pid!, [process.execPath, ...args]],
      [empty.pid!, ['', '30']],
    ]),
  );

  child.kill();
  await ended;
  assert.deepEqual(await processArguments([child.pid!]), new Map());
  assert.deepEqual(await processArguments([]), new Map());
});

test('a failed ps listing of every process rejects rather than listing none', async () => {
  // an unknown keyword exits 1, as a listed pid that is gone does
  await assert.rejects(ps('bogus='), { code: 1 });
});

test('boot identity comes from the native boot session', async () => {
  const expected =
    process.platform === 'linux'
      ? await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
      : (
          await promisify(execFile)('/usr/sbin/sysctl', [
            '-n',
            'kern.bootsessionuuid',
          ])
        ).stdout;

  assert.equal(await bootSession(), expected.trim());
});

test('process identities preserve native start strings across a batch', async (t) => {
  const live = spawn('/bin/sleep', ['30']);
  const ended = once(live, 'close');

  t.onTestFinished(async () => {
    live.kill();
    await ended;
  });

  await once(live, 'spawn');
  const exited = spawn(process.execPath, ['-e', '']);
  await once(exited, 'close');
  const expected = new Map<number, ProcessIdentity>();

  for (const pid of [live.pid!, process.pid]) {
    const { stdout } = await promisify(execFile)(
      '/bin/ps',
      ['-p', String(pid), '-o', 'lstart='],
      {
        env: {
          ...process.env,
          LC_ALL: undefined,
          LC_TIME: 'C',
          LC_NUMERIC: 'C',
          TZ: 'UTC',
        },
      },
    );

    expected.set(pid, { pid, started: stdout.trim() });
  }

  const batch = await countProbes(() =>
    identifyProcesses([live.pid!, exited.pid!, process.pid, live.pid!]),
  );

  // two or more pids read the kernel on macOS, because a multi-pid `ps -p` reads the whole table, which one blocked process stalls
  assert.deepEqual(
    batch,
    process.platform === 'linux'
      ? { value: expected, ps: 1, kernel: 0, perl: 0, git: 0, sh: 0 }
      : { value: expected, ps: 0, kernel: 1, perl: 0, git: 0, sh: 0 },
  );

  // the batch included this process, so later reads answer it without a probe
  assert.deepEqual(await countProbes(() => identifyProcesses([process.pid])), {
    value: new Map([[process.pid, expected.get(process.pid)!]]),
    ps: 0,
    kernel: 0,
    perl: 0,
    git: 0,
    sh: 0,
  });

  assert.deepEqual(
    await countProbes(() => identifyProcesses([live.pid!, process.pid])),
    { value: expected, ps: 1, kernel: 0, perl: 0, git: 0, sh: 0 },
  );

  assert.deepEqual(await identifyProcess(live.pid!), expected.get(live.pid!));
  assert.equal(await identifyProcess(exited.pid!), undefined);

  assert.deepEqual(await countProbes(() => identifyProcesses([exited.pid!])), {
    value: new Map(),
    ps: 1,
    kernel: 0,
    perl: 0,
    git: 0,
    sh: 0,
  });

  assert.deepEqual(await countProbes(() => identifyProcesses([])), {
    value: new Map(),
    ps: 0,
    kernel: 0,
    perl: 0,
    git: 0,
    sh: 0,
  });
});

test('a left process that refuses to stop still lets the others stop, then fails', async () => {
  const start = async (script: string) => {
    const child = spawn(process.execPath, ['-e', script]);
    await once(child.stdout, 'data');

    return child;
  };

  const stubborn = await start(
    "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 60_000);",
  );

  const usage = await start(
    "console.log('ready'); setTimeout(() => {}, 60_000);",
  );

  // a wall clock that keeps stepping back must not stretch the 5 s wait
  const now = Date.now();
  let steps = 0;

  const clock = vi
    .spyOn(Date, 'now')
    .mockImplementation(() => now - ++steps * 1000);

  try {
    const identities = {
      process: await identifyProcess(stubborn.pid!),
      usageProcess: await identifyProcess(usage.pid!),
    };

    const exited = once(usage, 'exit');
    // the stop's own lookup, not just the exit, so Witch has counted it stopped before the step
    const seen = seenExited(usage.pid!, exited);
    pollOnExit(exited);
    vi.useFakeTimers({ toFake: ['performance'] });
    const signalled = Promise.withResolvers<void>();
    const signal = process.kill.bind(process);

    // the stubborn process's wait starts in the turn after its SIGTERM
    vi.spyOn(process, 'kill').mockImplementation((pid, sent) => {
      const delivered = signal(pid, sent);

      if (pid === stubborn.pid && sent === 'SIGTERM')
        setImmediate(signalled.resolve);

      return delivered;
    });

    const stopping = stopLeftProcesses(identities);
    await within(seen, 10_000, 'the usage process stopping');
    await within(signalled.promise, 10_000, 'the stubborn process signalled');
    vi.advanceTimersByTime(5000);

    await assert.rejects(
      within(stopping, 3000, 'the bounded stop'),
      /has not stopped/,
    );
  } finally {
    clock.mockRestore();
    stubborn.kill('SIGKILL');
    usage.kill('SIGKILL');
  }
});

test('a stop counts a process gone before its signal as stopped, and rejects one it may not signal', async () => {
  const identity = { pid: 2 ** 22, started: 'never read' };
  const kill = vi.spyOn(process, 'kill');

  try {
    for (const code of ['ESRCH', 'EPERM'])
      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code });
      });

    assert.equal(
      await terminateBefore(identity, performance.now() + 1000),
      true,
    );

    await assert.rejects(terminateBefore(identity, performance.now() + 1000), {
      code: 'EPERM',
    });
  } finally {
    kill.mockRestore();
  }
});

test('a lookup or stop that reaches its deadline acts on nothing', async (t) => {
  assert.equal(
    await settleBefore(Promise.resolve(true), performance.now() - 1),
    undefined,
  );

  const live = spawn('/bin/sleep', ['30']);
  const ended = once(live, 'close');

  t.onTestFinished(async () => {
    live.kill('SIGKILL');
    await ended;
  });

  await once(live, 'spawn');
  const identity = (await identifyProcess(live.pid!))!;
  const kill = vi.spyOn(process, 'kill');
  assert.equal(await terminateBefore(identity, performance.now() - 1), false);
  assert.equal(kill.mock.calls.length, 0);
  assert.ok(await runs(identity));
});
