import assert from 'node:assert/strict';
import { test } from 'vitest';
import { shellWords } from '../../../src/agents/tool-title.js';
import {
  afterCorrection,
  brief,
  changes,
  correctionPrompt,
  decide,
  parseDeclines,
  parseFindings,
  readCompletedReceipt,
  reviewerCommand,
  scopeFor,
  untouched,
} from '../../../src/core/review/review.js';
import type {
  Finding,
  Review,
  Round,
} from '../../../src/core/review/review.js';

const finding = (
  line: number,
  blocking: boolean,
  file = 'plan.md',
): Finding => ({
  file,
  line,
  blocking,
  summary: `summary ${line}`,
  correction: `correction ${line}`,
});

const review = (runtime: string, ...findings: Finding[]): Review => ({
  runtime,
  findings,
});

const both: Round = { number: 1, scope: 'full', runtimes: ['claude', 'codex'] };
const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

test('anchorOthers with lines keeps a target finding within its lines and moves any other onto the target', () => {
  const anchored = (file: string, line = 3) =>
    parseFindings(
      json({ findings: [{ ...finding(line, true), file }] }),
      '/w/repo',
      ['plan.md'],
      { lines: new Map([['plan.md', 3]]), anchorOthers: true },
    );

  assert.deepEqual(anchored('/w/repo/plan.md'), [finding(3, true)]);
  assert.deepEqual(anchored('./plan.md'), [finding(3, true)]);

  assert.deepEqual(anchored('./plan.md', 4), [
    {
      file: 'plan.md',
      line: 0,
      blocking: true,
      summary: './plan.md:4: summary 4',
      correction: 'correction 4',
    },
  ]);

  assert.deepEqual(anchored('/other/plan.md'), [
    {
      file: 'plan.md',
      line: 0,
      blocking: true,
      summary: '/other/plan.md:3: summary 3',
      correction: 'correction 3',
    },
  ]);
});

test('lines anchors a finding past the end of its own target, and a file outside the targets still fails without anchorOthers', () => {
  const parsed = (...findings: Finding[]) =>
    parseFindings(json({ findings }), '/w/repo', ['a.md', 'b.md'], {
      lines: new Map([
        ['a.md', 9],
        ['b.md', 3],
      ]),
    });

  assert.deepEqual(parsed(finding(5, true, 'a.md'), finding(0, true, 'b.md')), [
    finding(5, true, 'a.md'),
    finding(0, true, 'b.md'),
  ]);

  assert.deepEqual(parsed(finding(5, true, 'b.md')), [
    {
      file: 'b.md',
      line: 0,
      blocking: true,
      summary: 'b.md:5: summary 5',
      correction: 'correction 5',
    },
  ]);

  assert.deepEqual(parsed(finding(5, true, 'c.md')), {
    invalid: 'c.md is not a review target',
  });
});

