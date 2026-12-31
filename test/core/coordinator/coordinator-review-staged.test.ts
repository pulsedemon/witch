import assert from 'node:assert/strict';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { brief } from '../../../src/core/review/review.js';
import { callControl } from '../../../src/persistence/control.js';
import { git, unitCoordinationFixture } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { identity } from '../../fixtures/git.js';
import { checkPrefix } from '../../fixtures/pr-repair.js';
import { setupRepair } from '../../fixtures/review-exhaustion.js';
import {
  follow,
  followUps,
  harness,
  reported,
  requestAndContinue,
  resolved,
  settled,
} from '../../fixtures/review-harness.js';
import { exists, written } from '../../fixtures/within.js';

const changed = 'the outgoing change';
const corrected = 'The corrected line.';

const reviewGit =
  (cwd: string) =>
  (...args: string[]) =>
    git('-C', cwd, ...identity, ...args);

/** a patch review of `plan.md` at the given length, whose only outgoing change is line 15 and whose patch Git built. */
async function patchReview(t: Parameters<typeof harness>[0], length: number) {
  const lines = Array.from({ length }, (_, index) => `line ${index + 1}`);

  const h = await harness(t, { plan: `${lines.join('\n')}\n` }, (register) =>
    unitCoordinationFixture(register, undefined, { records: true }),
  );

  const run = reviewGit(h.cwd);
  await run('add', 'plan.md');
  await run('commit', '-m', 'base');
  await h.setLines({ 15: changed });
  await run('commit', '-am', 'change line 15');
  const head = (await run('rev-parse', 'HEAD')).stdout.trim();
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

  // left uncommitted, so the staged commit keeps the text discovery read. the empty commit moves `HEAD` past the commit the record names
  h.corrections.push(async () => {
    await h.setLines({ 15: corrected });
    await run('commit', '--allow-empty', '-m', 'during correction');
  });

  await requestAndContinue(h, patch);
  assert.match(reported(h), /settled: round 2 found no blockers/);
  const [record] = await readdir(h.f.store.reviewRecords);
  const directory = join(h.f.store.reviewRecords, record!);
  const file = join(directory, 'summary.txt');
  const summary = () => readFile(file, 'utf8');
  await written(directory, () => exists(file), t.signal);

  await written(
    file,
    async () => (await summary()).includes('settled:'),
    t.signal,
  );

  assert.deepEqual(
    (await summary())
      .split('\n')
      .filter((line) => line.includes('staged commit')),
    [
      `Review round 1 · staged commit ${head}`,
      `Review round 2 · staged commit ${head}`,
    ],
  );

  return {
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

    for (const prompt of [first, second])
      assert.match(
        prompt,
        /Judging cause includes checking whether changes in the patch outside the targets break interactions with already-published code/,
      );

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
  const run = reviewGit(h.cwd);
  await run('add', 'plan.md');
  await run('commit', '-m', 'base');
  await h.setLines({ 5: 'an earlier outgoing change', 15: changed });
  await run('commit', '-am', 'change lines 5 and 15');
  const { stdout: patch } = await run('diff', 'HEAD~1', 'HEAD', '--');
  const hunks = [...patch.matchAll(/^@@ /gm)];
  assert.equal(hunks.length, 2);
  // the same section with its second hunk dropped: the path and both blob ids still match
  const partial = patch.slice(0, hunks[1]!.index);
  await requestAndContinue(h, partial);
  assert.ok(!h.rounds[0]!.brief.includes('is the file at'));
  assert.ok(h.rounds[0]!.brief.includes(`\nline 14\n${changed}\nline 16\n`));
});

