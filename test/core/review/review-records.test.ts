import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants, promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import {
  pruneReviewRecords,
  ReviewLog,
  recordDirectory,
} from '../../../src/core/review/review-records.js';
import { openLocked } from '../../../src/persistence/lock.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { harness } from '../../fixtures/review-harness.js';
import { descriptorPath } from '../../fixtures/descriptor-path.js';
import { scratch } from '../../fixtures/scratch.js';

const day = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-12-23T00:00:00Z');
/** a pid no process holds, taken from a child that has exited. */
const gone = spawnSync(process.execPath, ['-e', '']).pid!;

const named = (pid: number, suffix: string) =>
  `2026-11-20T10-20-30-400Z-${pid}-review-${suffix}`;

async function make(records: string, name: string, age: number) {
  const time = (now - age) / 1000;
  await mkdir(join(records, name), { recursive: true });
  await writeFile(join(records, name, 'summary.txt'), 'line\n');
  await utimes(join(records, name, 'summary.txt'), time, time);
  await utimes(join(records, name), time, time);
}

test('pruning removes a stale record of a gone process and leaves newer, live and other entries', async () => {
  const records = join(await scratch('witch-review-records-'), 'reviews');
  const old = named(gone, 'aB3dE9');
  const recent = named(gone, 'fG7hJ2');
  const live = named(process.pid, 'kL4mN5');
  const appended = named(gone, 'pQ8rS1');
  await make(records, old, 31 * day);
  await make(records, recent, 29 * day);
  await make(records, live, 31 * day);
  await make(records, 'notes', 40 * day);
  await make(records, appended, 31 * day);
  const time = (now - day) / 1000;
  await utimes(join(records, appended, 'summary.txt'), time, time);
  await pruneReviewRecords(records, { now });

  assert.deepEqual(
    (await readdir(records)).sort(),
    [recent, live, 'notes', appended].sort(),
  );
});

test('pruning leaves a records directory reached through a symbolic link', async () => {
  const root = await scratch('witch-review-records-');
  const old = named(gone, 'aB3dE9');
  await make(join(root, 'elsewhere'), old, 31 * day);
  await symlink(join(root, 'elsewhere'), join(root, 'reviews'));
  await pruneReviewRecords(join(root, 'reviews'), { now });
  assert.deepEqual(await readdir(join(root, 'elsewhere')), [old]);
});

test('pruning removes nothing when a link to another directory replaces its records directory before the sweep enters it', async () => {
  const root = await scratch('witch-review-records-');
  const records = join(root, 'reviews');
  const old = named(gone, 'aB3dE9');
  await make(records, old, 31 * day);
  await make(join(root, 'elsewhere'), old, 31 * day);
  const open = files.open;

  const replaced = vi.spyOn(files, 'open').mockImplementation((async (
    path: string,
    ...rest: never[]
  ) => {
    const handle = await open(path, ...rest);

    if (String(path) === records) {
      await rename(records, join(root, 'moved'));
      await symlink(join(root, 'elsewhere'), records);
    }

    return handle;
  }) as typeof open);

  syncBuiltinESMExports();

  try {
    await pruneReviewRecords(records, { now });
  } finally {
    replaced.mockRestore();
    syncBuiltinESMExports();
  }

  assert.equal(await readlink(records), join(root, 'elsewhere'));
  assert.deepEqual(await readdir(join(root, 'elsewhere')), [old]);
  assert.deepEqual(await readdir(join(root, 'moved')), [old]);
});

test('pruning stopped while it opens its records directory starts no sweep', async () => {
  const records = join(await scratch('witch-review-records-'), 'reviews');
  const old = named(gone, 'aB3dE9');
  await make(records, old, 31 * day);
  const stop = new AbortController();
  const open = files.open;

  const opening = vi.spyOn(files, 'open').mockImplementation(((
    path: string,
    ...rest: never[]
  ) => {
    if (String(path) === records) stop.abort();

    return open(path, ...rest);
  }) as typeof open);

  syncBuiltinESMExports();

  try {
    await pruneReviewRecords(records, { now, stopped: stop.signal });
  } finally {
    opening.mockRestore();
    syncBuiltinESMExports();
  }

  assert.equal(stop.signal.aborted, true);
  assert.deepEqual(await readdir(records), [old]);
});

test('pruning leaves a records directory another sweep holds locked', async () => {
  const records = join(await scratch('witch-review-records-'), 'reviews');
  const old = named(gone, 'aB3dE9');
  await make(records, old, 31 * day);
  const held = await openLocked(records, constants.O_RDONLY);

  try {
    await pruneReviewRecords(records, { now });
  } finally {
    await held.close();
  }

  assert.deepEqual(await readdir(records), [old]);
});

test('pruning a missing records directory does nothing', async () => {
  await pruneReviewRecords(
    join(await scratch('witch-review-records-'), 'reviews'),
  );
});