test('parseFindings reads only the last json block and normalizes paths, and says why it read none', () => {
  const report = (file: string) =>
    `notes\n\n${json({ findings: [{ ...finding(3, true), file }] })}\n`;

  assert.deepEqual(parseFindings(report('./plan.md'), '/w/repo', ['plan.md']), [
    finding(3, true),
  ]);

  assert.deepEqual(
    parseFindings(report('/w/repo/plan.md'), '/w/repo', ['plan.md']),
    [finding(3, true)],
  );

  // a fence mentioned in prose isn't one, and a list item's indented fence still is
  assert.deepEqual(
    parseFindings(
      `I end with a \`\`\`json block.\n\n${json({ findings: [] })}\n`,
      '/w/repo',
      [],
    ),
    [],
  );

  assert.deepEqual(
    parseFindings(
      '- result\n\n  ```json\n  {"findings": []}\n  ```\n',
      '/w/repo',
      [],
    ),
    [],
  );

  assert.deepEqual(
    parseFindings('```json\n{"findings": []}\n````\n', '/w/repo', []),
    [],
  );

  assert.deepEqual(
    parseFindings(
      ['```an inline code span```', '', json({ findings: [] })].join('\n'),
      '/w/repo',
      [],
      { requireEnd: true },
    ),
    [],
  );

  const invalid = (report: string) => {
    const parsed = parseFindings(report, '/w/repo', ['plan.md']);
    assert.ok('invalid' in parsed, JSON.stringify(parsed));

    return parsed.invalid;
  };

  assert.equal(
    invalid(report('/other/plan.md')),
    '/other/plan.md is not a review target',
  );

  assert.equal(
    invalid('Familiar reporting failed: timeout'),
    'no closed json block',
  );

  assert.equal(
    invalid('```json\n{"findings":[]}\n```json\n{"findings": [\n'),
    'no closed json block',
  );

  assert.equal(
    invalid('````markdown\n```json\n{"findings":[]}\n```\n````\n'),
    'no closed json block',
  );

  assert.equal(
    invalid('````json\n{"findings":[]}\n```\n'),
    'no closed json block',
  );

  assert.match(
    invalid(
      `${json({ findings: [] })}\n\n\`\`\`json\n{"findings": [\n\`\`\`\n`,
    ),
    /JSON/,
  );

  assert.equal(
    invalid(`${json({ findings: [] })}\n\n\`\`\`json\n{"findings": [\n`),
    'a json block opens after the last closed one',
  );

  for (const [value, reason] of [
    [
      { findings: [], error: 'could not read the targets' },
      /^Unrecognized key: "error"$/,
    ],
    [
      { findings: [{ ...finding(-1, true), file: 'plan.md' }] },
      /^findings\.0\.line: /,
    ],
  ] as const)
    assert.match(invalid(json(value)), reason);
});

test('a completed receipt rejects a finding key outside the schema', () => {
  const receipt = {
    status: 'completed',
    runtime: 'codex',
    model: 'model-a',
    planSha256: 'a'.repeat(64),
    findings: [finding(3, true)],
  };

  assert.deepEqual(readCompletedReceipt(JSON.stringify(receipt)), receipt);

  assert.equal(
    readCompletedReceipt(
      JSON.stringify({
        ...receipt,
        findings: [{ ...finding(3, true), severity: 'high' }],
      }),
    ),
    undefined,
  );
});

test('changes counts deletions', () => {
  const tail = changes({ 'plan.md': 'a\nb\nc\nd\n' }, { 'plan.md': 'a\n' });
  assert.equal(tail.ratio, 3);
  assert.equal(tail.changed.get('plan.md'), undefined);
  const middle = changes({ 'plan.md': 'a\nb\nc\n' }, { 'plan.md': 'a\nc\n' });
  assert.equal(middle.ratio, 1 / 2);
  assert.equal(middle.changed.get('plan.md'), undefined);
  const emptied = changes({ 'plan.md': 'a\n' }, { 'plan.md': '' });
  assert.equal(emptied.ratio, Infinity);
});

test('changes maps a replacement to its added line', () => {
  const replaced = changes(
    { 'plan.md': 'a\nb\nc\n' },
    { 'plan.md': 'a\nB\nc\n' },
  );

  assert.deepEqual(replaced.changed.get('plan.md'), new Set([2]));
  assert.equal(replaced.ratio, 2 / 3);
  assert.match(replaced.diff, /^-b$/m);
  assert.match(replaced.diff, /^\+B$/m);
});

test('a quiet harness sits out the next round', () => {
  const decided = decide({
    round: both,
    reviews: [review('claude', finding(3, true)), review('codex')],
  });

  assert.ok('blockers' in decided);

  assert.deepEqual(
    afterCorrection({
      round: both,
      blockers: decided.blockers.length,
      declined: 0,
      untouched: 0,
      uncertain: 0,
      sittingOut: decided.sittingOut,
      changedDuring: true,
    }),
    {
      next: { number: 2, closing: false },
      sittingOut: [
        {
          runtime: 'codex',
          why: 'its reviewers found no blockers in round 1',
        },
      ],
    },
  );
});

