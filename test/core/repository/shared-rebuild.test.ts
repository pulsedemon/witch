import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { constants, promises as files } from 'node:fs';
import { chmod, open, readdir, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { onTestFinished, test, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import {
  refreshInstall,
  type InstallProgress,
} from '../../../src/core/repository/install-refresh.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import {
  InterruptedRebuild,
  sharedRebuild,
} from '../../../src/core/repository/shared-rebuild.js';
import { openLocked } from '../../../src/persistence/lock.js';
import {
  installed,
  skipped,
  pollAfterPublication,
} from '../../fixtures/install-refresh.js';
import { git } from '../../fixtures/git.js';
import { refreshStep, withGit } from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { scratch } from '../../fixtures/scratch.js';
import { within } from '../../fixtures/within.js';

configureGitEnvironment();

interface WorkerResult {
  text?: string;
  error?: string;
  originalReason?: boolean;
  calls: string[][];
}

function worker(install: string, { failing = false, mergeCommit = '' } = {}) {
  const child = fork(
    new URL('../../fixtures/shared-rebuild.mts', import.meta.url),
    [install, failing ? 'fail' : 'ok', mergeCommit],
    {
      cwd: install,
      execArgv: ['--import', import.meta.resolve('tsx')],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    },
  );

  const stages = {
    build: Promise.withResolvers<void>(),
    waiting: Promise.withResolvers<void>(),
  };

  const result = Promise.withResolvers<WorkerResult>();
  const closed = Promise.withResolvers<void>();
  let stderr = '';
  child.stderr!.on('data', (data: Buffer) => (stderr += data.toString()));

  child.on('message', (message: { kind: string } & WorkerResult) => {
    if (message.kind === 'result') result.resolve(message);
    else if (message.kind === 'build' || message.kind === 'waiting')
      stages[message.kind].resolve();
  });

  child.once('error', result.reject);

  child.once('close', (code, signal) => {
    result.reject(
      new Error(`rebuild worker exited ${code ?? signal}: ${stderr}`),
    );

    closed.resolve();
  });

  void result.promise.catch(() => {});
  const outcome = within(result.promise, 10_000, 'the shared rebuild result');
  void outcome.catch(() => {});

  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await closed.promise;
  });

  return {
    child,
    closed: closed.promise,
    result: outcome,
    stage: (stage: keyof typeof stages) =>
      Promise.race([
        stages[stage].promise,
        outcome.then((report) =>
          assert.fail(report.error ?? `no ${stage} message`),
        ),
      ]),
  };
}

async function installation() {
  const { install, other, rebuilt } = await installed();
  const head = await git(install, 'rev-parse', 'HEAD');

  return { install, other, head, rebuilt: await rebuilt() };
}

test('a waiting process retains the failed attempt after a later rebuild succeeds', async () => {
  const { install, rebuilt } = await installation();
  const builder = worker(install, { failing: true });
  await builder.stage('build');
  const waiter = worker(install);
  await waiter.stage('waiting');
  waiter.child.kill('SIGSTOP');
  builder.child.send('finish');
  const failed = await builder.result;
  assert.match(failed.error!, /build failed\nsrc\/probe.ts: build diagnostic$/);
  const later = worker(install);
  await later.stage('build');
  later.child.send('finish');
  assert.equal((await later.result).text, rebuilt);
  waiter.child.kill('SIGCONT');
  const joined = await waiter.result;
  assert.equal(joined.error, failed.error);
  assert.deepEqual(joined.calls, []);
  assert.deepEqual(failed.calls.map(refreshStep), ['install', 'build']);
});

test('cancelling a waiter leaves the builder running and reports the original reason', async () => {
  const { install, head, rebuilt } = await installation();
  const builder = worker(install);
  await builder.stage('build');
  const waiter = worker(install);
  await waiter.stage('waiting');
  waiter.child.send('cancel');
  const cancelled = await waiter.result;
  assert.equal(cancelled.error, 'rebuild cancelled');
  assert.equal(cancelled.originalReason, true);
  assert.deepEqual(cancelled.calls, []);
  assert.equal(builder.child.exitCode, null);
  const later = worker(install, { mergeCommit: head });
  await later.stage('waiting');
  builder.child.send('finish');
  const result = await builder.result;
  assert.equal(result.text, rebuilt);
  assert.equal((await later.result).text, rebuilt);
  assert.deepEqual((await later.result).calls, []);
  assert.deepEqual(result.calls.map(refreshStep), ['install', 'build']);
});

