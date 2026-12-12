import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test, vi } from 'vitest';
import {
  NativeStop,
  NativeStopTimeout,
  signalGroup,
} from '../../../src/agents/shutdown.js';
import {
  runCommand,
  streamCommand,
} from '../../../src/core/repository/command.js';
import type { ProcessIdentity } from '../../../src/core/state.js';
import {
  identifyProcess,
  processTable,
  ps,
} from '../../../src/persistence/process.js';
import type { ProcessRow } from '../../../src/persistence/process.js';
import type * as Process from '../../../src/persistence/process.js';
import { quote } from '../../../src/shell.js';
import { holdPs, killRecorded } from '../../fixtures/processes.js';
import { scratch } from '../../fixtures/scratch.js';
import {
  settled,
  unlessAborted,
  until,
  within,
} from '../../fixtures/within.js';

vi.mock('../../../src/persistence/process.js', { spy: true });

vi.mock('node:timers/promises', async (original) => {
  const native = await original<{ setTimeout: typeof delay }>();

  return { ...native, setTimeout: vi.fn(native.setTimeout) };
});

vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  const native = await original<typeof ChildProcess>();
  const execute = promisify(native.execFile);

  const wrapped = Object.assign(native.execFile.bind(null), {
    [promisify.custom]: vi.fn(execute),
  });

  return { ...native, execFile: wrapped, spawn: vi.fn(native.spawn) };
});

/** Node owns execFile's private timeout. deliver its signal after both diagnostic streams are ready. */
function nativeTimeout() {
  const execute = vi.mocked(promisify(execFile));
  const native = execute.getMockImplementation()!;

  execute.mockImplementationOnce((...args) => {
    const [file, argv, options] = args as [
      string,
      string[],
      { timeout: number; killSignal?: NodeJS.Signals },
    ];

    assert.equal(options.timeout, 1500);
    const result = native(file, argv, { ...options, timeout: 0 });
    const { child } = result;

    void Promise.all([
      once(child.stdout!, 'data'),
      once(child.stderr!, 'data'),
    ]).then(() => child.kill(options.killSignal));

    return result;
  });
}

const actual = await vi.importActual<typeof Process>(
  '../../../src/persistence/process.js',
);

for (const cancellable of [false, true])
  test(`commands preserve cwd, arguments and environment in returned output (cancellable: ${cancellable})`, async () => {
    const directory = await scratch('witch-command-');
    const prompt = process.env.GIT_TERMINAL_PROMPT === '0' ? '1' : '0';

    const result = await runCommand(
      process.execPath,
      [
        '-e',
        'console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1), gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT }))',
        'first',
        'second',
      ],
      {
        cwd: directory,
        timeout: 5000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: prompt },
        ...(cancellable ? { signal: new AbortController().signal } : {}),
      },
    );

    assert.deepEqual(JSON.parse(result.stdout), {
      cwd: directory,
      args: ['first', 'second'],
      gitTerminalPrompt: prompt,
    });
  });

test('a cancelled command cannot start another checkout mutation', async () => {
  const cwd = await scratch('witch-command-');
  const signal = AbortSignal.abort();
  const execute = vi.mocked(promisify(execFile));
  execute.mockClear();
  vi.mocked(spawn).mockClear();

  await assert.rejects(
    runCommand(
      process.execPath,
      ['-e', "require('node:fs').writeFileSync('mutation', 'ran')"],
      { cwd, timeout: 5000, signal },
    ),
    { name: 'AbortError' },
  );

  assert.equal(execute.mock.calls.length, 0);
  assert.equal(vi.mocked(spawn).mock.calls.length, 0);
  await assert.rejects(readFile(join(cwd, 'mutation')), { code: 'ENOENT' });
});

test('a cancellable command counts bytes across stream chunks', async () => {
  const cwd = await scratch('witch-command-');

  await assert.rejects(
    runCommand(
      process.execPath,
      ['-e', "process.stdout.write('é'.repeat(65537))"],
      {
        cwd,
        timeout: 5000,
        signal: new AbortController().signal,
        maxBuffer: 64 * 1024 + 1,
      },
    ),
    {
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      message: /stdout maxBuffer length exceeded/,
    },
  );
});

