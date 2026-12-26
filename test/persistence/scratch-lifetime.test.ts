import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import files, {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ProcessIdentity } from '../../src/core/state.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { ScratchSpace } from '../../src/persistence/scratch.js';
import type {
  ScratchCandidate,
  ScratchUse,
} from '../../src/persistence/scratch-usage.js';
import { scratch } from '../fixtures/scratch.js';
import { eventually, settled } from '../fixtures/within.js';

const execute = promisify(execFile);
const fixture = join(import.meta.dirname, '../fixtures/scratch-lifetime.ts');
const loader = import.meta.resolve('tsx');
const bootA = '11111111-1111-4111-8111-111111111111';
const bootB = '22222222-2222-4222-8222-222222222222';

const decisions = (candidates: readonly ScratchCandidate[], use: ScratchUse) =>
  new Map(candidates.map(({ directory }) => [directory, use]));

const unused = async (candidates: readonly ScratchCandidate[]) =>
  decisions(candidates, 'unused');

const firstBoot = { boot: async () => bootA, inspect: unused };
const laterBoot = { boot: async () => bootB, inspect: unused };

/** the test's `signal` kills a stalled fixture child once the test times out. */
async function runFixture(
  signal: AbortSignal,
  parent: string,
  mode = 'restart',
  ...args: string[]
) {
  const { stdout } = await execute(
    process.execPath,
    ['--import', loader, fixture, mode, parent, ...args],
    { env: { ...process.env, NODE_TEST_CONTEXT: undefined }, signal },
  );

  return stdout
    .trim()
    .split('\n')
    .map(
      (line) =>
        JSON.parse(line) as {
          directory: string;
          identity?: ProcessIdentity;
          worker?: number;
        },
    );
}