test('an interrupted builder publishes interruption to its waiter', async () => {
  const { install } = await installation();
  const builder = worker(install);
  await builder.stage('build');
  const waiter = worker(install);
  await waiter.stage('waiting');
  builder.child.send('cancel');
  const cancelled = await builder.result;
  const joined = await waiter.result;
  assert.equal(cancelled.originalReason, true);
  assert.equal(joined.error, "Another Witch's rebuild was interrupted.");
  assert.deepEqual(joined.calls, []);
});

test('a killed builder cannot leave a prior success for its waiter and a later request can rebuild', async () => {
  const { install, rebuilt } = await installation();

  assert.equal(
    await refreshInstall(install, 'main', async () => ({ stdout: '' })),
    rebuilt,
  );

  const builder = worker(install);
  await builder.stage('build');
  const waiter = worker(install);
  await waiter.stage('waiting');
  builder.child.kill('SIGKILL');
  await builder.closed;
  const joined = await waiter.result;
  assert.match(joined.error!, /without reporting a result.*unconfirmed/);
  assert.deepEqual(joined.calls, []);

  assert.equal(
    await refreshInstall(install, 'main', async () => ({ stdout: '' })),
    rebuilt,
  );
});

test('a waiter on a different base gets its own attempt when the builder dies without a receipt', async () => {
  const { install, recorded, run, calls } = await installed();
  const builder = worker(install);
  await builder.stage('build');
  pollAfterPublication(builder.closed);
  const waiting = Promise.withResolvers<void>();

  const result = refreshInstall(install, 'release', run, {
    notice: () => waiting.resolve(),
  });

  await Promise.race([
    waiting.promise,
    result.then(() => assert.fail('did not join')),
  ]);

  builder.child.kill('SIGKILL');
  await builder.closed;
  assert.equal(await result, skipped(install, 'release'));
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main', 'release']);
});

test('a waiter cannot fetch a missing merge from a promisor before admission', async () => {
  const { root, install, other, run } = await installed();
  const builder = worker(install);
  await builder.stage('build');
  await git(other, 'commit', '--allow-empty', '-m', 'after fetch');
  await git(other, 'push');
  const mergeCommit = await git(other, 'rev-parse', 'HEAD');
  await git(install, 'config', 'remote.origin.promisor', 'true');
  pollAfterPublication(builder.result);
  const waiting = Promise.withResolvers<void>();

  // Git 2.43 ignores GIT_NO_LAZY_FETCH.
  await withGit(
    root,
    ['merge-base'],
    'delete process.env.GIT_NO_LAZY_FETCH;',
    async () => {
      const result = refreshInstall(install, 'main', run, {
        mergeCommit,
        notice: () => waiting.resolve(),
        held: async () => 'a peer took the checkout',
      });

      await Promise.race([
        waiting.promise,
        result.then(() => assert.fail('did not join')),
      ]);

      builder.child.send('finish');
      assert.match(await result, /a peer took the checkout/);
    },
  );

  // cat-file can fetch the object it is checking.
  await assert.rejects(
    git(
      install,
      '-c',
      'protocol.file.allow=never',
      'cat-file',
      '-e',
      mergeCommit,
    ),
    { code: 1 },
  );
});

test.each(['main', 'release'])(
  'a waiter on another base reports its own result when %s leads',
  async (base) => {
    const { install, recorded, rebuilt, run, calls } = await installed();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const other = base === 'main' ? 'release' : 'main';
    const progress: InstallProgress = {};

    const building = refreshInstall(install, base, run, {
      held: async () => {
        entered.resolve();
        await release.promise;

        return undefined;
      },
    });

    await Promise.race([entered.promise, building]);
    pollAfterPublication(building);
    const waiting = Promise.withResolvers<void>();

    const joining = refreshInstall(install, other, run, {
      progress,
      mergeCommit: await git(install, 'rev-parse', 'HEAD'),
      notice: () => waiting.resolve(),
    });

    try {
      const first = await within(
        Promise.race([waiting.promise, joining]),
        5000,
        "the joiner's waiting notice",
      );

      assert.equal(first, undefined, 'the joiner finished without waiting');
    } finally {
      release.resolve();
      await Promise.allSettled([building, joining]);
    }

    const expected = async (branch: string) =>
      branch === 'main' ? rebuilt() : skipped(install, branch);

    assert.equal(await building, await expected(base));
    assert.equal(await joining, await expected(other));
    assert.equal(!!progress.built, other === 'main');
    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), ['release']);
  },
);

