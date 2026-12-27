import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyPatch, parsePatch, reversePatch } from 'diff';
import { test, vi, type TestContext } from 'vitest';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import type { ReviewBatch } from '../../../src/core/review/feedback-receipts.js';
import { callControl } from '../../../src/persistence/control.js';
import {
  branches,
  file,
  inherited,
  merge,
  merged,
  review,
  source,
} from '../../fixtures/conflict-review.js';
import { blockedPrefix } from '../../fixtures/pr-repair.js';
import { repositoryRead, view } from '../../fixtures/repository.js';
import { reviewedDigests } from '../../fixtures/review-harness.js';

type Branches = Awaited<ReturnType<typeof branches>>;

const turn = 'push the fix';
const note = 'export const note = "fixed";\n';
const targets = `${file} note.js`;

async function push(t: TestContext, baseDivisor = '0 + 0') {
  const m = await branches(t, source('main', baseDivisor));
  await m.write('note.js', note);
  const fix = await m.commit('fix the note');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, merged);
  const tip = await m.commit('resolve label');

  return {
    ...m,
    prefix: turn,
    fix,
    tip,
    outgoingPatch: await m.patch(m.published, tip),
    repairContext:
      (await m.compare('first-parent', fix, tip)) +
      (await m.compare('merged-base', m.base, tip)),
  };
}

type Answer = object | Error;

/** wires a real watch over a stubbed `gh` as the session's live reads, and returns the `gh` calls it makes and the rereads asked of it after the confirming read. */
function github(
  t: TestContext,
  m: Branches,
  {
    pullRequest = {},
    comparison = { behind: 0, ahead: 0, commits: [] },
  }: { pullRequest?: Answer; comparison?: Answer } = {},
) {
  const { url } = m.s.pullRequest();
  const calls: string[][] = [];
  let confirming = () => {};

  const answer = (value: Answer) => {
    if (value instanceof Error) throw value;

    return value;
  };

  const watch = new RepositoryWatch('/work', async (command, args) => {
    if (command !== 'gh') return { stdout: '# branch.head feat/x\n' };

    if (args.includes('graphql')) throw new Error('configuration unavailable');

    calls.push(args);

    if (args[2] === url) confirming();

    if (args[0] === 'api')
      return {
        stdout: args[3]!.includes('/compare/')
          ? JSON.stringify(answer(comparison))
          : 'f00\n',
      };

    return {
      stdout: view({
        number: 7,
        url,
        state: 'OPEN',
        headRefName: 'feat/x',
        headRefOid: m.published,
        baseRefName: 'base',
        statusCheckRollup: [],
        // the watch also reads its own branch, which is not the read under test
        ...(args[2] === url ? answer(pullRequest) : {}),
      }),
    };
  });

  t.onTestFinished(() => watch.close());
  m.s.c.repair.setLive(watch);
  const reread = vi.spyOn(watch, 'refreshPullRequest');
  // the watch asks for its own reads when its status changes, as on its first read
  confirming = () => reread.mockClear();

  return {
    views: () => calls.filter((args) => args[2] === url),
    rereads: () => reread.mock.calls.length,
    compared: () =>
      calls.flatMap(([command, , , path]) =>
        command === 'api' && path!.includes('/compare/') ? [path] : [],
      ),
  };
}

const none = () => ({ findings: [] });

test('an ordinary push of a fix and a base merge settles a defect the base already had', async (t) => {
  const m = await push(t);
  const gh = github(t, m);

  const { rounds, corrections, result, prompt } = await review(
    m,
    (brief) => ({
      findings: brief.includes('-const divisor = 0 + 0;')
        ? [inherited]
        : [{ ...inherited, blocking: true }],
    }),
    { files: targets },
  );

  assert.equal(rounds.length, 1);
  const pass = rounds[0]!;
  assert.deepEqual(pass.targets, [file, 'note.js']);
  assert.ok(pass.brief.includes(m.outgoingPatch));
  assert.ok(pass.brief.includes(m.repairContext));
  assert.equal(pass.helper, 'export const scale = 3;\n');

  assert.match(
    pass.brief,
    /first-parent compares a commit with its first parent: the branch's own change, or for a merge what that merge brought in\./,
  );

  assert.equal(gh.views().length, 1);
  assert.deepEqual(gh.compared(), [`repos/o/r/compare/${m.base}...heads/base`]);
  assert.deepEqual(corrections, []);
  assert.match(result, /Inherited from the merged base: .*division by zero/);
  assert.match(result, /settled: round 1 .*0 blockers sent/);

  const digest = (text: string) =>
    createHash('sha256').update(text).digest('hex');

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: digest(merged),
    'note.js': digest(note),
  });

  assert.match(
    prompt,
    new RegExp(`outside the targets from commit ${m.tip}\\.`),
  );
});