test('a cancellable command counts bytes before decoding malformed UTF-8', async () => {
  const cwd = await scratch('witch-command-');

  const { stdout } = await runCommand(
    process.execPath,
    ['-e', 'process.stdout.write(Buffer.alloc(16, 255))'],
    {
      cwd,
      timeout: 5000,
      signal: new AbortController().signal,
      maxBuffer: 16,
    },
  );

  assert.equal(stdout, '�'.repeat(16));
});

for (const killSignal of [undefined, 'SIGTERM'] as const) {
  test(`native timeout failures retain their output and metadata (${killSignal ?? 'default signal'})`, async () => {
    const cwd = await scratch('witch-command-');
    nativeTimeout();

    await assert.rejects(
      runCommand(
        process.execPath,
        [
          '-e',
          "process.stdout.write('stdout marker'); process.stderr.write('stderr marker'); setTimeout(() => process.exit(29), 10000)",
        ],
        { cwd, timeout: 1500, ...(killSignal ? { killSignal } : {}) },
      ),
      {
        message: /^Timed out after 1500 ms: Command failed:/,
        killed: true,
        code: null,
        signal: killSignal ?? 'SIGKILL',
        stdout: 'stdout marker',
        stderr: 'stderr marker',
      },
    );
  });
}

test('timeout failures remain labeled when the child handles SIGTERM', async () => {
  const cwd = await scratch('witch-command-');
  nativeTimeout();

  await assert.rejects(
    runCommand(
      process.execPath,
      [
        '-e',
        "process.on('SIGTERM', () => process.exit(23)); process.stdout.write('ready'); process.stderr.write('handled stderr'); setTimeout(() => process.exit(29), 10000)",
      ],
      { cwd, timeout: 1500, killSignal: 'SIGTERM' },
    ),
    {
      message: /^Timed out after 1500 ms: Command failed:/,
      killed: true,
      code: 23,
      signal: null,
      stdout: 'ready',
      stderr: 'handled stderr',
    },
  );
});

