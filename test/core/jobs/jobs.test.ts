import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { promisify } from 'node:util';
import { runShell } from '../../../src/agents/claude/user-shell.js';
import { JobWatch, jobRows } from '../../../src/core/jobs/jobs.js';
import type { Row } from '../../../src/core/jobs/jobs.js';
import { processTable, ps } from '../../../src/persistence/process.js';
import { psEach, tableRow } from '../../fixtures/processes.js';
import { scratch } from '../../fixtures/scratch.js';
import { eventually, until, within } from '../../fixtures/within.js';
import {
  agentRow,
  commandRows,
  groupLeaders,
  leaders,
  listed,
  orphanRow,
} from '../../fixtures/jobs.js';

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return false;
  } catch {
    return true;
  }
}

test("jobs are the groups an agent's commands start, one stays listed after its leader exits, and stop kills a member that ignores SIGTERM and leaves other groups alone", async (t) => {
  const jobs = new JobWatch({ interval: 50, grace: 300 });
  const spawnedAt = Date.now();

  // this test stands in for Witch, so its child stands in for an agent
  const agent = spawn(
    process.execPath,
    [join(import.meta.dirname, '../../fixtures/process-tree.mjs')],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );

  const [stuck, running, server] = String((await once(agent.stdout, 'data'))[0])
    .trim()
    .split(' ')
    .map(Number) as [number, number, number];

  try {
    // only a poll sees the stuck command under the agent, since its member is orphaned before the first list. joining
    // the poll surfaces a read that misses its bound, which the timer swallows
    await eventually(
      t.signal,
      'the poll to track the stuck command and the fixture helper',
      async () => {
        await jobs['poll']();

        return jobs['groups'].has(stuck) && jobs['groups'].size >= 3;
      },
    );

    process.kill(stuck, 'SIGKILL');
    await until('the stuck command to be gone', () => gone(stuck));
    const list = await listed(t.signal, jobs, (found) => found.length >= 3);

    const commands = new Map(
      list.map(({ group, command }) => [group, command]),
    );

    assert.equal(commands.get(stuck), 'sleep 60.5');
    assert.equal(commands.get(running), 'sleep 61.5');

    // the MCP server and its helper are not jobs
    assert.deepEqual([...commands.values()].sort(), [
      'perl -e setpgrp(0, 0); sleep 1 while getppid() != 1 witch-jobs-fixture',
      'sleep 60.5',
      'sleep 61.5',
    ]);

    if (process.platform === 'linux') {
      const { stdout } = await promisify(execFile)(
        '/bin/ps',
        ['-A', '-o', 'pgid=,stat=,lstart='],
        { env: { ...process.env, LC_ALL: 'C.UTF-8', TZ: 'UTC' } },
      );

      for (const { group, startedAt } of list) {
        const starts = stdout.split('\n').flatMap((line) => {
          const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);

          return match &&
            Number(match[1]) === group &&
            !match[2]!.startsWith('Z')
            ? [Date.parse(`${match[3]!} UTC`)]
            : [];
        });

        assert.ok(starts.length > 0);
        assert.equal(startedAt, Math.min(...starts));
      }
    } else {
      for (const { startedAt } of list) {
        // lstart has whole seconds
        assert.ok(startedAt >= spawnedAt - 1000);
        assert.ok(startedAt < spawnedAt + 1000);
      }
    }

    await jobs.stop({ group: server, generation: 1 });
    assert.doesNotThrow(() => process.kill(-server, 0));

    for (const job of list) await jobs.stop(job);

    for (const { group } of list)
      assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
  } finally {
    agent.kill('SIGKILL');

    for (const group of [stuck, running])
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // stopped by the test
      }

    jobs.close();
  }
});

