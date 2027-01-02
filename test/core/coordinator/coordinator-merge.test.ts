import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { Coordinator } from '../../../src/core/coordinator.js';
import * as commands from '../../../src/core/repository/command.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { refreshInstall } from '../../../src/core/repository/install-refresh.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import type { ConversationStore } from '../../../src/persistence/store.js';
import { FixtureAgent, TurnGate } from '../../fixtures/agent.js';
import {
  activity,
  fixture,
  notices,
  turns,
  when,
} from '../../fixtures/coordinator.js';
import { record } from '../../fixtures/store.js';
import { within } from '../../fixtures/within.js';
import { git } from '../../fixtures/git.js';
import { repositoryRead } from '../../fixtures/repository.js';
import {
  mergedOrigin,
  pullRequest,
  refreshStep,
  withGit,
} from '../../fixtures/merged.js';

const kept =
  "#7 merged, but feat/x's last commit isn't the one it merged, so it stays.";

test('a merge cleanup holds the phase and spins the pentacle, a prompt sent during it runs after it, and its notice says what it did', async () => {
  const { coordinator, a, project } = await fixture();

  try {
    await git(project, 'init', '-q', '-b', 'feat/x');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
    let queued = false;
    const spinning: boolean[] = [];
    let sent: Promise<void> | undefined;

    coordinator.subscribe(() => {
      if (coordinator.snapshot.phase !== 'cleaning') return;

      spinning.push(coordinator.pentacle.active);
      sent ??= coordinator.send('After');

      if (coordinator.snapshot.queue.includes('After')) queued = true;
    });

    const acted = await coordinator.cleanUpMerge(
      pullRequest('0'.repeat(40)),
      project,
    );

    assert.equal(acted, true);
    assert.ok(queued);
    assert.ok(spinning.length > 0 && spinning.every(Boolean));
    await sent;

    await when(coordinator, () =>
      turns(a).some(([prompt]) => prompt === 'After'),
    );

    assert.deepEqual(notices(coordinator), [kept]);
  } finally {
    await coordinator.close();
  }
});

test('a turn that ends with a prompt queued runs that prompt before the merge cleanup', async () => {
  const { coordinator, a, project } = await fixture();
  await git(project, 'init', '-q', '-b', 'feat/x');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
  const gate = new TurnGate();

  const repository = {
    snapshot: repositoryRead({
      pullRequest: pullRequest('0'.repeat(40)),
    }) as Repository,
    subscribe: () => () => {},
    unfollow: () => {},
  };

  let stop = () => {};

  try {
    a.gate = gate;
    a.refuseSteer = true;
    const sending = coordinator.send('first');
    await within(gate.entered, 2000, 'the gated turn');
    stop = watchMerges(repository, coordinator);
    await coordinator.send('second');
    gate.open();
    await within(sending, 2000, 'the queued turn');
    await when(coordinator, () => notices(coordinator).length > 0);

    assert.deepEqual(turns(a), [
      ['first', undefined],
      ['second', undefined],
    ]);

    const texts = coordinator.snapshot.items.map((item) => item.text);
    assert.ok(texts.indexOf(kept) > texts.indexOf('second'));
  } finally {
    stop();
    gate.open();
    await coordinator.close();
  }
});

test('merge cleanup waits for an active peer in a checkout ending in whitespace', async () => {
  const { coordinator, store, memory, project } = await fixture(
    undefined,
    undefined,
    false,
    undefined,
    'project ',
  );

  const agent = new FixtureAgent('a');

  const other = new Coordinator(store, memory, [
    { adapter: agent, executable: 'a' },
  ]);

  const gate = new TurnGate();
  const left: ConversationStore[] = [];

  try {
    await other.initialize(project);
    await git(project, 'init', '-q', '-b', 'feat/x');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
    agent.gate = gate;
    const sending = other.send('Start');
    await within(gate.entered, 2000, 'the other turn');
    // one object for both attempts, so a reason the second didn't clear would show
    const progress: MergeCleanup = {};

    assert.equal(
      await coordinator.cleanUpMerge(
        pullRequest('0'.repeat(40)),
        undefined,
        progress,
      ),
      false,
    );

    assert.equal(
      progress.deferred,
      'another Witch conversation has a turn running in this checkout',
    );

    assert.deepEqual(notices(coordinator), []);
    gate.open();
    await within(sending, 2000, 'the other turn');

    for (const [cwd, owner] of [
      [project, { pid: 1, started: 'never' }],
      [project, undefined],
      [join(project, '..'), (await identifyProcess(process.pid))!],
    ] as const) {
      const files = await store.create(record(randomUUID(), cwd));
      left.push(files);
      files.record.activity = activity();
      files.record.process = owner;
      await files.save(files.record);
    }

    assert.equal(
      await coordinator.cleanUpMerge(
        pullRequest('0'.repeat(40)),
        undefined,
        progress,
      ),
      true,
    );

    assert.equal(progress.deferred, undefined);
    assert.deepEqual(notices(coordinator), [kept]);
  } finally {
    gate.open();

    for (const files of left) await files.close();

    await other.close();
    await coordinator.close();
  }
});