/** starting a node holder is what a loaded machine stretches, so its startup and exit wait only on the test timeout, which kills it. */
async function holdFixture(
  t: TestContext,
  parent: string,
  mode: 'hold' | 'hold-unowned' | 'restart-gap' = 'hold',
) {
  const child = spawn(
    process.execPath,
    ['--import', loader, fixture, mode, parent, bootA],
    {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );

  const ended = once(child, 'close');
  const output = createInterface({ input: child.stdout });

  const close = async () => {
    output.close();

    if (child.exitCode === null && child.signalCode === null) child.kill();

    await ended;
  };

  t.onTestFinished(close);

  // a holder that exits before locking fails here; one that stalls is killed when the test times out
  const locked = Promise.race([
    once(output, 'line'),
    ended.then(([code, signal]) => {
      throw new Error(
        `scratch holder exited (${code ?? signal}) before locking`,
      );
    }),
  ]);

  const [directory] = (await locked) as [string];

  return {
    directory,
    pid: child.pid!,
    async release() {
      try {
        child.stdin.end('release');
        const [code] = await ended;
        assert.equal(code, 0);
      } finally {
        await close();
      }
    },
  };
}

/** Darwin's `O_EXLOCK`, which Node doesn't export. */
const exclusiveLock = 0x20;

test('fresh scratch waits for a competing sweep and records its owner', async (t) => {
  const parent = await scratch('witch-scratch-contention-');
  const created = Promise.withResolvers<string>();
  const locking = Promise.withResolvers<number>();
  const mkdir = files.mkdir;
  const open = files.open;
  let holder: Awaited<ReturnType<typeof holdFixture>> | undefined;
  let opening: Promise<ScratchSpace> | undefined;

  try {
    vi.spyOn(files, 'mkdir').mockImplementation(
      async (...args: Parameters<typeof files.mkdir>) => {
        const result = await mkdir(...args);
        const directory = String(args[0]);

        if (dirname(directory) === parent) {
          holder = await holdFixture(t, directory, 'hold-unowned').catch(
            (error: unknown) => {
              created.reject(error);

              throw error;
            },
          );

          created.resolve(directory);
        }

        return result;
      },
    );

    vi.spyOn(files, 'open').mockImplementation(
      (...args: Parameters<typeof files.open>) => {
        if (dirname(String(args[0])) === parent)
          locking.resolve(Number(args[1]));

        return open(...args);
      },
    );

    syncBuiltinESMExports();
    opening = ScratchSpace.open(parent, firstBoot);
    const isSettled = settled(opening);
    const directory = await created.promise;
    const flags = await locking.promise;
    // on Linux the same flag picks flock's blocking mode
    assert.equal(flags & files.constants.O_NONBLOCK, 0);

    if (process.platform === 'darwin')
      assert.equal(flags & exclusiveLock, exclusiveLock);

    // a lock that didn't block has settled within a threadpool round trip
    await stat(directory);

    if (isSettled()) await opening;

    assert.equal(isSettled(), false);
    await holder!.release();
    holder = undefined;
    const space = await opening;
    assert.equal(space.directory, directory);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const owner = await identifyProcess(process.pid);
    assert.ok(owner);

    const { requiresBoot, ...record } = JSON.parse(
      await readFile(join(directory, '.witch-scratch.json'), 'utf8'),
    );

    assert.equal(typeof requiresBoot, 'boolean');
    assert.deepEqual(record, { version: 2, boot: bootA, owner });
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();

    try {
      await holder?.release();
    } finally {
      await opening?.then(
        (space) => space.close(),
        () => {},
      );
    }
  }
});

test('concurrent scratch opens retain distinct owned directories', async (t) => {
  const parent = await scratch('witch-scratch-concurrent-');

  const holders = await Promise.all(
    Array.from({ length: 8 }, () => holdFixture(t, parent)),
  );

  assert.equal(new Set(holders.map(({ directory }) => directory)).size, 8);

  for (const { directory, pid } of holders) {
    assert.equal(dirname(directory), parent);
    assert.match(basename(directory), /^[0-9a-f]{12}$/);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const owner = await identifyProcess(pid);
    assert.ok(owner);

    const { requiresBoot, ...record } = JSON.parse(
      await readFile(join(directory, '.witch-scratch.json'), 'utf8'),
    );

    assert.equal(typeof requiresBoot, 'boolean');
    assert.deepEqual(record, { version: 2, boot: bootA, owner });
  }

  await Promise.all(holders.map((holder) => holder.release()));
});

test('scratch resumes in place and stays private, then an exited owner is reclaimed on the next launch', async (t) => {
  const parent = await scratch('witch-scratch-');
  const [before, after] = await runFixture(t.signal, parent);
  assert.ok(before);
  assert.ok(before.identity);
  assert.deepEqual(after, before);
  const marker = join(before.directory, 'marker');
  assert.equal(await readFile(marker, 'utf8'), 'before restart');

  const record = JSON.parse(
    await readFile(join(before.directory, '.witch-scratch.json'), 'utf8'),
  ) as { requiresBoot: boolean };

  const fresh = await ScratchSpace.open(parent, { inspect: unused });

  try {
    assert.equal((await stat(fresh.directory)).mode & 0o777, 0o700);
    const freshMarker = join(fresh.directory, 'marker');
    await writeFile(freshMarker, 'fresh scratch');
    await fresh.close();
    assert.equal(await readFile(freshMarker, 'utf8'), 'fresh scratch');
    assert.equal(existsSync(marker), record.requiresBoot);
  } finally {
    await fresh.close();
  }
});

test('retained scratch survives its boot and is swept after a different boot', async () => {
  const parent = await scratch('witch-scratch-');
  const retained = await ScratchSpace.open(parent, firstBoot);
  await writeFile(join(retained.directory, 'marker'), 'survivor');
  const locked = join(retained.directory, 'readonly');
  await mkdir(locked);
  await writeFile(join(locked, 'file'), 'contents');
  await chmod(locked, 0o500);
  await retained.close();
  const unrelated = join(parent, 'notes');
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'marker'), 'leave me');
  const outside = await scratch('witch-scratch-outside-');
  await writeFile(join(outside, 'marker'), 'outside');
  const link = join(parent, randomUUID());
  await symlink(outside, link);
  const same = await ScratchSpace.open(parent, firstBoot);
  await same.close();

  assert.equal(
    await readFile(join(retained.directory, 'marker'), 'utf8'),
    'survivor',
  );

  const later = await ScratchSpace.open(parent, laterBoot);

  try {
    assert.equal(existsSync(retained.directory), false);
    assert.equal(existsSync(same.directory), false);
    assert.equal(await readFile(join(unrelated, 'marker'), 'utf8'), 'leave me');
    assert.equal(await readFile(join(link, 'marker'), 'utf8'), 'outside');
    assert.equal(existsSync(join(outside, '.witch-scratch.json')), false);
  } finally {
    await later.close();
  }
});