test('the same push blocks when the merge turns a safe base value into the defect', async (t) => {
  const m = await push(t, '1 + 1');
  github(t, m);

  const { rounds, corrections, result } = await review(
    m,
    (brief) => ({
      findings: [
        { ...inherited, blocking: brief.includes('-const divisor = 1 + 1;') },
      ],
    }),
    { files: targets },
  );

  assert.equal(rounds.length, 1);
  assert.equal(corrections.length, 1);

  assert.match(
    corrections[0]!.familiarReports!.join('\n'),
    /1\. ratio.js:7: division by zero/,
  );

  assert.match(result, /the blockers were not applied/);
  assert.doesNotMatch(result, /Inherited from the merged base/);
});

test('both passes recover a fix the merge discarded even when the patch exceeds the limit', async (t) => {
  const m = await branches(t, source('main', '0 + 0'), true);
  await m.at('switch', 'base');

  await m.write(
    'helper.js',
    (await m.at('show', 'HEAD:helper.js')).replace(
      'scale = 3;',
      'scale = 4;\nexport const broken = 1 / 0;',
    ),
  );

  const base = await m.commit('change the scale and add a broken export');
  await m.at('switch', 'feat/x');
  const fixed = source('fixed', '4');
  await m.write(file, fixed);
  const fix = await m.commit('fix the divisor');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, merged);
  const tip = await m.commit('drop the fix');
  const outgoingPatch = await m.patch(m.published, tip);

  const repairContext =
    (await m.compare('first-parent', m.published, fix)) +
    (await m.compare('first-parent', fix, tip)) +
    (await m.compare('merged-base', base, tip));

  assert.ok(Buffer.byteLength(outgoingPatch) > 512 * 1024);
  assert.ok(Buffer.byteLength(repairContext) < 512 * 1024);
  const gh = github(t, m);
  const corrected = source('both', '4');

  const { rounds, corrections, result, prompt } = await review(
    { ...m, prefix: turn, tip, outgoingPatch, repairContext },
    (_, round) =>
      round === 1
        ? {
            findings: [
              {
                ...inherited,
                line: 0,
                summary: 'helper.js:3 divides by zero',
                inherited: 'the base adds broken without any branch input',
              },
              {
                file,
                line: 6,
                blocking: true,
                summary: 'merge dropped divisor 4',
                correction: 'restore 4',
              },
            ],
          }
        : {
            findings: [],
            verdicts: [
              { blocker: 1, verdict: 'resolved', evidence: 'divisor restored' },
            ],
          },
    { outgoingPatch: null, correct: corrected },
  );

  assert.equal(rounds.length, 2);

  for (const { brief, prepared } of rounds) {
    assert.ok(brief.includes(repairContext));
    assert.doesNotMatch(brief, /Outgoing patch supplied/);

    assert.match(
      brief,
      /For intermediate version reconstruction only, read the exact blob from the staged file/,
    );

    assert.match(
      brief,
      /Review each intermediate target version .*Reverse the later first-parent diffs, newest first/,
    );

    assert.match(
      brief,
      /intermediate or inherited finding without a current target line, use line 0 of the first target/,
    );

    const diff = new RegExp(
      `^first-parent ${fix} ${tip}\\n([\\s\\S]+?)^merged-base `,
      'm',
    ).exec(brief)?.[1];

    assert.ok(diff);
    const patch = parsePatch(diff).find((p) => p.newFileName === `b/${file}`);
    assert.ok(patch);
    assert.equal(prepared, merged);
    assert.equal(applyPatch(prepared, reversePatch(patch)), fixed);
  }

  assert.deepEqual(gh.compared(), [`repos/o/r/compare/${base}...heads/base`]);

  assert.match(
    corrections[0]!.familiarReports!.join('\n'),
    /merge dropped divisor 4/,
  );

  assert.match(
    result,
    /Inherited from the merged base: .*helper.js:3 divides by zero/,
  );

  assert.match(result, /settled: round 2/);
  assert.ok(prompt.includes(`outside the targets from commit ${tip}.`));

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: createHash('sha256').update(corrected).digest('hex'),
  });
});

