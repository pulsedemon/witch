import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test, vi } from 'vitest';
import {
  identifyProcesses,
  lstart,
  membershipQuery,
  processArguments,
  processCommands,
  processTable,
  ps,
  runs,
  settleBefore,
} from '../../src/persistence/process.js';
import type { ProcessRow } from '../../src/persistence/process.js';
import { scratchProbeTimeout } from '../../src/persistence/scratch-usage.js';
import { preloaded } from '../fixtures/perl.js';
import { countProbes } from '../fixtures/probes.js';
import {
  expireProbe,
  useProbeClock,
  waitForProbe,
} from '../fixtures/probe-clock.js';
import {
  holdPs,
  pauseProbe,
  unparseableTableRow,
} from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { settled, within } from '../fixtures/within.js';

vi.mock('node:child_process', async (original) =>
  (await import('../fixtures/probe-clock.js')).clockedProbes(original),
);

const darwin = process.platform === 'darwin';
const run = promisify(execFile);

const psEnvironment = {
  ...process.env,
  LC_ALL: undefined,
  LC_TIME: 'C',
  LC_NUMERIC: 'C',
  TZ: 'UTC',
};

const columns = 'pid=,ppid=,pgid=,uid=,stat=,lstart=,ucomm=';

/** `ps`'s own row for each listed pid, which is the oracle for the kernel's. */
async function psRows(pids?: number[]): Promise<ProcessRow[]> {
  // ps -A, or -p with several pids, reads the whole table, which a blocked process stalls
  const { stdout } = await within(
    run(
      '/bin/ps',
      [...(pids ? ['-p', pids.join(',')] : ['-A']), '-o', columns],
      {
        env: psEnvironment,
        maxBuffer: 64 << 20,
        timeout: scratchProbeTimeout,
        killSignal: 'SIGKILL',
      },
    ).catch((error: { code?: number; stderr?: string }) => {
      // ps exits 1 without a diagnostic when none of the listed pids exists
      if (pids && error.code === 1 && error.stderr === '')
        return { stdout: '' };

      throw error;
    }),
    scratchProbeTimeout,
    'the ps oracle',
  );

  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [, pid, ppid, pgid, uid, state, started, name] =
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\w+ \w+ +\d+ [\d:]+ \d+)\s+(.+?)\s*$/.exec(
          line,
        )!;

      return {
        pid: Number(pid),
        ppid: Number(ppid),
        pgid: Number(pgid),
        uid: Number(uid),
        started: started!,
        name: name!,
        zombie: state!.startsWith('Z'),
        leadsSession: state!.includes('s'),
      };
    });
}

/** ps prints a newline and a tab as octal escapes, where the kernel read yields a space and the tab. */
const decoded = (text: string) =>
  text.replace(/\\012/g, ' ').replace(/\\011/g, '\t');

/** `ps -E`'s command text with its environment for a pid, as the line `processCommands` yields. */
async function psCommand(pid: number): Promise<string | undefined> {
  const { stdout } = await run(
    '/bin/ps',
    ['-E', '-p', String(pid), '-o', 'pid=,command='],
    { env: psEnvironment, maxBuffer: 64 << 20 },
  ).catch((error: { code?: number; stderr?: string }) => {
    if (error.code === 1 && error.stderr === '') return { stdout: '' };

    throw error;
  });

  const line = stdout.replace(/\n$/, '');

  return line ? decoded(line.replace(/^\s+/, '')) : undefined;
}

/** children the test starts: a session leader, a plain child and a zombie. */
async function fixtures(cleanup: (stop: () => void) => void) {
  const spawned: ChildProcess[] = [];

  cleanup(() => {
    for (const child of spawned) child.kill('SIGKILL');
  });

  const leader = spawn('/bin/sleep', ['30'], {
    detached: true,
    stdio: 'ignore',
  });

  const plain = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });

  // the parent never reaps its child, which leaves a zombie, and says so once SIGCHLD shows the child has exited
  const parent = spawn(
    '/usr/bin/perl',
    [
      '-e',
      'use POSIX; $| = 1; sigprocmask(SIG_BLOCK, POSIX::SigSet->new(SIGCHLD)); $SIG{CHLD} = sub {}; my $p = fork; exit 0 if !$p; sigsuspend(POSIX::SigSet->new()); print "$p\\n"; sleep 60;',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );

  spawned.push(leader, plain, parent);
  const [output] = (await once(parent.stdout!, 'data')) as [Buffer];
  const zombie = Number(output.toString());

  return {
    leader: leader.pid!,
    plain: plain.pid!,
    zombie,
    parent: parent.pid!,
  };
}