test('the process-tree fixture and its MCP helpers exit after their test parent is killed', async (t) => {
  const cwd = await scratch('witch-jobs-fixture-');

  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { spawn } from 'node:child_process';
        import { createInterface } from 'node:readline';
        const fixture = spawn(process.execPath, [process.argv[1]], {
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        createInterface({ input: fixture.stdout }).once('line', (line) => {
          process.send([fixture.pid, ...line.trim().split(' ').map(Number)]);
        });
        process.once('disconnect', () => process.exit(0));
      `,
      join(import.meta.dirname, '../../fixtures/process-tree.mjs'),
    ],
    {
      cwd,
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        PROCESS_TREE_POLL_SECONDS: '0.02',
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );

  const exited = once(parent, 'exit');
  const owned = new Set<number>();

  try {
    const [ids] = (await within(
      once(parent, 'message'),
      3000,
      'fixture startup',
    )) as [[number, number, number, number]];

    const [fixture, , , server] = ids;
    owned.add(fixture);
    let helper: number | undefined;

    await eventually(t.signal, 'the complete fixture tree', async () => {
      const rows = await processTable();

      for (let size = 0; size !== owned.size;) {
        size = owned.size;

        for (const { pid, ppid } of rows) if (owned.has(ppid)) owned.add(pid);
      }

      helper = rows.find(({ ppid }) => ppid === server)?.pid;

      return owned.size === 8 && helper !== undefined;
    });

    // a second recorded check shows each looper judged its parent alive after the first
    await until('every looper to check its parent twice', async () => {
      const checks = await Promise.all(
        ['fixture', 'running', 'server', 'helper'].map((name) =>
          readFile(join(cwd, `checks-${name}`), 'utf8').catch(() => ''),
        ),
      );

      return checks.every(({ length }) => length >= 2);
    });

    assert.equal((await psEach('pid=', [...owned])).length, owned.size);
    assert.equal(parent.exitCode, null);
    assert.equal(parent.signalCode, null);
    parent.kill('SIGKILL');
    await exited;

    for (const pid of [fixture, server, helper!])
      await eventually(
        t.signal,
        `process ${pid} to exit after its parent`,
        async () => (await ps('pid=', [pid])).length === 0,
      );
  } finally {
    parent.kill('SIGKILL');
    await exited;

    for (const pid of [...owned].reverse())
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      }

    if (owned.size)
      await until(
        'fixture cleanup',
        async () => (await psEach('pid=', [...owned])).length === 0,
      );
  }
});

test('the orphan-group fixture exits after its test parent is killed', async () => {
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { spawn } from 'node:child_process';
        const fixture = spawn(process.execPath, [process.argv[1]], { stdio: ['pipe', 'pipe', 'inherit'] });
        fixture.stdout.once('data', (data) => process.send([fixture.pid, Number(String(data))]));
        process.once('disconnect', () => process.exit(0));
      `,
      join(import.meta.dirname, '../../fixtures/orphan-group.mjs'),
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );

  const exited = once(parent, 'exit');
  let fixture: number | undefined;
  let command: number | undefined;

  try {
    [[fixture, command]] = (await within(
      once(parent, 'message'),
      3000,
      'fixture startup',
    )) as [[number, number]];

    parent.kill('SIGKILL');
    await exited;

    await until(
      'the fixture to exit after its parent',
      async () => (await ps('pid=', [fixture!])).length === 0,
    );
  } finally {
    parent.kill('SIGKILL');
    await exited;

    for (const target of [fixture, command && -command])
      try {
        if (target) process.kill(target, 'SIGKILL');
      } catch {
        // already gone
      }
  }
});

test("a group that a process its command's shell left behind starts or moves to is a job that stops", async (t) => {
  const jobs = new JobWatch({ interval: 50 });

  const agent = spawn(
    process.execPath,
    [join(import.meta.dirname, '../../fixtures/orphan-group.mjs')],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );

  const command = Number(String((await once(agent.stdout, 'data'))[0]).trim());

  try {
    const list = await listed(t.signal, jobs, (found) => found.length >= 3);
    // the groups formed after the shell exited, so only the processes it left lead to them
    assert.ok(gone(command));

    // the subshell starts its perl a second after the other, so it lists last
    assert.deepEqual(
      list.filter(({ group }) => group !== command).map((job) => job.command),
      [
        `perl -e sleep 1; setpgrp(0, 0); sleep 1 while kill 0, ${agent.pid} witch-jobs-fixture`,
        'perl -e setpgrp(0, 0); sleep 1 while getppid() != 1 witch-jobs-fixture',
      ],
    );

    for (const job of list) await jobs.stop(job);

    assert.deepEqual(await jobs.list(), []);
  } finally {
    agent.kill('SIGKILL');

    try {
      process.kill(-command, 'SIGKILL');
    } catch {
      // already empty
    }

    jobs.close();
  }
});

test("a group that a process below its command's leader moves to is a job", async () => {
  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => [
      ...commandRows(5004242, '5004242 a'),
      {
        pid: 5004243,
        ppid: 5004242,
        pgid: 5004242,
        name: 'node',
        leadsSession: false,
        identity: '5004243 a',
      },
      {
        pid: 5004244,
        ppid: 5004243,
        pgid: 5004244,
        name: 'node',
        leadsSession: false,
        identity: '5004244 a',
      },
    ],
    describe: async () => [
      {
        pid: 5004242,
        pgid: 5004242,
        cpu: 0,
        startedAt: 0,
        command: 'sh -c pnpm dev',
      },
      {
        pid: 5004244,
        pgid: 5004244,
        cpu: 0,
        startedAt: 0,
        command: 'esbuild --service',
      },
    ],
  });

  try {
    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5004242, 5004244],
    );
  } finally {
    jobs.close();
  }
});

