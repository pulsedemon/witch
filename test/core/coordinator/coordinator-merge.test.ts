import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { promisify } from 'node:util';
import { Coordinator } from '../../../src/core/coordinator.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { refreshInstall } from '../../../src/core/repository/install-refresh.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import type { ConversationStore } from '../../../src/persistence/store.js';
import { quote } from '../../../src/shell.js';
import { FixtureAgent, TurnGate } from '../../fixtures/agent.js';
import {
  activity,
  fixture,
  notices,
  turns,
} from '../../fixtures/coordinator.js';
import { record } from '../../fixtures/store.js';
import { eventually, until, within } from '../../fixtures/within.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import { git } from '../../fixtures/git.js';
import { psEach } from '../../fixtures/processes.js';
import { repositoryRead } from '../../fixtures/repository.js';
import { pullRequest, withGit } from '../../fixtures/merged.js';

const kept =
  "#7 merged, but feat/x's last commit isn't the one it merged, so it stays.";

async function mergedOrigin(root: string, project: string, worktree = false) {
  const origin = join(root, 'origin.git');
  const install = worktree ? join(root, 'launcher') : project;
  await git(root, 'init', '--bare', origin);
  await git(root, 'clone', origin, install);
  await git(install, 'commit', '--allow-empty', '-m', 'base');
  await git(install, 'push', '-u', 'origin', 'main');
  const base = await git(install, 'rev-parse', 'HEAD');

  if (worktree) await git(install, 'worktree', 'add', '-b', 'feat/x', project);
  else await git(project, 'switch', '-c', 'feat/x');

  await git(project, 'commit', '--allow-empty', '-m', 'feature');
  const tip = await git(project, 'rev-parse', 'HEAD');
  await git(project, 'push', 'origin', 'feat/x:main');
  await git(project, 'config', 'branch.feat/x.remote', 'origin');
  await git(project, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');

  return { origin, install, base, tip };
}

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

    await until('the queued prompt', () =>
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
    await until('the notice', () => notices(coordinator).length > 0);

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
      'changed',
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
              `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt.`,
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
    const { origin, tip } = await mergedOrigin(root, project);
    const install = join(root, 'install');
    await git(root, 'clone', origin, install);
    const entered = Promise.withResolvers<void>();
    const calls: string[][] = [];

    builder = refreshInstall(install, 'main', async (_, args) => {
      calls.push(args);

      if (args[0] === 'build') {
        entered.resolve();
        await release.promise;
      }

      return { stdout: '' };
    });

    void builder.catch(() => {});
    await within(entered.promise, 5000, 'the shared build');
    cleanup = coordinator.cleanUpMerge(pullRequest(tip), install);
    void cleanup.catch(() => {});
    const waiting = `Another Witch is rebuilding Witch at ${install}; waiting for its result.`;

    await until('the waiting notice', () =>
      notices(coordinator).includes(waiting),
    );

    assert.equal(coordinator.snapshot.phase, 'cleaning');
    release.resolve();
    const rebuilt = `Rebuilt Witch at ${tip.slice(0, 7)}, for its next start.`;
    assert.equal(await builder, rebuilt);
    assert.equal(await cleanup, true);
    assert.deepEqual(notices(coordinator).slice(-2), [waiting, rebuilt]);
    assert.deepEqual(calls, [['install', '--frozen-lockfile'], ['build']]);
    assert.equal(coordinator.snapshot.phase, 'idle');
  } finally {
    release.resolve();
    await Promise.allSettled([builder, cleanup]);
    await coordinator.close();
  }
});

