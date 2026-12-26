import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test, vi } from 'vitest';
import { NativeStop, NativeStopTimeout } from '../../../src/agents/shutdown.js';
import {
  guardBuild,
  gitIn,
} from '../../../src/core/repository/checkout-git.js';
import { runCommand } from '../../../src/core/repository/command.js';
import { reapRestartChildren } from '../../../src/restart-children.js';
import { openLocked, tryOpenLocked } from '../../../src/persistence/lock.js';
import { ps } from '../../../src/persistence/process.js';
import { quote } from '../../../src/shell.js';
import {
  endMembers,
  memberScript,
  waitForOrphanGuard,
  watchGuard,
} from '../../fixtures/lock-guard.js';
import { pauseProbe } from '../../fixtures/processes.js';
import { git } from '../../fixtures/git.js';
import { withGit } from '../../fixtures/merged.js';
import { shellGate } from '../../fixtures/shell-gate.js';
import { scratch } from '../../fixtures/scratch.js';
import { settled, unlessAborted, written } from '../../fixtures/within.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

configureGitEnvironment();

/**
 * a guard whose cwd holds `probe` logs to `log` the end of its descriptor 3 (`released`), each signal it sends its group
 * before sending it (`stop`), its command's exit (`leader exited`) and its first wait after a membership check that followed that exit
 * (`stayed`). SIGUSR2 fires the guard's deadline after one more run of its repeating stop (`deadline <delay>`). it also
 * writes the DYLD_LIBRARY_PATH it started with to `loader`.
 * a launcher whose cwd holds `gate` writes `ready` there and waits until `gate` is removed before it starts the guard.
 * the index guard's launcher waits the same way after it forks, so the guard starts without waiting.
 */
vi.mock('../../../src/core/repository/lock-guard.js', async (original) => {
  const gate = String.raw`
if (-e 'gate') {
  open(my $ready, '>', 'ready') or die $!;
  close $ready;
  select(undef, undef, undef, 0.02) while -e 'gate';
}
`;

  const probe = String.raw`
const probe = require('node:fs');
const probing = probe.existsSync('probe');
const probeDelay = JSON.parse(process.argv[1])[4];
let probeRepeat;
let probeChecked = false;
let probeStayed = false;
const note = (line) => {
  try {
    probe.appendFileSync('log', line + '\n', { flag: probe.constants.O_WRONLY | probe.constants.O_APPEND });
  } catch {}
};
if (probing) {
  probe.writeFileSync('loader', process.env.DYLD_LIBRARY_PATH ?? '');
  const send = process.kill.bind(process);
  // only a real signal to the group is a stop, not a liveness check of a process
  process.kill = (pid, signal) => {
    if (pid < 0 && signal) note('stop');
    return send(pid, signal);
  };
  const net = require('node:net');
  const Socket = net.Socket;
  // child_process builds its pipes with net.Socket too, so only the guard's descriptor 3 is marked
  net.Socket = function (...args) {
    const socket = new Socket(...args);
    if (args[0]?.fd === 3) socket.once('end', () => note('released'));
    return socket;
  };
  net.Socket.prototype = Socket.prototype;
  const children = require('node:child_process');
  const launch = children.spawn;
  let leaderGone = false;
  let spawned = 0;
  // these listeners come before the guard's own, which run in the same emit
  children.spawn = (...args) => {
    const child = launch(...args);
    if (spawned++ === 0)
      child.on('exit', () => {
        leaderGone = true;
        note('leader exited');
      });
    else if (leaderGone) child.on('close', () => (probeChecked = true));
    return child;
  };
}
const setInterval = (callback, ...rest) => {
  probeRepeat = callback;
  return globalThis.setInterval(callback, ...rest);
};
const setTimeout = (callback, delay, ...rest) => {
  // the guard schedules its deadline before it starts repeating stops, so later timers of the same delay stay real
  if (probing && !probeRepeat && delay === probeDelay)
    return process.once('SIGUSR2', () => {
      probeRepeat?.();
      note('deadline ' + delay);
      callback();
    });
  if (probeChecked && !probeStayed) {
    probeStayed = true;
    note('stayed');
  }
  return globalThis.setTimeout(callback, delay, ...rest);
};
`;

  const module = await original<{
    holdIndex: string;
    lockGuard: string;
    orphanLauncher: string;
  }>();

  return {
    ...module,
    holdIndex: module.holdIndex.replace(
      'exit 0 if $pid;',
      `if ($pid) { ${gate} exit 0; }`,
    ),
    lockGuard: probe + module.lockGuard,
    orphanLauncher: gate + module.orphanLauncher,
  };
});