test("a later group given a tracked group's id is not a job", async () => {
  let rows = commandRows(5004242, '5004242 a');

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => rows,
    describe: leaders,
  });

  try {
    assert.deepEqual(
      (await jobs.list()).map((job) => job.group),
      [5004242],
    );

    rows = [
      {
        pid: 5004242,
        ppid: 1,
        pgid: 5004242,
        name: 'sh',
        leadsSession: true,
        identity: '5004242 b',
      },
    ];

    assert.deepEqual(await jobs.list(), []);
  } finally {
    jobs.close();
  }
});

test('a process given the pid of one that exited has another identity', () => {
  const [exited, later] = jobRows([
    tableRow({ pid: 501, started: 'Thu Oct 15 18:50:27 2026' }),
    tableRow({ pid: 501, started: 'Thu Oct 15 19:02:03 2026' }),
  ]);

  assert.notEqual(later?.identity, exited?.identity);
});

test("a job listed while a read gives its id to the agent's next command can't stop that command", async () => {
  const sleep = spawn('/bin/sleep', ['66.5'], {
    detached: true,
    stdio: 'ignore',
  });

  const group = sleep.pid!;
  let rows = commandRows(group, `${group} a`);
  const jobs = new JobWatch({ interval: 60_000, processes: async () => rows });

  try {
    const listing = jobs.list();
    listing.catch(() => {}); // awaited below, unless the second listing fails first
    // the listing has read and waits on the details
    await new Promise(setImmediate);
    rows = commandRows(group, `${group} b`);

    assert.deepEqual(
      (await jobs.list()).map((later) => later.group),
      [group],
    );

    const [job] = await listing;
    assert.equal(job?.group, group);
    await jobs.stop(job);
    assert.doesNotThrow(() => process.kill(-group, 0));
  } finally {
    sleep.kill('SIGKILL');
    jobs.close();
  }
});

test('a job listed during a slower read keeps its generation', async () => {
  let reads = 0;
  const slow = Promise.withResolvers<void>();

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => {
      // the first read is slow and saw the table before the agent's next command started
      if (!reads++) {
        await slow.promise;

        return commandRows(5004242, '5004242 a');
      }

      return [
        ...commandRows(5004242, '5004242 a'),
        commandRows(5004343, '5004343 a')[1]!,
      ];
    },
    describe: leaders,
  });

  try {
    const first = jobs.list();
    await until('the slow read', () => reads === 1);
    const second = jobs.list();
    slow.resolve();
    const overlapping = (await Promise.all([first, second])).flat();
    const later = await jobs.list();

    for (const job of overlapping)
      assert.equal(
        later.find(({ group }) => group === job.group)?.generation,
        job.generation,
      );
  } finally {
    jobs.close();
  }
});

test('a process that left its tracked group before its details are read is not a job', async () => {
  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => [
      ...commandRows(5004242, '5004242 a'),
      {
        pid: 5004243,
        ppid: 5004242,
        pgid: 5004242,
        name: 'node',
        leadsSession: false,
        identity: '5004243 a',
      },
    ],
    describe: leaders,
  });

  try {
    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5004242],
    );
  } finally {
    jobs.close();
  }
});

test('a time zone change keeps a job and its generation', async (t) => {
  const jobs = new JobWatch({ interval: 60_000 });

  const agent = spawn(
    process.execPath,
    [join(import.meta.dirname, '../../fixtures/process-tree.mjs')],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );

  const [stuck, running] = String((await once(agent.stdout, 'data'))[0])
    .trim()
    .split(' ')
    .map(Number) as [number, number];

  const zone = process.env.TZ;

  try {
    const before = (
      await listed(t.signal, jobs, (found) =>
        found.some(
          ({ group, command }) => group === running && command === 'sleep 61.5',
        ),
      )
    ).find(({ group }) => group === running)!;

    // as a laptop's automatic time zone does mid-session
    process.env.TZ = 'Pacific/Kiritimati';
    const after = (await jobs.list()).find(({ group }) => group === running);
    assert.deepEqual(after, { ...before, cpu: after?.cpu });
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;

    agent.kill('SIGKILL');

    for (const group of [stuck, running])
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // already empty
      }

    jobs.close();
  }
});