test('a start reads as ps lstart in UTC, its day padded with a space', () => {
  assert.equal(
    lstart(Date.UTC(2026, 11, 17, 3, 4, 5) / 1000),
    'Thu Dec 17 03:04:05 2026',
  );

  assert.equal(
    lstart(Date.UTC(2026, 0, 7, 23, 59, 9) / 1000),
    'Wed Jan  7 23:59:09 2026',
  );

  // every month, and seven days in a row for every weekday, named as toUTCString names them
  const starts = [
    ...Array.from({ length: 12 }, (_, month) => Date.UTC(2026, month, 28)),
    ...Array.from({ length: 7 }, (_, day) => Date.UTC(2026, 5, 1 + day)),
  ];

  for (const start of starts) {
    const [weekday, day, month, year] = new Date(start)
      .toUTCString()
      .split(/,? /);

    assert.equal(
      lstart(start / 1000),
      `${weekday} ${month} ${String(Number(day)).padStart(2)} 00:00:00 ${year}`,
    );
  }
});

test('a pid-filtered ps read distinguishes missing processes from invalid columns', async () => {
  const exited = spawn('/usr/bin/true', [], { stdio: 'ignore' });
  await once(exited, 'close');
  assert.deepEqual(await ps('pid=', [exited.pid!]), []);
  await assert.rejects(ps('bogus=', [process.pid]), { code: 1, stderr: /\S/ });
  const empty = await countProbes(() => ps('pid=', []));
  assert.deepEqual(empty.value, []);
  assert.equal(empty.ps, 0);
});

test('a zombie keeps its identity but no longer runs', async (t) => {
  const { plain, zombie } = await fixtures(t.onTestFinished);
  const identities = await identifyProcesses([plain, zombie]);
  const live = identities.get(plain);
  const dead = identities.get(zombie);
  assert.ok(live && dead);
  assert.equal(await runs(live), true);
  assert.equal(await runs({ ...live, started: 'another start' }), false);
  assert.equal(await runs(dead), false);
});

test('an early timer wakeup leaves a fractional deadline open until the clock reaches it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const work = Promise.withResolvers<string>();
  const reading = settleBefore(work.promise, 2.9);
  const expired = settleBefore(new Promise<never>(() => {}), 2.9);
  const done = settled(expired);
  now.mockReturnValue(2.5);
  await vi.advanceTimersByTimeAsync(3);
  assert.equal(done(), false);
  work.resolve('on time');
  assert.equal(await reading, 'on time');
  now.mockReturnValue(3);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(done(), true);
  assert.equal(await expired, undefined);
  assert.equal(vi.getTimerCount(), 0);
});

test.runIf(darwin)(
  'a kernel read that outlasts its timeout is killed, and a table read reports it unanswered',
  async (t) => {
    useProbeClock();

    const killed = async (
      name: string,
      read: (timeout: number) => Promise<unknown>,
      error: object,
    ) => {
      const paused = pauseProbe((child) => child.spawnfile === '/usr/bin/perl');
      t.onTestFinished(paused.close);

      try {
        const rejected = assert.rejects(read(100), error);
        const child = await waitForProbe(paused.started, rejected, name);
        const closed = once(child, 'close');
        await expireProbe(child, 100);
        await rejected;
        await closed;
        assert.equal(child.signalCode, 'SIGKILL');
      } finally {
        await paused.close();
      }
    };

    await killed('process table read', (timeout) => processTable({ timeout }), {
      message: "The process table didn't answer within 0.1 s.",
    });

    await killed(
      'process commands read',
      (timeout) => processCommands(undefined, { timeout }),
      {
        message: "Process commands didn't answer within 0.1 s.",
      },
    );

    // two pids, so the read goes to the kernel rather than ps -p. coordination reads a timeout from this shape
    await killed(
      'batch identity read',
      (timeout) => identifyProcesses([1, process.ppid], { timeout }),
      {
        killed: true,
        signal: 'SIGKILL',
      },
    );
  },
);

