import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { test, vi } from 'vitest';
import { toolGuards } from '../../../src/agents/claude/review-hold.js';
import { stopOptions } from '../../../src/agents/shutdown.js';
import * as locks from '../../../src/persistence/lock.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import * as commands from '../../../src/core/repository/command.js';
import {
  type clearDeletedBases,
  refreshInstall,
  retryDue,
} from '../../../src/core/repository/install-refresh.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { watchTerminal } from '../../../src/ui/terminal/terminal.js';
import { FixtureAgent, TurnGate } from '../../fixtures/agent.js';
import {
  activity,
  fixture,
  notices,
  when,
} from '../../fixtures/coordinator.js';
import { record } from '../../fixtures/store.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import {
  answerTurns,
  ask,
  owners,
  refreshed,
  stored,
} from '../../fixtures/coordinator-peer-requests.js';
import { git } from '../../fixtures/git.js';
import {
  mergedOrigin,
  pullRequest,
  refreshStep,
  withGit,
} from '../../fixtures/merged.js';
import { exists, written } from '../../fixtures/within.js';

async function checkRefresh(log: string) {
  const commands = (await readFile(log, 'utf8')).trimEnd().split('\n');

  assert.deepEqual(
    commands.map((line) => refreshStep(line.split(' '))),
    ['install', 'build'],
  );
}