test("a merge cleanup stops before switching when another Witch's turn starts in its checkout during the fetch", async () => {
  const { coordinator, store, memory, root, project } = await fixture();
  const agent = new FixtureAgent('a');

  const other = new Coordinator(store, memory, [
    { adapter: agent, executable: 'a' },
  ]);

  const gate = new TurnGate();
  const previousPath = process.env.PATH;
  let sending: Promise<void> | undefined;

  try {
    const { tip } = await mergedOrigin(root, project);
    await other.initialize(project);
    const bin = join(root, 'bin');

    const realGit = (
      await promisify(execFile)('/usr/bin/which', ['git'])
    ).stdout.trim();

    await mkdir(bin);

    // a node shim's startup on every git call would push the peer's turn past its deadline under load
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
for arg; do
  if [ "$arg" = fetch ]; then
    : > '${join(root, 'fetching')}'
    while [ ! -e '${join(root, 'release')}' ]; do sleep 0.02; done
  fi
done
exec '${realGit}' "$@"
`,
      { mode: 0o755 },
    );

    process.env.PATH = `${bin}:${previousPath}`;
    const cleanup = coordinator.cleanUpMerge(pullRequest(tip));

    await until('the fetch', () =>
      readFile(join(root, 'fetching')).then(
        () => true,
        () => false,
      ),
    );

    agent.gate = gate;
    sending = other.send('Start');
    await within(gate.entered, 2000, 'the other turn');
    await writeFile(join(root, 'release'), '');
    assert.equal(await cleanup, false);
    assert.deepEqual(notices(coordinator), []);
    assert.equal(await git(project, 'branch', '--show-current'), 'feat/x');
    assert.equal(await git(project, 'rev-parse', 'feat/x'), tip);
  } finally {
    await writeFile(join(root, 'release'), '');

    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;

    gate.open();

    if (sending) await within(sending, 2000, 'the other turn');

    await other.close();
    await coordinator.close();
  }
});

/**
 * with `worktree`, the project is a linked worktree of `install`, a clone that holds `main`. with `slowReconcile`, the
 * first Git command of the reconcile after the interrupt outlasts its deadline.
 */
async function interruptedCleanup(
  stage: string,
  register: RegisterCleanup,
  worktree = false,
  slowReconcile = false,
) {
  const { coordinator, root, project } = await fixture();

  if (!slowReconcile) {
    const timeout = AbortSignal.timeout;

    // successful reconciliation must not depend on how fast Git starts under load
    const deadline = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) =>
        ms === 1000 ? new AbortController().signal : timeout(ms),
      );

    register(() => deadline.mockRestore());
  }

  const { origin, install, base, tip } = await mergedOrigin(
    root,
    project,
    worktree,
  );

  await git(project, 'branch', 'feat/y', 'main');
  await git(project, 'config', 'branch.feat/y.remote', 'origin');
  await git(project, 'config', 'branch.feat/y.merge', 'refs/heads/feat/y');
  const later = join(root, 'later');
  let expectedHead = tip;

  if (stage === 'advanced') {
    await git(root, 'clone', origin, later);
    await git(later, 'commit', '--allow-empty', '-m', 'later remote commit');
    expectedHead = await git(later, 'rev-parse', 'HEAD');
  }

  const previousPath = process.env.PATH;

  const realGit = (
    await promisify(execFile)('/usr/bin/which', ['git'])
  ).stdout.trim();

  const bin = join(root, 'bin');
  const ready = join(root, 'ready.json');
  const log = join(root, 'commands.argv');
  const hook = join(bin, 'intercept.cjs');
  await mkdir(bin);

  await writeFile(
    hook,
    `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const action = process.argv[2];
if (action === 'reconcile') {
  setTimeout(() => process.exit(1), 10_000);
  return;
}
// readiness follows ignoring SIGTERM, except in the build stand-in, since the refresh stops a build with SIGTERM alone
${stage === 'build' ? '' : "process.on('SIGTERM', () => {});"}
if (action === 'child')
  writeFileSync(${JSON.stringify(ready)}, JSON.stringify([process.ppid, process.pid]));
else
  spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`,
  );

  const script = `#!/bin/sh
tool=\${0##*/}
stage=${quote(stage)}
ready=${quote(ready)}
real_git=${quote(realGit)}

# count the NUL-separated fields so empty arguments are preserved
printf '%s\\000' "$(( $# + 1 ))" "$tool" "$@" >> ${quote(log)} || exit

intercept() {
  exec ${quote(process.execPath)} ${quote(hook)} "$@"
}

has_arg() {
  needle=$1
  shift
  for arg do
    [ "$arg" != "$needle" ] || return 0
  done
  return 1
}

reconciling() {
  if [ "$stage" = install ]; then
    [ "$1" = rev-parse ] && [ "$2" = HEAD ]
  else
    { has_arg --no-optional-locks "$@" && has_arg status "$@"; } ||
      { [ "$stage" = delete ] && [ "$1" = rev-parse ] && has_arg --verify "$@"; }
  fi
}

hold_after() {
  case "$stage:$1" in
    switch:switch|pull:merge) return 0 ;;
    delete:update-ref|prune:branch) [ "$2" = -d ] ;;
    config:config) [ "$2" = --remove-section ] ;;
    report:rev-parse) [ "$2" = --short ] ;;
    *) return 1 ;;
  esac
}