test('a timed table read rejects at its timeout while its reader never closes', async () => {
  const reader = darwin ? '/usr/bin/perl' : '/bin/ps';

  const stalls = async (
    read: (timeout: number) => Promise<unknown>,
    message: string,
  ) => {
    const paused = pauseProbe((child) => child.spawnfile === reader);

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });

    try {
      // execFile kills on its own real timer, which this test never reaches, so the read can't close
      const reading = read(10_000);
      const rejected = assert.rejects(reading, { message });
      const done = settled(reading);
      await waitForProbe(paused.started, reading, 'the stalled reader');
      await vi.advanceTimersByTimeAsync(9_999);
      assert.equal(done(), false);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      assert.equal(paused.ended, false);
    } finally {
      vi.useRealTimers();
      await paused.close();
    }
  };

  await stalls(
    (timeout) => processTable({ timeout }),
    "The process table didn't answer within 10 s.",
  );

  await stalls(
    (timeout) => processCommands(undefined, { timeout }),
    "Process commands didn't answer within 10 s.",
  );
});

test.runIf(darwin && process.getuid!() !== 0)(
  'the commands read names a process whose arguments the kernel refuses in parentheses',
  async () => {
    assert.deepEqual(await processCommands([1]), ['1 (launchd)']);
  },
);

test.runIf(darwin)(
  'the kernel arguments reads skip a process tearing down, which returns EIO',
  async (t) => {
    const tearing = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const other = spawn('/bin/sleep', ['31'], { stdio: 'ignore' });

    t.onTestFinished(() => {
      tearing.kill('SIGKILL');
      other.kill('SIGKILL');
    });

    await Promise.all([once(tearing, 'spawn'), once(other, 'spawn')]);
    const pids = [tearing.pid!, other.pid!];
    const directory = await scratch('witch-process-eio-');

    await writeFile(
      join(directory, 'TearingDown.pm'),
      `package TearingDown;
BEGIN {
  *CORE::GLOBAL::syscall = sub {
    # the KERN_PROCARGS2 read of the chosen pid fails; every other sysctl runs
    my @mib = unpack('i*', $_[1]);
    if ($_[2] == 3 && $mib[1] == 49 && $mib[2] == $ENV{WITCH_TEARING_PID}) { $! = 5; return -1 }
    return CORE::syscall($_[0], $_[1], $_[2], $_[3], $_[4], $_[5], $_[6]);
  };
}
1;
`,
    );

    const [commands, args] = await preloaded(
      directory,
      'TearingDown',
      () => Promise.all([processCommands(pids), processArguments(pids)]),
      { WITCH_TEARING_PID: String(pids[0]) },
    );

    assert.equal(commands[0], `${pids[0]} (sleep)`);
    assert.match(commands[1]!, new RegExp(`^${pids[1]} /bin/sleep 31`));
    assert.deepEqual(args, new Map([[pids[1], ['/bin/sleep', '31']]]));
  },
);

test.runIf(darwin)(
  'the kernel table trims a process name the way ps does',
  async (t) => {
    // an unsigned copy is killed at exec, so the copy gets an ad hoc signature
    const executable = `${await scratch('witch-process-name-')}/pad `;
    await run('/bin/cp', ['/bin/sleep', executable]);
    await run('/usr/bin/codesign', ['-f', '-s', '-', executable]);
    const child = spawn(executable, ['30'], { stdio: 'ignore' });

    t.onTestFinished(() => {
      child.kill('SIGKILL');
    });

    await once(child, 'spawn');

    const row = (await processTable({ timeout: scratchProbeTimeout })).find(
      (candidate) => candidate.pid === child.pid,
    );

    assert.equal(row?.name, 'pad');
  },
);

test.runIf(darwin)('the commands read of no pids lists nothing', async () => {
  assert.deepEqual(await processCommands([]), []);
});

test.runIf(darwin)(
  'each kernel read takes a negative pid as a pid, not a perl switch',
  async () => {
    assert.deepEqual([...(await identifyProcesses([-1, 1])).keys()], [1]);
    assert.deepEqual(await processCommands([-1]), []);
    assert.deepEqual(await processArguments([-1]), new Map());
  },
);