/** `probe` enables guard notifications. with a timeout, `deadline` fires the guard's timer. */
async function guarded(
  signal: AbortSignal,
  script: (log: string) => string,
  { command = 'sh', timeout = 0, probe = false, gate = false } = {},
) {
  const cwd = await scratch('witch-command-locks-');
  const log = join(cwd, 'log');
  await writeFile(log, '');

  if (probe) await writeFile(join(cwd, 'probe'), '');

  if (gate) await writeFile(join(cwd, 'gate'), '');

  const path = join(cwd, 'lock');
  const lock = await openLocked(path, constants.O_RDWR | constants.O_CREAT);
  onTestFinished(() => lock.close().catch(() => {}));
  const guard = watchGuard(cwd);
  onTestFinished(guard.close);
  onTestFinished(() => endMembers(log));
  const stop = new AbortController();
  const close = new AbortController();

  const run = runCommand(command, ['-c', script(log)], {
    cwd,
    timeout,
    signal: stop.signal,
    release: close.signal,
    killSignal: 'SIGTERM',
    locks: [lock],
  });

  const done = settled(run);

  const ready = () =>
    vi.waitFor(() => assert.ok(existsSync(join(cwd, 'ready'))));

  const lines = async () => (await readFile(log, 'utf8')).split('\n');

  const logged = async (match: (line: string) => boolean) => {
    await written(log, async () => (await lines()).some(match), signal);

    return (await lines()).find(match)!;
  };

  /** resolves once the log's lines satisfy `check`. */
  const seen = (check: (lines: string[]) => boolean) =>
    written(log, async () => check(await lines()), signal);

  const member = async () => {
    // a command that ends first settles the run instead of logging its member
    const line = await Promise.race([
      logged((line) => line.startsWith('member ')),
      run.then(
        () => new Error('the command ended before its member started'),
        (error: unknown) => error,
      ),
    ]);

    if (typeof line !== 'string') throw line;

    return Number(line.slice(7));
  };

  return {
    run,
    settled: done,
    lines,
    deadline: async () => assert.ok(await guard.kill('SIGUSR2')),
    stop,
    close,
    lock,
    exited: guard.exited,
    guardPid: guard.pid,
    launcher: guard.child,
    /** resolves once a gated launcher is waiting. */
    ready,
    /** lets the gated launcher start its guard. */
    open: () => rm(join(cwd, 'gate')),
    output: guard.child().stdout!,
    log,
    logged,
    seen,
    member,
    free: async () => {
      const probe = await tryOpenLocked(path, constants.O_RDONLY);
      await probe?.close();

      return probe !== undefined;
    },
  };
}

test('a restart waits until the guard launcher has exited', async ({
  signal,
}) => {
  const command = await guarded(signal, memberScript, { gate: true });
  await command.ready();
  let reaped = false;
  const waiting = reapRestartChildren().then(() => (reaped = true));
  await setImmediate();
  assert.equal(reaped, false);
  await command.open();
  await waiting;
  assert.notEqual(command.launcher().exitCode, null);
});