test('a job lists with its command intact under any locale', async () => {
  const sleep = spawn('/bin/sleep', ['69.5'], {
    argv0: 'slëep',
    detached: true,
    stdio: 'ignore',
  });

  const group = sleep.pid!;

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => commandRows(group, `${group} a`),
  });

  const locale = {
    LC_ALL: process.env.LC_ALL,
    LANG: process.env.LANG,
    LC_TIME: process.env.LC_TIME,
  };

  process.env.LC_ALL = process.env.LANG = process.env.LC_TIME = 'de_DE.UTF-8';

  try {
    assert.deepEqual(
      (await jobs.list()).map((job) => job.command),
      ['slëep 69.5'],
    );
  } finally {
    for (const [name, value] of Object.entries(locale))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;

    sleep.kill('SIGKILL');
    jobs.close();
  }
});

test("a job sums parsed CPU and keeps its earliest start and oldest non-leader's command", async () => {
  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => [
      ...commandRows(5004242, '5004242 a'),
      {
        pid: 5004243,
        ppid: 5004242,
        pgid: 5004242,
        name: 'node',
        leadsSession: false,
        identity: '5004243 a',
      },
      {
        pid: 5004244,
        ppid: 5004242,
        pgid: 5004242,
        name: 'node',
        leadsSession: false,
        identity: '5004244 a',
      },
    ],
    describe: async () => [
      {
        pid: 5004244,
        pgid: 5004242,
        cpu: 6,
        startedAt: Date.UTC(2026, 9, 15, 18, 50, 29),
        command: 'cc b.c',
      },
      {
        pid: 5004242,
        pgid: 5004242,
        cpu: 30.5,
        startedAt: Date.UTC(2026, 9, 15, 18, 50, 27),
        command: 'make -j2',
      },
      {
        pid: 5004243,
        pgid: 5004242,
        cpu: 40.5,
        startedAt: Date.UTC(2026, 9, 15, 18, 50, 28),
        command: 'cc a.c',
      },
    ],
  });

  try {
    assert.deepEqual(
      (await jobs.list()).map(({ cpu, command, startedAt }) => ({
        cpu,
        command,
        startedAt,
      })),
      [
        {
          cpu: 77,
          command: 'cc a.c',
          startedAt: Date.UTC(2026, 9, 15, 18, 50, 27),
        },
      ],
    );
  } finally {
    jobs.close();
  }
});

test('a failed background read keeps the jobs it had', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let rows: Row[] | undefined = commandRows(5004242, '5004242 a');
  let failures = 0;

  const jobs = new JobWatch({
    interval: 20,
    processes: async () => {
      if (rows) return rows;

      failures++;

      throw new Error('ps failed');
    },
    describe: leaders,
  });

  try {
    const before = await jobs.list();
    rows = undefined;

    // the timer reads again after a failed read
    for (const tick of [1, 2]) {
      await vi.advanceTimersByTimeAsync(20);
      assert.equal(failures, tick);
    }

    // the agent exited, leaving its command to launchd
    rows = [
      {
        pid: 5004242,
        ppid: 1,
        pgid: 5004242,
        name: 'sh',
        leadsSession: true,
        identity: '5004242 a',
      },
    ];

    assert.deepEqual(await jobs.list(), before);
  } finally {
    jobs.close();
  }
});

test('a job whose processes exit after a read lists as nothing and stops without an error', async () => {
  const sleep = spawn('/bin/sleep', ['72.5'], {
    detached: true,
    stdio: 'ignore',
  });

  const group = sleep.pid!;
  // how many more reads still show the command, as one taken just before it exits does
  let stale = Infinity;

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () =>
      stale-- > 0 ? commandRows(group, `${group} a`) : [agentRow],
  });

  try {
    const [job] = await jobs.list();
    assert.equal(job?.group, group);
    sleep.kill('SIGKILL');
    await once(sleep, 'exit');
    // the details hold none of the read's processes
    assert.deepEqual(await jobs.list(), []);
    // the signal finds the group empty, and the read after it no longer shows the command
    stale = 1;
    await jobs.stop(job!);
  } finally {
    jobs.close();
  }
});