async function watched(
  register: RegisterCleanup,
  script = '',
  clear?: typeof clearDeletedBases,
) {
  const { coordinator, root, store, project, memory, a } = await fixture();
  const { origin, tip } = await mergedOrigin(root, project);
  const install = join(root, 'install');
  await git(root, 'clone', '-q', origin, install);
  const previousPath = process.env.PATH;

  register(async () => {
    vi.useRealTimers();
    await coordinator.close();

    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const bin = join(root, 'bin');
  const calls = join(root, 'pnpm-calls');
  await mkdir(bin);

  await writeFile(
    join(bin, 'pnpm'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n${script}\n`,
    { mode: 0o755 },
  );

  process.env.PATH = `${bin}:${previousPath}`;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  register(
    watchMerges(
      { snapshot: undefined, subscribe: () => () => {}, unfollow: () => {} },
      coordinator,
      install,
      undefined,
      clear,
    ),
  );

  const fire = async () => {
    vi.advanceTimersByTime(30_000);
    await when(coordinator, () => coordinator.snapshot.phase === 'cleaning');
    await when(coordinator, () => coordinator.snapshot.phase === 'idle');
  };

  return {
    coordinator,
    a,
    root,
    store,
    project,
    memory,
    tip,
    install,
    calls,
    fire,
  };
}

async function recorded(
  register: RegisterCleanup,
  script = '',
  clear?: typeof clearDeletedBases,
) {
  const session = await watched(register, script, clear);
  const { install } = session;
  await git(install, 'switch', '-q', '-c', 'elsewhere');

  await refreshInstall(install, 'main', async () =>
    assert.fail('off the base'),
  );

  await git(install, 'switch', '-q', 'main');

  return session;
}

test('a running Witch rebuilds a recorded checkout as a cleaning operation once it is clean on its base', async (t) => {
  const { coordinator, install, calls, fire } = await recorded(
    t.onTestFinished,
  );

  await fire();

  assert.deepEqual(notices(coordinator), [
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`,
  ]);

  assert.equal(coordinator.snapshot.error, undefined);
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

test('a timer rebuild clears deleted bases once its cleaning ends and posts their failure after its own notice', async (t) => {
  let phase: string | undefined;

  const { coordinator, install, fire } = await recorded(
    t.onTestFinished,
    '',
    async (root) => {
      assert.equal(root, install);
      phase = coordinator.snapshot.phase;

      throw new Error('gh: Bad credentials (HTTP 401)');
    },
  );

  await fire();
  await when(coordinator, () => notices(coordinator).length === 2);
  assert.equal(phase, 'idle');

  assert.deepEqual(notices(coordinator), [
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`,
    "Witch couldn't clear pending rebuilds for deleted bases: gh: Bad credentials (HTTP 401)",
  ]);
});

test("a recorded rebuild that fails posts its failure without becoming the conversation's error", async (t) => {
  const { coordinator, install, fire } = await recorded(
    t.onTestFinished,
    'exit 1',
  );

  await fire();
  await when(coordinator, () => notices(coordinator).length > 0);
  const [failure, ...rest] = notices(coordinator);
  assert.deepEqual(rest, []);

  assert.ok(
    failure!.startsWith(`Witch's checkout at ${install} wasn't rebuilt:`),
  );

  assert.equal(coordinator.snapshot.error, undefined);
  assert.equal(await retryDue(install), undefined);
});

test('closing stops a recorded rebuild in flight and leaves it recorded', async (t) => {
  const { coordinator, install, calls } = await recorded(
    t.onTestFinished,
    `exec "${process.execPath}" -e "require('node:fs').watch('.')"`,
  );

  await writeFile(calls, '');
  vi.advanceTimersByTime(30_000);

  await written(
    calls,
    async () => (await readFile(calls, 'utf8')).endsWith('\n'),
    t.signal,
  );

  await coordinator.close();
  assert.deepEqual(notices(coordinator), []);
  assert.equal(await retryDue(install), 'main');
});

test('a resumed cleanup whose refresh is skipped settles, leaving the rebuild to the record', async (t) => {
  const { coordinator, tip, install } = await watched(t.onTestFinished);
  await git(install, 'switch', '-q', '-c', 'elsewhere');
  const progress: MergeCleanup = { install: {} };

  assert.equal(
    await coordinator.cleanUpMerge(pullRequest(tip), install, progress),
    true,
  );

  assert.equal(
    notices(coordinator).at(-1),
    `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt. Witch rebuilds it once it is clean on main.`,
  );

  await git(install, 'switch', '-q', 'main');
  assert.equal(await retryDue(install), 'main');
});

test('merge cleanup and the timer leave an install with an active peer alone until its turn ends', async (t) => {
  const { coordinator, tip, store, install, calls, fire } = await watched(
    t.onTestFinished,
  );

  const peer = await store.create(record(randomUUID(), install));
  t.onTestFinished(() => peer.close());
  peer.record.activity = activity();
  peer.record.process = await identifyProcess(process.pid);
  await peer.save(peer.record);
  assert.equal(await coordinator.cleanUpMerge(pullRequest(tip), install), true);
  const held = notices(coordinator);
  assert.match(held.at(-1)!, /another Witch conversation has a turn running/);
  await fire();
  assert.deepEqual(notices(coordinator), held);
  assert.equal(await exists(calls), false);
  assert.equal(await retryDue(install), 'main');
  delete peer.record.activity;
  await peer.save(peer.record);
  await fire();
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

async function withPeer(register: RegisterCleanup) {
  const setup = await recorded(register);
  const { store, memory, install } = setup;
  const agent = new FixtureAgent('a');

  const peer = new Coordinator(store, memory, [
    { adapter: agent, executable: 'a' },
  ]);

  register(() => peer.close());
  const nested = join(install, 'nested');
  await mkdir(nested);
  await peer.initialize(nested);

  return { ...setup, peer, agent, ...agent.sessions.at(-1)! };
}

test('a self-started native run holds the install checkout until the peer reports idle', async (t) => {
  const { install, project, peer, options, tip, calls, fire } = await withPeer(
    t.onTestFinished,
  );

  await git(project, 'commit', '--allow-empty', '-m', 'later merge');
  await git(project, 'push', 'origin', 'HEAD:main');
  const next = await git(project, 'rev-parse', 'HEAD');
  const { onEvent } = options;
  onEvent({ type: 'running', running: true });
  assert.equal(await options.checkoutReady!(), true);
  assert.equal(peer.snapshot.nativeRunning, true);
  assert.equal(peer.snapshot.phase, 'idle');
  await fire();
  assert.equal(await git(install, 'rev-parse', 'HEAD'), tip);
  assert.equal(await exists(calls), false);
  assert.equal(await retryDue(install), 'main');
  onEvent({ type: 'running', running: false, run: 'completed' });

  await when(
    peer,
    () => !peer.snapshot.nativeRunning && peer.snapshot.phase === 'idle',
  );

  await fire();
  assert.equal(await git(install, 'rev-parse', 'HEAD'), next);
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

test('a command holds the checkout across turn completion, before and after Codex lists its brew', async (t) => {
  const { peer, agent, session, options, fire, calls, install } =
    await withPeer(t.onTestFinished);

  const gate = (agent.gate = new TurnGate());
  const sending = peer.send('build');
  await gate.entered;
  let active = true;
  Object.defineProperty(session, 'backgroundActive', { get: () => active });
  gate.open();
  await sending;
  assert.deepEqual(peer.snapshot.backgroundCommands, []);
  await fire();
  assert.equal(await exists(calls), false);
  const command = { id: 'brew', description: 'build', startedAt: Date.now() };

  options.onEvent({
    type: 'command',
    command: { ...command, status: 'running' },
  });

  await fire();
  assert.equal(await exists(calls), false);
  assert.equal(await retryDue(install), 'main');
  active = false;

  options.onEvent({
    type: 'command',
    command: { ...command, status: 'completed' },
  });

  await fire();
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

test('a notification run keeps checkout access through native teardown even after the UI clears it', async (t) => {
  const { peer, session, options, fire, calls, install } = await withPeer(
    t.onTestFinished,
  );

  const closing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const close = session.close.bind(session);

  session.close = async (stop) => {
    closing.resolve();
    await finish.promise;
    await close(stop);
  };

  options.onEvent({ type: 'running', running: true });
  assert.equal(await options.checkoutReady!(), true);
  const closed = peer.close();

  try {
    await Promise.race([
      closing.promise,
      closed.then(() => assert.fail('no native teardown')),
    ]);

    assert.equal(peer.snapshot.nativeRunning, false);
    await fire();
    assert.equal(await exists(calls), false);
    assert.equal(await retryDue(install), 'main');
  } finally {
    finish.resolve();
    await closed;
  }

  await fire();
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

test('a failed close keeps the checkout until the native child actually exits', async (t) => {
  const { peer, session, options, fire, calls, install } = await withPeer(
    t.onTestFinished,
  );

  const exited = Promise.withResolvers<void>();
  const close = session.close.bind(session);
  Object.defineProperty(session, 'checkoutStopped', { value: exited.promise });

  session.close = async () => {
    throw new Error('child exit unconfirmed');
  };

  options.onEvent({ type: 'running', running: true });
  assert.equal(await options.checkoutReady!(), true);

  try {
    await assert.rejects(peer.close(), /child exit unconfirmed/);
    await fire();
    assert.equal(await exists(calls), false);
    assert.equal(await retryDue(install), 'main');
  } finally {
    await close();
    exited.resolve();
  }

  await fire();
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

test('a merge that joins an interrupted rebuild leaves the retry timer free to finish it', async (t) => {
  const { coordinator, install, calls, tip, fire } = await watched(
    t.onTestFinished,
  );

  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const published = Promise.withResolvers<void>();

  const builder = refreshInstall(
    install,
    'main',
    async () => {
      started.resolve();
      await finish.promise;
      abort.signal.throwIfAborted();

      return { stdout: '' };
    },
    { signal: abort.signal },
  );

  const interrupted = assert.rejects(
    builder,
    (error) => error === abort.signal.reason,
  );

  await started.promise;
  const delay = timers.setTimeout;

  const pause = vi
    .spyOn(timers, 'setTimeout')
    .mockImplementation((ms, value, options) => {
      if (ms !== 100) return delay(ms, value, options);

      reading.resolve();

      return published.promise;
    });

  syncBuiltinESMExports();
  const cleanup = coordinator.cleanUpMerge(pullRequest(tip), install);

  try {
    await Promise.race([
      reading.promise,
      cleanup.then(() => assert.fail('cleanup did not join')),
    ]);
  } finally {
    abort.abort();
    finish.resolve();
    await interrupted;
    pause.mockRestore();
    syncBuiltinESMExports();
    published.resolve();
  }

  assert.equal(await cleanup, true);
  assert.equal(coordinator.snapshot.error, undefined);
  assert.match(notices(coordinator).at(-1)!, /rebuild was interrupted/);
  assert.equal(await retryDue(install), 'main');
  await fire();
  await checkRefresh(calls);
  assert.equal(await retryDue(install), undefined);
});

test('a notification arriving during a build cannot start a tool or skill shell in the checkout', async (t) => {
  const { coordinator, root, project, a } = await fixture();
  t.onTestFinished(() => coordinator.close());
  await mergedOrigin(root, project);
  await git(project, 'switch', 'main');
  const options = a.sessions.at(-1)!.options;
  const hooks = toolGuards(options, () => false, []);

  const decisions = () =>
    Promise.all(
      (['PreToolUse', 'PreSkillShellCommand'] as const).map(async (event) => {
        const result = await hooks[event]![0]!.hooks[0]!(
          {
            hook_event_name: event,
            cwd: project,
            tool_name: 'Bash',
            tool_input: { command: 'pwd' },
          } as never,
          undefined,
          { signal: new AbortController().signal },
        );

        return 'hookSpecificOutput' in result &&
          result.hookSpecificOutput &&
          'permissionDecision' in result.hookSpecificOutput
          ? result.hookSpecificOutput.permissionDecision
          : undefined;
      }),
    );

  const notify = async () => {
    options.onEvent({ type: 'running', running: true });

    try {
      return await decisions();
    } finally {
      options.onEvent({ type: 'running', running: false, run: 'completed' });
    }
  };

  const during: unknown[] = [];

  await refreshInstall(project, 'main', async (_, args) => {
    if (args[2] === 'exec') during.push(...(await notify()));

    return { stdout: '' };
  });

  assert.deepEqual(during, ['deny', 'deny']);
  // the save of the run the build refused settles memory, which refuses a later run's calls until it ends
  await when(coordinator, () => !coordinator['runSave']);
  assert.deepEqual(await notify(), [undefined, undefined]);
});

test.each(['merge', 'build'])(
  'a turn arriving during the install %s waits, then shares the checkout only with readers',
  async (stage) => {
    const { coordinator, root, project, a } = await fixture();
    const gate = (a.gate = new TurnGate());
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    let refresh: Promise<string> | undefined;
    let sending: Promise<void> | undefined;

    try {
      await mergedOrigin(root, project);
      await git(project, 'switch', 'main');

      const hold = () => {
        entered.resolve();

        return release.promise;
      };

      const run = commands.runCommand;

      vi.spyOn(commands, 'runCommand').mockImplementation(async (...args) => {
        if (
          stage === 'merge' &&
          args[0] === 'git' &&
          args[1].includes('merge') &&
          args[2].cwd === project
        )
          await hold();

        return run(...args);
      });

      const rebuild = () =>
        refreshInstall(project, 'main', async (_, args) => {
          calls.push(refreshStep(args));

          if (stage === 'build' && args[2] === 'exec') await hold();

          return { stdout: '' };
        });

      refresh = rebuild();

      await Promise.race([
        entered.promise,
        refresh.then(() => assert.fail(`skipped ${stage}`)),
      ]);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      syncBuiltinESMExports();
      sending = coordinator.send('work in the install checkout');

      await Promise.race([
        when(coordinator, () =>
          notices(coordinator).some((text) =>
            text.includes('updating this checkout'),
          ),
        ),
        gate.entered,
        sending.then(() => assert.fail('the waiting turn ended early')),
      ]);

      assert.deepEqual(a.inputs, []);
      assert.equal(coordinator.snapshot.error, undefined);
      release.resolve();
      await refresh;
      await vi.advanceTimersToNextTimerAsync();
      await gate.entered;

      const reader = await locks.tryOpenLocked(project, constants.O_RDONLY, {
        shared: true,
      });

      assert.ok(reader);
      await reader.close();
      assert.match(await rebuild(), /is busy/);
      assert.deepEqual(calls, ['install', 'build']);
      assert.equal(await retryDue(project), 'main');
      gate.open();
      await sending;
      assert.match(await rebuild(), /^Rebuilt Witch at /);
      assert.deepEqual(calls, ['install', 'build', 'install', 'build']);
      assert.equal(await retryDue(project), undefined);
    } finally {
      release.resolve();
      gate.open();
      vi.useRealTimers();
      syncBuiltinESMExports();
      await coordinator.close();
      await Promise.allSettled([sending, refresh]);
    }
  },
);

test('Escape cancels a waiting turn while a notification keeps waiting for the same checkout', async (t) => {
  const { project, coordinator, a } = await fixture();
  t.onTestFinished(() => coordinator.close());
  await git(project, 'init', '-q', '-b', 'main');
  const { options } = a.sessions.at(-1)!;
  const writer = await locks.tryOpenLocked(project, constants.O_RDONLY);
  assert.ok(writer);
  const acquired = Promise.withResolvers<void>();
  const open = locks.tryOpenLocked;

  vi.spyOn(locks, 'tryOpenLocked').mockImplementation(async (...args) => {
    const lock = await open(...args);

    if (lock && args[0] === project && args[2]?.shared) acquired.resolve();

    return lock;
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  syncBuiltinESMExports();
  const sending = coordinator.send('held');

  try {
    await when(coordinator, () =>
      notices(coordinator).some((text) =>
        text.includes('updating this checkout'),
      ),
    );

    options.onEvent({ type: 'running', running: true });
    await coordinator.interrupt();
    await sending;
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.nativeRunning, true);
    assert.deepEqual(a.inputs, []);
    assert.equal(await options.checkoutReady!(), false);
    await writer.close();
    await vi.advanceTimersToNextTimerAsync();
    await acquired.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await options.checkoutReady!(), true);
  } finally {
    options.onEvent({ type: 'running', running: false, run: 'completed' });
    await writer.close();
    vi.useRealTimers();
    syncBuiltinESMExports();
    await sending;
  }
});

test('an explicit prompt submitted during a retry after a failed turn runs when cleaning ends', async (t) => {
  const { coordinator, a, fire } = await recorded(t.onTestFinished);
  a.failNext = true;
  await coordinator.send('fail');

  const cleaning = when(
    coordinator,
    () => coordinator.snapshot.phase === 'cleaning',
  );

  const retry = fire();
  await cleaning;
  await coordinator.send('next', { composer: true });
  assert.deepEqual(coordinator.snapshot.queue, ['next']);
  await retry;

  await when(
    coordinator,
    () =>
      a.inputs.some(({ prompt }) => prompt === 'next') &&
      coordinator.snapshot.phase === 'idle',
  );

  assert.deepEqual(
    a.inputs.map(({ prompt }) => prompt),
    ['fail', 'next'],
  );

  assert.deepEqual(coordinator.snapshot.queue, []);
});

function recordTitles(coordinator: Coordinator, register: RegisterCleanup) {
  const titles: string[] = [];

  register(
    watchTerminal(coordinator, undefined, (data) => {
      if (data.startsWith('\u001b]2;Witch | '))
        titles.push(data.split(' | ')[1]!);
    }),
  );

  return titles;
}

test('resumed cleanup without a refresh keeps the cleaning title until idle', async (t) => {
  const { coordinator, tip, install } = await watched(t.onTestFinished);
  const titles = recordTitles(coordinator, t.onTestFinished);

  await coordinator.cleanUpMerge(pullRequest(tip), install, {
    result: { cleaned: false, text: 'already reported' },
  });

  assert.deepEqual(titles, ['idle', 'cleaning', 'idle']);
});

test('a retained backup at merge time lets the watcher finish the pending rebuild', async (t) => {
  const { coordinator, tip, install, calls, fire, root } = await watched(
    t.onTestFinished,
  );

  const previous = join(install, 'dist.install/previous');

  await writeFile(
    join(install, '.git/info/exclude'),
    'dist.install/\nnode_modules/\n',
  );

  await mkdir(previous, { recursive: true });
  await mkdir(join(install, 'node_modules'));

  await mkdir(join(install, 'dist.install/source/node_modules'), {
    recursive: true,
  });

  assert.equal(await coordinator.cleanUpMerge(pullRequest(tip), install), true);
  assert.equal(coordinator.snapshot.error, undefined);
  assert.ok(notices(coordinator).at(-1)?.includes(previous));
  assert.equal(await retryDue(install), 'main');
  assert.equal(await exists(calls), false);
  await rename(previous, join(root, 'saved'));
  await fire();
  await checkRefresh(calls);
  assert.match(notices(coordinator).at(-1)!, /^Rebuilt Witch at /);
  assert.equal(await retryDue(install), undefined);
});

test('an install fetch failure at merge time leaves the conversation ready to retry', async (t) => {
  const { coordinator, tip, install, calls, fire } = await watched(
    t.onTestFinished,
  );

  const titles = recordTitles(coordinator, t.onTestFinished);
  await git(install, 'config', 'remote.origin.uploadpack', 'false');
  assert.equal(await coordinator.cleanUpMerge(pullRequest(tip), install), true);
  assert.equal(coordinator.snapshot.error, undefined);
  assert.match(notices(coordinator).at(-1)!, /Witch will retry the fetch\./);
  const initial = notices(coordinator);
  await fire();

  assert.deepEqual(titles, [
    'idle',
    'cleaning',
    'rebuilding',
    'idle',
    'rebuilding',
    'idle',
  ]);

  const lock = await locks.tryOpenLocked(install, constants.O_RDONLY);
  assert.ok(lock);

  try {
    await fire();
  } finally {
    await lock.close();
  }

  await fire();
  assert.deepEqual(notices(coordinator), initial);
  assert.equal(await retryDue(install), 'main');
  assert.equal(await exists(calls), false);
  await git(install, 'config', '--unset', 'remote.origin.uploadpack');
  await fire();
  assert.match(notices(coordinator).at(-1)!, /^Rebuilt Witch at /);
  assert.equal(await retryDue(install), undefined);
});

test('a retry after a failed turn keeps a peer answer held until the next prompt', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  b.a.failNext = true;
  await b.coordinator.send('fail');
  const pending = await ask(a, claim, 'Which branch?');
  await refreshed(b);
  const install = join(f.root, 'install');
  const origin = join(f.root, 'install.git');
  await git(f.root, 'init', '--bare', origin);
  await git(f.root, 'clone', origin, install);
  await git(install, 'commit', '--allow-empty', '-m', 'base');
  await git(install, 'push', '-u', 'origin', 'main');
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main');
  await git(install, 'switch', 'main');
  await git(install, 'config', 'remote.origin.uploadpack', 'false');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  const stop = watchMerges(
    { snapshot: undefined, subscribe: () => () => {}, unfollow: () => {} },
    b.coordinator,
    install,
  );

  t.onTestFinished(stop);
  vi.advanceTimersByTime(30_000);

  await when(b.coordinator, () =>
    notices(b.coordinator).some((text) => text.includes('retry the fetch')),
  );

  stop();
  vi.useRealTimers();
  await refreshed(b);
  assert.equal((await stored(f, pending)).attemptedAt, undefined);
  assert.equal(answerTurns(b).length, 0);
  await b.coordinator.send('next');

  await when(
    b.coordinator,
    () =>
      answerTurns(b).length === 1 && b.coordinator.snapshot.phase === 'idle',
  );

  assert.deepEqual(
    b.a.inputs.map(({ prompt, author }) => (author ? 'answer' : prompt)),
    ['fail', 'next', 'answer'],
  );
});

test('a recurring ref conflict gets one notice and leaves the timer free to rebuild', async (t) => {
  const { coordinator, root, install, fire, calls } = await recorded(
    t.onTestFinished,
  );

  const fetches = join(root, 'fetches');
  const diagnostic = `error: cannot lock ref 'refs/remotes/origin/main': is at ${'a'.repeat(40)} but expected ${'b'.repeat(40)}\n`;

  await withGit(
    join(root, 'conflict'),
    ['fetch'],
    `
writeFileSync(${JSON.stringify(fetches)}, 'x', {flag:'a'});
process.stderr.write(${JSON.stringify(diagnostic)});
process.exit(1);
`,
    async () => {
      await fire();
      await when(coordinator, () => notices(coordinator).length > 0);
      await fire();
      assert.equal(await readFile(fetches, 'utf8'), 'xx');
      assert.equal(coordinator.snapshot.error, undefined);
      assert.equal(await exists(calls), false);
      assert.equal(await retryDue(install), 'main');
      assert.equal(notices(coordinator).length, 1);
      assert.match(notices(coordinator)[0]!, /cannot lock ref/);
    },
  );

  await fire();
  await checkRefresh(calls);
  assert.equal(notices(coordinator).length, 2);
  assert.equal(await retryDue(install), undefined);
});

test('closing gives running cleanup work its stop and the close deadline', async () => {
  const { coordinator } = await fixture();
  const entered = Promise.withResolvers<[AbortSignal, AbortSignal]>();

  const work = coordinator.cleaning(
    (signal, _, closing) =>
      new Promise<void>((resolve) => {
        entered.resolve([signal, closing]);
        signal.addEventListener('abort', () => resolve());
      }),
  );

  const [signal, closing] = await entered.promise;
  assert.equal(closing.aborted, false);
  const before = performance.now();
  await coordinator.close();
  await work;
  assert.equal(signal.aborted, true);
  const deadline = stopOptions(closing)?.deadline;
  assert.ok(deadline !== undefined && deadline > before);
});
