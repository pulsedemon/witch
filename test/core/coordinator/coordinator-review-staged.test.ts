import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { git } from '../../fixtures/coordination.js';
import {
  harness,
  reported,
  requestAndContinue,
  resolved,
} from '../../fixtures/review-harness.js';

const changed = 'the outgoing change';
const corrected = 'The corrected line.';

/** a patch review of `plan.md` at the given length, whose only outgoing change is line 15 and whose patch Git built. */
async function patchReview(t: Parameters<typeof harness>[0], length: number) {
  const lines = Array.from({ length }, (_, index) => `line ${index + 1}`);
  const h = await harness(t, { plan: `${lines.join('\n')}\n` });
  const run = (...args: string[]) => git('-C', h.cwd, ...args);

  const commit = (...args: string[]) =>
    run(
      '-c',
      'user.name=f',
      '-c',
      'user.email=f@example.invalid',
      'commit',
      ...args,
    );

  await run('add', 'plan.md');
  await commit('-m', 'base');
  await h.setLines({ 15: changed });
  await commit('-am', 'change line 15');
  const discovery = await readFile(join(h.cwd, 'plan.md'), 'utf8');

  const { stdout: patch } = await run(
    '--no-replace-objects',
    'diff',
    ...['--patch', '--text', '--no-ext-diff', '--no-textconv', '--no-color'],
    ...['--no-renames', '--ignore-submodules=none', '--no-relative'],
    ...['HEAD~1', 'HEAD', '--'],
  );

  const staged: string[] = [];

  h.state.during = async () => {
    staged.push(await readFile(join(h.rounds.at(-1)!.cwd, 'plan.md'), 'utf8'));
  };

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? { findings: [{ line: 15, blocking: true }] }
        : {}
      : resolved('line 15 was corrected');

  // left uncommitted, so the staged commit keeps the text discovery read
  h.corrections.push(() => h.setLines({ 15: corrected }));
  await requestAndContinue(h, patch);
  assert.match(reported(h), /settled: round 2 found no blockers/);

  return {
    h,
    discovery,
    patch,
    staged,
    briefs: h.rounds.map(({ brief }) => brief),
  };
}

test('a review whose patch Git built leaves a committed target out of the brief, whatever its length, and inlines it once corrected', async (t) => {
  const small = await patchReview(t, 30);
  const large = await patchReview(t, 20_000);

  for (const { discovery, patch, staged, briefs } of [small, large]) {
    const [first, second] = briefs as [string, string];

    assert.ok(
      first.includes(
        'The complete frozen text of each target is the file at its listed path in the working directory.',
      ),
    );

    // no block holds the line between its neighbors without a diff prefix
    assert.ok(!first.includes(`\nline 14\n${changed}\nline 16\n`));

    assert.ok(
      first.includes(
        `Use it to judge cause, and to see what changed in the targets read from files.\n\`\`\`diff\n${patch}\`\`\``,
      ),
    );

    // the file reviewers are sent to holds the bytes discovery froze, in both rounds' staged commits
    assert.deepEqual(staged, [discovery, discovery]);
    assert.ok(!second.includes('is the file at'));
    assert.ok(second.includes(`\nline 14\n${corrected}\nline 16\n`));
    assert.ok(second.includes(`\n-${changed}\n+${corrected}\n`));

    assert.ok(
      second.includes(
        `Outgoing patch supplied by the requester. Use it only to judge cause.\n\`\`\`diff\n${patch}\`\`\``,
      ),
    );
  }

  assert.equal(small.briefs[0]!.length, large.briefs[0]!.length);
  assert.equal(small.patch.length, large.patch.length);
});

test('a review whose patch section does not produce the committed target keeps it inline', async (t) => {
  const h = await harness(t);
  const run = (...args: string[]) => git('-C', h.cwd, ...args);

  const commit = (...args: string[]) =>
    run(
      '-c',
      'user.name=f',
      '-c',
      'user.email=f@example.invalid',
      'commit',
      ...args,
    );

  await run('add', 'plan.md');
  await commit('-m', 'base');
  await h.setLines({ 5: 'an earlier outgoing change', 15: changed });
  await commit('-am', 'change lines 5 and 15');
  const { stdout: patch } = await run('diff', 'HEAD~1', 'HEAD', '--');
  const hunks = [...patch.matchAll(/^@@ /gm)];
  assert.equal(hunks.length, 2);
  // the same section with its second hunk dropped: the path and both blob ids still match
  const partial = patch.slice(0, hunks[1]!.index);
  await requestAndContinue(h, partial);
  assert.ok(!h.rounds[0]!.brief.includes('is the file at'));
  assert.ok(h.rounds[0]!.brief.includes(`\nline 14\n${changed}\nline 16\n`));
});