test.runIf(darwin)(
  "the guard's listing sees only its parent's group when the sandbox denies the full process table",
  async (t) => {
    const { plain, zombie } = await fixtures(t.onTestFinished);
    const [parent] = await psRows([process.pid]);
    assert.ok(parent);

    const listing = `
my $all = pack('i*', 1, 14, 0);
my $size = pack('Q', 0);
syscall(202, $all, 3, 0, $size, 0, 0) == -1 && $!{EPERM} or die "expected KERN_PROC_ALL to be denied";
setpgrp(0, 0) or die $!;
exec { $ARGV[0] } @ARGV;
die $!;
`;

    const { stdout } = await run(
      '/usr/bin/sandbox-exec',
      [
        '-p',
        '(version 1)(allow default)(deny sysctl-read (sysctl-name "kern.proc.all"))',
        '/usr/bin/perl',
        '-e',
        listing,
        ...membershipQuery,
      ],
      { env: {}, signal: t.signal },
    );

    const rows = stdout.trim().split('\n');
    assert.ok(rows.includes(`${process.pid} ${parent.pgid} R`));
    assert.ok(rows.includes(`${plain} ${parent.pgid} R`));
    assert.ok(rows.includes(`${zombie} ${parent.pgid} Z`));

    for (const row of rows)
      assert.equal(row.split(' ')[1], String(parent.pgid));
  },
);

test.runIf(darwin)(
  'the kernel table gives each field ps does for a session leader, a plain child and a zombie',
  async (t) => {
    const f = await fixtures(t.onTestFinished);
    const pids = [f.leader, f.plain, f.zombie, f.parent];
    const expected = await psRows(pids);
    const table = await processTable({ timeout: scratchProbeTimeout });

    assert.deepEqual(
      pids.map((pid) => table.find((row) => row.pid === pid)),
      pids.map((pid) => expected.find((row) => row.pid === pid)),
    );

    assert.equal(table.find((row) => row.pid === f.zombie)?.zombie, true);
    assert.equal(table.find((row) => row.pid === f.leader)?.leadsSession, true);
    assert.equal(table.find((row) => row.pid === f.plain)?.leadsSession, false);
  },
);

test.runIf(darwin)('the kernel table lists processes by pid', async () => {
  const pids = (await processTable({ timeout: scratchProbeTimeout })).map(
    ({ pid }) => pid,
  );

  assert.deepEqual(
    pids,
    pids.toSorted((a, b) => a - b),
  );
});

test.runIf(darwin)(
  'the kernel table lists the processes ps does, with starts in its format',
  async () => {
    const listed = Date.now();
    const before = await psRows();
    const table = await processTable({ timeout: scratchProbeTimeout });
    const after = await psRows();
    const tablePids = new Set(table.map(({ pid }) => pid));
    const afterPids = new Set(after.map(({ pid }) => pid));

    // this test's own ps and perl children exist in one listing only
    const own = (pid: number, rows: ProcessRow[]) =>
      rows.find((row) => row.pid === pid)?.ppid === process.pid;

    for (const { pid } of before)
      if (afterPids.has(pid) && !own(pid, before))
        assert.ok(tablePids.has(pid), `${pid} is missing from the table`);

    const beforePids = new Set(before.map(({ pid }) => pid));

    // other workers start and end processes between the reads; one that began a second before the first listing was in it
    for (const { pid, started } of table)
      if (Date.parse(`${started} UTC`) < listed - 1000)
        assert.ok(beforePids.has(pid), `${pid} is not in the first ps listing`);

    for (const { started } of table)
      assert.match(started, /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/);
  },
);

test.runIf(darwin)(
  'identities read in a batch match ps -p read one pid at a time, zombies and exited pids included',
  async (t) => {
    const f = await fixtures(t.onTestFinished);
    const exited = spawn(process.execPath, ['-e', '']);
    await once(exited, 'close');
    const pids = [f.leader, f.zombie, exited.pid!, f.plain];
    const expected = new Map<number, { pid: number; started: string }>();

    for (const pid of pids) {
      const [row] = await psRows([pid]);

      if (row) expected.set(pid, { pid, started: row.started });
    }

    assert.equal(expected.size, 3);
    assert.deepEqual(await identifyProcesses(pids), expected);
  },
);