test("a held directory remains untouched during another instance's sweep", async (t) => {
  const parent = await scratch('witch-scratch-');
  const holder = await holdFixture(t, parent);
  const contender = await ScratchSpace.open(parent, laterBoot);
  await contender.close();

  assert.equal(
    await readFile(join(holder.directory, 'marker'), 'utf8'),
    'held',
  );

  await holder.release();
  const later = await ScratchSpace.open(parent, laterBoot);
  await later.close();
  assert.equal(existsSync(holder.directory), false);
});

test('the first restart adopts its numeric scratch without moving files', async (t) => {
  const parent = await scratch('witch-scratch-');
  const live = join(parent, String(process.pid));
  await mkdir(live);
  await writeFile(join(live, 'marker'), 'another live owner');
  const [before, after] = await runFixture(t.signal, parent, 'legacy');
  assert.ok(before);
  assert.ok(before.identity);
  assert.equal(before.directory, join(parent, String(before.identity.pid)));
  assert.deepEqual(after, before);

  assert.equal(
    await readFile(join(before.directory, 'marker'), 'utf8'),
    'before restart',
  );

  assert.equal(
    await readFile(join(live, 'marker'), 'utf8'),
    'another live owner',
  );

  assert.equal(existsSync(join(live, '.witch-scratch.json')), false);
});

for (const [mode, restarts] of [
  ['survivor', 0],
  ['survivor', 1],
  ['survivor', 2],
  ['survivor-legacy', 2],
] as const) {
  test(`scratch remains usable by a worker and its later child after ${mode} with ${restarts} restarts`, async (t) => {
    const parent = await scratch('witch-scratch-worker-');

    const gone = (pid: number) => {
      try {
        process.kill(pid, 0);

        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;

        throw error;
      }
    };

    try {
      const reports = await runFixture(
        t.signal,
        parent,
        mode,
        String(restarts),
      );

      const first = reports[0]!;
      assert.equal(reports.length, restarts + 1);
      assert.ok(first.worker);
      assert.ok(first.identity);
      assert.equal(gone(first.worker), false);

      for (const report of reports) {
        assert.equal(report.directory, first.directory);
        assert.deepEqual(report.identity, first.identity);
      }

      await writeFile(join(parent, 'release-worker'), 'release');

      await eventually(t.signal, 'worker marker read', () =>
        existsSync(join(parent, 'worker.result')),
      );

      await eventually(t.signal, 'original worker exit', () =>
        gone(first.worker!),
      );

      assert.equal(
        await readFile(join(parent, 'worker.result'), 'utf8'),
        'before restart',
      );

      const descendant = Number(
        await readFile(join(parent, 'descendant.pid'), 'utf8'),
      );

      assert.equal(gone(descendant), false);
      const next = await ScratchSpace.open(join(parent, 'scratch'));
      await next.close();
      await writeFile(join(parent, 'release-descendant'), 'release');

      await eventually(t.signal, 'descendant marker read', () =>
        existsSync(join(parent, 'descendant.result')),
      );

      await eventually(t.signal, 'descendant exit', () => gone(descendant));

      assert.equal(
        await readFile(join(parent, 'descendant.result'), 'utf8'),
        'before restart',
      );
    } finally {
      const names = ['worker', 'descendant'];

      for (const name of names)
        await writeFile(join(parent, `release-${name}`), 'release');

      for (const name of names) {
        const file = join(parent, `${name}.pid`);

        if (existsSync(file)) {
          const pid = Number(await readFile(file, 'utf8'));
          await eventually(t.signal, `${name} cleanup`, () => gone(pid));
        }
      }
    }
  });
}