test.each(['late merge', 'cancelled', 'unknown merge', 'moved checkout'])(
  'a joined build cannot settle an uncovered request (%s)',
  async (scenario) => {
    const { install, other, run, calls, recorded } = await installed();
    const first = await git(install, 'rev-parse', 'HEAD');
    await git(other, 'commit', '--allow-empty', '-m', 'before fetch');
    await git(other, 'push');
    const staged = await git(other, 'rev-parse', 'HEAD');
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    const leader = refreshInstall(install, 'main', async (_, args) => {
      if (refreshStep(args) === 'build') {
        entered.resolve();
        await finish.promise;

        if (scenario === 'moved checkout')
          await writeFile(join(install, '.git/HEAD'), first + '\n');
      }

      return { stdout: '' };
    });

    await Promise.race([entered.promise, leader]);
    pollAfterPublication(leader);
    const abort = new AbortController();
    const progress: InstallProgress = {};

    const joining = async (mergeCommit?: string, waiting?: InstallProgress) => {
      const joined = Promise.withResolvers<void>();

      const result = refreshInstall(install, 'main', run, {
        mergeCommit,
        progress: waiting,
        signal: waiting && abort.signal,
        notice: () => joined.resolve(),
      });

      await Promise.race([
        joined.promise,
        result.then(() => assert.fail('did not join')),
      ]);

      return { result };
    };

    let late: Promise<string> | undefined;
    let covered: Promise<string> | undefined;
    let expected: string;

    try {
      await git(other, 'commit', '--allow-empty', '-m', 'after fetch');
      await git(other, 'push');
      expected = await git(other, 'rev-parse', 'HEAD');

      late = (
        await joining(
          scenario === 'unknown merge' ? undefined : expected,
          progress,
        )
      ).result;

      if (scenario === 'late merge' || scenario === 'cancelled')
        covered = (await joining(first)).result;

      if (scenario === 'cancelled') abort.abort();
    } finally {
      finish.resolve();
      await Promise.allSettled([leader, late, covered]);
    }

    if (scenario === 'moved checkout') {
      assert.match(await leader, /unconfirmed/);
      assert.equal(await late, skipped(install));
      assert.deepEqual(calls, []);
      assert.deepEqual(await recorded(), ['main']);

      return;
    }

    if (covered) {
      assert.equal(await covered, await leader);
      assert.match(await covered, new RegExp(staged.slice(0, 7)));
    }

    if (scenario === 'cancelled') {
      await assert.rejects(late, (error) => error === abort.signal.reason);
      assert.deepEqual(calls, []);
      assert.deepEqual(await recorded(), ['main']);

      return;
    }

    assert.match(await late, new RegExp(expected.slice(0, 7)));
    assert.equal(progress.built, true);
    assert.equal(await git(install, 'rev-parse', 'HEAD'), expected);
    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test('a completed joined rebuild resumes without fetching or reporting an intervening revision', async () => {
  const { install, other, head, rebuilt } = await installation();
  const builder = worker(install);
  await builder.stage('build');
  const progress: NonNullable<MergeCleanup['install']> = {};
  const waiting = Promise.withResolvers<void>();
  const calls: string[][] = [];

  const run = async (_: string, args: string[]) => {
    calls.push(args);

    return { stdout: '' };
  };

  const joined = refreshInstall(install, 'main', run, {
    mergeCommit: head,
    progress,
    notice: () => waiting.resolve(),
  });

  void joined.catch(() => {});
  await within(waiting.promise, 5000, 'joining the builder');
  builder.child.send('finish');
  assert.equal((await builder.result).text, rebuilt);
  assert.equal(await joined, rebuilt);
  assert.equal(progress.built, true);
  await git(other, 'commit', '--allow-empty', '-m', 'later');
  await git(other, 'push');
  assert.notEqual(await git(other, 'rev-parse', 'HEAD'), head);

  assert.equal(
    await refreshInstall(install, 'main', run, { progress }),
    rebuilt,
  );

  assert.equal(await git(install, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(calls, []);
});

for (const outcome of ['rebuilt', 'failed', 'interrupted'])
  for (const failure of ['completion admission', 'receipt write'])
    test(`a failed ${failure} after ${outcome} releases its waiter and allows a later rebuild`, async () => {
      const root = await scratch('witch-rebuild-receipt-');
      const sample = await open(join(root, 'sample'), 'w');
      const prototype = Object.getPrototypeOf(sample) as FileHandle;
      const write = prototype.writeFile;
      await sample.close();

      const publish = vi
        .spyOn(prototype, 'writeFile')
        .mockImplementation(async function (this: FileHandle, data, options) {
          if (
            failure === 'receipt write' &&
            typeof data === 'string' &&
            /^\{"(?:result|error)":/.test(data)
          )
            throw new Error('ENOSPC: receipt publication failed');

          return write.call(this, data, options);
        });

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<void>();
      const abort = new AbortController();
      const builderAbort = new AbortController();

      const reason = new Error(
        outcome === 'failed'
          ? 'build failed\ncompiler diagnostic'
          : 'build cancelled',
      );

      const options = {
        signal: abort.signal,
        waiting: () => waiting.resolve(),
        failure: (error: unknown) => error as Error,
      };

      const builder = sharedRebuild(
        root,
        async () => {
          entered.resolve();
          await release.promise;

          if (outcome === 'failed') throw reason;

          builderAbort.signal.throwIfAborted();

          return { text: 'rebuilt', built: true };
        },
        { ...options, signal: builderAbort.signal },
      );

      void builder.catch(() => {});
      await entered.promise;

      const waiter = sharedRebuild(
        root,
        async () => assert.fail('the waiter must not rebuild'),
        options,
      );

      void waiter.catch(() => {});

      try {
        await waiting.promise;

        if (failure === 'completion admission')
          await chmod(join(root, 'witch-rebuild.lock'), 0);

        if (outcome === 'interrupted') builderAbort.abort(reason);

        release.resolve();

        if (outcome === 'rebuilt')
          await assert.rejects(
            builder,
            failure === 'completion admission' ? /EACCES/ : /ENOSPC/,
          );
        else await assert.rejects(builder, (error) => error === reason);

        await assert.rejects(
          within(waiter, 5000, 'the failed publication'),
          /without reporting a result.*unconfirmed/,
        );

        publish.mockRestore();
        await chmod(join(root, 'witch-rebuild.lock'), 0o600);

        assert.deepEqual(
          await sharedRebuild(
            root,
            async () => ({ text: 'later rebuild', built: true }),
            options,
          ),
          { text: 'later rebuild', built: true },
        );
      } finally {
        await chmod(join(root, 'witch-rebuild.lock'), 0o600);
        publish.mockRestore();
        release.resolve();
        abort.abort();
        builderAbort.abort();
        await Promise.allSettled([builder, waiter]);
      }
    });

test('failed attempt setup removes its receipt and permits another rebuild', async () => {
  const root = await scratch('witch-rebuild-setup-');
  const sample = await open(join(root, 'sample'), 'w');
  const prototype = Object.getPrototypeOf(sample) as FileHandle;
  const write = prototype.writeFile;
  const failure = new Error('ENOSPC: state publication failed');
  await sample.close();

  const publish = vi
    .spyOn(prototype, 'writeFile')
    .mockImplementation(async function (this: FileHandle, data, options) {
      if (typeof data === 'string' && /^\{\s*"id":/.test(data)) throw failure;

      return write.call(this, data, options);
    });

  const options = {
    waiting: () => assert.fail('a failed setup must not be joined'),
    failure: (error: unknown) => error as Error,
  };

  try {
    await assert.rejects(
      sharedRebuild(
        root,
        async () => assert.fail('setup must succeed before building'),
        options,
      ),
      (error) => error === failure,
    );

    assert.deepEqual((await readdir(root)).sort(), [
      'sample',
      'witch-rebuild.lock',
    ]);
  } finally {
    publish.mockRestore();
  }

  assert.deepEqual(
    await sharedRebuild(
      root,
      async () => ({ text: 'later rebuild', built: true }),
      options,
    ),
    { text: 'later rebuild', built: true },
  );
});

for (const mode of ['state', 'all', 'unpublished', 'all-unpublished'])
  test(`a removal failure releases waiters and permits a fresh attempt after recovery (${mode})`, async () => {
    const root = await scratch('witch-rebuild-removal-');
    const state = join(root, 'witch-rebuild.json');
    const sample = await open(join(root, 'sample'), 'w');
    const prototype = Object.getPrototypeOf(sample) as FileHandle;
    const write = prototype.writeFile;
    const remove = files.rm;
    const removalError = new Error('EACCES: state removal failed');
    const publicationError = new Error('ENOSPC: publication failed');
    let blocked = false;
    await sample.close();

    const removing = vi
      .spyOn(files, 'rm')
      .mockImplementation(async (path, options) => {
        if (
          blocked &&
          (String(path) === state ||
            ((mode === 'all' || mode === 'all-unpublished') &&
              String(path).startsWith(join(root, 'witch-rebuild-'))))
        )
          throw removalError;

        return remove(path, options);
      });

    syncBuiltinESMExports();

    const publishing = vi
      .spyOn(prototype, 'writeFile')
      .mockImplementation(async function (this: FileHandle, data, options) {
        if (
          blocked &&
          (mode === 'unpublished' || mode === 'all-unpublished') &&
          typeof data === 'string' &&
          data.startsWith('{"')
        )
          throw publicationError;

        return write.call(this, data, options);
      });

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const abort = new AbortController();

    const options = {
      signal: abort.signal,
      waiting: () => waiting.resolve(),
      failure: (error: unknown) => error as Error,
    };

    const builder = sharedRebuild(
      root,
      async () => {
        entered.resolve();
        await release.promise;

        return { text: 'first rebuild', built: true };
      },
      options,
    );

    void builder.catch(() => {});
    await entered.promise;

    const waiter = sharedRebuild(
      root,
      async () => assert.fail('the waiter must not rebuild'),
      options,
    );

    void waiter.catch(() => {});
    let second: typeof waiter | undefined;
    let probe: FileHandle | undefined;

    try {
      await waiting.promise;

      if (mode === 'all-unpublished') {
        const joined = Promise.withResolvers<void>();

        second = sharedRebuild(
          root,
          async () => assert.fail('the second waiter must not rebuild'),
          { ...options, waiting: () => joined.resolve() },
        );

        void second.catch(() => {});
        await within(joined.promise, 5000, 'the second waiter');
      }

      blocked = true;
      release.resolve();

      await assert.rejects(
        builder,
        (error) =>
          error ===
          (mode.includes('unpublished') ? publicationError : removalError),
      );

      if (mode.includes('unpublished'))
        await assert.rejects(
          within(waiter, 5000, 'the unpublished receipt'),
          /without reporting a result.*unconfirmed/,
        );
      else
        assert.deepEqual(await within(waiter, 5000, 'the published receipt'), {
          text: 'first rebuild',
          built: true,
        });

      if (second)
        await assert.rejects(
          within(second, 5000, 'the second unpublished receipt'),
          /without reporting a result.*unconfirmed/,
        );

      assert.equal((await readdir(root)).includes('witch-rebuild.json'), true);

      if (mode !== 'all' && mode !== 'all-unpublished')
        assert.deepEqual(
          (await readdir(root)).filter((name) =>
            name.startsWith('witch-rebuild-'),
          ),
          [],
        );

      blocked = false;

      if (mode === 'all' || mode === 'all-unpublished') {
        const name = (await readdir(root)).find((name) =>
          name.startsWith('witch-rebuild-'),
        );

        assert.ok(name);

        probe = await openLocked(join(root, name), constants.O_RDONLY, {
          shared: true,
        });
      }

      assert.deepEqual(
        await sharedRebuild(
          root,
          async () => ({ text: 'later rebuild', built: true }),
          options,
        ),
        { text: 'later rebuild', built: true },
      );

      assert.deepEqual((await readdir(root)).sort(), [
        'sample',
        'witch-rebuild.lock',
      ]);
    } finally {
      await probe?.close();
      removing.mockRestore();
      publishing.mockRestore();
      syncBuiltinESMExports();
      release.resolve();
      abort.abort();
      await Promise.allSettled([builder, waiter, second]);
    }
  });

for (const point of ['initial', 'completion', 'receipt', 'lifetime'])
  test(`a close failure preserves the operation error and releases every descriptor (${point})`, async () => {
    const root = await scratch('witch-rebuild-close-');
    const actual = files.open;
    const handles: FileHandle[] = [];
    const closing: MockInstance<FileHandle['close']>[] = [];
    const order: string[] = [];
    const fault = new Error('close failed');

    const reason = new Error(
      point === 'completion'
        ? 'build failed\ncompiler diagnostic'
        : 'cancelled',
    );

    const abort = new AbortController();
    let admissions = 0;
    let injected = false;
    let built = false;

    const opening = vi
      .spyOn(files, 'open')
      .mockImplementation(async (...args) => {
        const handle = await actual(...args);
        const path = String(args[0]);

        if (!path.startsWith(root)) return handle;

        handles.push(handle);
        const receipt = path.startsWith(join(root, 'witch-rebuild-'));

        const label =
          path === join(root, 'witch-rebuild.lock')
            ? `admission-${++admissions}`
            : receipt
              ? typeof args[1] === 'string'
                ? 'receipt'
                : 'lifetime'
              : 'state';

        const close = handle.close.bind(handle);

        closing.push(
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            await close();
            order.push(label);

            const target =
              point === 'initial'
                ? label === 'admission-1'
                : point === 'completion'
                  ? label === 'admission-2'
                  : point === label;

            if (target && !injected) {
              injected = true;

              throw fault;
            }
          }),
        );

        return handle;
      });

    syncBuiltinESMExports();

    const options = {
      signal: abort.signal,
      waiting: () => assert.fail('the request must start fresh'),
      failure: (error: unknown) => error as Error,
    };

    try {
      await assert.rejects(
        sharedRebuild(
          root,
          async () => {
            built = true;

            if (point === 'completion') throw reason;

            if (point === 'lifetime') {
              abort.abort(reason);
              abort.signal.throwIfAborted();
            }

            return { text: 'first rebuild', built: true };
          },
          options,
        ),
        (error) =>
          error ===
          (point === 'completion' || point === 'lifetime' ? reason : fault),
      );

      assert.equal(injected, true);
      assert.equal(built, point !== 'initial');
      assert.ok(handles.every((handle) => handle.fd === -1));

      if (point === 'completion')
        assert.ok(order.indexOf('lifetime') < order.indexOf('admission-2'));

      assert.deepEqual(await readdir(root), ['witch-rebuild.lock']);
    } finally {
      opening.mockRestore();

      for (const close of closing) close.mockRestore();

      syncBuiltinESMExports();
    }

    assert.deepEqual(
      await sharedRebuild(
        root,
        async () => ({ text: 'later rebuild', built: true }),
        { ...options, signal: undefined },
      ),
      { text: 'later rebuild', built: true },
    );
  });

for (const outcome of ['failure', 'cancel', 'success'])
  test(`a checkout close failure after ${outcome} preserves error priority and releases the lock`, async () => {
    const { install, rebuilt } = await installation();
    const actual = files.open;
    const fault = new Error('checkout close failed');

    const reason = Object.assign(new Error('build failed'), {
      stdout: 'distinct compiler diagnostic',
    });

    const abort = new AbortController();
    let closed = false;
    let closing: MockInstance | undefined;

    const opening = vi
      .spyOn(files, 'open')
      .mockImplementation(async (...args) => {
        const handle = await actual(...args);

        if (String(args[0]) === join(install, '.git')) {
          const close = handle.close.bind(handle);

          closing = vi.spyOn(handle, 'close').mockImplementation(async () => {
            await close();
            closed = true;

            throw fault;
          });
        }

        return handle;
      });

    syncBuiltinESMExports();

    try {
      await assert.rejects(
        refreshInstall(
          install,
          'main',
          async (_, args) => {
            if (args[2] === 'exec') {
              if (outcome === 'failure') throw reason;

              if (outcome === 'cancel') {
                abort.abort(reason);

                throw reason;
              }
            }

            return { stdout: '' };
          },
          { signal: abort.signal },
        ),
        (error) => {
          if (outcome === 'cancel') return error === reason;

          assert.ok(error instanceof Error);
          assert.equal(error.cause, outcome === 'failure' ? reason : fault);

          if (outcome === 'failure')
            assert.match(error.message, /distinct compiler diagnostic/);

          return true;
        },
      );

      assert.equal(closed, true);
    } finally {
      opening.mockRestore();
      closing?.mockRestore();
      syncBuiltinESMExports();
    }

    assert.equal(
      await refreshInstall(install, 'main', async () => ({ stdout: '' })),
      rebuilt,
    );
  });

for (const mode of ['acquisition', 'collision'])
  test(`receipt ${mode} failure removes only exclusively owned artifacts`, async () => {
    const root = await scratch('witch-rebuild-create-');
    const actual = files.open;
    const handles: FileHandle[] = [];
    const fault = new Error('ENOLCK: lifetime lock failed');
    let injected = false;
    let collision = '';

    const opening = vi
      .spyOn(files, 'open')
      .mockImplementation(async (...args) => {
        const path = String(args[0]);
        const receipt = path.startsWith(join(root, 'witch-rebuild-'));

        if (!injected && receipt) {
          if (mode === 'acquisition' && typeof args[1] === 'number') {
            injected = true;

            throw fault;
          }

          if (mode === 'collision' && args[1] === 'wx+') {
            injected = true;
            collision = path;
            const existing = await actual(...args);
            await existing.writeFile('must stay');
            await existing.close();
          }
        }

        const handle = await actual(...args);

        if (path.startsWith(root)) handles.push(handle);

        return handle;
      });

    syncBuiltinESMExports();

    const options = {
      waiting: () => assert.fail('the request must start fresh'),
      failure: (error: unknown) => error as Error,
    };

    try {
      await assert.rejects(
        sharedRebuild(
          root,
          async () => assert.fail('setup must complete before building'),
          options,
        ),
        (error) =>
          mode === 'collision'
            ? (error as NodeJS.ErrnoException).code === 'EEXIST'
            : error === fault,
      );

      assert.equal(injected, true);
      assert.ok(handles.every((handle) => handle.fd === -1));

      if (mode === 'collision')
        assert.equal(await files.readFile(collision, 'utf8'), 'must stay');
      else assert.deepEqual(await readdir(root), ['witch-rebuild.lock']);
    } finally {
      opening.mockRestore();
      syncBuiltinESMExports();
    }

    assert.deepEqual(
      await sharedRebuild(
        root,
        async () => ({ text: 'later rebuild', built: true }),
        options,
      ),
      { text: 'later rebuild', built: true },
    );

    if (collision)
      assert.equal(await files.readFile(collision, 'utf8'), 'must stay');
  });

for (const when of ['before', 'while'])
  test(`a close ${when} an interrupted attempt waits for admission lets it publish its receipt while another process holds admission`, async () => {
    const root = await scratch('witch-rebuild-closed-');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const stop = new AbortController();
    const closing = new AbortController();
    const reason = new Error('build stopped');
    const failure = (error: unknown) => error as Error;

    const builder = sharedRebuild(
      root,
      async () => {
        entered.resolve();
        await release.promise;
        stop.signal.throwIfAborted();

        return { text: 'rebuilt', built: true };
      },
      {
        signal: stop.signal,
        closing: closing.signal,
        waiting: () => assert.fail('the builder must not wait'),
        failure,
      },
    );

    void builder.catch(() => {});
    await entered.promise;

    const waiter = sharedRebuild(
      root,
      async () => assert.fail('the waiter must not rebuild'),
      { waiting: () => waiting.resolve(), failure },
    );

    void waiter.catch(() => {});
    await waiting.promise;
    const lock = join(root, 'witch-rebuild.lock');
    const admission = await openLocked(lock, constants.O_RDWR);
    const actual = files.open;
    const polled = Promise.withResolvers<void>();

    vi.spyOn(files, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === lock) polled.resolve();

      return actual(...args);
    });

    syncBuiltinESMExports();

    onTestFinished(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    });

    try {
      if (when === 'before') closing.abort();

      stop.abort(reason);
      release.resolve();

      if (when === 'while') {
        await polled.promise;
        closing.abort();
      }

      await assert.rejects(
        within(builder, 5000, 'the closed builder'),
        (error) => error === reason,
      );

      await assert.rejects(
        within(waiter, 5000, 'the waiter'),
        InterruptedRebuild,
      );
    } finally {
      await admission.close();
    }
  });