test('a job whose processes exited is gone before they are reaped', async (t) => {
  const jobs = new JobWatch({ interval: 60_000 });

  // an agent that never reaps its command
  const agent = spawn(
    '/usr/bin/perl',
    [
      '-e',
      'use POSIX; $| = 1; my $pid = fork; if (!$pid) { setsid(); sleep 1 while getppid() != 1; exit } print "$pid\\n"; sleep 1 while getppid() != 1',
      'witch-jobs-fixture',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );

  const command = Number(String((await once(agent.stdout, 'data'))[0]).trim());

  try {
    const [job] = await listed(t.signal, jobs, (found) => found.length > 0);
    assert.equal(job?.group, command);
    process.kill(command, 'SIGKILL');
    await listed(t.signal, jobs, (found) => !found.length);
    await jobs.stop(job!);
  } finally {
    agent.kill('SIGKILL');
    jobs.close();
  }
});

test('stop ignores a stale generation and reports a graceful SIGTERM', async () => {
  const cwd = await scratch('witch-jobs-');

  const shell = spawn(
    '/bin/sh',
    ['-c', 'trap "touch term; exit" TERM; touch ready; sleep 73.5 & wait'],
    { cwd, detached: true, stdio: 'ignore' },
  );

  const group = shell.pid!;

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () =>
      shell.exitCode === null && shell.signalCode === null
        ? commandRows(group, `${group} a`)
        : [agentRow],
    describe: leaders,
  });

  try {
    const signals: NodeJS.Signals[] = [];
    jobs.track(group, (signal) => signals.push(signal));
    // a signal before the trap is set would kill the shell outright
    await until('the trap', () => existsSync(join(cwd, 'ready')));
    const [job] = await jobs.list();
    assert.ok(job);
    await jobs.stop({ ...job, generation: job.generation + 1 });
    assert.deepEqual(signals, []);
    await jobs.stop(job);
    assert.deepEqual(signals, ['SIGTERM']);
    assert.ok(existsSync(join(cwd, 'term')));
  } finally {
    try {
      process.kill(-group, 'SIGKILL');
    } catch {
      // stopped by the test
    }

    jobs.close();
  }
});

test('stop reports SIGTERM then SIGKILL and rejects while reads still show the job', async () => {
  // the echo comes after the trap, so SIGTERM can't arrive first
  const sleep = spawn(
    '/bin/sh',
    ['-c', 'trap "" TERM; echo; exec sleep 74.5'],
    {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );

  await once(sleep.stdout, 'data');
  const group = sleep.pid!;

  const jobs = new JobWatch({
    interval: 60_000,
    grace: 100,
    processes: async () => commandRows(group, `${group} a`),
    describe: leaders,
  });

  try {
    const signals: NodeJS.Signals[] = [];
    jobs.track(group, (signal) => signals.push(signal));
    const [job] = await jobs.list();
    assert.ok(job);

    await assert.rejects(jobs.stop(job), {
      message: `Job ${group} has not stopped.`,
    });

    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    // SIGKILL ended the group, so the next signal fails
    await assert.rejects(jobs.stop(job), { code: 'ESRCH' });
  } finally {
    sleep.kill('SIGKILL');
    jobs.close();
  }
});

test("a ! command's group handed to track is a job from the first read, though its shell has already exited, and stops", async (t) => {
  const jobs = new JobWatch({ interval: 60_000 });

  try {
    await runShell('sleep 60.271 &', {
      cwd: await scratch('witch-jobs-'),
      signal: new AbortController().signal,
      onOutput: () => {},
      onSpawn: (pid) => jobs.track(pid),
    });

    // just after the shell exits, its `&` child can still be the forked zsh
    const list = await listed(t.signal, jobs, (found) =>
      found.some(({ command }) => command === 'sleep 60.271'),
    );

    assert.deepEqual(
      list.map(({ command }) => command),
      ['sleep 60.271'],
    );

    await jobs.stop(list[0]!);
    assert.deepEqual(await jobs.list(), []);
  } finally {
    // pkill exits 1 once stop has killed the sleep
    await promisify(execFile)('pkill', ['-f', 'sleep 60.271']).catch(() => {});
    jobs.close();
  }
});

test('a group handed to track while a read runs is a job at the next read and after, along with the groups its process starts', async () => {
  // a `!` command's shell is Witch's own child, which a read never walks from by identity as it does an orphan.
  // pids above 4194304, Linux's pid limit, can't be this test's
  const shell: Row = {
    pid: 5100000,
    ppid: process.pid,
    pgid: 5100000,
    name: 'sh',
    leadsSession: true,
    identity: '5100000 a',
  };

  const first = Promise.withResolvers<Row[]>();

  const tables = [
    first.promise,
    Promise.resolve<Row[]>([
      shell,
      {
        pid: 5100001,
        ppid: 5100000,
        pgid: 5100001,
        name: 'node',
        leadsSession: false,
        identity: '5100001 a',
      },
    ]),
    // a new child, so only the walk from the handed group reaches its group
    Promise.resolve<Row[]>([
      shell,
      {
        pid: 5100002,
        ppid: 5100000,
        pgid: 5100002,
        name: 'node',
        leadsSession: false,
        identity: '5100002 a',
      },
    ]),
  ];

  const jobs = new JobWatch({
    interval: 60_000,
    processes: () => tables.shift()!,
    describe: leaders,
  });

  try {
    const listing = jobs.list();
    jobs.track(5100000);
    first.resolve([]);
    await listing;

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100000, 5100001],
    );

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100000, 5100002],
    );
  } finally {
    jobs.close();
  }
});