test('a push must supply a patch that fits even with complete comparisons', async (t) => {
  const m = await push(t);
  const gh = github(t, m);

  const repairContext =
    (await m.compare('first-parent', m.published, m.fix)) + m.repairContext;

  const { rounds, result } = await review(m, none, {
    files: targets,
    outgoingPatch: null,
    repairContext,
  });

  assert.deepEqual(rounds, []);
  assert.match(result, /must include --outgoing when the patch fits/);
  assert.deepEqual(gh.views(), []);
});

test('a push without a patch stops before sending an oversized brief and requires a spell', async (t) => {
  const padding = '// ' + 'x'.repeat(540 * 1024) + '\n';
  const m = await branches(t, padding + source('main', '0 + 0'));
  const initial = padding + '\n\n\n\n' + note;
  await m.write(file, padding + source('feature', '2'));
  await m.write('note.js', initial);
  const published = await m.commit('publish large files');
  await m.at('switch', 'base');
  await m.write('note.js', initial);
  const base = await m.commit('same note on base');
  await m.at('switch', 'feat/x');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, padding + merged);
  await m.write('note.js', initial.replace('fixed', 'merged'));
  const tip = await m.commit('resolve label and edit note');
  const outgoingPatch = await m.patch(published, tip);

  const repairContext =
    (await m.compare('first-parent', published, tip)) +
    (await m.compare('merged-base', base, tip));

  assert.ok(Buffer.byteLength(outgoingPatch) > 512 * 1024);
  assert.ok(Buffer.byteLength(repairContext) < 512 * 1024);

  const change = {
    ...m,
    prefix: turn,
    base,
    published,
    tip,
    outgoingPatch,
    repairContext,
  };

  github(t, change);

  const { rounds, result, prompt } = await review(change, none, {
    files: targets,
    outgoingPatch: null,
  });

  assert.equal(rounds.length, 0);
  assert.match(result, /base-merge brief too large/);

  assert.match(
    prompt,
    /base-merge brief without --outgoing exceeds the reviewer input limit.*authorizes no push.*exact-change spell/,
  );
});

test('an oversized verification brief retains discovery blockers', async (t) => {
  const m = await merge(t, '0 + 0', true);
  github(t, m);

  const { rounds, result, prompt } = await review(
    { ...m, prefix: turn },
    () => ({
      findings: [
        {
          file,
          line: 6,
          blocking: true,
          summary: 'restore the divisor',
          correction: 'set the divisor to 4',
        },
      ],
    }),
    {
      outgoingPatch: null,
      repairContext:
        (await m.compare('first-parent', m.published, m.tip)) + m.repairContext,
      correct: source('both', '4') + '// ' + 'x'.repeat(540 * 1024) + '\n',
    },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /base-merge brief too large/);
  assert.match(result, /restore the divisor/);
  assert.match(prompt, /exact-change spell fallback/);
});

test('a push without a patch needs the comparison from the published head', async (t) => {
  const m = await push(t);
  const gh = github(t, m);

  const { rounds, result } = await review(m, none, {
    files: targets,
    outgoingPatch: null,
  });

  assert.deepEqual(rounds, []);
  assert.match(result, /comparison is missing or out of order/);
  assert.deepEqual(gh.views(), []);
});

test('a push that merges two tips of its base is reviewed on GitHub confirming the later one', async (t) => {
  const m = await branches(t, source('main', '0 + 0'));
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, merged);
  const first = await m.commit('resolve label');
  await m.at('switch', 'base');
  await m.write('later.js', 'export const later = 1;\n');
  const later = await m.commit('advance the base');
  await m.at('switch', 'feat/x');
  await m.at('merge', '--no-ff', '--no-edit', 'base');
  const tip = await m.head();
  const gh = github(t, m);

  const { rounds, result } = await review(
    {
      ...m,
      prefix: turn,
      tip,
      outgoingPatch: await m.patch(m.published, tip),
      repairContext:
        (await m.compare('merged-base', m.base, first)) +
        (await m.compare('first-parent', first, tip)) +
        (await m.compare('merged-base', later, tip)),
    },
    none,
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /settled: round 1/);
  assert.deepEqual(gh.compared(), [`repos/o/r/compare/${later}...heads/base`]);
});