test('a restart waits for a launcher that starts while it waits', async ({
  signal,
}) => {
  const first = await guarded(signal, memberScript, { gate: true });
  await first.ready();
  let reaped = false;
  const waiting = reapRestartChildren().then(() => (reaped = true));
  const second = await guarded(signal, memberScript, { gate: true });
  await second.ready();
  const gone = once(first.launcher(), 'exit');
  await first.open();
  await gone;
  await setImmediate();
  assert.equal(reaped, false);
  await second.open();
  await waiting;
  assert.notEqual(second.launcher().exitCode, null);
});

test('a restart fails when a guard launcher does not exit in time', async ({
  signal,
}) => {
  const command = await guarded(signal, memberScript, { gate: true });
  await command.ready();
  await assert.rejects(reapRestartChildren(1), /did not exit within 1 ms/);
  await command.open();
  await command.member();
});

test('a command whose guard ends without reporting a result fails', async ({
  signal,
}) => {
  const command = await guarded(signal, memberScript);
  const member = await command.member();
  process.kill(await command.guardPid(), 'SIGKILL');
  process.kill(member, 'SIGKILL');
  // the launcher itself exited 0 long before, so only the missing result can fail the command
  await assert.rejects(command.run, { message: /Command failed/, code: null });
});

test('a released command leaves its lock with the guard until a member ignoring SIGTERM exits', async ({
  signal,
}) => {
  const command = await guarded(signal, memberScript);
  const member = await command.member();
  command.stop.abort();
  await command.logged((line) => line === 'term');
  assert.equal(command.settled(), false, 'a stop without a release waits');
  command.close.abort(new NativeStop({ deadline: performance.now() }));
  await assert.rejects(command.run, NativeStopTimeout);
  await command.lock.close();
  assert.equal(await command.free(), false);
  process.kill(member, 'SIGKILL');
  await command.exited();
  assert.equal(await command.free(), true);
});

test('the guard repeats the stop after the caller is released', async ({
  signal,
}) => {
  const command = await guarded(signal, memberScript, { probe: true });
  const member = await command.member();
  command.close.abort(new NativeStop({ deadline: performance.now() }));
  command.stop.abort();
  await assert.rejects(command.run, NativeStopTimeout);
  await appendFile(command.log, 'caller released\n');

  // the guard logs each send before making it, so a send logged after the marker came after the release
  await command.seen((lines) => {
    const sends = lines.filter((line) => line === 'stop').length;

    return (
      sends >= 2 && lines.indexOf('caller released') < lines.lastIndexOf('stop')
    );
  });

  await command.lock.close();
  process.kill(member, 'SIGKILL');
  await command.exited();
  assert.equal(await command.free(), true);
});

test('the guard stops its command at its timeout after a release without a stop', async ({
  signal,
}) => {
  // the caller's own timer can't fire during the test, so only the guard's deadline can stop the command
  const timeout = 3_600_000;

  const command = await guarded(
    signal,
    (log) => memberScript(log, { exitOn: 1 }),
    { timeout, probe: true },
  );

  await command.member();
  const caller = vi.spyOn(process, 'kill');
  command.close.abort(new NativeStop({ deadline: performance.now() }));
  await assert.rejects(command.run, NativeStopTimeout);
  await command.logged((line) => line === 'released');

  // the member can handle an early signal after the guard logs its deadline.
  assert.deepEqual(
    caller.mock.calls.filter(([, sent]) => sent !== 0),
    [],
    'the caller sent a signal on release',
  );

  await command.deadline();
  await command.logged((line) => line === 'term');
  const lines = await command.lines();
  const reached = lines.indexOf(`deadline ${timeout}`);
  assert.notEqual(reached, -1, 'the guard reached its deadline');

  // an early `term` also catches signals sent outside the guard's probe.
  assert.equal(
    lines.slice(0, reached).some((line) => line === 'stop' || line === 'term'),
    false,
    'the release itself stopped the command',
  );

  await command.lock.close();
  await command.exited();
  assert.equal(await command.free(), true);
});