/** a `!` command's shell, which a read reaches only through a group handed to `track`. */
const handedShell: Row = {
  pid: 5100100,
  ppid: process.pid,
  pgid: 5100100,
  name: 'sh',
  leadsSession: true,
  identity: '5100100 a',
};

test('a listing called during a read that began before a group was handed reads again and includes it', async () => {
  const earlierTable = Promise.withResolvers<Row[]>();
  const tables = [earlierTable.promise, Promise.resolve([handedShell])];

  const jobs = new JobWatch({
    interval: 60_000,
    processes: () => tables.shift()!,
    describe: leaders,
  });

  try {
    const earlier = jobs.list();
    jobs.track(handedShell.pgid);
    const listing = jobs.list();
    earlierTable.resolve([handedShell]);
    assert.deepEqual(await earlier, []);

    assert.deepEqual(
      (await listing).map(({ group }) => group),
      [handedShell.pgid],
    );
  } finally {
    jobs.close();
  }
});

test("a listing that waits out another caller's failed read lists from its own", async () => {
  const failingTable = Promise.withResolvers<Row[]>();
  const tables = [failingTable.promise, Promise.resolve([handedShell])];

  const jobs = new JobWatch({
    interval: 60_000,
    processes: () => tables.shift()!,
    describe: leaders,
  });

  try {
    jobs.track(handedShell.pgid);
    const earlier = jobs.list();
    const listing = jobs.list();
    failingTable.reject(new Error('earlier read failed'));
    await assert.rejects(earlier, /earlier read failed/);

    assert.deepEqual(
      (await listing).map(({ group }) => group),
      [handedShell.pgid],
    );
  } finally {
    jobs.close();
  }
});

test('a handed group stays a job while any process holds its id, and once a read finds it empty, a later group given its id is not', async () => {
  // each orphan is new to its read, so only the handed group reaches it
  const orphan = (pid: number) => orphanRow(pid, 5100000);
  const tables = [[orphan(5100001)], [orphan(5100002)], [], [orphan(5100000)]];

  const jobs = new JobWatch({
    interval: 60_000,
    processes: async () => tables.shift()!,
    describe: groupLeaders(5100000),
  });

  try {
    jobs.track(5100000);
    await jobs.list();

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100000],
    );

    await jobs.list();
    assert.deepEqual(await jobs.list(), []);
  } finally {
    jobs.close();
  }
});

test('a shell that reports its pid makes its group a job after it exits, and its report is consumed', async (t) => {
  const directory = await scratch('witch-jobs-');
  const jobs = new JobWatch({ directory, interval: 60_000 });

  // as Claude Code runs a Bash command after its CLAUDE_ENV_FILE
  const shell = spawn(
    '/bin/zsh',
    [
      '-c',
      `${await readFile(jobs.script!, 'utf8')}\n: && /usr/bin/perl -e 'sleep 60.31' witch-jobs-fixture &`,
    ],
    { detached: true, stdio: 'ignore' },
  );

  const group = shell.pid!;

  try {
    await once(shell, 'exit');

    // just after the shell exits, its `&` child can still be the forked zsh, whose command line holds the perl's
    const list = await listed(t.signal, jobs, (found) =>
      found.some(
        ({ command }) =>
          command === '/usr/bin/perl -e sleep 60.31 witch-jobs-fixture',
      ),
    );

    assert.deepEqual(
      list.map(({ group }) => group),
      [group],
    );

    assert.deepEqual(await readdir(directory), ['env']);
    await jobs.stop(list[0]!);
    assert.deepEqual(await jobs.list(), []);
  } finally {
    try {
      process.kill(-group, 'SIGKILL');
    } catch {
      // stopped by the test
    }

    jobs.close();
  }
});

test("the report script, run ahead of a command by zsh or bash, reports that shell's pid, marks the command and drops CLAUDE_ENV_FILE, and the command runs unchanged when it can't write its report, even under errexit", async () => {
  const directory = await scratch("witch-jobs-'q-");
  const jobs = new JobWatch({ directory, interval: 60_000 });
  const text = await readFile(jobs.script!, 'utf8');

  const run = async (shell: string, command: string, prelude = '') => {
    const running = promisify(execFile)(
      shell,
      ['-c', `${prelude}${text}\n: && ${command}`],
      {
        env: { ...process.env, CLAUDE_ENV_FILE: jobs.script },
      },
    );

    return { pid: running.child.pid, ...(await running) };
  };

  const shells = ['/bin/zsh', '/bin/bash'];

  try {
    for (const shell of shells) {
      const { pid, stdout } = await run(
        shell,
        `printf '%s|%s|%s' $$ "$WITCH_JOBS" "\${CLAUDE_ENV_FILE-unset}"`,
      );

      assert.equal(stdout, `${pid}|${directory}|unset`, shell);
      assert.ok(existsSync(join(directory, String(pid))), shell);
    }

    await chmod(directory, 0o555);

    try {
      // Claude's snapshot replays errexit from the user's shell
      for (const shell of shells)
        for (const prelude of ['', 'set -e\n']) {
          const { stdout, stderr } = await run(shell, 'echo ran', prelude);

          assert.deepEqual(
            { stdout, stderr },
            { stdout: 'ran\n', stderr: '' },
            `${shell} ${prelude}`,
          );
        }
    } finally {
      await chmod(directory, 0o755);
    }
  } finally {
    jobs.close();
  }
});