test('a change in a single-harness round brings every harness back', () => {
  const round: Round = { number: 2, scope: 'diff', runtimes: ['claude'] };

  const decided = decide({
    round,
    reviews: [review('claude', finding(9, true))],
    previousChanges: new Map([['plan.md', new Set([3])]]),
  });

  assert.ok('blockers' in decided);

  assert.deepEqual(
    afterCorrection({
      round,
      blockers: 1,
      declined: 0,
      untouched: 0,
      uncertain: 0,
      sittingOut: decided.sittingOut,
      changedDuring: true,
    }),
    { next: { number: 3, closing: false }, sittingOut: [] },
  );
});

test('a quiet diff round runs one closing pass with everyone', () => {
  const round: Round = { number: 2, scope: 'diff', runtimes: ['claude'] };
  const decided = decide({ round, reviews: [review('claude')] });
  assert.deepEqual(decided, { blockers: [], sittingOut: [] });

  assert.deepEqual(
    afterCorrection({
      round,
      blockers: 0,
      declined: 0,
      untouched: 0,
      uncertain: 0,
      sittingOut: [],
      changedDuring: false,
    }),
    { next: { number: 3, closing: true }, sittingOut: [] },
  );
});

test('a quiet full pass settles', () => {
  assert.deepEqual(
    decide({
      round: both,
      reviews: [review('claude', finding(3, false)), review('codex')],
    }),
    { stop: 'settled: round 1 found no blockers in a full pass' },
  );
});

test('a single routed runtime settles on its own', () => {
  const second: Round = { number: 2, scope: 'diff', runtimes: ['claude'] };

  assert.deepEqual(
    afterCorrection({
      round: second,
      blockers: 0,
      declined: 0,
      untouched: 0,
      uncertain: 0,
      sittingOut: [],
      changedDuring: false,
    }),
    { next: { number: 3, closing: true }, sittingOut: [] },
  );

  assert.deepEqual(
    decide({
      round: { number: 3, scope: 'full', runtimes: ['claude'] },
      reviews: [review('claude')],
    }),
    { stop: 'settled: round 3 found no blockers in a full pass' },
  );
});

test('blockers in the previous corrections stop after their correction', () => {
  const round: Round = { ...both, number: 2 };

  const decided = decide({
    round,
    reviews: [review('claude', finding(3, true)), review('codex')],
    previousChanges: new Map([['plan.md', new Set([3])]]),
  });

  assert.ok('blockers' in decided);

  assert.equal(
    decided.stopAfter,
    'every blocker sat on lines corrected since the last round',
  );

  // the round an uncertain blocker forces runs with every runtime because of this
  assert.deepEqual(decided.sittingOut, []);

  assert.deepEqual(
    afterCorrection({
      round,
      blockers: 1,
      declined: 0,
      untouched: 0,
      uncertain: 0,
      sittingOut: decided.sittingOut,
      stopAfter: decided.stopAfter,
      changedDuring: true,
    }),
    {
      stop: 'every blocker sat on lines corrected since the last round',
      ok: true,
    },
  );
});

test('the regression stop needs every blocker', () => {
  const decided = decide({
    round: both,
    reviews: [
      review('claude', finding(3, true), finding(3, true, 'other.md')),
      review('codex'),
    ],
    previousChanges: new Map([['plan.md', new Set([3])]]),
  });

  assert.ok('blockers' in decided);
  assert.equal(decided.stopAfter, undefined);
});

test('deleting the line before a blocker is not a regression', () => {
  const { changed } = changes(
    { 'plan.md': 'a\nb\nc\n' },
    { 'plan.md': 'a\nc\n' },
  );

  const decided = decide({
    round: both,
    reviews: [review('claude', finding(2, true)), review('codex')],
    previousChanges: changed,
  });

  assert.ok('blockers' in decided);
  assert.equal(decided.stopAfter, undefined);
});