test('a tracking issue cannot clear an interaction regression in a verdict or a carried decline', () => {
  const finding = {
    file: 'plan.md',
    line: 0,
    blocking: true,
    summary: 'api.ts:1 removed port, still imported by caller.ts:1',
    correction: 'restore the export',
  };

  const reason = 'An issue tracks the fix in caller.ts, outside the targets.';

  const prompt = brief({
    texts: { 'plan.md': 'fix\n' },
    known: [],
    defers: true,
    outgoingPatch:
      'diff --git a/api.ts b/api.ts\n@@ -1 +0,0 @@\n-export const port = 80;\n',
    declined: reason,
    verification: {
      diff: '',
      blockers: [finding],
      declined: [{ finding, reason }],
    },
  });

  for (const section of [
    'For each numbered blocker',
    'The author recorded the declines',
  ])
    assert.match(
      prompt.split('\n').find((line) => line.startsWith(section))!,
      /A tracking issue cannot excuse a broken interaction outside the targets if the outgoing change or a review edit caused it or made it worse/,
    );
});

test('a fix followed by a base merge can block on an interaction outside the targets', async (t) => {
  const h = await harness(t);
  const run = reviewGit(h.cwd);
  const api = join(h.cwd, 'api.ts');
  await writeFile(api, 'export const port = 80;\n');
  await run('add', 'plan.md', 'api.ts');
  await run('commit', '-m', 'base');
  await writeFile(api, 'export const defaultPort = 80;\n');
  await run('commit', '-am', 'rename port');
  const base = (await run('rev-parse', 'HEAD')).stdout.trim();
  await run('switch', '-c', 'feat/caller', 'HEAD^');
  const caller = "import { port } from './api.js';\nconsole.log(port);\n";
  await writeFile(join(h.cwd, 'caller.ts'), caller);
  await run('add', 'caller.ts');
  await run('commit', '-m', 'published caller');
  await h.setLines({ 15: changed });
  await run('commit', '-am', 'fix the plan');
  await run('merge', '--no-edit', base);
  const { stdout: patch } = await run('diff', 'HEAD~2', 'HEAD');

  h.state.during = async () => {
    const { cwd } = h.rounds[0]!;
    assert.equal(await readFile(join(cwd, 'caller.ts'), 'utf8'), caller);
  };

  const summary = 'api.ts:1 removed port, still imported by caller.ts:1';

  h.state.outcome = (_, { runtime }) =>
    runtime === 'claude'
      ? { findings: [{ line: 0, blocking: true, summary }] }
      : {};

  await requestAndContinue(h, patch);
  const { brief: prompt } = h.rounds[0]!;
  assert.ok(prompt.includes(patch));
  assert.match(prompt, /-export const port = 80;/);

  assert.match(
    prompt,
    /use line 0 of the first target\. Cite the actual paths and lines in the summary/,
  );

  assert.ok(h.correctionReports()[0]!.includes(`1. plan.md: ${summary}`));

  assert.match(
    h.correctionPrompts()[0]!,
    /If the fix requires an authorized edit to another file, make that edit, not a decline, even when an issue tracks the defect/,
  );

  assert.match(reported(h), /the blockers were not applied/);
});

/** a patch review of `plan.md` whose blocker cites `caller.ts`, a committed file outside the targets. the correction numbered `correction` edits that file. */
async function outsideFix(
  t: Parameters<typeof harness>[0],
  correction: number,
) {
  const h = await harness(t);
  const run = reviewGit(h.cwd);
  const caller = join(h.cwd, 'caller.ts');
  await writeFile(caller, "import { port } from './api.js';\n");
  await run('add', 'plan.md', 'caller.ts');
  await run('commit', '-m', 'base');
  await h.setLines({ 15: changed });
  await run('commit', '-am', 'change line 15');
  const { stdout: patch } = await run('diff', 'HEAD~1', 'HEAD');
  const summary = 'api.ts:1 removed port, still imported by caller.ts:1';

  h.state.outcome = (_, { runtime }) =>
    runtime === 'claude'
      ? { findings: [{ line: 15, blocking: true, summary }] }
      : {};

  h.corrections[correction - 1] = () =>
    writeFile(caller, "import { defaultPort } from './api.js';\n");

  return { h, patch, summary };
}