test('a report from a pid that leads no group adds no job, though the group it sits in runs', async () => {
  const directory = await scratch('witch-jobs-');

  const jobs = new JobWatch({
    directory,
    interval: 60_000,
    processes: async () => [
      agentRow,
      {
        pid: 5100005,
        ppid: 5100000,
        pgid: 5100000,
        name: 'node',
        leadsSession: false,
        identity: '5100005 a',
      },
    ],
    describe: leaders,
  });

  try {
    await writeFile(join(directory, '5100005'), '');
    assert.deepEqual(await jobs.list(), []);
  } finally {
    jobs.close();
  }
});

test('a report written while a read lists the table is a job at the next read, and stays one after its shell exits', async () => {
  const directory = await scratch('witch-jobs-');

  const tables: (() => Promise<Row[]>)[] = [
    async () => {
      await writeFile(join(directory, '5100000'), '');

      return [];
    },
    async () => [
      {
        pid: 5100000,
        ppid: 1,
        pgid: 5100000,
        name: 'sh',
        leadsSession: true,
        identity: '5100000 a',
      },
    ],
    // the shell has exited, and only the process it left holds its group
    async () => [
      {
        pid: 5100002,
        ppid: 1,
        pgid: 5100000,
        name: 'node',
        leadsSession: false,
        identity: '5100002 a',
      },
    ],
  ];

  const jobs = new JobWatch({
    directory,
    interval: 60_000,
    processes: () => tables.shift()!(),
    describe: groupLeaders(5100000),
    marked: async () => new Map(),
  });

  try {
    assert.deepEqual(await jobs.list(), []);

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100000],
    );

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100000],
    );
  } finally {
    jobs.close();
  }
});

test('a removed report directory leaves the jobs the walk reaches', async () => {
  const directory = await scratch('witch-jobs-');

  const jobs = new JobWatch({
    directory,
    interval: 60_000,
    processes: async () => commandRows(5100001, '5100001 a'),
    describe: leaders,
  });

  try {
    await rm(directory, { recursive: true });

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100001],
    );
  } finally {
    jobs.close();
  }
});

test("the first read only learns the processes, so the terminal Witch runs in isn't a job though processes below it carry the mark", async () => {
  const jobs = new JobWatch({
    directory: await scratch('witch-jobs-'),
    interval: 60_000,
    processes: async () => [
      {
        pid: 5100010,
        ppid: 1,
        pgid: 5100010,
        name: 'sh',
        leadsSession: true,
        identity: '5100010 a',
      },
      {
        pid: process.pid,
        ppid: 5100010,
        pgid: process.pid,
        name: 'node',
        leadsSession: false,
        identity: `${process.pid} a`,
      },
      agentRow,
    ],
    describe: leaders,
    marked: async (pids) =>
      new Map(
        pids
          .filter((pid) => pid === agentRow.pid)
          .map((pid) => [pid, undefined]),
      ),
  });

  try {
    assert.deepEqual(await jobs.list(), []);
  } finally {
    jobs.close();
  }
});

test("a marked process orphaned in Witch's own group doesn't make that group a job", async () => {
  const witch: Row = {
    pid: process.pid,
    ppid: 5100030,
    pgid: 5100020,
    name: 'node',
    leadsSession: false,
    identity: `${process.pid} a`,
  };

  const tables = [
    [witch],
    [
      witch,
      {
        pid: 5100021,
        ppid: 1,
        pgid: 5100020,
        name: 'node',
        leadsSession: false,
        identity: '5100021 a',
      },
    ],
  ];

  const jobs = new JobWatch({
    directory: await scratch('witch-jobs-'),
    interval: 60_000,
    processes: async () => tables.shift()!,
    describe: groupLeaders(5100020),
    marked: async (pids) =>
      new Map(
        pids.filter((pid) => pid === 5100021).map((pid) => [pid, undefined]),
      ),
  });

  try {
    await jobs.list();
    assert.deepEqual(await jobs.list(), []);
  } finally {
    jobs.close();
  }
});