for (const cancellable of [false, true])
  test(`other command failures keep their native diagnostics (cancellable: ${cancellable})`, async () => {
    const cwd = await scratch('witch-command-');

    const nonzeroExit =
      "process.stdout.write('ordinary stdout'); process.stderr.write('ordinary stderr'); process.exit(23)";

    for (const [command, script, fields] of [
      [
        process.execPath,
        "process.kill(process.pid, 'SIGTERM')",
        {
          message: /^Command failed: .+ -e process\.kill\(/,
          code: null,
          signal: 'SIGTERM',
          killed: false,
        },
      ],
      [
        process.execPath,
        "process.stdout.write('x'.repeat(1100000)); setTimeout(() => process.exit(29), 10000)",
        {
          message: /^stdout maxBuffer length exceeded/,
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        },
      ],
      [
        process.execPath,
        nonzeroExit,
        {
          message: `Command failed: ${process.execPath} -e ${nonzeroExit}\nordinary stderr`,
          code: 23,
          killed: false,
          stdout: 'ordinary stdout',
          stderr: 'ordinary stderr',
        },
      ],
      [
        join(cwd, 'missing'),
        '',
        { message: /^spawn .+missing ENOENT$/, code: 'ENOENT' },
      ],
    ] as const) {
      await assert.rejects(
        runCommand(command, ['-e', script], {
          cwd,
          timeout: 5000,
          ...(cancellable ? { signal: new AbortController().signal } : {}),
        }),
        fields,
      );
    }
  });

/** a zombie doesn't count, since `kill(pid, 0)` still answers for one on Linux. */
const running = async (pid: number) =>
  (await ps('stat=', [pid])).some((state) => !state.trim().startsWith('Z'));

/** starts a descendant that leaves the group and keeps the command's pipes, then waits for its pid file. */
const outside = (before = '') =>
  `perl -MPOSIX -e '${before}setsid; open my $f, ">", "outside.tmp"; print $f $$; close $f; rename "outside.tmp", "outside.pid"; sleep 30' & until [ -s outside.pid ]; do sleep 0.05; done`;

/**
 * runs a shell script that writes `leader.pid` last and exits, recording every group signal with its answer. the
 * script names what it leaves behind in `outside.pid` and `member.pid`. with `exits` off, the script writes
 * `leader.pid` itself and keeps running. `lost` group kills are recorded and never delivered.
 */
async function left(
  script: string,
  {
    timeout = 0,
    exits = true,
    lost = 0,
    killSignal,
  }: {
    timeout?: number;
    exits?: boolean;
    lost?: number;
    killSignal?: NodeJS.Signals;
  } = {},
) {
  const cwd = await scratch('witch-command-');
  const kill = process.kill.bind(process);
  const sent: [group: number, signal: unknown, answer: string][] = [];
  let ownedGroup: number | undefined = undefined;

  const spy = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid: number, signal?: string | number) => {
      if (pid >= 0) return kill(pid, signal);

      if (-pid === ownedGroup && signal === 'SIGKILL' && lost-- > 0) {
        sent.push([-pid, signal, 'lost']);

        return true;
      }

      try {
        kill(pid, signal);
        sent.push([-pid, signal, 'ok']);

        return true;
      } catch (error) {
        sent.push([-pid, signal, (error as NodeJS.ErrnoException).code!]);

        throw error;
      }
    });

  const controller = new AbortController();

  const run = runCommand('sh', ['-c', `${script}; echo $$ > leader.pid`], {
    cwd,
    timeout,
    signal: controller.signal,
    ...(killSignal ? { killSignal } : {}),
  });

  // a failed wait below must not leave the rejection unhandled
  run.catch(() => {});

  const pid = (name: string): number | undefined => {
    try {
      return (
        Number(readFileSync(join(cwd, `${name}.pid`), 'utf8')) || undefined
      );
    } catch {
      return undefined;
    }
  };

  const stragglers = new Map<string, ProcessIdentity>();

  try {
    await until(`the command to ${exits ? 'exit' : 'start'}`, async () => {
      const leader = pid('leader');

      for (const name of ['outside', 'member']) {
        const child = pid(name);

        if (child === undefined || stragglers.has(name)) continue;

        const identity = await identifyProcess(child);

        if (identity) stragglers.set(name, identity);
      }

      return leader !== undefined && (await running(leader)) !== exits;
    });
  } catch (error) {
    await close();

    throw error;
  }

  const group = pid('leader')!;
  ownedGroup = group;

  async function close() {
    try {
      // abort handles the leader, whose pid can be reused after it exits.
      await Promise.all(Array.from(stragglers.values(), killRecorded));
    } finally {
      try {
        controller.abort();

        await unlessAborted(
          run.catch(() => {}),
          AbortSignal.timeout(15_000),
        );
      } finally {
        spy.mockRestore();
      }
    }
  }

  return {
    cwd,
    run,
    pid,
    outside: stragglers.get('outside'),
    abort: (reason?: unknown) => controller.abort(reason),
    /** the signals sent to the command's group, each with its answer. */
    signals: () =>
      sent
        .filter(([named]) => named === group)
        .map(([, signal, answer]) => `${String(signal)} ${answer}`),
    close,
  };
}

const probesOnly = (signals: string[]) =>
  assert.deepEqual(
    signals.filter((signal) => !signal.startsWith('0 ')),
    [],
  );

for (const trigger of ['abort', 'timeout'] as const)
  test(`a group that emptied at the command's exit is never signalled by a later ${trigger}`, async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({
      toFake:
        trigger === 'timeout'
          ? ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']
          : ['setInterval', 'clearInterval'],
    });

    onTestFinished(() => {
      vi.useRealTimers();
    });

    const command = await left(
      outside(),
      trigger === 'timeout' ? { timeout: 2000 } : {},
    );

    try {
      await until('the empty group probe', () =>
        command.signals().includes('0 ESRCH'),
      );

      if (trigger === 'abort') command.abort();
      else {
        await vi.advanceTimersByTimeAsync(2000);
        vi.useRealTimers();
      }

      await assert.rejects(
        within(command.run, 15_000, 'the stopped command'),
        trigger === 'abort'
          ? { name: 'AbortError' }
          : { message: /^Timed out after 2000 ms: / },
      );

      probesOnly(command.signals());
    } finally {
      vi.useRealTimers();
      await command.close();
    }
  });