test('untouched keeps only blockers whose line the correction left alone', () => {
  const before = { 'plan.md': 'a\nb\nc\nd\ne\nf\ng\n', 'other.md': 'x\n' };
  // replaces 2, removes 4, inserts between 5 and 6
  const after = { 'plan.md': 'a\nB\nc\ne\nnew\nf\ng\n', 'other.md': 'x\n' };

  assert.deepEqual(
    untouched(
      [2, 3, 4, 5, 6, 7, 0].map((line) => finding(line, true)),
      before,
      after,
    ),
    { untouched: [finding(3, true), finding(7, true)], uncertain: [] },
  );

  assert.deepEqual(untouched([finding(0, true, 'other.md')], before, after), {
    untouched: [finding(0, true, 'other.md')],
    uncertain: [],
  });

  // one hunk replaces 2 with two lines, which may sit on either side of the replacement
  assert.deepEqual(
    untouched([finding(1, true), finding(3, true), finding(4, true)], before, {
      ...before,
      'plan.md': 'a\nB\nguard\nc\nd\ne\nf\ng\n',
    }),
    {
      untouched: [finding(4, true)],
      uncertain: [finding(1, true), finding(3, true)],
    },
  );
});

test('a regression stop wins over the recall', () => {
  const round: Round = { number: 2, scope: 'diff', runtimes: ['claude'] };

  const decided = decide({
    round,
    reviews: [review('claude', finding(3, true))],
    previousChanges: new Map([['plan.md', new Set([3])]]),
  });

  assert.ok('blockers' in decided);

  assert.deepEqual(
    afterCorrection({
      round,
      blockers: 1,
      declined: 0,
      untouched: 0,
      uncertain: 0,
      sittingOut: decided.sittingOut,
      stopAfter: decided.stopAfter,
      changedDuring: true,
    }),
    {
      stop: 'every blocker sat on lines corrected since the last round',
      ok: true,
    },
  );
});

test('a regression stop with an uncertain blocker goes to another round with everyone', () => {
  assert.deepEqual(
    afterCorrection({
      round: { number: 2, scope: 'diff', runtimes: ['claude'] },
      blockers: 1,
      declined: 0,
      untouched: 0,
      uncertain: 1,
      sittingOut: [],
      stopAfter: 'every blocker sat on lines corrected since the last round',
      changedDuring: true,
    }),
    { next: { number: 3, closing: false }, sittingOut: [] },
  );
});

test('blockers all declined without a change lead to a closing pass with everyone', () => {
  assert.deepEqual(
    afterCorrection({
      round: both,
      blockers: 2,
      declined: 2,
      untouched: 0,
      uncertain: 0,
      sittingOut: [{ runtime: 'codex', why: 'quiet' }],
      changedDuring: false,
    }),
    { next: { number: 2, closing: true }, sittingOut: [] },
  );
});

test('a blocker neither declined nor applied stops the loop', () => {
  assert.deepEqual(
    afterCorrection({
      round: both,
      blockers: 2,
      declined: 1,
      untouched: 1,
      uncertain: 0,
      sittingOut: [],
      changedDuring: false,
    }),
    { stop: 'the blockers were not applied', ok: false },
  );
});

test('parseDeclines maps numbers to the blockers sent and ignores anything else', () => {
  const blockers = [finding(3, true), finding(7, true)];

  assert.deepEqual(
    parseDeclines(
      `Changed nothing.\n\n${json({
        declined: [
          { blocker: 2, reason: 'line 7 is right' },
          { blocker: 3, reason: 'no such blocker' },
        ],
      })}`,
      blockers,
    ),
    [{ finding: finding(7, true), reason: 'line 7 is right' }],
  );

  assert.deepEqual(parseDeclines('Changed plan.md.', blockers), []);

  assert.deepEqual(
    parseDeclines(
      `${json({ declined: [{ blocker: 1, reason: 'line 3 is right' }] })}\n\nOn reflection I applied it.`,
      blockers,
    ),
    [],
  );

  assert.deepEqual(
    parseDeclines(json({ declined: [{ blocker: 1, reason: '' }] }), blockers),
    [],
  );

  assert.deepEqual(
    parseDeclines(
      json({ declined: [{ blocker: 1, reason: ' \n' }] }),
      blockers,
    ),
    [],
  );
});