test('a command the guard stops at its timeout fails even when it exits cleanly', async ({
  signal,
}) => {
  // only the guard's deadline fires, as when the caller's timer is late
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  onTestFinished(() => void vi.useRealTimers());

  const command = await guarded(
    signal,
    // a second SIGTERM can arrive after Perl restores the default handler during normal exit.
    () =>
      `exec /usr/bin/perl -MPOSIX -e '$SIG{TERM} = sub { POSIX::_exit(0) }; $| = 1; print "ready"; POSIX::pause()'`,
    { timeout: 100, probe: true },
  );

  onTestFinished(() => command.stop.abort());
  // a command that fails to start settles the run instead of getting ready
  await Promise.race([once(command.output, 'data', { signal }), command.run]);
  await command.deadline();

  await assert.rejects(command.run, {
    message: /Timed out after 100 ms/,
    code: 0,
  });

  assert.ok((await command.lines()).includes('deadline 100'));
});

test('a guard outlives the command it leads while a member the command left lives', async ({
  signal,
}) => {
  // the member's output goes elsewhere, so only the guard can keep the command pending
  const command = await guarded(
    signal,
    (log) => memberScript(log, { leave: true, quiet: true }),
    { probe: true },
  );

  const member = await command.member();
  await command.logged((line) => line === 'leader exited');
  const gone = command.exited();

  // a guard that let go at the leader's exit would end at its next check of the group instead of waiting again
  await Promise.race([
    command.logged((line) => line === 'stayed'),
    gone.then(() => assert.fail('the guard exited while its member lived')),
  ]);

  command.stop.abort();
  await command.logged((line) => line === 'term');
  await command.lock.close();
  assert.equal(command.settled(), false);
  assert.equal(await command.free(), false, 'the guard holds the lock');
  process.kill(member, 'SIGKILL');
  await assert.rejects(command.run, { name: 'AbortError' });
  await gone;
  assert.equal(await command.free(), true);
});

test('a stopped command lets go of its output once its leader exits, so a member that exits on a broken pipe ends', async ({
  signal,
}) => {
  const command = await guarded(signal, memberScript);
  const member = await command.member();
  const closed = once(command.output, 'close', { signal });
  command.stop.abort();
  await closed;
  process.kill(member, 'SIGUSR2');

  await assert.rejects(unlessAborted(command.run, signal), {
    name: 'AbortError',
  });

  assert.ok((await command.lines()).includes('EPIPE'));
  await command.lock.close();
  assert.equal(await command.free(), true);
});

test('a member left unreaped by a parent outside the group does not hold the lock', async ({
  signal,
}) => {
  const script = String.raw`
use Fcntl qw(O_WRONLY O_APPEND);
my $child = fork;
exit 0 unless $child;
setpgrp(0, 0);
sysopen(my $log, $ARGV[0], O_WRONLY | O_APPEND) or do {
  exit 0 if $!{ENOENT};
  die "Cannot open log: $!";
};
print $log "parent $$\n";
close $log;
sleep 1 while -e $ARGV[0];
`;

  const command = await guarded(
    signal,
    (log) => `perl -e ${quote(script)} ${quote(log)} &`,
  );

  const parent = await command.logged((line) => /^parent [1-9]\d*$/.test(line));
  await command.exited();
  await command.lock.close();
  assert.equal(await command.free(), true);
  assert.equal(command.settled(), false, 'the parent still holds the pipes');
  process.kill(Number(parent.slice(7)), 'SIGTERM');
  await command.run;
});

test('a command that cannot start fails and frees its lock', async ({
  signal,
}) => {
  const command = await guarded(signal, () => '', {
    command: './missing',
  });

  // the guard reports 127 when it can't spawn the command, unlike a guard that fails to start itself
  await assert.rejects(command.run, { message: /Command failed/, code: 127 });
  await command.lock.close();
  assert.equal(await command.free(), true);
});