test.runIf(darwin)(
  'the commands read gives ps -E text for a marked child, an argument with a newline and a tab, and a zombie',
  async (t) => {
    const f = await fixtures(t.onTestFinished);
    vi.stubEnv('WITCH_PARENT_ONLY', 'private');

    t.onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const child = spawn(
      process.execPath,
      [
        '-e',
        "process.stdout.write('ready'); setInterval(() => {}, 1000)",
        '--',
        'one\ntwo\tthree',
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { WITCH_KERNEL_MARK: 'marked' },
      },
    );

    t.onTestFinished(() => {
      child.kill('SIGKILL');
    });

    // until startup clears some of the kernel's own strings, an environment ending on an 8-byte boundary runs into them in both reads
    await once(child.stdout, 'data');
    const lines = await processCommands([child.pid!, f.zombie]);
    // keep the worker's environment out of assertion diffs
    assert.ok(!lines[0]?.includes('WITCH_PARENT_ONLY='));

    assert.deepEqual(lines, [
      await psCommand(child.pid!),
      await psCommand(f.zombie),
    ]);

    assert.match(lines[0]!, /WITCH_KERNEL_MARK=marked/);
    assert.match(lines[0]!, /one two\tthree/);
    assert.match(lines[1]!, /^\d+ <defunct>$/);
  },
);

test.runIf(darwin)(
  'a batch of process arguments can exceed 1 MiB',
  async (t) => {
    const padding = 'x'.repeat(300_000);

    const children = Array.from({ length: 4 }, () =>
      spawn('/usr/bin/perl', ['-e', '<STDIN>', '--', padding], {
        env: {},
        stdio: ['pipe', 'ignore', 'ignore'],
      }),
    );

    const closed = children.map((child) => once(child, 'close'));

    t.onTestFinished(async () => {
      for (const child of children) child.stdin.end();

      await Promise.all(closed);
    });

    await Promise.all(children.map((child) => once(child, 'spawn')));
    const pids = children.map((child) => child.pid!);
    const args = await processArguments(pids, { timeout: scratchProbeTimeout });

    for (const pid of pids) assert.ok(args.get(pid)?.at(-1) === padding);
  },
);

test.runIf(darwin)(
  'the commands read of every process matches ps -E for own-uid processes past 1 MiB of output',
  async (t) => {
    // four 300 KB environments put the listing over the 1 MiB default of execFile
    const padded = Array.from({ length: 4 }, () =>
      spawn(
        process.execPath,
        ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, WITCH_PADDING: 'x'.repeat(300_000) },
        },
      ),
    );

    t.onTestFinished(() => {
      for (const child of padded) child.kill('SIGKILL');
    });

    // a child's command text can still change during its startup
    await Promise.all(padded.map((child) => once(child.stdout, 'data')));
    const timed = { timeout: scratchProbeTimeout };
    const table = await processTable(timed);
    const lines = await processCommands(undefined, timed);
    assert.ok(lines.join('\n').length > 1 << 20);

    // ps is setuid root and reads other users' arguments, which a user's own reads refuse
    const own = table.filter(
      ({ uid, ppid }) => uid === process.getuid!() && ppid !== process.pid,
    );

    const { stdout } = await within(
      run('/bin/ps', ['-A', '-E', '-o', 'pid=,command='], {
        env: psEnvironment,
        maxBuffer: 64 << 20,
        timeout: scratchProbeTimeout,
        killSignal: 'SIGKILL',
      }),
      scratchProbeTimeout,
      'the ps -E oracle',
    );

    const byPid = (rows: string[]) =>
      new Map(
        rows.map((line) => {
          const [, pid, text] = /^\s*(\d+) (.*)$/s.exec(line)!;

          return [Number(pid), text!];
        }),
      );

    const kernel = byPid(lines);
    const oracle = byPid(stdout.split('\n').filter(Boolean));
    // a process can exec, exit or rewrite its own arguments between the reads, so only text the kernel read the same before and after ps is compared
    const reread = byPid(await processCommands(undefined, timed));

    // ps writes control characters in its own notation (`\011`, `^[`, `^?`, `M^@`), including a newline the kernel text
    // holds as a space, and shows a process that is exec-ing or exiting as a parenthesized name, so those lines are left out
    const comparable = (pid: number) =>
      kernel.get(pid) === reread.get(pid) &&
      !/\p{Cc}/u.test(kernel.get(pid) ?? '') &&
      [kernel.get(pid), oracle.get(pid)].every(
        (text) => text !== undefined && !/\\[0-7]{3}|^\(.*\)$/.test(text),
      );

    const names = new Map(table.map(({ pid, name }) => [pid, name]));

    // the texts hold other processes' environments, so a failure names only the process and its first differing characters
    const same = (pid: number) => {
      const [text, expected] = [kernel.get(pid) ?? '', oracle.get(pid) ?? ''];

      if (text === expected) return;

      let at = 0;

      while (text[at] === expected[at]) at++;

      const point = (of: string) =>
        at < of.length ? `U+${of.codePointAt(at)!.toString(16)}` : 'end';

      assert.fail(
        `process ${pid} (${names.get(pid)}) differs at ${at}: ${point(text)}, ps ${point(expected)}`,
      );
    };

    for (const { pid } of own) if (comparable(pid)) same(pid);

    for (const child of padded) {
      assert.ok(kernel.get(child.pid!)!.length > 300_000);
      same(child.pid!);
    }
  },
);

