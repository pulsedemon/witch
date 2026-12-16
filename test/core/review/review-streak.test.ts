import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ReviewStreak } from '../../../src/core/review/review-streak.js';

const branch = { cwd: '/repo', head: 'refs/heads/fix/a' };

const blocked = (streak: ReviewStreak, binding = branch) =>
  streak.record(binding, false, true);

test('the limit is reached at the third blocker stop on one branch and not before', () => {
  const streak = new ReviewStreak();

  assert.deepEqual(
    [blocked(streak), blocked(streak), blocked(streak)],
    [false, false, true],
  );
});

test('reaching the limit starts the count over', () => {
  const streak = new ReviewStreak();
  const ends = Array.from({ length: 6 }, () => blocked(streak));
  assert.deepEqual(ends, [false, false, true, false, false, true]);
});

test('a settled review between blocker stops starts the count over', () => {
  const streak = new ReviewStreak();
  blocked(streak);
  blocked(streak);
  assert.equal(streak.record(branch, true, false), false);
  assert.deepEqual([blocked(streak), blocked(streak)], [false, false]);
});

test('a blocker stop on another branch starts the count at one for that branch', () => {
  const streak = new ReviewStreak();
  const other = { cwd: '/repo', head: 'refs/heads/fix/b' };
  blocked(streak);
  blocked(streak);

  assert.deepEqual(
    [blocked(streak, other), blocked(streak, other), blocked(streak, other)],
    [false, false, true],
  );
});

test('detached commits in one directory count as the same change', () => {
  const streak = new ReviewStreak();
  const at = (head: string) => blocked(streak, { cwd: '/repo', head });

  assert.deepEqual(
    [at('1'.repeat(40)), at('2'.repeat(40)), at('3'.repeat(40))],
    [false, false, true],
  );
});

test('a stop for another reason and a review that does not count leave the count as it was', () => {
  const streak = new ReviewStreak();
  blocked(streak);
  blocked(streak);
  assert.equal(streak.record(branch, false, false), false);
  assert.equal(streak.record(undefined, false, true), false);
  assert.equal(streak.record(false, true, false), false);
  assert.equal(blocked(streak), true);
});

test("a repair's reviews and ordinary reviews on one branch keep separate counts", () => {
  const streak = new ReviewStreak();
  const repair = {};
  const stopped = () => streak.record(branch, false, true, repair);
  blocked(streak);
  blocked(streak);
  assert.equal(stopped(), false);
  assert.equal(streak.record(branch, true, false, repair), false);
  // the repair's stop and its settled review left the two ordinary stops standing
  assert.equal(blocked(streak), true);
  assert.equal(stopped(), false);
  assert.equal(stopped(), false);
  assert.equal(streak.record(branch, true, false), false);
  assert.equal(blocked(streak), false);
  // nor did the ordinary settled review and stop clear the repair's two
  assert.equal(stopped(), true);
});

test("a repair's blocker stops don't count toward a different repair on the same branch", () => {
  const streak = new ReviewStreak();

  const stopped = (repair: object) =>
    streak.record(branch, false, true, repair);

  const [revoked, next] = [{}, {}];

  assert.deepEqual(
    [stopped(revoked), stopped(revoked), stopped(next), stopped(next)],
    [false, false, false, false],
  );

  assert.equal(stopped(next), true);
});

test('a reset starts both counts over', () => {
  const streak = new ReviewStreak();
  const repair = {};
  blocked(streak);
  blocked(streak);
  streak.record(branch, false, true, repair);
  streak.record(branch, false, true, repair);
  streak.reset();
  assert.equal(blocked(streak), false);
  assert.equal(streak.record(branch, false, true, repair), false);
});