for (const kind of ['a file', 'read-only', 'a symbolic link'] as const)
  test(`a records root that is ${kind} leaves the review in staging with a notice`, async () => {
    const root = await scratch('witch-review-records-');
    const records = join(root, 'reviews');
    const staging = join(root, 'staging');
    await mkdir(staging);

    if (kind === 'a file') await writeFile(records, 'not a directory');

    if (kind === 'read-only') await mkdir(records, { mode: 0o500 });

    if (kind === 'a symbolic link') {
      await mkdir(join(root, 'elsewhere'));
      await symlink(join(root, 'elsewhere'), records);
    }

    const notices: string[] = [];

    const { staged, recorded } = await recordDirectory(
      { staging, records, notice: (text: string) => notices.push(text) },
      new AbortController().signal,
    );

    assert.equal(recorded, false);
    assert.equal(dirname(staged), staging);
    assert.match(basename(staged), /^review-/);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /^This review keeps no record: /);
  });

test('a summary that cannot be written becomes one notice and leaves the review to finish', async () => {
  const root = await scratch('witch-review-records-');
  const notices: string[] = [];
  const log = new ReviewLog({ notice: (text: string) => notices.push(text) });
  log.open(join(root, 'gone'), true);
  log.add('Review round 1');
  log.add('Witch ran /review plan.md: settled');

  // the writes run in the background, so report once one has failed
  await vi.waitFor(() => {
    log.report();
    assert.equal(notices.length, 1);
  });

  assert.match(notices[0]!, /^The review's summary wasn't kept: ENOENT/);
});

test('a FIFO at the summary path fails the write at once instead of holding it', async () => {
  const root = await scratch('witch-review-records-');
  execFileSync('/usr/bin/mkfifo', [join(root, 'summary.txt')]);
  const notices: string[] = [];
  const log = new ReviewLog({ notice: (text: string) => notices.push(text) });
  log.open(root, true);
  log.add('Review round 1');

  // the writes run in the background, so report once one has failed
  await vi.waitFor(() => {
    log.report();
    assert.equal(notices.length, 1);
  });

  assert.match(notices[0]!, /^The review's summary wasn't kept: /);
});

test('a typed review whose summary write stalls still finishes', async (t) => {
  const h = await harness(t, {}, (register) =>
    unitCoordinationFixture(register, undefined, { records: true }),
  );

  const reached = Promise.withResolvers<void>();
  // the unit fixture already wraps `open`, and a second spy on it would replace that wrapper
  const opening = vi.spyOn(files, 'open');
  const previous = opening.getMockImplementation()!;

  opening.mockImplementation(((path: string, ...rest: never[]) => {
    if (!descriptorPath(String(path)).endsWith('/summary.txt'))
      return previous(path, ...rest);

    reached.resolve();

    return new Promise(() => {});
  }) as typeof previous);

  try {
    assert.equal(await h.coordinator.review('plan.md'), true);
    await reached.promise;
  } finally {
    opening.mockImplementation(previous);
  }
});

test('a stop releases a records root setup that stalls', async () => {
  const root = await scratch('witch-review-records-');
  const records = join(root, 'reviews');
  const mkdir = files.mkdir;

  const stalled = vi
    .spyOn(files, 'mkdir')
    .mockImplementation(((path: string, ...rest: never[]) =>
      String(path) === records
        ? new Promise(() => {})
        : mkdir(path, ...rest)) as typeof mkdir);

  syncBuiltinESMExports();

  try {
    const stop = new AbortController();

    const placing = recordDirectory(
      { staging: root, records, notice: () => {} },
      stop.signal,
    );

    stop.abort();
    await assert.rejects(placing, { name: 'AbortError' });
  } finally {
    stalled.mockRestore();
    syncBuiltinESMExports();
  }
});

test('a typed review writes in its record, which keeps its summary and the path its notice names', async (t) => {
  const h = await harness(t, {}, (register) =>
    unitCoordinationFixture(register, undefined, { records: true }),
  );

  const records = h.f.store.reviewRecords;
  await h.coordinator.review('plan.md');
  const [record, ...others] = await readdir(records);
  assert.equal(others.length, 0);
  assert.match(record!, new RegExp(`-${process.pid}-review-`));
  const kept = join(records, record!);
  const summary = join(kept, 'summary.txt');

  // the summary is appended in the background
  await vi.waitFor(async () =>
    assert.match(await readFile(summary, 'utf8'), /Witch ran \/review/),
  );

  assert.deepEqual((await readdir(kept)).sort(), [
    'round-1-brief.md',
    'summary.txt',
  ]);

  assert.match(
    await readFile(summary, 'utf8'),
    /^Review round 1 · full: claude:claude-opus-5-5, codex:gpt-6\.1-sol\nWitch ran \/review plan\.md: settled: round 1 found no blockers[^\n]*\n$/,
  );

  assert.ok(
    h
      .notices()
      .some(
        (notice) =>
          notice.startsWith('Review finished: ') &&
          notice.endsWith(`reports in ${kept}`),
      ),
  );
});