if [ "$tool" = pnpm ]; then
  if [ ! -e "$ready" ] && [ "$1" = ${quote(stage === 'advanced' ? 'install' : stage)} ]; then
    intercept hold
  fi
  exit 0
fi

if [ "$stage" = advanced ] && has_arg fetch "$@"; then
  counter=${quote(join(root, 'fetch-count'))}
  fetches=0
  if [ -e "$counter" ]; then read -r fetches < "$counter"; fi
  fetches=$((fetches + 1))
  printf '%s\\n' "$fetches" > "$counter" || exit
  if [ "$fetches" -eq 3 ]; then
    "$real_git" -C ${quote(later)} push origin main || exit 1
  fi
fi

if [ -e "$ready" ]; then
  if ${slowReconcile} && reconciling "$@"; then intercept reconcile; fi
elif [ "$stage" = fetch ] && has_arg fetch "$@"; then
  intercept hold
elif hold_after "$@"; then
  "$real_git" "$@" || exit $?
  intercept hold
fi

exec "$real_git" "$@"
`;

  for (const tool of ['git', 'pnpm'])
    await writeFile(join(bin, tool), script, { mode: 0o755 });

  process.env.PATH = `${bin}:${previousPath}`;
  let pids: number[] = [];

  register(async () => {
    for (const line of await psEach(
      'pid=,command=',
      pids.length ? pids : [process.pid],
    )) {
      if (!line.includes(bin) && !line.includes(ready)) continue;

      try {
        process.kill(Number(line.trim().split(/\s+/)[0]), 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }

    await coordinator.close();

    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const entered = async () => {
    await until(
      `the ${stage} command`,
      async () => {
        if (coordinator.snapshot.error) assert.fail(coordinator.snapshot.error);

        pids = await readFile(ready, 'utf8')
          .then((text) => JSON.parse(text) as number[])
          .catch(() => []);

        return pids.length > 0;
      },
      1500,
    );
  };

  return {
    coordinator,
    project,
    install,
    tip,
    base,
    expectedHead,
    entered,
    stopped: async () =>
      assert.deepEqual(
        (await psEach('pid=,stat=', pids)).filter(
          (line) => !line.trim().split(/\s+/)[1]?.startsWith('Z'),
        ),
        [],
      ),
    commands: async () => {
      const fields = (await readFile(log, 'utf8')).split('\0');
      assert.equal(fields.pop(), '');
      const calls: string[][] = [];

      for (let i = 0; i < fields.length;) {
        const size = Number(fields[i++]);

        assert.ok(
          Number.isSafeInteger(size) && size > 0 && i + size <= fields.length,
        );

        calls.push(fields.slice(i, i + size));
        i += size;
      }

      return calls;
    },
  };
}

test('a busy continuation after interrupted revision reporting waits without caching the skip or rebuilding', async (t) => {
  const { coordinator, install, tip, expectedHead, entered, commands } =
    await interruptedCleanup('report', t.onTestFinished, true);

  const progress: MergeCleanup = {};
  const cleanup = coordinator.cleanUpMerge(pullRequest(tip), install, progress);
  void cleanup.catch(() => {});
  await entered();
  await coordinator.interrupt();
  assert.equal(await cleanup, 'interrupted');
  assert.equal(progress.install?.built, true);
  assert.equal(progress.install?.result, undefined);

  const lock = await openLocked(
    join(install, '.git'),
    constants.O_RDONLY | constants.O_NONBLOCK,
  );

  try {
    assert.equal(
      await coordinator.cleanUpMerge(pullRequest(tip), install, progress),
      false,
    );

    assert.equal(progress.install?.result, undefined);

    assert.equal(
      notices(coordinator).at(-1),
      `Witch's checkout at ${install} is busy, so it wasn't rebuilt.`,
    );
  } finally {
    await lock.close();
  }

  assert.equal(
    await coordinator.cleanUpMerge(pullRequest(tip), install, progress),
    true,
  );

  assert.equal(
    notices(coordinator).at(-1),
    `Rebuilt Witch at ${expectedHead.slice(0, 7)}, for its next start.`,
  );

  assert.deepEqual(
    (await commands()).filter(([tool]) => tool === 'pnpm'),
    [
      ['pnpm', 'install', '--frozen-lockfile'],
      ['pnpm', 'build'],
    ],
  );
});

for (const [stage, worktree] of [
  ...[
    'fetch',
    'switch',
    'delete',
    'config',
    'pull',
    'prune',
    'install',
    'build',
    'advanced',
  ].map((stage) => [stage, false] as const),
  ['install', true] as const,
])
  test(`an interrupted ${stage === 'advanced' ? 'install after its own checkout update' : stage}${worktree ? " of a worktree's launcher" : ''} resumes cleanup without repeating completed deletion or checkout steps`, async (t) => {
    const {
      coordinator,
      project,
      install,
      tip,
      expectedHead,
      entered,
      stopped,
      commands,
    } = await interruptedCleanup(stage, t.onTestFinished, worktree);

    const repository = {
      snapshot: repositoryRead({ pullRequest: pullRequest(tip) }),
      subscribe: () => () => {},
      unfollow: () => {},
    };

    const results: Awaited<ReturnType<Coordinator['cleanUpMerge']>>[] = [];
    const cleanup = coordinator.cleanUpMerge.bind(coordinator);
    const completed = Promise.withResolvers<void>();

    coordinator.cleanUpMerge = async (...args) => {
      const result = await cleanup(...args);

      if (result === 'interrupted') await stopped();

      results.push(result);

      if (result === true) completed.resolve();

      return result;
    };

    const stop = watchMerges(repository, coordinator, install);

    try {
      await entered();

      repository.snapshot.branch = await git(
        project,
        'branch',
        '--show-current',
      );

      if (repository.snapshot.branch === 'main')
        delete repository.snapshot.pullRequest;

      await within(coordinator.interrupt(), 15_000, 'cleanup cancellation');
      await completed.promise;
      assert.deepEqual(results, ['interrupted', true]);
      assert.equal(coordinator.snapshot.error, undefined);

      assert.equal(
        await git(project, 'branch', '--show-current'),
        worktree ? '' : 'main',
      );

      assert.equal(await git(project, 'rev-parse', 'HEAD'), expectedHead);
      // the launcher, still on main, is pulled before its rebuild
      assert.equal(await git(install, 'rev-parse', 'HEAD'), expectedHead);

      assert.equal(
        await git(
          project,
          'for-each-ref',
          '--format=%(refname:short)',
          'refs/heads',
        ),
        'main',
      );

      const calls = await commands();

      assert.equal(
        calls.filter(([tool, name]) => tool === 'git' && name === 'switch')
          .length,
        1,
      );

      assert.equal(
        calls.filter(
          ([tool, name, option]) =>
            tool === 'git' && name === 'update-ref' && option === '-d',
        ).length,
        1,
      );

      assert.equal(
        calls.filter(
          ([tool, name, option]) =>
            tool === 'git' && name === 'update-ref' && option !== '-d',
        ).length,
        worktree ? 0 : 1,
      );

      assert.equal(
        calls.filter(
          ([tool, name, option]) =>
            tool === 'git' &&
            name === 'config' &&
            option === '--remove-section',
        ).length,
        1,
      );

      assert.equal(
        calls.filter(
          ([tool, name, option]) =>
            tool === 'git' && name === 'branch' && option === '-d',
        ).length,
        1,
      );

      assert.deepEqual(
        calls.filter(([tool]) => tool === 'pnpm'),
        stage === 'install' || stage === 'advanced'
          ? [
              ['pnpm', 'install', '--frozen-lockfile'],
              ['pnpm', 'install', '--frozen-lockfile'],
              ['pnpm', 'build'],
            ]
          : stage === 'build'
            ? [
                ['pnpm', 'install', '--frozen-lockfile'],
                ['pnpm', 'build'],
                ['pnpm', 'build'],
              ]
            : [
                ['pnpm', 'install', '--frozen-lockfile'],
                ['pnpm', 'build'],
              ],
      );
    } finally {
      stop();
    }
  });

for (const stage of ['delete', 'install'])
  test(`an interrupted ${stage} whose reconcile times out names what's left and doesn't resume`, async (t) => {
    const { coordinator, install, tip, entered, stopped, commands } =
      await interruptedCleanup(stage, t.onTestFinished, false, true);

    const results: Awaited<ReturnType<Coordinator['cleanUpMerge']>>[] = [];
    const cleanup = coordinator.cleanUpMerge.bind(coordinator);

    coordinator.cleanUpMerge = async (...args) => {
      const result = await cleanup(...args);
      results.push(result);

      return result;
    };

    const stop = watchMerges(
      {
        snapshot: repositoryRead({ pullRequest: pullRequest(tip) }),
        subscribe: () => () => {},
        unfollow: () => {},
      },
      coordinator,
      install,
    );

    try {
      await entered();
      await coordinator.interrupt();
      await eventually(t.signal, 'cleanup settles', () => results.length > 0);
      await stopped();
      assert.deepEqual(results, [true]);
      assert.equal(coordinator.snapshot.error, undefined);
      assert.equal(coordinator.snapshot.phase, 'idle');

      assert.deepEqual(
        notices(coordinator),
        stage === 'delete'
          ? [
              'Merge cleanup interrupted.',
              "Witch couldn't confirm how far merge cleanup got, so it won't resume. Left to check: deleting feat/x with its config and plans, fast-forwarding main, pruning merged branches and whether Witch's checkout needs updating and rebuilding.",
            ]
          : [
              '#7 merged: switched to main and pulled, deleted branches feat/x and feat/y.',
              'Merge cleanup interrupted.',
              "Witch couldn't confirm how far merge cleanup got, so it won't resume. Left to check: updating and rebuilding Witch's checkout.",
            ],
      );

      const calls = await commands();

      assert.equal(
        calls.filter(
          ([tool, name, option]) =>
            tool === 'git' && name === 'update-ref' && option === '-d',
        ).length,
        1,
      );

      assert.equal(
        calls.filter(
          ([tool, name, option]) =>
            tool === 'git' && name === 'branch' && option === '-d',
        ).length,
        stage === 'delete' ? 0 : 1,
      );

      assert.deepEqual(
        calls.filter(([tool]) => tool === 'pnpm'),
        stage === 'delete' ? [] : [['pnpm', 'install', '--frozen-lockfile']],
      );
    } finally {
      stop();
    }
  });

for (const branch of ['feat/y', 'main'])
  test(`an interrupted deletion off the merged branch on ${branch} whose check times out names what's left and doesn't resume`, async (t) => {
    const { coordinator, project, install, tip, entered, stopped, commands } =
      await interruptedCleanup('delete', t.onTestFinished, false, true);

    await git(project, 'switch', branch);
    const results: Awaited<ReturnType<Coordinator['cleanUpMerge']>>[] = [];
    const cleanup = coordinator.cleanUpMerge.bind(coordinator);

    coordinator.cleanUpMerge = async (...args) => {
      const result = await cleanup(...args);
      results.push(result);

      return result;
    };

    const stop = watchMerges(
      {
        snapshot: repositoryRead({
          branch,
          followed: [pullRequest(tip)],
          followedProject: 'project',
        }),
        subscribe: () => () => {},
        unfollow: () => {},
      },
      coordinator,
      install,
    );

    try {
      await entered();
      await coordinator.interrupt();
      await eventually(t.signal, 'cleanup settles', () => results.length > 0);
      await stopped();
      assert.deepEqual(results, [true]);
      assert.equal(coordinator.snapshot.error, undefined);

      assert.deepEqual(notices(coordinator), [
        'Merge cleanup interrupted.',
        `Witch couldn't confirm how far merge cleanup got, so it won't resume. Left to check: deleting feat/x with its config and plans${branch === 'main' ? ', fast-forwarding main' : ''} and whether Witch's checkout needs updating and rebuilding.`,
      ]);

      assert.equal(
        (await commands()).filter(
          ([tool, name]) => tool === 'git' && name === 'update-ref',
        ).length,
        1,
      );

      assert.equal(await git(project, 'branch', '--show-current'), branch);
    } finally {
      stop();
    }
  });