test('uncertain legacy scratch establishes a boot boundary without deleting data', async () => {
  const parent = await scratch('witch-scratch-');
  const child = spawn('/usr/bin/true');
  await once(child, 'exit');
  const abandoned = join(parent, String(child.pid));
  const incomplete = join(parent, randomUUID());
  const digits = join(parent, '123456789012');
  const invalid = join(parent, randomUUID());
  const denied = join(parent, '100001');

  for (const directory of [abandoned, incomplete, digits, invalid, denied]) {
    await mkdir(directory);
    await writeFile(join(directory, 'marker'), directory);
  }

  await writeFile(join(invalid, '.witch-scratch.json'), '{invalid');
  const kill = process.kill.bind(process);

  vi.spyOn(process, 'kill').mockImplementation(
    (pid: number, signal?: Parameters<typeof process.kill>[1]) => {
      if (pid === 100001)
        throw Object.assign(new Error('denied'), { code: 'EPERM' });

      return kill(pid, signal);
    },
  );

  const observed = await ScratchSpace.open(parent, firstBoot);
  await observed.close();

  for (const directory of [abandoned, incomplete, digits, invalid, denied])
    assert.equal(await readFile(join(directory, 'marker'), 'utf8'), directory);

  for (const directory of [abandoned, incomplete, digits])
    assert.deepEqual(
      JSON.parse(
        await readFile(join(directory, '.witch-scratch.json'), 'utf8'),
      ),
      { version: 1, boot: bootA },
    );

  assert.equal(existsSync(join(denied, '.witch-scratch.json')), false);
  const later = await ScratchSpace.open(parent, laterBoot);
  await later.close();
  assert.equal(existsSync(abandoned), false);
  assert.equal(existsSync(incomplete), false);
  assert.equal(existsSync(digits), false);

  for (const directory of [invalid, denied])
    assert.equal(await readFile(join(directory, 'marker'), 'utf8'), directory);
});

test('a version 1 root naming an exited owner is judged and reclaimed in its boot', async () => {
  const parent = await scratch('witch-scratch-');
  const child = spawn('/usr/bin/true');
  await once(child, 'exit');
  const owned = join(parent, randomUUID());
  await mkdir(owned);

  await writeFile(
    join(owned, '.witch-scratch.json'),
    JSON.stringify({
      version: 1,
      boot: bootA,
      owner: { pid: child.pid, started: 'Sat Oct 24 06:00:00 2026' },
    }),
  );

  const inspected: ScratchCandidate[] = [];

  const cleaner = await ScratchSpace.open(parent, {
    ...firstBoot,
    inspect: async (candidates) => {
      inspected.push(...candidates);

      return unused(candidates);
    },
  });

  await cleaner.close();

  assert.deepEqual(
    inspected.map(({ directory, requiresBoot }) => ({
      directory,
      requiresBoot,
    })),
    [{ directory: owned, requiresBoot: false }],
  );

  assert.equal(existsSync(owned), false);
});

test('scratch resume rejects a different owner or an invalid location', async () => {
  const parent = await scratch('witch-scratch-');
  const original = await ScratchSpace.open(parent, firstBoot);
  let resuming: Promise<ScratchSpace> | undefined;

  try {
    await writeFile(join(original.directory, 'marker'), 'untouched');

    resuming = ScratchSpace.open(parent, {
      ...firstBoot,
      resume: original.directory,
    });

    await assert.rejects(resuming, {
      code: 'EAGAIN',
    });
  } finally {
    try {
      await original.close();
    } finally {
      await resuming?.then(
        (space) => space.close(),
        () => {},
      );
    }
  }

  const recordFile = join(original.directory, '.witch-scratch.json');

  const record = JSON.parse(await readFile(recordFile, 'utf8')) as {
    version: number;
    boot: string;
    owner: ProcessIdentity;
  };

  for (const owner of [
    { ...record.owner, pid: record.owner.pid + 1 },
    { ...record.owner, started: 'different process' },
  ]) {
    await writeFile(recordFile, JSON.stringify({ ...record, owner }));

    await assert.rejects(
      ScratchSpace.open(parent, { ...firstBoot, resume: original.directory }),
      /does not belong/,
    );
  }

  await writeFile(recordFile, JSON.stringify(record));

  await assert.rejects(
    ScratchSpace.open(parent, { ...laterBoot, resume: original.directory }),
    /does not belong/,
  );

  const link = join(parent, randomUUID());
  await symlink(original.directory, link);

  await assert.rejects(
    ScratchSpace.open(parent, { ...firstBoot, resume: link }),
  );

  const outside = await ScratchSpace.open(
    await scratch('witch-outside-'),
    firstBoot,
  );

  await writeFile(join(outside.directory, 'marker'), 'outside');
  await outside.close();

  await assert.rejects(
    ScratchSpace.open(parent, { ...firstBoot, resume: outside.directory }),
    /direct child/,
  );

  const names = await readdir(parent);

  await assert.rejects(
    ScratchSpace.open(parent, {
      ...firstBoot,
      resume: join(parent, randomUUID()),
    }),
  );

  assert.deepEqual(await readdir(parent), names);

  assert.equal(
    await readFile(join(original.directory, 'marker'), 'utf8'),
    'untouched',
  );

  assert.equal(
    await readFile(join(outside.directory, 'marker'), 'utf8'),
    'outside',
  );
});