test('a command timeout stops a running leader and its group member', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const command = await left(
      'sleep 30 & echo $! > member.pid; echo $$ > leader.pid; wait',
      {
        exits: false,
        timeout: 2000,
      },
    );

    try {
      const member = command.pid('member')!;
      assert.equal(await running(member), true);
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();

      await assert.rejects(
        within(command.run, 15_000, 'the timed-out command'),
        {
          message: /^Timed out after 2000 ms: /,
          signal: 'SIGKILL',
        },
      );

      assert.equal(await running(member), false);
    } finally {
      vi.useRealTimers();
      await command.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

test("an abort after the command's exit still kills what stayed in its group", async () => {
  const command = await left('sleep 30 & echo $! > member.pid');

  try {
    const member = command.pid('member')!;
    assert.equal(await running(member), true);
    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.ok(command.signals().includes('SIGKILL ok'));
    await until('the member to stop', async () => !(await running(member)));
  } finally {
    await command.close();
  }
});

test("a group that empties after the command's exit is forgotten", async () => {
  const command = await left(
    `${outside()}; (until [ -e gate ]; do sleep 0.02; done) & echo $! > member.pid`,
  );

  try {
    await until('a probe to find the member', () =>
      command.signals().includes('0 ok'),
    );

    await writeFile(join(command.cwd, 'gate'), '');

    await until('a probe to find the group empty', () =>
      command.signals().includes('0 ESRCH'),
    );

    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    probesOnly(command.signals());
  } finally {
    await command.close();
  }
});

/** the member's parent leaves the group without reaping it, so the group keeps answering after the kill. */
const unreaped = () =>
  outside(
    'my $c = fork; if (!$c) { exec "sleep", "30" } open my $m, ">", "member.pid"; print $m $c; close $m; ',
  );

test('a stopped command returns while its killed member is unreaped', async () => {
  const command = await left(unreaped());

  try {
    const member = command.pid('member')!;
    assert.equal(await running(member), true);
    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.equal(await running(member), false);
    assert.equal(await running(command.pid('outside')!), true);
  } finally {
    await command.close();
  }
});

test.runIf(process.platform === 'darwin')(
  'a stopped command ends its group and returns while every ps is stopped',
  async () => {
    const command = await left('sleep 30 & echo $! > member.pid', { lost: 1 });
    const member = command.pid('member')!;

    try {
      const hold = holdPs();

      try {
        command.abort();

        await assert.rejects(
          within(command.run, 15_000, 'the stopped command'),
          {
            name: 'AbortError',
          },
        );

        assert.deepEqual(
          command
            .signals()
            .filter((signal) => signal.startsWith('SIGKILL'))
            .slice(0, 2),
          ['SIGKILL lost', 'SIGKILL ok'],
        );

        assert.equal(hold.held.length, 0);
      } finally {
        await hold.release();
      }

      assert.equal(await running(member), false);
    } finally {
      await command.close();
    }
  },
);

test('a stopped command waits out a slow listing of its group', async () => {
  const command = await left(unreaped());
  let listings = 0;
  const slow = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();

  vi.mocked(processTable).mockImplementation(async (options) => {
    if (listings++) return actual.processTable(options);

    entered.resolve();

    if (options?.timeout && options.timeout > 0 && options.timeout <= 1500)
      throw new Error(
        `The process table didn't answer within ${options.timeout / 1000} s.`,
      );

    await slow.promise;

    return actual.processTable(options);
  });

  try {
    const member = command.pid('member')!;
    const done = settled(command.run);

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
    });

    vi.mocked(delay).mockImplementation(promisify(setTimeout));
    command.abort();

    await unlessAborted(
      Promise.race([entered.promise, command.run]),
      AbortSignal.timeout(15_000),
    );

    await vi.advanceTimersByTimeAsync(1500);
    assert.equal(done(), false);
    vi.mocked(delay).mockReset();
    vi.useRealTimers();
    slow.resolve();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.equal(listings, 1);
    assert.equal(await running(member), false);
  } finally {
    vi.mocked(delay).mockReset();
    vi.useRealTimers();
    slow.resolve();
    vi.mocked(processTable).mockImplementation(actual.processTable);
    await command.close();
  }
});

