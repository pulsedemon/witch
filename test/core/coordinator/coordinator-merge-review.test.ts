import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import type { ReviewBatch } from '../../../src/core/review/feedback-receipts.js';
import { callControl } from '../../../src/persistence/control.js';
import {
  branches,
  file,
  inherited,
  merged,
  review,
  source,
  sha256,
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
  assert.ok(pass.brief.includes(m.log(m.published, m.tip).toString()));
  assert.ok(pass.brief.includes('commit ' + m.fix + ' ' + m.published));
  assert.equal(pass.helper, 'export const scale = 3;\n');
  assert.equal(gh.views().length, 1);
  assert.deepEqual(gh.compared(), [`repos/o/r/compare/${m.base}...heads/base`]);
  assert.deepEqual(corrections, []);
  assert.match(result, /Independent inherited finding: .*division by zero/);
  assert.match(result, /settled after one merge review .*0 blockers sent/);

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: sha256(merged),
    'note.js': sha256(note),
  });

  assert.ok(prompt.includes('Staged commit ' + m.tip));
});

test('the same push stops after discovery if a resolution loses the base fix', async (t) => {
  const m = await push(t, '3');
  github(t, m);

  const { rounds, corrections, result, prompt } = await review(
    m,
    () => ({ findings: [{ ...inherited, blocking: true }] }),
    { files: targets },
  );

  assert.equal(rounds.length, 1);
  assert.equal(corrections.length, 1);
  assert.match(result, /left a blocker unresolved/);
  assert.doesNotMatch(prompt, /digests by|ends the review loop/);
});

test('a manual push exposes the pre-merge edit and the clean file edited during the merge', async (t) => {
  const m = await branches(t, source('main', '3'), true);
  await m.write('note.js', note);
  const fix = await m.commit('branch note');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, source('both', '3'));
  await m.write('note.js', 'changed in merge\n');
  await m.write('helper.js', 'export const scale = 4;\n');
  const tip = await m.commit('resolve and edit clean files');
  // diff3 adds the common ancestor to the conflict markers and changes the log digest
  await m.at('config', 'merge.conflictStyle', 'diff3');
  github(t, m);

  const { rounds, prompt } = await review({ ...m, tip, prefix: turn }, none, {
    files: targets + ' helper.js',
    inspect: async (cwd, brief) => {
      const dir = /Use (\S+)\/index.json for historical/.exec(brief)![1]!;

      const index = JSON.parse(
        await readFile(join(cwd, dir, 'index.json'), 'utf8'),
      );

      const prior = (id: string, name: string) =>
        index[id].find(([key]: string[]) => key === name);

      const blob = prior(fix, 'note.js')[2];
      assert.deepEqual(prior(m.published, 'note.js'), ['note.js', null, null]);
      assert.equal(await readFile(join(cwd, dir, blob), 'utf8'), note);
      assert.equal((await stat(join(cwd, dir, blob))).mode & 0o111, 0);

      assert.equal(
        prior(fix, 'helper.js')[2],
        prior(m.published, 'helper.js')[2],
      );

      assert.equal(
        await readFile(join(cwd, 'note.js'), 'utf8'),
        'changed in merge\n',
      );
    },
  });

  assert.equal(rounds.length, 1);
  assert.doesNotMatch(rounds[0]!.brief, /^-\|{7} /m);
  assert.match(rounds[0]!.brief, /\+export const scale = 4/);
  assert.match(rounds[0]!.brief, /\+changed in merge/);
  assert.ok(prompt.includes('Staged commit ' + tip));
});

test('a change beside an unchanged line over the input limit reads its text from the staged file', async (t) => {
  const m = await branches(t, source('main', '3'));
  const padding = 'x'.repeat(1024 * 1024 + 1) + '\n';
  await m.at('switch', 'base');
  await m.write('note.js', padding + 'old\n');
  await m.commit('large base note');
  await m.at('switch', 'feat/x');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, source('both', '3'));
  await m.write('note.js', padding + 'new\n');
  const tip = await m.commit('resolve label and update note');
  github(t, m);

  const { rounds, prompt } = await review({ ...m, tip, prefix: turn }, none, {
    files: targets,
    inspect: async (cwd) =>
      assert.equal(
        await readFile(join(cwd, 'note.js'), 'utf8'),
        padding + 'new\n',
      ),
  });

  assert.equal(rounds.length, 1);
  assert.ok(!rounds[0]!.brief.includes(padding));
  assert.match(rounds[0]!.brief, /-old\n\+new/);

  assert.equal(
    reviewedDigests(prompt, 'checkout')['note.js'],
    sha256(padding + 'new\n'),
  );
});