test('a live owner resumes while another root is still being inspected', async (t) => {
  const parent = await scratch('witch-scratch-restart-gap-');
  const holder = await holdFixture(t, parent, 'restart-gap');
  const abandoned = join(parent, randomUUID());
  await mkdir(abandoned);

  await writeFile(
    join(abandoned, '.witch-scratch.json'),
    JSON.stringify({ version: 1, boot: bootB }),
  );

  await writeFile(join(abandoned, 'marker'), 'abandoned');
  const inspecting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const opening = ScratchSpace.open(parent, {
    ...firstBoot,
    inspect: async (candidates) => {
      inspecting.resolve();
      await release.promise;

      return decisions(candidates, 'unused');
    },
  });

  try {
    await inspecting.promise;

    assert.equal(
      await readFile(join(holder.directory, 'marker'), 'utf8'),
      'held',
    );

    await holder.release();

    assert.equal(
      await readFile(join(holder.directory, 'marker'), 'utf8'),
      'held',
    );

    release.resolve();
    const cleaner = await opening;
    await cleaner.close();
    assert.equal(existsSync(abandoned), false);
  } finally {
    release.resolve();
    await (await opening).close();
  }
});

test('uncertain ownership survives restart after the observed process has gone', async (t) => {
  const parent = await scratch('witch-scratch-uncertain-');
  const [before, after] = await runFixture(t.signal, parent, 'uncertain');
  assert.ok(before);
  assert.deepEqual(after, before);
  const cleaner = await ScratchSpace.open(parent, { inspect: unused });

  try {
    assert.equal(
      await readFile(join(before.directory, 'marker'), 'utf8'),
      'before restart',
    );

    const record = JSON.parse(
      await readFile(join(before.directory, '.witch-scratch.json'), 'utf8'),
    ) as { requiresBoot: boolean };

    assert.equal(record.requiresBoot, true);
  } finally {
    await cleaner.close();
  }
});

test('concurrent cleaners retain a root until its owning sweep completes', async (t) => {
  const parent = await scratch('witch-scratch-cleaners-');
  const holder = await holdFixture(t, parent);
  await holder.release();
  const inspecting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const opening = ScratchSpace.open(parent, {
    ...laterBoot,
    inspect: async (candidates) => {
      inspecting.resolve();
      await release.promise;

      return decisions(candidates, 'unused');
    },
  });

  let second: ScratchSpace | undefined;

  try {
    await inspecting.promise;
    second = await ScratchSpace.open(parent, laterBoot);

    assert.equal(
      await readFile(join(holder.directory, 'marker'), 'utf8'),
      'held',
    );

    release.resolve();
    const first = await opening;
    await first.close();
    assert.equal(existsSync(holder.directory), false);
  } finally {
    release.resolve();
    await (await opening).close();
    await second?.close();
  }
});

test('a scratch sweep skips FIFO metadata and allows shutdown', async (t) => {
  const parent = await scratch('witch-scratch-fifo-');
  const directory = join(parent, randomUUID());
  const metadata = join(directory, '.witch-scratch.json');
  const sibling = join(parent, randomUUID());
  await mkdir(directory);
  await mkdir(sibling);
  await execute('mkfifo', [metadata], { signal: t.signal });
  const [before, after] = await runFixture(t.signal, parent);
  assert.ok(before);
  assert.equal(after?.directory, before.directory);
  assert.ok((await stat(metadata)).isFIFO());

  assert.equal(
    JSON.parse(await readFile(join(sibling, '.witch-scratch.json'), 'utf8'))
      .version,
    1,
  );
});