/** lets the group change before its listing times out. */
function failListing(during: () => Promise<void> = async () => {}) {
  let listings = 0;

  vi.mocked(processTable).mockImplementation(async () => {
    listings++;
    await during();

    throw new Error("The process table didn't answer within 10 s.");
  });

  return () => listings;
}

test('a stopped command whose group listing fails returns once its killed member is reaped', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  onTestFinished(() => {
    vi.useRealTimers();
  });

  const command = await left(unreaped());
  let outsideKilled = false;

  // wait for the system reaper to collect the orphaned member before failing the listing.
  const listings = failListing(async () => {
    outsideKilled = await killRecorded(command.outside);

    await until(
      'the member to be reaped',
      () => !signalGroup(command.pid('leader')!, 0),
    );
  });

  try {
    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.equal(outsideKilled, true);
    assert.equal(listings(), 1);
  } finally {
    vi.mocked(processTable).mockImplementation(actual.processTable);
    await command.close();
  }
});

test('a stopped command whose group listing fails keeps the failure while its killed member is unreaped', async () => {
  const command = await left(unreaped());
  const listings = failListing();

  try {
    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      message: "The process table didn't answer within 10 s.",
    });

    assert.equal(listings(), 1);
    assert.equal(await running(command.pid('outside')!), true);
  } finally {
    vi.mocked(processTable).mockImplementation(actual.processTable);
    await command.close();
  }
});

async function stopAtDeadline(
  command: Awaited<ReturnType<typeof left>>,
  ready?: Promise<void>,
) {
  const listing =
    ready &&
    unlessAborted(
      Promise.race([ready, command.run]),
      AbortSignal.timeout(15_000),
    );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    vi.advanceTimersByTime(1000);
    const done = settled(command.run);
    command.abort(new NativeStop({ deadline: performance.now() + 300 }));
    await listing;
    await vi.advanceTimersByTimeAsync(299);
    assert.equal(done(), false);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(done(), true);
    await assert.rejects(command.run, NativeStopTimeout);
  } finally {
    vi.useRealTimers();
  }
}

test("a stopped command fails at the caller's stop deadline while its group listing hangs", async () => {
  const command = await left(unreaped());
  // settles in cleanup, so the released command's group watch ends with the test
  const hung = Promise.withResolvers<ProcessRow[]>();
  const listed = Promise.withResolvers<void>();

  vi.mocked(processTable).mockImplementation(async () => {
    listed.resolve();

    return hung.promise;
  });

  try {
    await stopAtDeadline(command, listed.promise);
  } finally {
    hung.resolve([]);
    vi.mocked(processTable).mockImplementation(actual.processTable);
    await command.close();
  }
});

test('a command released at its stop deadline still stops its group when the leader exits later', async () => {
  const command = await left(
    `${outside()}; sleep 30 & echo $! > member.pid; echo $$ > leader.pid; wait`,
    { exits: false, lost: 1 },
  );

  const hung = Promise.withResolvers<ProcessRow[]>();
  vi.mocked(processTable).mockImplementation(async () => hung.promise);

  try {
    const leader = await identifyProcess(command.pid('leader')!);
    await stopAtDeadline(command);
    const sent = command.signals().length;
    assert.equal(await killRecorded(leader), true);

    await until('a group kill after the late exit', () =>
      command.signals().slice(sent).includes('SIGKILL ok'),
    );

    const member = command.pid('member')!;
    await until('the member to stop', async () => !(await running(member)));
  } finally {
    hung.resolve([]);
    vi.mocked(processTable).mockImplementation(actual.processTable);
    await command.close();
  }
});

test('a command stopped while it runs returns though a descendant outside its group holds its pipes', async () => {
  const command = await left(`${outside()}; echo $$ > leader.pid; sleep 30`, {
    exits: false,
  });

  try {
    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.ok(command.signals().includes('SIGKILL ok'));
    assert.equal(await running(command.pid('outside')!), true);
  } finally {
    await command.close();
  }
});