test.runIf(darwin)(
  'every table, identity and command read answers while every ps is stopped',
  async (t) => {
    const f = await fixtures(t.onTestFinished);
    const identities = await identifyProcesses([f.leader, f.plain, f.zombie]);
    const hold = holdPs();

    try {
      const table = await within(processTable(), 10_000, 'the table read');

      assert.deepEqual(
        table.find((row) => row.pid === f.leader)?.leadsSession,
        true,
      );

      assert.deepEqual(
        await within(
          identifyProcesses([f.leader, f.plain, f.zombie]),
          10_000,
          'the batch identity read',
        ),
        identities,
      );

      // two pids are the fewest that read the kernel; one stays on ps -p
      assert.deepEqual(
        await within(
          identifyProcesses([f.leader, f.plain]),
          10_000,
          'the two-pid identity read',
        ),
        new Map([f.leader, f.plain].map((pid) => [pid, identities.get(pid)])),
      );

      assert.deepEqual(
        await within(
          processCommands([f.leader, f.zombie]),
          10_000,
          'the listed commands read',
        ),
        [`${f.leader} /bin/sleep 30`, `${f.zombie} <defunct>`],
      );

      assert.ok(
        (
          await within(processCommands(), 10_000, 'the full commands read')
        ).some((line) => line.startsWith(`${process.pid} `)),
      );

      assert.equal(hold.held.length, 0);
    } finally {
      await hold.release();
    }
  },
);

test.runIf(process.platform === 'linux')(
  'the table gives the fields /proc does for a child',
  async (t) => {
    const child = spawn('/bin/sleep', ['30'], {
      detached: true,
      stdio: 'ignore',
    });

    t.onTestFinished(() => {
      child.kill('SIGKILL');
    });

    await once(child, 'spawn');
    const pid = child.pid!;
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');

    const [state, ppid, pgid, session] = stat
      .slice(stat.lastIndexOf(')') + 2)
      .split(' ');

    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const effective = /^Uid:\s+\d+\s+(\d+)/m.exec(status)![1];

    const row = (await processTable()).find(
      (candidate) => candidate.pid === pid,
    );

    assert.deepEqual(
      {
        ppid: row?.ppid,
        pgid: row?.pgid,
        uid: row?.uid,
        name: row?.name,
        zombie: row?.zombie,
        leadsSession: row?.leadsSession,
      },
      {
        ppid: Number(ppid),
        pgid: Number(pgid),
        uid: Number(effective),
        name: 'sleep',
        zombie: state === 'Z',
        leadsSession: Number(session) === pid,
      },
    );
  },
);

test.runIf(process.platform === 'linux')(
  'the table lists a process whose name is empty',
  async (t) => {
    // PR_SET_NAME with an empty name, after which the child says it is ready
    const child = spawn(
      'python3',
      [
        '-c',
        'import ctypes, sys, time; ctypes.CDLL(None).prctl(15, b"", 0, 0, 0); print(flush=True); time.sleep(30)',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

    t.onTestFinished(() => {
      child.kill('SIGKILL');
    });

    await once(child.stdout!, 'data');

    const row = (await processTable()).find(
      (candidate) => candidate.pid === child.pid,
    );

    assert.equal(row?.name, '');
  },
);

test.runIf(process.platform === 'linux')(
  'the table refuses a ps row it cannot parse',
  async () => {
    const injected = unparseableTableRow();

    try {
      await assert.rejects(processTable(), {
        message: 'Incomplete process observation.',
      });
    } finally {
      injected.release();
    }
  },
);