for (const changed of ['edit', 'branch', 'commit', 'recreated branch'])
  test(`a ${changed} after cancellation prevents unsafe cleanup continuation`, async (t) => {
    const { coordinator, project, tip, entered, stopped, commands } =
      await interruptedCleanup('install', t.onTestFinished);

    const progress: MergeCleanup = {};
    const request = pullRequest(tip);
    const first = coordinator.cleanUpMerge(request, project, progress);
    // observed from the start, so a failure before the interrupt fails the test rather than going unhandled
    void first.catch(() => {});
    await entered();
    await coordinator.interrupt();
    assert.equal(await first, 'interrupted');
    await stopped();

    if (changed === 'edit') {
      await writeFile(join(project, 'added.txt'), 'keep this');
      await git(project, 'add', 'added.txt');
    } else if (changed === 'branch')
      await git(project, 'switch', '-c', 'feat/new');
    else if (changed === 'commit')
      await git(project, 'commit', '--allow-empty', '-m', 'new work');
    else await git(project, 'branch', 'feat/x');

    const before = await git(project, 'status', '--porcelain=v2', '--branch');

    assert.equal(
      await coordinator.cleanUpMerge(request, project, progress),
      'changed',
    );

    assert.equal(
      await git(project, 'status', '--porcelain=v2', '--branch'),
      before,
    );

    if (changed === 'recreated branch')
      assert.equal(await git(project, 'rev-parse', 'feat/x'), tip);

    assert.equal(
      (await commands()).filter(([tool]) => tool === 'pnpm').length,
      1,
    );
  });