test('a blocked merge cleanup retries after a peer turn ends without a repository update', async () => {
  const { coordinator, root, project, store, memory } = await fixture();
  const agent = new FixtureAgent('a');

  const peer = new Coordinator(store, memory, [
    { adapter: agent, executable: 'a' },
  ]);

  const gate = new TurnGate();
  let stop = () => {};
  let sending: Promise<void> | undefined;

  try {
    const origin = join(root, 'origin.git');
    await git(root, 'init', '--bare', origin);
    await git(root, 'clone', origin, project);
    await git(project, 'commit', '--allow-empty', '-m', 'base');
    await git(project, 'push', '-u', 'origin', 'main');
    await git(project, 'switch', '-c', 'feat/x');
    await git(project, 'commit', '--allow-empty', '-m', 'feature');
    await git(project, 'push', '-u', 'origin', 'feat/x');
    const tip = await git(project, 'rev-parse', 'HEAD');
    const merger = join(root, 'merger');
    await git(root, 'clone', origin, merger);
    await git(merger, 'merge', '--no-ff', '-m', 'merge', 'origin/feat/x');
    await git(merger, 'push', 'origin', 'main');
    await git(merger, 'push', 'origin', '--delete', 'feat/x');
    const merged = await git(merger, 'rev-parse', 'HEAD');
    await peer.initialize(project);
    agent.gate = gate;
    sending = peer.send('Read without changing the checkout');
    await within(gate.entered, 3000, 'the peer turn');

    const repository = {
      snapshot: repositoryRead({
        pullRequest: pullRequest(tip),
      }) satisfies Repository,
      subscribe: () => () => {},
      unfollow: () => {},
    };

    const first =
      Promise.withResolvers<Awaited<ReturnType<Coordinator['cleanUpMerge']>>>();

    const completed = Promise.withResolvers<void>();
    const statuses: string[] = [];
    const cleanup = coordinator.cleanUpMerge.bind(coordinator);

    coordinator.cleanUpMerge = async (...args) => {
      statuses.push(await git(project, 'status', '--porcelain=v2', '--branch'));
      const acted = await cleanup(...args);
      first.resolve(acted);

      if (acted) completed.resolve();

      return acted;
    };

    // the cleanup's 5 s retry is armed on this clock, which otherwise keeps real pace
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stop = watchMerges(repository, coordinator);

    assert.equal(
      await within(first.promise, 5000, 'the blocked cleanup'),
      false,
    );

    gate.open();
    await sending;
    await vi.advanceTimersByTimeAsync(5000);
    await within(completed.promise, 10_000, 'automatic cleanup');
    assert.equal(statuses.length, 2);
    assert.equal(statuses[1], statuses[0]);
    assert.equal(await git(project, 'branch', '--show-current'), 'main');
    assert.equal(await git(project, 'rev-parse', 'HEAD'), merged);

    await assert.rejects(
      git(project, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/x'),
      { code: 1 },
    );

    assert.deepEqual(notices(coordinator), [
      '#7 merged: switched to main and pulled, deleted branch feat/x.',
    ]);
  } finally {
    stop();
    gate.open();
    await sending;
    await peer.close();
    await coordinator.close();
  }
});

test("a merge cleanup waits for another Witch's turn anywhere in its checkout, but not in a sibling directory that shares its name's prefix", async () => {
  const { coordinator, store, memory, project } = await fixture();

  const other = new Coordinator(store, memory, [
    { adapter: new FixtureAgent('a'), executable: 'a' },
  ]);

  const left: ConversationStore[] = [];

  try {
    await git(project, 'init', '-q', '-b', 'feat/x');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
    await mkdir(join(project, 'src'));
    await other.initialize(join(project, 'src'));
    const live = (await identifyProcess(process.pid))!;

    const running = async (cwd: string) => {
      const files = await store.create(record(randomUUID(), cwd));
      left.push(files);
      files.record.activity = activity();
      files.record.process = live;
      await files.save(files.record);

      return files;
    };

    await running(`${project}-sibling`);

    for (const [cleaner, cwd] of [
      [coordinator, join(project, 'src')],
      [other, project],
    ] as const) {
      const files = await running(cwd);

      assert.equal(
        await cleaner.cleanUpMerge(pullRequest('0'.repeat(40))),
        false,
      );

      delete files.record.activity;
      await files.save(files.record);

      assert.equal(
        await cleaner.cleanUpMerge(pullRequest('0'.repeat(40))),
        true,
      );
    }
  } finally {
    for (const files of left) await files.close();

    await other.close();
    await coordinator.close();
  }
});

test("a merge cleanup waits while a conversation record can't be read", async () => {
  const { coordinator, store, project } = await fixture();

  try {
    await git(project, 'init', '-q', '-b', 'feat/x');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
    const broken = join(store.root, 'conversations', randomUUID());
    await mkdir(broken);
    await writeFile(join(broken, 'state.json'), '{');
    const progress: MergeCleanup = {};

    assert.equal(
      await coordinator.cleanUpMerge(
        pullRequest('0'.repeat(40)),
        undefined,
        progress,
      ),
      false,
    );

    const [, cause] =
      progress.deferred?.split(
        `${join(broken, 'state.json')} can't be read: `,
      ) ?? [];

    assert.match(cause ?? '', /JSON/);
    assert.deepEqual(notices(coordinator), []);
    await rm(broken, { recursive: true });

    assert.equal(
      await coordinator.cleanUpMerge(
        pullRequest('0'.repeat(40)),
        undefined,
        progress,
      ),
      true,
    );

    assert.equal(progress.deferred, undefined);
  } finally {
    await coordinator.close();
  }
});

test('a merge cleanup leaves a checkout that changed alone, and says nothing', async () => {
  const { coordinator, project } = await fixture();

  try {
    await git(project, 'init', '-q', '-b', 'feat/x');
    await writeFile(join(project, 'a.txt'), 'a\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'one');
    await writeFile(join(project, 'a.txt'), 'b\n');

    assert.equal(
      await coordinator.cleanUpMerge(pullRequest('0'.repeat(40))),
      'edited',
    );

    assert.deepEqual(notices(coordinator), []);
  } finally {
    await coordinator.close();
  }
});

const savedNotices = async (root: string, id: string) =>
  (await readFile(join(root, 'conversations', id, 'history.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { kind: string; text: string })
    .filter(({ kind }) => kind === 'notice')
    .map(({ text }) => text);

test('a merge held back for 15 s saves why in the conversation history', async () => {
  const { coordinator, store, project } = await fixture();
  let stop = () => {};

  try {
    await git(project, 'init', '-q', '-b', 'feat/x');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
    const id = coordinator.snapshot.conversation!.id;
    coordinator.report(new Error('boom\nmore'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    stop = watchMerges(
      {
        snapshot: repositoryRead({
          pullRequest: pullRequest('0'.repeat(40)),
        }) satisfies Repository,
        subscribe: () => () => {},
        unfollow: () => {},
      },
      coordinator,
    );

    const tick = () => new Promise((resolve) => setImmediate(resolve));

    const waiting =
      '#7 merged, but its cleanup is waiting: an error is showing: boom more.';

    await tick();
    vi.advanceTimersByTime(14_999);
    await tick();
    assert.deepEqual(notices(coordinator), []);
    vi.advanceTimersByTime(1);
    await tick();
    assert.deepEqual(notices(coordinator), [waiting]);
    stop();
    vi.useRealTimers();
    await coordinator.close();
    assert.deepEqual(await savedNotices(store.root, id), [waiting]);
  } finally {
    stop();
    vi.useRealTimers();
    await coordinator.close();
  }
});

test('a cleanup that fails outside its own sentences names the pull request in its notice', async () => {
  const { coordinator } = await fixture();

  try {
    await assert.rejects(
      coordinator.cleanUpMerge(pullRequest('0'.repeat(40))),
      /not a git repository/,
    );

    const [failure, ...rest] = notices(coordinator);
    assert.deepEqual(rest, []);
    assert.ok(failure!.startsWith('#7 merged, but its cleanup failed: '));
    assert.match(failure!, /not a git repository/);
  } finally {
    await coordinator.close();
  }
});

test('a merge cleanup that finds its checkout locked says another Witch is updating it', async () => {
  const { coordinator, project } = await fixture();
  let lock: FileHandle | undefined;

  try {
    await git(project, 'init', '-q', '-b', 'feat/x');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'one');

    lock = await openLocked(
      await git(project, 'rev-parse', '--absolute-git-dir'),
      constants.O_RDONLY | constants.O_NONBLOCK,
    );

    const progress: MergeCleanup = {};
    const merged = pullRequest('0'.repeat(40));

    assert.equal(
      await coordinator.cleanUpMerge(merged, undefined, progress),
      false,
    );

    assert.equal(progress.deferred, 'another Witch is updating this checkout');
    assert.deepEqual(notices(coordinator), []);
    await lock.close();
    lock = undefined;

    assert.equal(
      await coordinator.cleanUpMerge(merged, undefined, progress),
      true,
    );

    assert.equal(progress.deferred, undefined);
  } finally {
    await lock?.close();
    await coordinator.close();
  }
});

test('a partial cleanup failure reaches the coordinator without a success notice', async () => {
  const { coordinator, root, project, store } = await fixture();

  try {
    const { origin, tip } = await mergedOrigin(root, project);
    const expectedRevision = await git(origin, 'rev-parse', 'main');

    await withGit(
      root,
      ['for-each-ref'],
      `if (args[0] === 'for-each-ref' && args.includes('--merged')) {
  process.stderr.write('injected sibling listing failure');
  process.exit(23);
}`,
      async () => {
        let rejected: Error | undefined;

        await assert.rejects(
          coordinator.cleanUpMerge(pullRequest(tip)),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            rejected = error;

            assert.ok(
              error.message.startsWith(
                '#7 merged: switched to main and pulled, deleted branch feat/x, but could not list other merged branches:',
              ),
            );

            assert.match(error.message, /injected sibling listing failure/);
            assert.equal((error.cause as { code: number }).code, 23);

            return true;
          },
        );

        assert.equal(coordinator.snapshot.error, rejected!.message);
        assert.equal(coordinator.snapshot.phase, 'idle');
        assert.deepEqual(notices(coordinator), [rejected!.message]);
        const id = coordinator.snapshot.conversation!.id;
        await coordinator.close();

        assert.deepEqual(await savedNotices(store.root, id), [
          rejected!.message,
        ]);

        assert.equal(await git(project, 'branch', '--show-current'), 'main');

        assert.equal(
          await git(project, 'branch', '--format=%(refname:short)'),
          'main',
        );

        assert.equal(await git(project, 'rev-parse', 'HEAD'), expectedRevision);
      },
    );
  } finally {
    await coordinator.close();
  }
});

test('merge cleanup preserves its notice when the install is absent, belongs to another project, is on another branch, has diverged or is locked', async () => {
  for (const variant of ['b', 'a', 'diverged', 'none', 'busy'] as const) {
    const { coordinator, root, project } = await fixture();
    const previousPath = process.env.PATH;
    let lock: FileHandle | undefined;

    try {
      const a = join(root, 'a.git');
      await git(root, 'init', '-q', '--bare', a);
      await git(root, 'clone', '-q', a, project);
      await writeFile(join(project, 'a.txt'), 'a\n');
      await git(project, 'add', '.');
      await git(project, 'commit', '-q', '-m', 'base');
      await git(project, 'push', '-q', '-u', 'origin', 'main');
      await git(project, 'switch', '-q', '-c', 'feat/x');
      await writeFile(join(project, 'x.txt'), 'x\n');
      await git(project, 'add', '.');
      await git(project, 'commit', '-q', '-m', 'x');
      await git(project, 'push', '-q', '-u', 'origin', 'feat/x');
      const tip = await git(project, 'rev-parse', 'HEAD');
      const merger = join(root, 'merger');
      await git(root, 'clone', '-q', a, merger);
      await git(merger, 'merge', '-q', '--no-ff', 'origin/feat/x');
      await git(merger, 'push', '-q');
      await git(merger, 'push', '-q', 'origin', '--delete', 'feat/x');
      const install = join(root, 'install');

      if (variant === 'b') {
        const b = join(root, 'b.git');
        await git(root, 'init', '-q', '--bare', b);
        await git(root, 'clone', '-q', b, install);
      } else if (variant !== 'none') {
        await git(root, 'clone', '-q', a, install);

        if (variant === 'a')
          await git(install, 'switch', '-q', '-c', 'elsewhere');
        else if (variant === 'diverged') {
          // a commit the merge doesn't have, so the install can't fast-forward
          await git(install, 'reset', '-q', '--hard', 'HEAD~1');
          await git(install, 'commit', '-q', '--allow-empty', '-m', 'local');
        }
      }

      const pnpmCalls = join(root, 'pnpm-calls');

      if (variant === 'busy') {
        const bin = join(root, 'bin');
        await mkdir(bin);

        await writeFile(
          join(bin, 'pnpm'),
          `#!/bin/sh\nprintf '%s\\n' "$*" >> '${pnpmCalls}'\n`,
          { mode: 0o755 },
        );

        process.env.PATH = `${bin}:${previousPath}`;

        lock = await openLocked(
          join(install, '.git'),
          constants.O_RDONLY | constants.O_NONBLOCK,
        );
      }

      const cleanup = coordinator.cleanUpMerge(
        pullRequest(tip),
        variant === 'none' ? undefined : install,
      );

      if (variant === 'diverged') await assert.rejects(cleanup);
      else assert.equal(await cleanup, true);

      const cleaned =
        '#7 merged: switched to main and pulled, deleted branch feat/x.';

      const [, failed, ...more] =
        variant === 'diverged' ? notices(coordinator) : [];

      if (variant === 'diverged') {
        assert.deepEqual(more, []);

        assert.ok(
          failed!.startsWith(`Witch's checkout at ${install} wasn't rebuilt:`),
        );
      }

      assert.deepEqual(
        variant === 'diverged'
          ? notices(coordinator).slice(0, 1)
          : notices(coordinator),
        variant === 'a'
          ? [
              cleaned,
              `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt. Witch rebuilds it once it is clean on main.`,
            ]
          : variant === 'busy'
            ? [
                cleaned,
                `Witch's checkout at ${install} is busy, so it wasn't rebuilt.`,
              ]
            : [cleaned],
      );

      if (variant === 'busy') {
        assert.equal(coordinator.snapshot.phase, 'idle');
        assert.equal(coordinator.snapshot.error, undefined);
        await assert.rejects(readFile(pnpmCalls), { code: 'ENOENT' });
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;

      await lock?.close();
      await coordinator.close();
    }
  }
});

test('a merge cleanup reports the shared rebuild waiting notice and its completed result', async () => {
  const { coordinator, root, project } = await fixture();
  const release = Promise.withResolvers<void>();
  let builder: Promise<string> | undefined;
  let cleanup: Promise<unknown> | undefined;

  try {
    const { origin, tip, base } = await mergedOrigin(root, project);

    const mergeCommit = await git(
      origin,
      'commit-tree',
      `${tip}^{tree}`,
      '-p',
      base,
      '-m',
      'squash',
    );

    await git(origin, 'update-ref', 'refs/heads/main', mergeCommit, tip);
    const install = join(root, 'install');
    await git(root, 'clone', origin, install);
    const entered = Promise.withResolvers<void>();
    const calls: string[][] = [];

    builder = refreshInstall(install, 'main', async (_, args) => {
      calls.push(args);

      if (args[2] === 'exec') {
        entered.resolve();
        await release.promise;
      }

      return { stdout: '' };
    });

    void builder.catch(() => {});
    await within(entered.promise, 5000, 'the shared build');

    cleanup = coordinator.cleanUpMerge(
      { ...pullRequest(tip), mergeCommit },
      install,
    );

    void cleanup.catch(() => {});
    const waiting = `Another Witch is rebuilding Witch at ${install}; waiting for its result.`;
    await when(coordinator, () => notices(coordinator).includes(waiting));
    assert.equal(coordinator.snapshot.phase, 'cleaning');
    release.resolve();
    const rebuilt = `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', mergeCommit)}, for its next start.`;
    assert.equal(await builder, rebuilt);
    assert.equal(await cleanup, true);
    assert.deepEqual(notices(coordinator).slice(-2), [waiting, rebuilt]);
    assert.deepEqual(calls.map(refreshStep), ['install', 'build']);
    assert.equal(coordinator.snapshot.phase, 'idle');
  } finally {
    release.resolve();
    await Promise.allSettled([builder, cleanup]);
    await coordinator.close();
  }
});

test.for(['feat/x', 'main'])(
  'ordinary cleanup leaves %s alone during a peer notification run',
  async (branch, t) => {
    const { coordinator, store, memory, root, project } = await fixture();
    const agent = new FixtureAgent('a');

    const peer = new Coordinator(store, memory, [
      { adapter: agent, executable: 'a' },
    ]);

    t.onTestFinished(() => coordinator.close());
    t.onTestFinished(() => peer.close());
    const { tip, base } = await mergedOrigin(root, project);

    if (branch === 'main') await git(project, 'switch', 'main');

    await peer.initialize(project);
    const { options } = agent.sessions.at(-1)!;
    options.onEvent({ type: 'running', running: true });
    assert.equal(await options.checkoutReady!(), true);
    assert.equal(await coordinator.cleanUpMerge(pullRequest(tip)), false);
    assert.equal(await git(project, 'branch', '--show-current'), branch);
    assert.equal(await git(project, 'rev-parse', 'main'), base);
    assert.equal(await git(project, 'rev-parse', 'feat/x'), tip);
    options.onEvent({ type: 'running', running: false, run: 'completed' });

    await when(
      peer,
      () => !peer.snapshot.nativeRunning && peer.snapshot.phase === 'idle',
    );

    assert.equal(await coordinator.cleanUpMerge(pullRequest(tip)), true);
    assert.equal(await git(project, 'branch', '--show-current'), 'main');
    assert.equal(await git(project, 'rev-parse', 'HEAD'), tip);
  },
);

test("a merge cleanup stops before switching when another Witch's turn starts in its checkout during the fetch", async () => {
  const { coordinator, store, memory, root, project } = await fixture();
  const agent = new FixtureAgent('a');

  const other = new Coordinator(store, memory, [
    { adapter: agent, executable: 'a' },
  ]);

  const gate = new TurnGate();
  const fetching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let cleanup: ReturnType<Coordinator['cleanUpMerge']> | undefined;
  let sending: Promise<void> | undefined;

  try {
    const { tip } = await mergedOrigin(root, project);
    await other.initialize(project);
    const run = commands.runCommand;

    vi.spyOn(commands, 'runCommand').mockImplementation(async (...args) => {
      if (
        args[0] === 'git' &&
        args[1].includes('fetch') &&
        args[2].cwd === project
      ) {
        fetching.resolve();
        await release.promise;
      }

      return run(...args);
    });

    cleanup = coordinator.cleanUpMerge(pullRequest(tip));

    await Promise.race([
      fetching.promise,
      cleanup.then(() => assert.fail('cleanup ended before the fetch')),
    ]);

    agent.gate = gate;
    sending = other.send('Start');

    await Promise.race([
      gate.entered,
      when(other, () =>
        notices(other).some((text) => text.includes('updating this checkout')),
      ).then(() =>
        assert.fail('an ordinary fetch must allow the peer turn to start'),
      ),
    ]);

    release.resolve();
    assert.equal(await cleanup, false);
    assert.deepEqual(notices(coordinator), []);
    assert.equal(await git(project, 'branch', '--show-current'), 'feat/x');
    assert.equal(await git(project, 'rev-parse', 'feat/x'), tip);
  } finally {
    release.resolve();
    gate.open();
    await Promise.allSettled([sending, cleanup]);
    await other.close();
    await coordinator.close();
  }
});
