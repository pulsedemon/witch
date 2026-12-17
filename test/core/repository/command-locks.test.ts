import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test, vi } from 'vitest';
import { NativeStop, NativeStopTimeout } from '../../../src/agents/shutdown.js';
import { runCommand } from '../../../src/core/repository/command.js';
import { openLocked, tryOpenLocked } from '../../../src/persistence/lock.js';
import {
  guardExit,
  endMembers,
  memberScript,
} from '../../fixtures/lock-guard.js';
import { scratch } from '../../fixtures/scratch.js';
import { quote } from '../../../src/shell.js';
import {
  eventually,
  settled,
  unlessAborted,
  written,
} from '../../fixtures/within.js';

/** runs `script` under `sh`, or `command`, with a held lock and a FIFO that reports the guard's exit; `free` says whether the lock can be taken. */
async function guarded(
  signal: AbortSignal,
  script: (log: string) => string,
  command = 'sh',
  timeout = 0,
) {
  const cwd = await scratch('witch-command-locks-');
  const log = join(cwd, 'log');
  await writeFile(log, '');
  const path = join(cwd, 'lock');
  const lock = await openLocked(path, constants.O_RDWR | constants.O_CREAT);
  const guard = await guardExit(cwd);
  const stop = new AbortController();
  const close = new AbortController();

  const run = runCommand(command, ['-c', script(log)], {
    cwd,
    timeout,
    signal: stop.signal,
    release: close.signal,
    killSignal: 'SIGTERM',
    locks: [lock, guard.writer],
  });

  run.catch(() => {});
  const done = settled(run);

  onTestFinished(async () => {
    await endMembers(log);
    await lock.close().catch(() => {});
    await guard.writer.close().catch(() => {});
  });

  const lines = async () => (await readFile(log, 'utf8')).split('\n');

  const logged = async (match: (line: string) => boolean) => {
    await written(log, async () => (await lines()).some(match), signal);

    return (await lines()).find(match)!;
  };

  /** resolves once the member has logged `count` SIGTERMs. */
  const terms = (count: number) =>
    written(
      log,
      async () =>
        (await lines()).filter((line) => line === 'term').length >= count,
      signal,
    );

  const member = async () =>
    Number((await logged((line) => line.startsWith('member '))).slice(7));

  return {
    run,
    settled: done,
    stop,
    close,
    lock,
    exited: guard.exited,
    logged,
    terms,
    member,
    free: async () => {
      const probe = await tryOpenLocked(path, constants.O_RDONLY);
      await probe?.close();

      return probe !== undefined;
    },
  };
}

test('a released command leaves its lock with the guard until a member ignoring SIGTERM exits', async ({
  signal,
}) => {
  const command = await guarded(signal, (log) => memberScript(log));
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
  const command = await guarded(signal, (log) =>
    memberScript(log, { exitOn: 2 }),
  );

  await command.member();
  command.close.abort(new NativeStop({ deadline: performance.now() }));
  command.stop.abort();
  await assert.rejects(command.run, NativeStopTimeout);
  await command.lock.close();
  await command.exited();
  assert.equal(await command.free(), true);
});

test('the guard stops its command at its timeout after a release without a stop', async ({
  signal,
}) => {
  const timeout = 500;
  const started = performance.now();

  const command = await guarded(
    signal,
    (log) => memberScript(log, { exitOn: 1 }),
    'sh',
    timeout,
  );

  await command.member();
  command.close.abort(new NativeStop({ deadline: performance.now() }));
  await assert.rejects(command.run, NativeStopTimeout);
  await command.terms(1);

  assert.ok(
    performance.now() - started >= timeout,
    'the release itself stopped the command',
  );

  await command.lock.close();
  await command.exited();
  assert.equal(await command.free(), true);
});

test('a command the guard stops at its timeout fails even when it exits cleanly', async () => {
  const cwd = await scratch('witch-command-locks-timeout-');

  const lock = await openLocked(
    join(cwd, 'lock'),
    constants.O_RDWR | constants.O_CREAT,
  );

  onTestFinished(() => lock.close().catch(() => {}));
  // only the guard's timer fires, as when the caller's is late
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  onTestFinished(() => void vi.useRealTimers());

  const run = runCommand(
    'sh',
    ['-c', `trap 'exit 0' TERM; while :; do sleep 0.05; done`],
    {
      cwd,
      timeout: 100,
      killSignal: 'SIGTERM',
      locks: [lock],
    },
  );

  await assert.rejects(run, /Timed out after 100 ms/);
});