test('unapplied blockers stop the loop', () => {
  for (const stopAfter of [undefined, 'regression'])
    assert.deepEqual(
      afterCorrection({
        round: both,
        blockers: 1,
        declined: 0,
        untouched: 1,
        uncertain: 0,
        sittingOut: [],
        ...(stopAfter ? { stopAfter } : {}),
        changedDuring: false,
      }),
      { stop: 'the blockers were not applied', ok: false },
    );
});

test('scopeFor gives round 1, closing passes and large diffs a full pass', () => {
  assert.equal(scopeFor({ number: 1, closing: false }, 0), 'full');
  assert.equal(scopeFor({ number: 4, closing: true }, 0), 'full');
  assert.equal(scopeFor({ number: 4, closing: false }, 0.6), 'full');
  assert.equal(scopeFor({ number: 4, closing: false }, 0.5), 'diff');
});

test("reviewerCommand builds each wrapper's command", () => {
  const words = (command: string) => shellWords(command)!;

  const claude = words(
    reviewerCommand({
      prefix: "'/bin/node' '/w/cli.js' '--control-dir' '/s/familiars'",
      route: {
        runtime: 'claude',
        model: 'claude-opus-5-5',
        reason: 'r',
        effort: 'medium',
      },
      name: 'review-1a2b3c4d-1-claude-0',
      reportFile: '/s/review dir/claude.md',
      briefFile: '/s/review dir/brief.md',
    }),
  );

  assert.deepEqual(claude.words, [
    '/bin/node',
    '/w/cli.js',
    '--control-dir',
    '/s/familiars',
    '--familiar-claude',
    'review-1a2b3c4d-1-claude-0',
    '--report-file',
    '/s/review dir/claude.md',
    '--lean',
    '--',
    '--model',
    'claude-opus-5-5',
    '--effort',
    'medium',
    '--tools',
    'Read',
    'Grep',
    'Glob',
    '--allowedTools',
    'Read',
    'Grep',
    'Glob',
    '--permission-prompts',
    'none',
    '--permission-mode',
    'dontAsk',
  ]);

  assert.equal(claude.rest.trim(), "< '/s/review dir/brief.md'");

  const codex = words(
    reviewerCommand({
      prefix: "'/bin/node'",
      route: {
        runtime: 'codex',
        model: 'gpt-6.1-astra',
        reason: 'r',
        effort: 'low',
      },
      name: 'n',
      reportFile: '/s/codex.md',
      briefFile: '/s/brief.md',
    }),
  );

  assert.deepEqual(codex.words.slice(1), [
    '--familiar-codex',
    'n',
    '--report-file',
    '/s/codex.md',
    '--lean',
    '--',
    '-c',
    'model="gpt-6.1-astra"',
    '-c',
    'model_reasoning_effort="low"',
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    'approval_policy="never"',
    '-c',
    'features.hooks=false',
    '-c',
    'notify=[]',
  ]);
});

