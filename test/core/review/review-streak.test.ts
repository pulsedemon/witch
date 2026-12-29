import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ReviewStreak } from '../../../src/core/review/review-streak.js';

const branch = { cwd: '/repo', head: 'refs/heads/fix/a' };

const blocked = (streak: ReviewStreak, binding = branch) =>
  streak.record(binding, false, 1).limit;

test('blocker stops before verification reach the limit at the third on one branch and not sooner', () => {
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

test('a blocker stop after verification reaches the limit at once, and the next stop starts a new count', () => {
  const streak = new ReviewStreak();

  assert.deepEqual(streak.record(branch, false, 2, undefined, true), {
    limit: true,
  });

  // a count that carried over would reach the limit at the second of these
  assert.deepEqual([blocked(streak), blocked(streak)], [false, false]);
});

test("a repair's blocker stops after verification reach its limit at the third", () => {
  const streak = new ReviewStreak();
  const repair = {};
  const stopped = () => streak.record(branch, false, 1, repair, true).limit;
  assert.deepEqual([stopped(), stopped(), stopped()], [false, false, true]);
});

test('a settled review between blocker stops starts the count over', () => {
  const streak = new ReviewStreak();
  blocked(streak);
  blocked(streak);
  assert.equal(streak.record(branch, true, 0).limit, false);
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
  assert.equal(streak.record(branch, false, 0).limit, false);
  assert.equal(streak.record(undefined, false, 1).limit, false);
  assert.equal(streak.record(false, true, 0).limit, false);
  assert.equal(blocked(streak), true);
});

test("a repair's reviews and ordinary reviews on one branch keep separate counts", () => {
  const streak = new ReviewStreak();
  const repair = {};
  const stopped = () => streak.record(branch, false, 1, repair).limit;
  blocked(streak);
  blocked(streak);
  assert.equal(stopped(), false);
  assert.equal(streak.record(branch, true, 0, repair).limit, false);
  // the repair's stop and its settled review left the two ordinary stops standing
  assert.equal(blocked(streak), true);
  assert.equal(stopped(), false);
  assert.equal(stopped(), false);
  assert.equal(streak.record(branch, true, 0).limit, false);
  assert.equal(blocked(streak), false);
  // nor did the ordinary settled review and stop clear the repair's two
  assert.equal(stopped(), true);
});

test("a repair's blocker stops don't count toward a different repair on the same branch", () => {
  const streak = new ReviewStreak();

  const stopped = (repair: object) =>
    streak.record(branch, false, 1, repair).limit;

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
  streak.record(branch, false, 1, repair);
  streak.record(branch, false, 1, repair);
  streak.reset();
  assert.equal(blocked(streak), false);
  assert.equal(streak.record(branch, false, 1, repair).limit, false);
});

test('a blocker stop with no fewer blockers than the previous stop stalls, and one with fewer does not', () => {
  const grew = new ReviewStreak();
  assert.deepEqual(grew.record(branch, false, 6), { limit: false });

  assert.deepEqual(grew.record(branch, false, 13), {
    limit: false,
    stalled: { blockers: 13, previous: 6 },
  });

  const same = new ReviewStreak();
  same.record(branch, false, 4);

  assert.deepEqual(same.record(branch, false, 4).stalled, {
    blockers: 4,
    previous: 4,
  });

  const shrank = new ReviewStreak();
  shrank.record(branch, false, 6);
  assert.deepEqual(shrank.record(branch, false, 5), { limit: false });
});

test('the stop that reaches the limit stalls when its count did not shrink', () => {
  const grew = new ReviewStreak();
  grew.record(branch, false, 8);
  grew.record(branch, false, 3);

  assert.deepEqual(grew.record(branch, false, 5), {
    limit: true,
    stalled: { blockers: 5, previous: 3 },
  });

  const shrank = new ReviewStreak();
  shrank.record(branch, false, 2);
  shrank.record(branch, false, 3);
  assert.deepEqual(shrank.record(branch, false, 2), { limit: true });
});

test('a blocker stop after verification stalls at the limit when the stop before it counted no more blockers', () => {
  const grew = new ReviewStreak();
  grew.record(branch, false, 2);

  assert.deepEqual(grew.record(branch, false, 3, undefined, true), {
    limit: true,
    stalled: { blockers: 3, previous: 2 },
  });

  const shrank = new ReviewStreak();
  shrank.record(branch, false, 3);

  assert.deepEqual(shrank.record(branch, false, 2, undefined, true), {
    limit: true,
  });
});

test('a settled review, another branch or a reset between stops leaves the next stop unstalled', () => {
  const settled = new ReviewStreak();
  settled.record(branch, false, 2);
  settled.record(branch, true, 0);
  assert.deepEqual(settled.record(branch, false, 5), { limit: false });
  const moved = new ReviewStreak();
  moved.record(branch, false, 2);

  assert.equal(
    moved.record({ cwd: '/repo', head: 'refs/heads/fix/b' }, false, 2).stalled,
    undefined,
  );

  const reset = new ReviewStreak();
  reset.record(branch, false, 2);
  reset.reset();
  assert.equal(reset.record(branch, false, 2).stalled, undefined);
});

test('a stop for another reason between blocker stops still lets the second stall', () => {
  const streak = new ReviewStreak();
  streak.record(branch, false, 2);
  streak.record(branch, false, 0);

  assert.deepEqual(streak.record(branch, false, 3).stalled, {
    blockers: 3,
    previous: 2,
  });
});

test("a repair's blocker stops never stall", () => {
  const streak = new ReviewStreak();
  const repair = {};
  streak.record(branch, false, 2, repair);
  assert.deepEqual(streak.record(branch, false, 5, repair), { limit: false });
});

const blockerFinding = {
  file: 'plan.md',
  line: 1,
  blocking: true,
  summary: 'a blocker',
  correction: 'fix it',
};

/** a counted blocker stop on `binding` that recorded one round of findings. */
function stopWithHistory(streak: ReviewStreak, binding = branch) {
  streak.earlier(binding)!.blocked(1, [blockerFinding], []);

  return streak.record(binding, false, 1);
}

const sees = (streak: ReviewStreak, binding = branch) =>
  streak.earlier(binding)?.section();

test('a branch keeps its earlier requests across blocker stops and an uncounted end', () => {
  const streak = new ReviewStreak();
  assert.equal(sees(streak), undefined);
  stopWithHistory(streak);
  assert.match(sees(streak)!, /Request \d, round 1/);
  streak.record(branch, false, 0);
  assert.match(sees(streak)!, /Request \d, round 1/);
});

test('a settled review, the limit and a reset end the history', () => {
  const streak = new ReviewStreak();
  stopWithHistory(streak);
  streak.record(branch, true, 0);
  assert.equal(sees(streak), undefined);
  stopWithHistory(streak);
  stopWithHistory(streak);
  assert.equal(stopWithHistory(streak).limit, true);
  assert.equal(sees(streak), undefined);
  stopWithHistory(streak);
  streak.reset();
  assert.equal(sees(streak), undefined);
});

test('a counted stop on another branch keeps that branch and drops the first', () => {
  const streak = new ReviewStreak();
  const other = { cwd: '/repo', head: 'refs/heads/fix/b' };
  stopWithHistory(streak);
  assert.equal(sees(streak, other), undefined);
  stopWithHistory(streak, other);
  assert.match(sees(streak, other)!, /Request \d, round 1/);
  assert.equal(sees(streak), undefined);
});

test('a detached HEAD and a directory outside Git get no history', () => {
  const streak = new ReviewStreak();
  const detached = { cwd: '/repo', head: 'a1b2c3' };
  assert.equal(streak.earlier(detached), undefined);
  assert.equal(streak.earlier({ cwd: '/repo' }), undefined);
});
