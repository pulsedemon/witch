import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  pruneReviewRecords,
  ReviewLog,
  reviewPrefix,
} from '../../../src/core/review/review-records.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { harness } from '../../fixtures/review-harness.js';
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
  await pruneReviewRecords(records, now);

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
  await pruneReviewRecords(join(root, 'reviews'), now);
  assert.deepEqual(await readdir(join(root, 'elsewhere')), [old]);
});

test('pruning a missing records directory does nothing', async () => {
  await pruneReviewRecords(
    join(await scratch('witch-review-records-'), 'reviews'),
  );
});

test('a records directory that cannot be made leaves the review in staging with a notice', async () => {
  const root = await scratch('witch-review-records-');
  await writeFile(join(root, 'reviews'), 'not a directory');
  const notices: string[] = [];

  const placed = await reviewPrefix({
    staging: join(root, 'staging'),
    records: join(root, 'reviews'),
    notice: (text: string) => notices.push(text),
  });

  assert.deepEqual(placed, {
    prefix: join(root, 'staging', 'review-'),
    recorded: false,
  });

  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /^This review keeps no record: EEXIST/);
});

test('a summary that cannot be written becomes one notice and leaves the review to finish', async () => {
  const root = await scratch('witch-review-records-');
  const notices: string[] = [];

  const log = new ReviewLog({
    notice: (text: string) => notices.push(text),
    lifetime: { signal: new AbortController().signal },
  });

  log.open(join(root, 'gone'), true);
  log.add('Review round 1');
  log.add('Witch ran /review plan.md: settled');
  await log.settled();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /^The review's summary wasn't kept: ENOENT/);
});

test('a stop ends the wait for a summary write that stalls', async () => {
  const root = await scratch('witch-review-records-');
  // appending to a FIFO with no reader blocks until one opens it
  execFileSync('/usr/bin/mkfifo', [join(root, 'summary.txt')]);
  const stop = new AbortController();

  const log = new ReviewLog({
    notice: () => {},
    lifetime: { signal: stop.signal },
  });

  log.open(root, true);
  log.add('Review round 1');
  const settling = log.settled();
  stop.abort();
  await settling;

  const reader = await open(
    join(root, 'summary.txt'),
    constants.O_RDONLY | constants.O_NONBLOCK,
  );

  await reader.close();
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

  assert.deepEqual((await readdir(kept)).sort(), [
    'round-1-brief.md',
    'summary.txt',
  ]);

  assert.match(
    await readFile(join(kept, 'summary.txt'), 'utf8'),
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
