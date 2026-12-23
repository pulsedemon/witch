import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'vitest';
import {
  followUps,
  harness,
  reported,
  requestAndContinue,
  resolved,
  reviewedDigests,
} from '../../fixtures/review-harness.js';

/** about 600,000 bytes: one fits a reviewer's input with the instructions, two do not. */
const large = (name: string, second = 'the second line') =>
  [
    `${name} first`,
    second,
    ...Array.from({ length: 5_998 }, () => name.repeat(99)),
  ].join('\n') + '\n';

const briefOf = (command: string) => /< '([^']+)'$/.exec(command)![1]!;

test('a requested review without a patch whose brief is over the reviewer limit splits both rounds across briefs', async (t) => {
  const h = await harness(t);
  const before = { 'a.txt': large('a'), 'b.txt': large('b') };
  const after = { ...before, 'a.txt': large('a', 'the corrected line') };

  for (const [file, text] of Object.entries(before))
    await writeFile(join(h.cwd, file), text);

  const rounds: { briefs: Map<string, string>; staged: typeof before }[] = [];

  h.state.during = async () => {
    const { cwd, reviewers } = h.rounds.at(-1)!;
    const briefs = new Map<string, string>();

    for (const { name, command } of reviewers)
      briefs.set(name, await readFile(briefOf(command), 'utf8'));

    rounds.push({
      briefs,
      staged: {
        'a.txt': await readFile(join(cwd, 'a.txt'), 'utf8'),
        'b.txt': await readFile(join(cwd, 'b.txt'), 'utf8'),
      },
    });
  };

  const blocker = {
    file: 'a.txt',
    line: 2,
    blocking: true,
    summary: 'the second line is wrong',
    correction: 'correct it',
  };

  h.state.outcome = (round, { name }) =>
    round === 2
      ? resolved('the second line was corrected')
      : name.endsWith('-1-claude')
        ? {
            report: `Report.\n\n\`\`\`json\n${JSON.stringify({ findings: [blocker] })}\n\`\`\``,
          }
        : {};

  h.corrections.push(() => writeFile(join(h.cwd, 'a.txt'), after['a.txt']));
  await requestAndContinue(h, undefined, undefined, 'a.txt b.txt');
  assert.match(reported(h), /settled: round 2 found no blockers/);
  assert.equal(rounds.length, 2);

  for (const [index, { briefs, staged }] of rounds.entries()) {
    const number = index + 1;
    const frozen = number === 1 ? before : after;
    const { reviewers } = h.rounds[index]!;
    assert.match(h.notice(`Review round ${number}`)!, / · 2 briefs$/);

    // one reviewer per route for each brief, the first brief under the names an unsplit round uses
    assert.deepEqual(
      reviewers.map(({ name, command }) => [
        name.replace(/^review-[0-9a-f]+-/, ''),
        basename(briefOf(command)),
      ]),
      [
        [`${number}-claude`, `round-${number}-brief.md`],
        [`${number}-codex`, `round-${number}-brief.md`],
        [`${number}-claude-2`, `round-${number}-brief-2.md`],
        [`${number}-codex-2`, `round-${number}-brief-2.md`],
      ],
    );

    const texts = [`${number}-claude`, `${number}-claude-2`].map((suffix) =>
      briefs.get(reviewers.find(({ name }) => name.endsWith(suffix))!.name)!,
    );

    for (const text of texts) assert.ok(Buffer.byteLength(text) <= 1_048_576);

    // each target is shown in one brief, and the file the other brief names holds the same frozen text
    for (const text of Object.values(frozen))
      assert.equal(texts.filter((brief) => brief.includes(text)).length, 1);

    assert.deepEqual(staged, frozen);
  }

  // both verifiers judge the blocker and see its correction, whichever target their brief shows
  for (const text of rounds[1]!.briefs.values()) {
    assert.ok(text.includes('\n1. a.txt:2'));
    assert.ok(text.includes('\n-the second line\n+the corrected line\n'));
  }

  const digest = (text: string) =>
    createHash('sha256').update(text).digest('hex');

  assert.deepEqual(reviewedDigests(followUps(h)[0]!.prompt, 'checkout'), {
    'a.txt': digest(after['a.txt']),
    'b.txt': digest(after['b.txt']),
  });
});

test('a review whose brief fits the reviewer limit keeps one brief and its reviewer names', async (t) => {
  const h = await harness(t);
  await requestAndContinue(h);

  assert.deepEqual(
    h.rounds[0]!.reviewers.map(({ name, command }) => [
      name.replace(/^review-[0-9a-f]+-/, ''),
      basename(briefOf(command)),
    ]),
    [
      ['1-claude', 'round-1-brief.md'],
      ['1-codex', 'round-1-brief.md'],
    ],
  );

  assert.doesNotMatch(h.notice('Review round 1')!, /briefs/);
});