/** `count` patch reviews of `plan.md` in a row, each requested by the turn that continues the one before. each carries the `declined` text of earlier requests when given. */
async function patchReviews(
  h: Awaited<ReturnType<typeof harness>>,
  outgoingPatch: string,
  count: number,
  declined?: string,
) {
  const binding = await h.binding();
  const onSend = h.claude.onSend;

  h.claude.onSend = async (prompt) => {
    if (
      prompt === 'Work' ||
      (prompt.startsWith(follow) && followUps(h).length < count)
    )
      await callControl(
        binding,
        declined === undefined
          ? { kind: 'review', files: 'plan.md', outgoingPatch }
          : {
              kind: 'review-declined',
              files: 'plan.md',
              declined,
              outgoingPatch,
            },
      );
    else await onSend?.(prompt);
  };

  await h.coordinator.send('Work');
  await when(h.coordinator, () => followUps(h).length === count);
  await settled(h);

  return followUps(h);
}

test('a correction that edits a file outside the targets stops its review without counting toward the loop limit or resetting it', async (t) => {
  const { h, patch, summary } = await outsideFix(t, 3);
  const continuations = await patchReviews(h, patch, 4);

  // the third stop is the one that edits caller.ts, so a count would end the loop there and a reset would defer it past the fourth
  assert.deepEqual(
    continuations.map(({ prompt }) =>
      prompt.includes('Witch ends the review loop here'),
    ),
    [false, false, false, true],
  );

  // a verification round would read edits it can't see
  assert.equal(h.rounds.length, 4);
  const outcome = continuations[2]!.familiarReports!.join('\n');

  assert.ok(
    outcome.startsWith(
      'Outcome of /review plan.md:\nWitch ran /review plan.md: the correction edited files outside the review targets · 1 round · ',
    ),
  );

  assert.ok(
    outcome.includes(
      'Files the correction edited outside the review targets: ["caller.ts"]',
    ),
  );

  assert.ok(outcome.includes(`1. plan.md:15: ${summary}`));

  for (const prompt of h.correctionPrompts())
    assert.match(
      prompt,
      /make that edit, not a decline, even when an issue tracks the defect/,
    );
});

test('a correction that renames a target stops its review with the blockers and names the new path', async (t) => {
  const { h, patch, summary } = await outsideFix(t, 1);

  h.corrections[0] = () =>
    rename(join(h.cwd, 'plan.md'), join(h.cwd, 'moved.md'));

  const [continuation] = await patchReviews(h, patch, 1);
  const outcome = continuation!.familiarReports!.join('\n');

  assert.ok(
    outcome.startsWith(
      'Outcome of /review plan.md:\nWitch ran /review plan.md: the correction edited files outside the review targets · 1 round · ',
    ),
  );

  assert.ok(
    outcome.includes(
      'Files the correction edited outside the review targets: ["moved.md"]',
    ),
  );

  assert.ok(
    outcome.includes(
      'Review targets that went missing during the correction: ["plan.md"]',
    ),
  );

  assert.ok(outcome.includes(`1. plan.md:15: ${summary}`));
});

test('a patch review whose correction can add files rejects a decline that rests only on the fix being outside the targets, in discovery and verification', async (t) => {
  const h = await harness(t);
  const run = reviewGit(h.cwd);
  await run('add', 'plan.md');
  await run('commit', '-m', 'base');
  await h.setLines({ 15: changed });
  await run('commit', '-am', 'change line 15');
  const { stdout: patch } = await run('diff', 'HEAD~1', 'HEAD');

  h.state.outcome = (round, { runtime }) =>
    round > 1
      ? resolved('line 15 was declined')
      : runtime === 'claude'
        ? { findings: [{ line: 15, blocking: true }] }
        : {};

  h.claude.reply = (prompt) =>
    prompt.startsWith('Witch review:')
      ? `\`\`\`json\n${JSON.stringify({
          declined: [{ blocker: 1, reason: 'issue 7 tracks the fix' }],
        })}\n\`\`\``
      : undefined;

  await patchReviews(h, patch, 1, 'plan.md line 5: issue 7 tracks the fix.');
  assert.equal(h.rounds.length, 2);

  for (const { brief } of h.rounds)
    assert.match(
      brief,
      /task's authorization; a blocker's authorized fix outside them is made rather than left to an issue, so for a blocker a fix outside them is no ground\. File a verified finding again/,
    );

  assert.match(
    h.rounds[1]!.brief,
    / A blocker's authorized fix outside the targets is made rather than left to an issue, so a reason that rests only on the fix falling outside them does not hold when the fix is within the task's authorization\. /,
  );
});