test('close joins pending cleanup and stops subsequent sweeps', async (t) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const parent = await scratch('witch-scratch-close-');
  const holder = await holdFixture(t, parent);
  await holder.release();
  const open = files.open;
  let closes = 0;

  vi.spyOn(files, 'open').mockImplementation(
    async (...args: Parameters<typeof files.open>) => {
      const handle = await open(...args);
      const close = handle.close.bind(handle);

      handle.close = () => {
        closes++;

        return close();
      };

      return handle;
    },
  );

  syncBuiltinESMExports();
  const inspecting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let initial = true;

  const cleaner = await ScratchSpace.open(parent, {
    ...laterBoot,
    interval: 10,
    inspect: async (candidates) => {
      if (initial) {
        initial = false;

        return decisions(candidates, 'unknown');
      }

      inspecting.resolve();
      await release.promise;

      return decisions(candidates, 'unused');
    },
  });

  try {
    await vi.advanceTimersByTimeAsync(10);
    await inspecting.promise;
    let closed = false;
    const unclosed = closes;

    const closing = cleaner.close().then(() => {
      closed = true;
    });

    // without the join, close releases the root's lock as soon as it runs
    await setImmediate();
    assert.equal(closes, unclosed);
    assert.equal(closed, false);
    assert.equal(existsSync(holder.directory), true);
    release.resolve();
    await closing;
    assert.equal(existsSync(holder.directory), false);
    const later = join(parent, randomUUID());
    await mkdir(later);

    await writeFile(
      join(later, '.witch-scratch.json'),
      JSON.stringify({ version: 1, boot: bootA }),
    );

    await writeFile(join(later, 'marker'), 'after close');
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(await readFile(join(later, 'marker'), 'utf8'), 'after close');
  } finally {
    release.resolve();
    await cleaner.close();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
});

test('a failed observation preserves files and the next periodic sweep reclaims them', async (t) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const parent = await scratch('witch-scratch-retry-');
  const holder = await holdFixture(t, parent);
  await holder.release();
  let first = true;

  const cleaner = await ScratchSpace.open(parent, {
    ...laterBoot,
    interval: 20,
    inspect: async (candidates) => {
      if (first) {
        first = false;

        throw new Error('incomplete observation');
      }

      return decisions(candidates, 'unused');
    },
  });

  try {
    assert.equal(
      await readFile(join(holder.directory, 'marker'), 'utf8'),
      'held',
    );

    await vi.advanceTimersByTimeAsync(20);
    // close joins the sweep the interval started
    await cleaner.close();
    assert.equal(existsSync(holder.directory), false);
  } finally {
    await cleaner.close();
  }
});

for (const change of ['metadata', 'directory'] as const) {
  test(`cleanup leaves a ${change} changed during inspection untouched`, async (t) => {
    const parent = await scratch('witch-scratch-changed-');
    const holder = await holdFixture(t, parent);
    await holder.release();
    const moved = join(parent, 'moved');

    const cleaner = await ScratchSpace.open(parent, {
      ...laterBoot,
      inspect: async (candidates) => {
        if (change === 'directory') {
          await rename(holder.directory, moved);
          await mkdir(holder.directory);
          await writeFile(join(holder.directory, 'marker'), 'replacement');
        } else {
          await writeFile(
            join(holder.directory, '.witch-scratch.json'),
            JSON.stringify({ version: 1, boot: bootB }),
          );
        }

        return decisions(candidates, 'unused');
      },
    });

    try {
      assert.equal(
        await readFile(join(holder.directory, 'marker'), 'utf8'),
        change === 'directory' ? 'replacement' : 'held',
      );

      if (change === 'directory')
        assert.equal(await readFile(join(moved, 'marker'), 'utf8'), 'held');
    } finally {
      await cleaner.close();
    }
  });
}

test('a root opened through a symlinked parent is handed out, resumed and swept under its canonical name', async () => {
  const real = await scratch('witch-scratch-');
  const link = join(await scratch('witch-scratch-link-'), 'state');
  await symlink(real, link);
  const first = await ScratchSpace.open(link, firstBoot);
  await first.close();
  assert.equal(dirname(first.directory), real);

  const resumed = await ScratchSpace.open(link, {
    ...firstBoot,
    resume: join(link, basename(first.directory)),
  });

  await resumed.close();
  assert.equal(resumed.directory, first.directory);
  const swept: string[] = [];

  const later = await ScratchSpace.open(link, {
    boot: async () => bootB,
    inspect: async (candidates) => {
      swept.push(...candidates.map(({ directory }) => directory));

      return decisions(candidates, 'used');
    },
  });

  await later.close();
  assert.deepEqual(swept, [first.directory]);
});