async function indexRepository() {
  const cwd = await scratch('witch-index-guard-restart-');
  await git(cwd, 'init', '-b', 'main');

  await git(
    cwd,
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--allow-empty',
    '-m',
    'initial',
  );

  return cwd;
}

test('cancelling index preparation signals Git after the launcher exits', async (t) => {
  const install = await indexRepository();
  const root = await scratch('witch-index-guard-cancel-');
  const marker = join(root, 'ready');
  await writeFile(marker, '');
  const head = await git(install, 'rev-parse', 'HEAD');
  const stop = new AbortController();

  const guard = watchGuard(install, (child) =>
    child.spawnargs.includes(join(install, '.git/index.lock')),
  );

  t.onTestFinished(guard.close);

  await withGit(
    root,
    ['update-ref'],
    `
if (args.includes('--stdin')) {
  process.once('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 2 ** 30);
  writeFileSync(${JSON.stringify(marker)}, 'ready');
  return;
}
`,
    async () => {
      const result = guardBuild(
        gitIn(install, stop.signal),
        'main',
        head,
        async () => {
          assert.fail('the transaction was not prepared');
        },
      );

      try {
        await Promise.race([
          written(
            marker,
            async () => (await readFile(marker, 'utf8')) === 'ready',
            t.signal,
          ),
          result.then(() => assert.fail('the guard ended before Git started')),
        ]);

        await reapRestartChildren();
        assert.equal(guard.child().exitCode, 0);
        stop.abort();

        await unlessAborted(
          assert.rejects(result, (error) => error === stop.signal.reason),
          t.signal,
        );
      } finally {
        await guard.close();
      }
    },
  );
});

test('restart waits for the index guard launcher after it forks', async (t) => {
  const cwd = await indexRepository();
  const hold = join(cwd, 'gate');
  await writeFile(hold, '');
  const head = await git(cwd, 'rev-parse', 'HEAD');

  const guard = watchGuard(cwd, (child) =>
    child.spawnargs.includes(join(cwd, '.git/index.lock')),
  );

  t.onTestFinished(guard.close);

  assert.equal(
    await guardBuild(gitIn(cwd), 'main', head, async () => {
      await guard.pid();

      try {
        await assert.rejects(reapRestartChildren(1), /index guard launcher/);
      } finally {
        await rm(hold);
      }

      await reapRestartChildren();
      assert.equal(guard.child().exitCode, 0);
    }),
    'built',
  );
});

test('the prepared Git transaction outlives execve without leaving a zombie', async (t) => {
  const cwd = await indexRepository();
  const lock = join(cwd, '.git/index.lock');
  const head = await git(cwd, 'rev-parse', 'HEAD');

  const update = () =>
    git(
      cwd,
      '-c',
      'core.filesRefLockTimeout=0',
      '-c',
      'reftable.lockTimeout=0',
      'update-ref',
      'HEAD',
      head,
      head,
    );

  const gate = await shellGate(cwd);
  t.onTestFinished(gate.close);

  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(
        new URL('../../fixtures/index-guard-restart.mts', import.meta.url),
      ),
    ],
    { cwd, stdio: ['pipe', 'pipe', 'inherit'] },
  );

  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });

  try {
    const [line] = await unlessAborted(
      Promise.race([
        once(output, 'line'),
        exited.then(() =>
          assert.fail('the replacement exited before reporting'),
        ),
      ]),
      t.signal,
    );

    const { pid, launcher } = JSON.parse(String(line)) as {
      pid: number;
      launcher: number;
    };

    const snapshot = await readFile(lock, 'utf8');
    assert.notEqual(Number((await ps('ppid=', [pid]))[0]), child.pid);
    assert.deepEqual(await ps('pid=', [launcher]), []);
    assert.equal(existsSync(snapshot), true);
    await assert.rejects(update, /lock/);
    gate.release();
    await waitForOrphanGuard(pid, t.signal, launcher);
    await vi.waitFor(async () => assert.deepEqual(await ps('pid=', [pid]), []));
    assert.equal(existsSync(snapshot), false);
    assert.equal(existsSync(lock), false);
    await update();
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  } finally {
    gate.release();

    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await exited;
    output.close();
  }
});