test("a launchd child the last read didn't list is a job when it or a process below it carries the mark, and one the last read listed isn't checked", async () => {
  const now = new Set<number>();
  const old = orphanRow(5100001);

  const later = [
    old,
    orphanRow(5100002),
    {
      pid: 5100003,
      ppid: 5100002,
      pgid: 5100003,
      name: 'node',
      leadsSession: false,
      identity: '5100003 a',
    },
    orphanRow(5100004),
    orphanRow(5100005),
  ];

  const tables = [[old], later, later];

  const jobs = new JobWatch({
    directory: await scratch('witch-jobs-'),
    interval: 60_000,
    processes: async () => tables.shift()!,
    describe: leaders,
    marked: async (pids) =>
      new Map(
        pids.filter((pid) => now.has(pid)).map((pid) => [pid, undefined]),
      ),
  });

  try {
    await jobs.list();

    for (const pid of [5100001, 5100003, 5100004]) now.add(pid);

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100003, 5100004],
    );

    // the last read listed it, so it isn't checked
    now.add(5100005);

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100003, 5100004],
    );
  } finally {
    jobs.close();
  }
});

test('a failed mark check fails the read, and the next read checks the same processes', async () => {
  const later = [orphanRow(5100001), orphanRow(5100004)];
  const tables = [[], later, later];
  let checks = 0;

  const jobs = new JobWatch({
    directory: await scratch('witch-jobs-'),
    interval: 60_000,
    processes: async () => tables.shift()!,
    describe: leaders,
    marked: async (pids) => {
      if (!checks++) throw new Error('ps failed');

      return new Map(
        pids.filter((pid) => pid === 5100004).map((pid) => [pid, undefined]),
      );
    },
  });

  try {
    await jobs.list();
    await assert.rejects(jobs.list(), { message: 'ps failed' });

    assert.deepEqual(
      (await jobs.list()).map(({ group }) => group),
      [5100004],
    );
  } finally {
    jobs.close();
  }
});

test("a launchd child carrying another instance's mark, or one extending this mark's path, is not a job", async () => {
  const directory = await scratch('witch-jobs-');
  const cwd = await scratch('witch-jobs-');
  const jobs = new JobWatch({ directory, interval: 60_000 });

  /** a node that writes `name` into cwd once it runs, left to launchd by its shell. */
  const orphan = (name: string, env: NodeJS.ProcessEnv) =>
    spawn(
      '/bin/sh',
      [
        '-c',
        `"$0" -e "require('fs').writeFileSync('${name}', ''); setTimeout(() => {}, 60000)" witch-jobs-fixture-${name} &`,
        process.execPath,
      ],
      { cwd, detached: true, stdio: 'ignore', env },
    );

  await jobs.list();

  const shells = [
    orphan('a', { ...process.env, ...jobs.environment }),
    orphan('b', { ...process.env, WITCH_JOBS: `${directory}x` }),
  ];

  try {
    await Promise.all(shells.map((shell) => once(shell, 'exit')));

    await until('both nodes', () =>
      ['a', 'b'].every((name) => existsSync(join(cwd, name))),
    );

    assert.deepEqual(
      (await jobs.list()).map(({ command }) => command.split(' ').at(-1)),
      ['witch-jobs-fixture-a'],
    );
  } finally {
    for (const shell of shells)
      try {
        process.kill(-shell.pid!, 'SIGKILL');
      } catch {
        // already empty
      }

    jobs.close();
  }
});

test('process names do not alter start identities', () => {
  const rows = jobRows([
    tableRow({
      pid: 5100101,
      pgid: 5100101,
      started: 'Fri Oct  9 22:34:18 2026',
      name: 'tmux',
      leadsSession: true,
    }),
    tableRow({
      pid: 5100102,
      pgid: 5100102,
      started: 'Tue Oct 20 22:34:18 2026',
      name: 'node',
    }),
    tableRow({
      pid: 5100103,
      pgid: 5100103,
      started: 'Tue Oct 20 22:34:18 2026',
      name: 'node',
      zombie: true,
    }),
  ]);

  assert.deepEqual(
    rows.map(({ identity, name }) => ({ identity, name })),
    [
      { identity: '5100101 Fri Oct 9 22:34:18 2026', name: 'tmux' },
      { identity: '5100102 Tue Oct 20 22:34:18 2026', name: 'node' },
    ],
  );

  assert.equal(
    jobRows([
      tableRow({
        pid: 5100101,
        pgid: 5100101,
        started: 'Fri Oct  9 22:34:18 2026',
        name: 'node',
      }),
    ])[0]!.identity,
    rows[0]!.identity,
  );
});
