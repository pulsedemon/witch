import assert from 'node:assert/strict';
import {
  mkdir,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  keepReviewRecord,
  pruneReviewRecords,
  saveReviewRecord,
} from '../../../src/core/review/review-records.js';
import { harness } from '../../fixtures/review-harness.js';
import { scratch } from '../../fixtures/scratch.js';

const day = 24 * 60 * 60 * 1000;

test('a record keeps the briefs and reports beside a summary, without the working-tree copy or a link', async () => {
  const root = await scratch('witch-review-records-');
  const staged = join(root, 'review-abc');
  await mkdir(join(staged, 'pass-1'), { recursive: true });
  await writeFile(join(staged, 'round-1-brief.md'), 'brief');
  await writeFile(join(staged, 'review-run-1-codex.md'), 'report');
  await writeFile(join(staged, 'pass-1', 'plan.md'), 'copied target');
  await writeFile(join(root, 'outside.md'), 'outside');
  await symlink(join(root, 'outside.md'), join(staged, 'linked.md'));
  const records = join(root, 'reviews');

  await saveReviewRecord(
    records,
    staged,
    [
      'Review round 1 · full: codex:gpt-6.2-sol high',
      'Witch ran /review plan.md: settled',
    ],
    new Date('2026-12-23T10:20:30.400Z'),
  );

  assert.deepEqual(await readdir(records), [
    '2026-12-23T10-20-30-400Z-review-abc',
  ]);

  const record = join(records, '2026-12-23T10-20-30-400Z-review-abc');

  assert.deepEqual((await readdir(record)).sort(), [
    'review-run-1-codex.md',
    'round-1-brief.md',
    'summary.txt',
  ]);

  assert.equal(
    await readFile(join(record, 'review-run-1-codex.md'), 'utf8'),
    'report',
  );

  assert.equal(
    await readFile(join(record, 'summary.txt'), 'utf8'),
    'Review round 1 · full: codex:gpt-6.2-sol high\nWitch ran /review plan.md: settled\n',
  );
});

test('pruning removes records last changed over 30 days ago and keeps newer ones', async () => {
  const records = join(await scratch('witch-review-records-'), 'reviews');
  const now = Date.parse('2026-12-23T00:00:00Z');

  for (const [name, age] of [
    ['old', 31 * day],
    ['recent', 29 * day],
  ] as const) {
    await mkdir(join(records, name, 'nested'), { recursive: true });
    await utimes(join(records, name), (now - age) / 1000, (now - age) / 1000);
  }

  await pruneReviewRecords(records, now);
  assert.deepEqual(await readdir(records), ['recent']);
});

test('pruning a missing records directory does nothing', async () => {
  await pruneReviewRecords(
    join(await scratch('witch-review-records-'), 'reviews'),
  );
});

test('a record that cannot be saved becomes a notice and leaves the review to finish', async () => {
  const root = await scratch('witch-review-records-');
  const notices: string[] = [];

  await keepReviewRecord(
    {
      records: join(root, 'reviews'),
      notice: (text) => notices.push(text),
      lifetime: { signal: new AbortController().signal },
    },
    { directory: join(root, 'gone'), log: [] },
  );

  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /^The review's record wasn't kept: ENOENT/);
});

test('a typed review leaves a record of its rounds and outcome in the state directory', async (t) => {
  const h = await harness(t);
  const records = h.f.store.reviewRecords;
  await h.coordinator.review('plan.md');
  const [record, ...others] = await readdir(records);
  assert.equal(others.length, 0);
  const kept = join(records, record!);

  assert.deepEqual((await readdir(kept)).sort(), [
    'round-1-brief.md',
    'summary.txt',
  ]);

  assert.match(
    await readFile(join(kept, 'summary.txt'), 'utf8'),
    /^Review round 1 · full: claude:claude-opus-5-5, codex:gpt-6\.1-sol\nWitch ran \/review plan\.md: settled: round 1 found no blockers[^\n]*\n$/,
  );
});