for (const mode of ['exit', 'execve'])
  test(`a guarded command keeps its lock after its Witch ${mode === 'exit' ? 'exits' : 'replaces itself'}`, async ({
    signal,
  }) => {
    const cwd = await scratch('witch-command-locks-exit-');
    const log = join(cwd, 'log');
    await writeFile(log, '');

    const child = spawn(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        fileURLToPath(
          new URL('../../fixtures/guarded-exit.mts', import.meta.url),
        ),
        mode,
      ],
      { cwd, stdio: ['pipe', 'pipe', 'inherit'] },
    );

    // registered at spawn, so a helper that fails to start or exits early ends the waits below
    const exited = once(child, 'exit');

    try {
      const lines = async () => (await readFile(log, 'utf8')).split('\n');

      const started = await Promise.race([
        written(
          log,
          async () =>
            (await lines()).some((line) => line.startsWith('member ')),
          signal,
        ),
        exited.then(() => false),
      ]);

      assert.ok(started, 'the helper exited before its member started');

      const member = Number(
        (await lines()).find((line) => line.startsWith('member '))!.slice(7),
      );

      // a helper that fails or closes its output without a line fails the wait instead of leaving it pending
      const outcome = new Promise<unknown[]>((resolve, reject) => {
        child.stdin.on('error', reject);

        if (mode === 'exit') exited.then(resolve, reject);
        else
          createInterface({ input: child.stdout })
            .once('line', (line) => resolve([line]))
            .once('error', reject)
            .once('close', () =>
              reject(new Error('the helper closed its output')),
            );
      });

      child.stdin.write('go\n');

      assert.deepEqual(
        await unlessAborted(outcome, signal),
        mode === 'exit' ? [0, null] : ['replaced'],
      );

      const lock = join(cwd, 'lock');
      const guard = /^guard (\d+) (\d+)$/m.exec(await readFile(log, 'utf8'));
      assert.ok(guard, 'the helper did not record its guard');

      // a guard or launcher still under the replaced helper stays a zombie there, which nothing reaps
      if (mode === 'execve') {
        assert.notEqual(
          Number((await ps('ppid=', [Number(guard[1])]))[0]),
          child.pid,
        );

        assert.deepEqual(await ps('pid=', [Number(guard[2])]), []);
      }

      const held = await tryOpenLocked(lock, constants.O_RDONLY);
      await held?.close();
      assert.equal(held, undefined);
      process.kill(member, 'SIGKILL');
      await waitForOrphanGuard(Number(guard[1]), signal, Number(guard[2]));

      if (mode === 'execve')
        await vi.waitFor(async () =>
          assert.deepEqual(await ps('pid=', [Number(guard[1])]), []),
        );

      const free = await tryOpenLocked(lock, constants.O_RDONLY);
      assert.notEqual(free, undefined);
      await free!.close();
    } finally {
      child.kill('SIGKILL');
      await endMembers(log);
    }
  });

test('a command holding locks refuses a stop signal its guard cannot catch', async () => {
  const cwd = await scratch('witch-command-locks-kill-');

  const lock = await openLocked(
    join(cwd, 'lock'),
    constants.O_RDWR | constants.O_CREAT,
  );

  try {
    await assert.rejects(
      runCommand('sh', ['-c', 'true'], { cwd, timeout: 0, locks: [lock] }),
      /can't stop with SIGKILL/,
    );
  } finally {
    await lock.close();
  }
});