test('a streaming command releases a read held open by a descendant at the shared stop deadline', async () => {
  const controller = new AbortController();
  const child = `process.stdout.write(JSON.stringify({ leader: +process.argv[1], descendant: process.pid }) + '\\n'); setInterval(() => {}, 0x7fffffff);`;

  const leader = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}, String(process.pid)], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit'],
    });
    process.stdin.resume();
  `;

  const stream = streamCommand(process.execPath, ['-e', leader], {
    cwd: await scratch('witch-stream-command-'),
    timeout: 60_000,
    signal: controller.signal,
  });

  const ready = Promise.withResolvers<{ leader: number; descendant: number }>();

  const read = (async () => {
    let report = '';

    for await (const chunk of stream.output) {
      report += chunk.toString();

      if (report.endsWith('\n')) ready.resolve(JSON.parse(report));
    }
  })();

  const completed = assert.rejects(stream.finished, NativeStopTimeout);

  const readClosed = assert.rejects(read, {
    code: 'ERR_STREAM_PREMATURE_CLOSE',
  });

  const pids = await ready.promise;
  const kill = process.kill.bind(process);

  const signals = vi
    .spyOn(process, 'kill')
    .mockImplementation((pid, signal) =>
      pid === -pids.leader && signal === 'SIGKILL' ? true : kill(pid, signal),
    );

  try {
    controller.abort(new NativeStop({ deadline: performance.now() }));
    await Promise.all([completed, readClosed]);
    assert.equal(await running(pids.descendant), true);
  } finally {
    signals.mockRestore();
    kill(pids.leader, 'SIGKILL');
    kill(pids.descendant, 'SIGKILL');

    await until(
      'the test process group to exit',
      async () =>
        !(await running(pids.leader)) && !(await running(pids.descendant)),
    );
  }
});

test('a stopped command keeps killing a group that outlives the first kill', async () => {
  const command = await left('sleep 30 & echo $! > member.pid', { lost: 1 });

  try {
    command.abort();

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.deepEqual(
      command
        .signals()
        .filter((signal) => signal.startsWith('SIGKILL'))
        .slice(0, 2),
      ['SIGKILL lost', 'SIGKILL ok'],
    );
  } finally {
    await command.close();
  }
});

test('a command stopped with SIGTERM signals its group only with SIGTERM and waits for a member finishing its work', async () => {
  const member = `const fs = require('node:fs'); process.on('SIGTERM', () => { if (fs.existsSync('release')) { fs.writeFileSync('member.done', ''); process.exit(0); } }); fs.writeFileSync('member.pid', String(process.pid)); setInterval(() => {}, 1000);`;

  const command = await left(
    `${quote(process.execPath)} -e ${quote(member)} & until [ -s member.pid ]; do sleep 0.05; done`,
    { killSignal: 'SIGTERM' },
  );

  const listed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  const table = vi.mocked(processTable);

  table
    .mockImplementationOnce(async (options) => {
      const rows = await actual.processTable(options);

      assert.ok(
        rows.some((row) => row.pid === command.pid('member') && !row.zombie),
      );

      listed.resolve();
      await release.promise;

      return rows;
    })
    .mockImplementationOnce(async (options) => {
      checked.resolve();

      return actual.processTable(options);
    });

  const clock = vi.spyOn(Date, 'now');

  try {
    const done = settled(command.run);
    command.abort();

    await within(
      Promise.race([listed.promise, command.run]),
      15_000,
      'the live member listing',
    );

    await until(
      'a second TERM',
      () =>
        command.signals().filter((signal) => signal === 'SIGTERM ok').length >
        1,
    );

    clock.mockReturnValue(Date.now() + 3500);
    release.resolve();

    await within(
      Promise.race([checked.promise, command.run]),
      15_000,
      'the next listing',
    );

    assert.equal(done(), false);
    await writeFile(join(command.cwd, 'release'), '');

    await assert.rejects(within(command.run, 15_000, 'the stopped command'), {
      name: 'AbortError',
    });

    assert.equal(await running(command.pid('member')!), false);
    assert.equal(readFileSync(join(command.cwd, 'member.done'), 'utf8'), '');

    const signals = command
      .signals()
      .filter((signal) => !signal.startsWith('0 '));

    assert.ok(signals.every((signal) => signal.startsWith('SIGTERM ')));
  } finally {
    clock.mockRestore();
    release.resolve();
    table.mockImplementation(actual.processTable);
    await command.close();
  }
});