test('a push that merges a topic branch before the base that merged it stops before reviewers launch', async (t) => {
  const m = await branches(t, source('original', '0 + 0'));
  await m.at('switch', '-c', 'topic', 'base~1');
  await m.write('topic.js', 'export const topic = 1;\n');
  const topic = await m.commit('topic work');
  await m.at('switch', 'base');
  await m.at('merge', '--no-ff', '--no-edit', 'topic');
  const base = await m.head();
  await m.at('switch', 'feat/x');
  await m.at('merge', '--no-ff', '--no-edit', 'topic');
  const first = await m.head();
  await m.at('merge', '--no-ff', '--no-edit', 'base');
  const tip = await m.head();
  const gh = github(t, m);

  const { rounds, result } = await review(
    {
      ...m,
      prefix: turn,
      tip,
      outgoingPatch: await m.patch(m.published, tip),
      repairContext:
        (await m.compare('merged-base', topic, first)) +
        (await m.compare('first-parent', first, tip)) +
        (await m.compare('merged-base', base, tip)),
    },
    none,
  );

  assert.deepEqual(rounds, []);

  assert.ok(
    result.includes(
      `The push merges ${topic}, which is not on the first-parent history of the last merged commit ${base}. Witch compared from published head ${m.published}, its read of the pull request when the review was requested.`,
    ),
    result,
  );

  assert.deepEqual(gh.compared(), []);
});

test.for([
  [
    'answers that the merged commit is behind the base',
    { comparison: { behind: 1, ahead: 0, commits: [] } },
    /GitHub does not have [0-9a-f]{40} on the first-parent history of base, so the push does not merge a revision of its base\. Apply the rest of the push review rule to this push as for any other\./,
    0,
  ],
  [
    'fails the comparison',
    { comparison: new Error('compare failed') },
    /Witch could not confirm https:\/\/github\.com\/o\/r\/pull\/7 on GitHub\. Apply the rest of the push review rule to this push as for any other\. The read failed: compare failed/,
    0,
  ],
  [
    'fails the pull request read',
    { pullRequest: new Error('view failed') },
    /Witch could not confirm https:\/\/github\.com\/o\/r\/pull\/7 on GitHub\. Apply the rest of the push review rule to this push as for any other\. The read failed: view failed/,
    0,
  ],
  [
    'shows another head',
    { pullRequest: { headRefOid: 'c'.repeat(40) } },
    /GitHub no longer shows https:\/\/github\.com\/o\/r\/pull\/7 open at head [0-9a-f]{40} from feat\/x into base\. Apply the rest of the push review rule to this push as for any other\./,
    1,
  ],
  [
    'shows another base',
    { pullRequest: { baseRefName: 'release' } },
    /GitHub no longer shows .* into base\. Apply the rest of the push review rule/,
    1,
  ],
  [
    'shows another branch',
    { pullRequest: { headRefName: 'feat/y' } },
    /GitHub no longer shows .* into base\. Apply the rest of the push review rule/,
    1,
  ],
  [
    'shows the pull request closed',
    { pullRequest: { state: 'CLOSED' } },
    /GitHub no longer shows .* into base\. Apply the rest of the push review rule/,
    1,
  ],
] as const)(
  'a push stops before reviewers launch when GitHub %s',
  async ([, answers, reason, rereads], t) => {
    const m = await push(t);
    const gh = github(t, m, answers);
    const { rounds, result } = await review(m, none, { files: targets });
    assert.deepEqual(rounds, []);
    assert.match(result, reason);
    // a later request after a mismatch binds to the watch's next read
    assert.equal(gh.rereads(), rereads);
  },
);

test('a push without a merge of its base stops before reviewers launch', async (t) => {
  const m = await branches(t, source('main', '0 + 0'));
  await m.write('note.js', note);
  const tip = await m.commit('fix the note');
  const gh = github(t, m);

  const { rounds, result } = await review(
    {
      ...m,
      prefix: turn,
      tip,
      outgoingPatch: await m.patch(m.published, tip),
      repairContext: await m.compare('first-parent', m.published, tip),
    },
    none,
    { files: 'note.js' },
  );

  assert.deepEqual(rounds, []);

  assert.ok(
    result.includes(
      `The push must hold a two-parent merge on a first-parent history from the published head. Witch compared from published head ${m.published}, its read of the pull request when the review was requested.`,
    ),
    result,
  );

  assert.deepEqual(gh.views(), []);
});