test('a guard outlives the command it leads while a member the command left lives', async ({
  signal,
}) => {
  // the member's output goes elsewhere, so only the guard can keep the command pending
  const command = await guarded(
    signal,
    (log) =>
      `${memberScript(log, { leave: true, quiet: true })}\necho leader $$ >> ${quote(log)}`,
  );

  const member = await command.member();

  const leader = Number(
    (await command.logged((line) => line.startsWith('leader '))).slice(7),
  );

  await eventually(signal, 'the leader to exit', () => {
    try {
      process.kill(leader, 0);

      return false;
    } catch {
      return true;
    }
  });

  // the guard stops its group every 50 ms. a guard that let go at the leader's exit would be gone by its next check of
  // the group, within one period, so a third stop means it has checked and found the member
  command.stop.abort();
  await command.terms(3);
  await command.lock.close();
  assert.equal(command.settled(), false);
  assert.equal(await command.free(), false, 'the guard holds the lock');
  process.kill(member, 'SIGKILL');
  await assert.rejects(command.run, { name: 'AbortError' });
  await command.exited();
  assert.equal(await command.free(), true);
});

test('a stopped command lets go of its output once its leader exits, so a member that exits on a broken pipe ends', async ({
  signal,
}) => {
  const command = await guarded(signal, (log) =>
    memberScript(log, { chatty: true }),
  );

  await command.member();
  command.stop.abort();

  await assert.rejects(unlessAborted(command.run, signal), {
    name: 'AbortError',
  });

  await command.lock.close();
  await command.exited();
  assert.equal(await command.free(), true);
});

test('a member left unreaped by a parent outside the group does not hold the lock', async ({
  signal,
}) => {
  const command = await guarded(
    signal,
    (log) =>
      `perl -e 'my $c = fork; exit 0 unless $c; setpgrp(0, 0); open my $l, ">>", $ARGV[0]; print $l "parent $$\\n"; close $l; sleep 1 while -e $ARGV[0]' ${quote(log)} >/dev/null 2>&1 &`,
  );

  await command.logged((line) => line.startsWith('parent '));
  await command.run;
  await command.lock.close();
  assert.equal(await command.free(), true);
  await command.exited();
});

test('a command that cannot start fails and frees its lock', async ({
  signal,
}) => {
  const command = await guarded(signal, () => '', './missing');
  await assert.rejects(command.run, /Command failed/);
  await command.lock.close();
  assert.equal(await command.free(), true);
  await command.exited();
});

for (const mode of ['exit', 'execve'])
  test(`a guarded command keeps its lock after its Witch ${mode === 'exit' ? 'exits' : 'replaces itself'}`, async ({
    signal,
  }) => {
    const cwd = await scratch('witch-command-locks-exit-');
    const log = join(cwd, 'log');
    await writeFile(log, '');
    const guard = await guardExit(cwd);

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

    try {
      const lines = async () => (await readFile(log, 'utf8')).split('\n');

      await written(
        log,
        async () => (await lines()).some((line) => line.startsWith('member ')),
        signal,
      );

      const member = Number(
        (await lines()).find((line) => line.startsWith('member '))!.slice(7),
      );

      const replaced = once(createInterface({ input: child.stdout }), 'line');
      const exited = once(child, 'exit');
      child.stdin.write('go\n');

      assert.deepEqual(
        await (mode === 'exit' ? exited : replaced),
        mode === 'exit' ? [0, null] : ['replaced'],
      );

      const lock = join(cwd, 'lock');
      assert.equal(await tryOpenLocked(lock, constants.O_RDONLY), undefined);
      process.kill(member, 'SIGKILL');
      await guard.exited();
      const free = await tryOpenLocked(lock, constants.O_RDONLY);
      assert.notEqual(free, undefined);
      await free!.close();
    } finally {
      child.kill('SIGKILL');
      await endMembers(log);
      await guard.writer.close().catch(() => {});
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
  const release = new AbortController();
  release.abort(new NativeStop({ deadline: performance.now() }));

  await assert.rejects(
    runCommand('sleep', ['1'], { cwd, timeout: 0, release: release.signal }),
    NativeStopTimeout,
  );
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
            WITCH_GUARD_ENV: options,
            ...(supplied ? { NODE_OPTIONS: options } : {}),
          },
        },
      );

      assert.equal(stdout, `${supplied ? options : 'unset'}/${options}`);
    } finally {
      await lock.close();
    }
  });

test("a guarded command's environment cannot break the guard's membership listing", async ({
  signal,
}) => {
  const cwd = await scratch('witch-command-locks-env-');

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