test('a review a check repair requests keeps leaving an out-of-target fix to its continuation', async (t) => {
  const h = await setupRepair(t);
  const run = reviewGit(h.cwd);
  h.claude.exhaust = undefined;

  h.state.outcome = (_, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 15, blocking: true }] } : {};

  h.claude.onSend = async (prompt) => {
    if (!prompt.startsWith(checkPrefix)) return;

    await h.setLines({ 15: changed });
    await h.commit('fix the check');
    const { stdout: outgoingPatch } = await run('diff', 'HEAD~1', 'HEAD');

    await h.coordination.requestReview!('plan.md', undefined, {
      outgoingPatch,
    });
  };

  h.observe();
  await settled(h);
  const [prompt] = h.correctionPrompts();

  assert.match(
    prompt!,
    /leave it to the continuation without declining the blocker/,
  );

  assert.doesNotMatch(prompt!, /make that edit/);
});

test('a later request on a branch carries the blocking findings of its earlier unsettled requests, and the first request carries none', async (t) => {
  const { h, patch, summary } = await outsideFix(t, 3);
  await patchReviews(h, patch, 3);
  const prompts = h.correctionPrompts();
  assert.doesNotMatch(prompts[0]!, /Discovery blocker count/);

  for (const prompt of prompts.slice(0, 2))
    assert.match(
      prompt,
      /Start no code review of your own. Required plan reviews still apply. On Claude, stage its draft and brief in session scratch, not the checkout, and launch it in the background .* Once the launch starts a background task, keep this turn open: poll with foreground commands.*within 10 minutes after its output stops growing, the attempt failed. Only a completed notice with exit code 0 counts/,
    );

  assert.match(
    prompts[1]!,
    /earlier 1, now 1.*check citations to earlier corrections.*verified current blocker.*fix that cause/,
  );

  assert.match(
    prompts[1]!,
    /If the hold defers a required plan reviewer[^.]*reply only with `Plan review refused by the hold`[^.]*omitting the JSON/,
  );

  assert.match(
    prompts[1]!,
    /For every reply other than a required plan-review refusal, end with a fenced json block/,
  );

  const reports = h.correctionReports();
  assert.doesNotMatch(reports[0]!, /Earlier discovery/);

  assert.match(
    reports[1]!,
    /Earlier discovery for comparison only:\n\nRequest 1, round 1/,
  );

  assert.match(reports[2]!, /Request 2, round 1/);
  assert.doesNotMatch(reports[2]!, /Request 1, round 1/);

  const [first, second, third] = h.rounds.map(({ brief }) => brief) as [
    string,
    string,
    string,
  ];

  assert.ok(!first.includes('Blocking findings from'));
  const finding = `1. plan.md:15: ${summary}`;
  const [, earlier] = second.split('Blocking findings from');
  assert.ok(earlier!.includes(`Request 1, round 1 blocking findings:`));
  assert.ok(earlier!.includes(finding));
  assert.ok(!earlier!.includes('Request 2,'));
  // the third request sees both earlier requests, in order
  const request1 = third.indexOf('Request 1, round 1');
  const request2 = third.indexOf('Request 2, round 1');
  assert.ok(request1 >= 0 && request2 > request1);
});