test('a patch built from another head stops a push with the head Witch compared from', async (t) => {
  const m = await push(t);
  const gh = github(t, m);

  const { rounds, result } = await review(m, none, {
    files: targets,
    outgoingPatch: await m.patch(`${m.published}~1`, m.tip),
  });

  assert.deepEqual(rounds, []);

  assert.ok(
    result.includes(
      `does not match Git. Witch compared from published head ${m.published}, its read of the pull request when the review was requested.`,
    ),
    result,
  );

  assert.deepEqual(gh.views(), []);
});

test('a push stops before reviewers launch when the checkout lacks the head Witch read', async (t) => {
  const m = await push(t);
  const gh = github(t, m);
  const published = 'c'.repeat(40);

  const { rounds, result } = await review({ ...m, published }, none, {
    files: targets,
  });

  assert.deepEqual(rounds, []);

  assert.ok(
    result.includes(
      `The checkout does not have the published head. Witch compared from published head ${published}, its read of the pull request when the review was requested.`,
    ),
    result,
  );

  assert.deepEqual(gh.views(), []);
});

test("a checkout that left the pull request's branch before Witch read the switch stops the push review", async (t) => {
  const m = await push(t);
  github(t, m);
  await m.at('switch', '-c', 'elsewhere');
  const { rounds, result } = await review(m, none, { files: targets });
  assert.deepEqual(rounds, []);

  assert.match(
    result,
    /The request's checkout was not on the pull request's branch\. Request a fresh review\./,
  );
});

test('admission binds a push only on its claimed branch with a read, live reads and complete comparisons, outside feedback turns and ! commands', async (t) => {
  const m = await push(t);
  const { s } = m;
  const binding = await s.x.binding();

  const read = s.read({
    commit: m.published,
    base: 'base',
    mergeable: 'MERGEABLE',
  });

  const refusals: Record<string, string> = {};
  let running = false;

  const request = async (inputs: object = {}) => {
    const result = await callControl(binding, {
      kind: 'review-repair',
      files: targets,
      repairHead: m.tip,
      repairContext: m.repairContext,
      outgoingPatch: m.outgoingPatch,
      ...inputs,
    });

    return result.kind === 'error' ? result.message : JSON.stringify(result);
  };

  s.x.a.onSend = async (prompt) => {
    if (prompt !== turn) return;

    s.observe(read);
    refusals.live = await request();
    github(t, m);
    s.observe({ ...read, branch: 'elsewhere' });
    refusals.branch = await request();
    s.observe(repositoryRead());
    refusals.read = await request();
    s.observe(read);
    refusals.context = await request({ repairContext: undefined });

    const feedback = vi
      .spyOn(s.c.feedback, 'reviewRequester')
      .mockReturnValue({} as ReviewBatch);

    refusals.feedback = await request();
    feedback.mockRestore();

    // every binding condition holds here, so only the running command refuses this one
    Object.defineProperty(s.x.a.sessions.at(-1)!.session, 'shellRunning', {
      get: () => running,
    });

    running = true;
    refusals.shell = await request();
    running = false;
  };

  await s.c.send(turn);
  const { shell, ...unbound } = refusals;

  assert.deepEqual(Object.keys(unbound), [
    'live',
    'branch',
    'read',
    'context',
    'feedback',
  ]);

  for (const [missing, refusal] of Object.entries(unbound))
    assert.match(refusal, /^Only a conflict or check repair/, missing);

  assert.match(shell!, /Wait for the running ! command/);
});

test('a blocked-merge repair cannot bind the push an ordinary turn could', async (t) => {
  const m = await push(t);
  const { s } = m;
  github(t, m);
  const binding = await s.x.binding();
  let refusal: string | undefined;

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(blockedPrefix)) return;

    const result = await callControl(binding, {
      kind: 'review-repair',
      files: targets,
      repairHead: m.tip,
      repairContext: m.repairContext,
      outgoingPatch: m.outgoingPatch,
    });

    refusal = result.kind === 'error' ? result.message : JSON.stringify(result);
  };

  s.observe(s.blockedRead({ commit: m.published, base: 'base' }));
  await s.afterAutomatic(() => refusal !== undefined);
  assert.match(refusal!, /^Only a conflict or check repair/);
});