test('a release ends the wait for a command run without a stop signal', async () => {
  const cwd = await scratch('witch-command-release-');
  const paused = pauseProbe((child) => child.spawnfile === 'sh');
  onTestFinished(paused.close);
  const release = new AbortController();
  release.abort(new NativeStop({ deadline: performance.now() }));

  await assert.rejects(
    runCommand('sh', ['-c', 'true'], {
      cwd,
      timeout: 0,
      release: release.signal,
    }),
    NativeStopTimeout,
  );

  await paused.started;
  assert.equal(paused.ended, false);
});

test('a guarded command and its guard get the variables its Perl launcher would act on or lose', async () => {
  const cwd = await scratch('witch-command-locks-launcher-');
  await writeFile(join(cwd, 'probe'), '');

  const lock = await openLocked(
    join(cwd, 'lock'),
    constants.O_RDWR | constants.O_CREAT,
  );

  // Perl stops at startup on either Perl setting and warns on stderr about a bad locale, and macOS strips DYLD_* variables
  // from Perl and sh, so Node reads them. the launcher's own prefix must survive on a command's variable
  const variables = {
    DYLD_LIBRARY_PATH: '/var/empty',
    PERL5OPT: '-MWitch::Missing',
    PERL_UNICODE: 'not-a-valid-mode',
    LC_ALL: 'xx_XX.bogus',
    WITCH_GUARD_VAR_KEPT: 'kept',
  };

  try {
    const { stdout, stderr } = await runCommand(
      process.execPath,
      [
        '-e',
        `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(variables))}.map((name) => [name, process.env[name]]))))`,
      ],
      {
        cwd,
        timeout: 0,
        killSignal: 'SIGTERM',
        locks: [lock],
        env: { ...process.env, ...variables },
      },
    );

    assert.deepEqual(JSON.parse(stdout), variables);
    assert.equal(stderr, '');

    // a runtime that needs a loader variable could not start the guard without it
    assert.equal(
      await readFile(join(cwd, 'loader'), 'utf8'),
      variables.DYLD_LIBRARY_PATH,
    );
  } finally {
    await lock.close();
  }
});

for (const supplied of [true, false])
  test(`a guarded command gets ${supplied ? 'the NODE_OPTIONS its guard starts without' : 'no NODE_OPTIONS when none is supplied'}, and its own guard envelope variable`, async () => {
    const cwd = await scratch('witch-command-locks-options-');

    const lock = await openLocked(
      join(cwd, 'lock'),
      constants.O_RDWR | constants.O_CREAT,
    );

    // a missing preload would stop a guard that started with it
    const options = `--require ${join(cwd, 'missing.cjs')}`;
    const envelope = `--require ${join(cwd, 'missing-envelope.cjs')}`;
    const env = { ...process.env };
    delete env.NODE_OPTIONS;

    try {
      const { stdout } = await runCommand(
        'sh',
        ['-c', 'printf %s/%s "${NODE_OPTIONS-unset}" "$WITCH_GUARD_ENV"'],
        {
          cwd,
          timeout: 0,
          killSignal: 'SIGTERM',
          locks: [lock],
          env: {
            ...env,
            WITCH_GUARD_ENV: envelope,
            ...(supplied ? { NODE_OPTIONS: options } : {}),
          },
        },
      );

      assert.equal(stdout, `${supplied ? options : 'unset'}/${envelope}`);
    } finally {
      await lock.close();
    }
  });

test("a guarded command's environment cannot break the guard's membership listing", async ({
  signal,
}) => {
  const cwd = await scratch('witch-command-locks-env-');
  const guard = watchGuard(cwd);
  onTestFinished(guard.close);

  const lock = await openLocked(
    join(cwd, 'lock'),
    constants.O_RDWR | constants.O_CREAT,
  );

  try {
    // perl dies at startup on a module it can't load
    await unlessAborted(
      runCommand('true', [], {
        cwd,
        timeout: 0,
        killSignal: 'SIGTERM',
        locks: [lock],
        env: { ...process.env, PERL5OPT: '-MWitch::Missing' },
      }),
      signal,
    );
  } finally {
    await lock.close();
  }
});
