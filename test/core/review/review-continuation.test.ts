import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  continuationInstruction,
  type ReviewContinuation,
} from '../../../src/core/review/review-continuation.js';

const base: ReviewContinuation = {
  argument: 'plan.md',
  outcome: [],
  limit: true,
};

const stall = { blockers: 2, previous: 1 };
const repository = { cwd: '/repo', head: 'refs/heads/fix/a' };
const directory = { cwd: '/notes' };
const detached = { cwd: '/repo', head: 'a'.repeat(40) };

const publication =
  /push without another review|pull request|Commit only|Where the task authorizes/;

for (const [name, extra] of [
  ['loop end', {}],
  ['stalled loop end', { stalled: stall }],
] as const)
  test(`the ${name} of a directory outside Git directs no commit, push or pull request`, () => {
    const instruction = continuationInstruction(
      { ...base, ...extra, binding: directory },
      { pending: false },
    );

    assert.match(
      instruction,
      /3 \/review requests have stopped on blockers with no settled review between them, so Witch ends the review loop here\./,
    );

    assert.match(
      instruction,
      /This review was requested outside a Git work tree, so make no commit or push for it\./,
    );

    assert.match(instruction, /in your reply/);
    assert.doesNotMatch(instruction, publication);
  });

test('the digests of a loop end outside Git carry no push check or fresh review direction', () => {
  const digests = { 'plan.md': 'a'.repeat(64) };

  for (const extra of [{}, { stalled: stall }]) {
    const instruction = continuationInstruction(
      {
        ...base,
        ...extra,
        binding: directory,
        stopReviewed: { source: 'checkout', digests },
      },
      { pending: false },
    );

    assert.ok(
      instruction.includes(
        `\n\nReviewed target SHA-256 digests by checkout-relative path (checkout): ${JSON.stringify(digests)}`,
      ),
    );

    assert.doesNotMatch(instruction, /fresh review|outgoing Git blobs/);

    assert.equal(
      /Leave a target untouched when its bytes do not match the digests below, and report the blockers it carries as unresolved\./.test(
        instruction,
      ),
      !('stalled' in extra),
    );
  }
});

test('the loop end of a detached HEAD still directs a commit and a push where authorized', () => {
  for (const extra of [{}, { stalled: stall }]) {
    const instruction = continuationInstruction(
      { ...base, ...extra, binding: detached },
      { pending: false },
    );

    assert.doesNotMatch(instruction, /outside a Git work tree/);

    assert.match(
      instruction,
      'stalled' in extra
        ? /Where the task authorizes a commit, commit any target edits[^\n]* Where it authorizes a push, push without another review:/
        : /Commit only where the original task authorizes a commit\. Push only where it authorizes a push,/,
    );
  }
});

test('the loop end of a repository resumes the original task, so a commit, a push and a pull request description each need its authorization', () => {
  const instruction = continuationInstruction(
    { ...base, binding: repository },
    { pending: false },
  );

  assert.match(
    instruction,
    /Commit only where the original task authorizes a commit\. Push only where it authorizes a push, and then only the changes the last round reviewed[^\n]* Before that push, verify coverage of the preserved version/,
  );

  assert.match(
    instruction,
    /name it in the pull request description for the follow-up audit only where the task authorizes updating that description\./,
  );

  assert.doesNotMatch(instruction, /outside a Git work tree/);
});

test('the stalled loop end of a repository declines its blockers and names them in the pull request description only where the task authorizes updating it', () => {
  const instruction = continuationInstruction(
    { ...base, stalled: stall, binding: repository },
    { pending: false },
  );

  assert.match(
    instruction,
    /Make no edit\. Where the task authorizes a commit, commit any target edits[^\n]* Where it authorizes a push, push without another review:/,
  );

  assert.match(
    instruction,
    /Report each blocker you decline in your reply, and name it in the pull request description where the task authorizes updating that description\./,
  );
});