test('brief carries the diff for a diff round and asks for the full text in a full pass', () => {
  const known = [{ file: 'plan.md', line: 4, message: 'em dash in prose' }];

  const diffed = brief({
    texts: {
      'plan.md': '# Plan\nalpha\n',
      'docs/b.md': 'run of ``` inside\n```\nstill b\n',
    },
    scope: 'diff',
    diff: '@@ -1 +1,2 @@\n-a\n+b\n+```\n',
    known,
    declined: [{ finding: finding(6, true), reason: 'line 6 already does it' }],
  });

  assert.match(diffed, /^- plan\.md$/m);
  assert.match(diffed, /^- docs\/b\.md$/m);
  assert.match(diffed, /^````diff\n@@ -1 \+1,2 @@\n-a\n\+b\n\+```\n````$/m);
  assert.match(diffed, /changes since the last round/);
  assert.match(diffed, /^plan\.md\n```\n# Plan\nalpha\n```$/m);

  // the longest backtick run in the text is three, so its fence is four
  assert.match(
    diffed,
    /^docs\/b\.md\n````\nrun of ``` inside\n```\nstill b\n````$/m,
  );

  assert.match(diffed, /^- plan\.md:4: em dash in prose$/m);

  assert.match(
    diffed,
    /^A finding must show that the reviewed text would mislead or slow a reader[^\n]* is not a finding\.\nMark a finding blocking only when the text would mislead or act wrongly\./m,
  );

  assert.match(
    diffed,
    /^Earlier corrections declined these blockers as false or failing the bar\. Do not file one again unless a later change makes its recorded reason no longer hold:\n- plan\.md:6: summary 6\n {2}Declined: line 6 already does it$/m,
  );

  const full = brief({
    texts: { 'plan.md': '# Plan\n' },
    scope: 'full',
    known: [],
    declined: [],
  });

  assert.match(full, /full text of every file/);
  assert.match(full, /Use line 0 for a finding about that file as a whole/);
  assert.doesNotMatch(full, /changes since the last round/);
  assert.doesNotMatch(full, /already reported/);
  assert.doesNotMatch(full, /Earlier corrections declined these blockers/);
});

test('the correction instruction carries the rules and the report carries the findings', () => {
  const { instruction, report } = correctionPrompt({
    findings: [finding(3, true), finding(8, false), finding(0, false)],
  });

  assert.match(
    instruction,
    /Blocking, numbered from 1 in the report\. Verify each one against the code it cites and apply it\. Decline one only when you verify it is false or fails this bar: A finding must show that the reviewed text would mislead or slow a reader[^\n]* is not a finding\./,
  );

  assert.match(
    instruction,
    /\{"declined":\[\{"blocker":1,"reason":"[^"]+"\}\]\}\n```$/,
  );

  assert.match(instruction, /the evidence that it is false or fails the bar/);

  assert.match(
    instruction,
    /^Non-blocking\. Decline in one line each one that fails the bar above\. Fix each other one whose change is small\./m,
  );

  assert.match(instruction, /search open and closed issues/);
  assert.doesNotMatch(instruction, /summary \d|correction \d|plan\.md/);

  assert.equal(
    report,
    [
      'Blocking:',
      '1. plan.md:3: summary 3',
      '  Correction: correction 3',
      '',
      'Non-blocking:',
      '- plan.md:8: summary 8',
      '  Correction: correction 8',
      '- plan.md: summary 0',
      '  Correction: correction 0',
    ].join('\n'),
  );

  const nonBlockingOnly = correctionPrompt({ findings: [finding(8, false)] });
  assert.doesNotMatch(nonBlockingOnly.instruction, /declined/);

  assert.match(
    nonBlockingOnly.instruction,
    /^Non-blocking\. Decline in one line each one that fails this bar: A finding must show that the reviewed text would mislead or slow a reader[^\n]* is not a finding\. Fix each other one whose change is small\./m,
  );

  assert.equal(
    nonBlockingOnly.report,
    'Non-blocking:\n- plan.md:8: summary 8\n  Correction: correction 8',
  );

  const mechanical = correctionPrompt({
    failures: [{ file: 'plan.md', line: 2, message: 'em dash in prose' }],
  });

  assert.doesNotMatch(mechanical.instruction, /em dash/);
  assert.equal(mechanical.report, '- plan.md:2: em dash in prose');
});