for (const restart of [false, true])
  test(`${restart ? 'restart' : 'close'} stops an in-flight cleanup install and its children`, async (t) => {
    const { coordinator, project, tip, entered, stopped, commands } =
      await interruptedCleanup('install', t.onTestFinished);

    const cleanup = coordinator.cleanUpMerge(pullRequest(tip), project);
    void cleanup.catch(() => {});
    await entered();
    await coordinator.close({ restart });
    assert.equal(await cleanup, 'interrupted');
    await stopped();

    assert.deepEqual(
      (await commands()).filter(([tool]) => tool === 'pnpm'),
      [['pnpm', 'install', '--frozen-lockfile']],
    );
  });

for (const stage of ['delete', 'prune'])
  test(`cancellation checkpoints a completed ${stage} before queued work can recreate the same ref`, async (t) => {
    const { coordinator, project, tip, base, entered, stopped, commands } =
      await interruptedCleanup(stage, t.onTestFinished);

    const progress: MergeCleanup = {};
    const request = pullRequest(tip);
    const first = coordinator.cleanUpMerge(request, project, progress);
    // observed from the start, so a failure before the interrupt fails the test rather than going unhandled
    void first.catch(() => {});
    await entered();
    await coordinator.interrupt();
    assert.equal(await first, 'interrupted');
    await stopped();
    const name = stage === 'delete' ? 'feat/x' : 'feat/y';
    const head = stage === 'delete' ? tip : base;
    await git(project, 'branch', name, head);
    await git(project, 'config', `branch.${name}.remote`, 'origin');
    await git(project, 'config', `branch.${name}.merge`, `refs/heads/${name}`);

    assert.equal(
      await coordinator.cleanUpMerge(request, project, progress),
      stage === 'delete' ? 'changed' : true,
    );

    assert.equal(await git(project, 'rev-parse', name), head);

    assert.equal(
      await git(project, 'config', `branch.${name}.merge`),
      `refs/heads/${name}`,
    );

    const command = stage === 'delete' ? 'update-ref' : 'branch';

    assert.equal(
      (await commands()).filter(
        ([tool, name, option]) =>
          tool === 'git' && name === command && option === '-d',
      ).length,
      1,
    );
  });