test.for([1024 * 1024 - 1000, 1024 * 1024 + 1])(
  'a %i byte change exceeds the brief or log limit before launch',
  async (size, t) => {
    const m = await push(t);
    await m.write('note.js', 'z'.repeat(size) + '\n');
    const tip = await m.commit('large edit');
    github(t, m);

    const { rounds, prompt, result } = await review({ ...m, tip }, none, {
      files: targets,
    });

    assert.deepEqual(rounds, []);
    assert.match(result, /base-merge brief too large/);

    assert.match(
      prompt,
      /merge brief exceeded the reviewer input limit.*single exact-change spell fallback/,
    );

    assert.doesNotMatch(prompt, /Staged commit|digests by/);
  },
);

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
    },
    none,
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /settled after one merge review/);
  assert.deepEqual(gh.compared(), [`repos/o/r/compare/${later}...heads/base`]);
  assert.ok(rounds[0]!.brief.includes(`commit ${tip} ${first} ${later}`));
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
  await m.at('merge', '--no-ff', '--no-edit', 'base');
  const tip = await m.head();
  const gh = github(t, m);

  const { rounds, result } = await review(
    {
      ...m,
      prefix: turn,
      tip,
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
    /GitHub does not have [0-9a-f]{40} on the first-parent history of base, so the push does not merge a revision of its base\./,
    0,
  ],
  [
    'fails the comparison',
    { comparison: new Error('compare failed') },
    /Witch could not confirm https:\/\/github\.com\/o\/r\/pull\/7 on GitHub\. The read failed: compare failed/,
    0,
  ],
  [
    'fails the pull request read',
    { pullRequest: new Error('view failed') },
    /Witch could not confirm https:\/\/github\.com\/o\/r\/pull\/7 on GitHub\. The read failed: view failed/,
    0,
  ],
  [
    'shows another head',
    { pullRequest: { headRefOid: 'c'.repeat(40) } },
    /GitHub no longer shows https:\/\/github\.com\/o\/r\/pull\/7 open at head [0-9a-f]{40} from feat\/x into base\./,
    1,
  ],
  [
    'shows another base',
    { pullRequest: { baseRefName: 'release' } },
    /GitHub no longer shows .* into base\./,
    1,
  ],
  [
    'shows another branch',
    { pullRequest: { headRefName: 'feat/y' } },
    /GitHub no longer shows .* into base\./,
    1,
  ],
  [
    'shows the pull request closed',
    { pullRequest: { state: 'CLOSED' } },
    /GitHub no longer shows .* into base\./,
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

test('a digest built from another head stops a push with the head Witch compared from', async (t) => {
  const m = await push(t);
  const gh = github(t, m);

  const { rounds, result } = await review(m, none, {
    files: targets,
    repairDigest: sha256(m.log(`${m.published}~1`, m.tip)),
  });

  assert.deepEqual(rounds, []);

  assert.ok(
    result.includes(
      `Screen the complete range again. Witch compared from published head ${m.published}, its read of the pull request when the review was requested.`,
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
    repairDigest: sha256(m.log(m.published, m.tip)),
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

test('admission binds a push only on its claimed branch with a read, live reads and a digest, outside feedback turns and ! commands', async (t) => {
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

  const request = async () => {
    const result = await callControl(binding, {
      kind: 'review-remerge',
      files: targets,
      repairHead: m.tip,
      repairDigest: sha256(m.log(m.published, m.tip)),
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
      kind: 'review-remerge',
      files: targets,
      repairHead: m.tip,
      repairDigest: sha256(m.log(m.published, m.tip)),
    });

    refusal = result.kind === 'error' ? result.message : JSON.stringify(result);
  };

  s.observe(s.blockedRead({ commit: m.published, base: 'base' }));
  await s.afterAutomatic(() => refusal !== undefined);
  assert.match(refusal!, /^Only a conflict or check repair/);
});

test.for(['breaks', 'restores'] as const)(
  'a later clean merge %s a caller of the earlier resolution',
  async (effect, t) => {
    const m = await branches(t, source('main', '3'));

    const client = (bound: number) =>
      `import { ratio } from './ratio.js';\nexport const value=1/(ratio-${bound});\n`;

    await m.at('switch', 'base');
    const before = effect === 'restores' ? client(12) : undefined;

    if (before) {
      await m.write('client.js', before);
      await m.commit('consumer on the base');
    }

    await m.at('switch', 'feat/x');
    await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
    const resolution = source('both', '1');
    await m.write(file, resolution);
    const first = await m.commit('resolve with divisor one');
    await m.at('switch', 'base');
    const current = client(effect === 'breaks' ? 12 : 10);
    await m.write('client.js', current);
    const later = await m.commit('update consumer');
    await m.at('switch', 'feat/x');
    await m.at('merge', '--no-ff', '--no-edit', 'base');
    const tip = await m.head();
    github(t, m);

    const { rounds } = await review({ ...m, prefix: turn, tip }, none, {
      inspect: async (cwd, brief) => {
        const dir = /Use (\S+)\/index.json for historical/.exec(brief)![1]!;

        const index = JSON.parse(
          await readFile(join(cwd, dir, 'index.json'), 'utf8'),
        );

        const entry = index[first].find(
          ([name]: string[]) => name === 'client.js',
        );

        if (before)
          assert.equal(
            await readFile(join(cwd, dir, entry[2]), 'utf8'),
            before,
          );
        else assert.deepEqual(entry, ['client.js', null, null]);

        assert.equal(await readFile(join(cwd, 'client.js'), 'utf8'), current);
        assert.equal(await readFile(join(cwd, file), 'utf8'), resolution);
        assert.ok(brief.includes(`commit ${tip} ${first} ${later}`));
        assert.doesNotMatch(brief, /diff --git a\/client.js/);
      },
    });

    assert.equal(rounds.length, 1);
    assert.match(rounds[0]!.brief, /dependencies added by later clean merges/);

    assert.match(
      rounds[0]!.brief,
      /proven resolved in the candidate is history only/,
    );
  },
);
