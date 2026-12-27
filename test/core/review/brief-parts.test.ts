import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  briefParts,
  briefReviewers,
  copiedTargets,
} from '../../../src/core/review/brief-parts.js';
import { brief } from '../../../src/core/review/review.js';

const body = (letter: string) => `${letter.repeat(2_000)}\n`;

const texts = {
  'a.txt': body('a'),
  'b.txt': body('b'),
  'c.txt': body('c'),
  'ignored.txt': body('i'),
};

const input = { texts, known: [], citationDirectory: '', workingTree: true };
const copied = ['a.txt', 'b.txt', 'c.txt'];

/** how many of `briefs` show the target whose text repeats `letter`. */
const showing = (briefs: readonly string[], letter: string) =>
  briefs.filter((text) => text.includes(letter.repeat(2_000))).length;

test('a round whose brief fits, or that has no target to read from a file, keeps the one brief', () => {
  assert.deepEqual(briefParts(input, copied), [brief(input)]);
  assert.deepEqual(briefParts(input, [], 6_000), [brief(input)]);
});

test('an oversized round shows each copied target in one brief and every other target in all', () => {
  // 7,000 bytes hold the ignored target and one copied target, 9,000 hold a second copied one
  const limit = 7_000;
  const briefs = briefParts(input, copied, limit);
  assert.equal(briefs.length, 3);

  for (const text of briefs) {
    assert.ok(Buffer.byteLength(text) <= limit);

    // every brief lists every target, shown or not
    for (const file of Object.keys(texts)) assert.ok(text.includes(file));
  }

  for (const letter of ['a', 'b', 'c'])
    assert.equal(showing(briefs, letter), 1);

  assert.equal(showing(briefs, 'i'), 3);
  assert.equal(briefParts(input, copied, 9_000).length, 2);
});

test('a round no split brings under the limit keeps the one brief', () => {
  const whole = [brief(input)];
  // the target shown in every brief already fills one
  assert.deepEqual(briefParts(input, copied, 3_000), whole);

  // one copied target is too large to share a brief with the pinned one
  assert.deepEqual(
    briefParts(
      { ...input, texts: { ...texts, 'c.txt': 'c'.repeat(6_000) } },
      copied,
      7_000,
    ),
    [brief({ ...input, texts: { ...texts, 'c.txt': 'c'.repeat(6_000) } })],
  );

  // the instructions alone are over the limit
  assert.deepEqual(briefParts(input, copied, 500), whole);
});

test('only a target the working-tree copy holds at its listed path is read from a file', () => {
  const listing = new Map([
    ['pkg/a.ts', 'x'],
    ['pkg/real.ts', 'x'],
    ['other.ts', 'x'],
  ]);

  const resolved = new Map([
    ['a.ts', '/repo/pkg/a.ts'],
    ['../other.ts', '/repo/other.ts'],
    // Git ignores it, so the copy has no such file
    ['ignored.ts', '/repo/pkg/ignored.ts'],
    // a symbolic link to a listed file: the copy holds the link's target, not a file at this name
    ['link.ts', '/repo/pkg/real.ts'],
  ]);

  assert.deepEqual(copiedTargets('/repo', '/repo/pkg', listing, resolved), [
    'a.ts',
    '../other.ts',
  ]);
});

test('each brief of a split round gets its own file and one reviewer per route', () => {
  const routes = [
    { runtime: 'claude', model: 'claude-opus-5-5', reason: 'r' },
    { runtime: 'codex', model: 'gpt-6.1-sol', reason: 'r' },
  ] as const;

  const options = { directory: '/s/r', round: 2, run: '1a2b3c4d', prefix: 'p' };
  const launches = briefReviewers(2, routes, options);

  assert.deepEqual(
    launches.map(({ briefFile }) => briefFile),
    ['/s/r/round-2-brief.md', '/s/r/round-2-brief-2.md'],
  );

  assert.deepEqual(
    launches.map(({ reviewers }) =>
      reviewers.map(({ name, reportFile, route }) => [
        name,
        reportFile,
        route.runtime,
      ]),
    ),
    [
      [
        [
          'review-1a2b3c4d-2-claude',
          '/s/r/review-1a2b3c4d-2-claude.md',
          'claude',
        ],
        ['review-1a2b3c4d-2-codex', '/s/r/review-1a2b3c4d-2-codex.md', 'codex'],
      ],
      [
        [
          'review-1a2b3c4d-2-claude-2',
          '/s/r/review-1a2b3c4d-2-claude-2.md',
          'claude',
        ],
        [
          'review-1a2b3c4d-2-codex-2',
          '/s/r/review-1a2b3c4d-2-codex-2.md',
          'codex',
        ],
      ],
    ],
  );

  // each reviewer reads the brief of its own part
  for (const { briefFile, reviewers } of launches)
    for (const { command } of reviewers)
      assert.ok(command.endsWith(`< '${briefFile}'`));

  assert.deepEqual(
    briefReviewers(1, routes, options).map(({ briefFile, reviewers }) => [
      briefFile,
      ...reviewers.map(({ name }) => name),
    ]),
    [
      [
        '/s/r/round-2-brief.md',
        'review-1a2b3c4d-2-claude',
        'review-1a2b3c4d-2-codex',
      ],
    ],
  );
});

test('the earlier requests section joins the briefs only when each still fits, and never changes the split', () => {
  const earlier = 'E'.repeat(200);
  const withSection = { ...input, earlier };

  // fits whole, even with the section
  assert.ok(
    briefParts(withSection, copied).every((text) => text.includes(earlier)),
  );

  assert.equal(briefParts(withSection, copied).length, 1);
  // the whole brief is over the limit and a split fits only without the section
  const whole = Buffer.byteLength(brief(input));
  const bare = briefParts(input, copied, whole - 1);
  assert.ok(bare.length > 1);
  const widest = Math.max(...bare.map((text) => Buffer.byteLength(text)));
  assert.deepEqual(briefParts(withSection, copied, widest), bare);
  // the split still fits with the section: every brief carries it
  const room = briefParts(withSection, copied, widest + 300);
  assert.equal(room.length, bare.length);
  assert.ok(room.every((text) => text.includes(earlier)));
});

test('a round that fits whole without the section stays whole when the section would not fit', () => {
  const whole = Buffer.byteLength(brief(input));

  assert.deepEqual(
    briefParts({ ...input, earlier: 'E'.repeat(5_000) }, copied, whole + 100),
    [brief(input)],
  );
});
