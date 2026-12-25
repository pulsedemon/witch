import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { applyPatch, parsePatch, reversePatch } from 'diff';
import { test, vi, type TestContext } from 'vitest';
import {
  repairContinuation,
  repairInstruction,
} from '../../../src/core/repository/pr-repair.js';
import * as expanded from '../../../src/core/review/expanded-review.js';
import type { FileReview, Finding } from '../../../src/core/review/review.js';
import { callControl } from '../../../src/persistence/control.js';
import { git } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { identity } from '../../fixtures/git.js';
import {
  blockedPrefix,
  checkPrefix,
  failing,
  repairPrefix,
  setup,
} from '../../fixtures/pr-repair.js';
import {
  claudeRoute,
  codexRoute,
  follow,
  resolved,
  reviewedDigests,
} from '../../fixtures/review-harness.js';
import { pullRequest } from '../../fixtures/repository.js';
import { scratch } from '../../fixtures/scratch.js';

const file = 'ratio.js';
const ref = 'refs/heads/feat/x';

const source = (label: string, divisor: string) =>
  `const label = "${label}";\n\n\n\n\nconst divisor = ${divisor};\nexport const ratio = 12 / divisor;\n`;

const merged = source('both', '0');

const inherited: Finding = {
  file,
  line: 7,
  blocking: false,
  summary: 'division by zero',
  correction: 'guard the divisor',
  inherited:
    'the merged base already divides by 0 + 0 independently of the label',
};

const label: Finding = {
  file,
  line: 1,
  blocking: false,
  summary: 'stale label',
  correction: 'use the combined label',
};

async function branches(t: TestContext, baseText: string, large = false) {
  const s = await setup(t);

  const at = async (...args: string[]) =>
    (await git('-C', s.cwd, ...identity, ...args)).stdout;

  const write = (name: string, text: string) =>
    writeFile(join(s.cwd, name), text);

  const head = async () => (await at('rev-parse', 'HEAD')).trim();

  const commit = async (message: string) => {
    await at('add', '.');
    await at('commit', '-m', message);

    return head();
  };

  const padding = large ? '// ' + 'x'.repeat(512 * 1024) + '\n' : '';

  const client = (limit: number) =>
    `import { scale } from "./helper.js";\nconst limit = ${limit};\nexport const result = 12 / (scale - limit);\n`;

  if (large) await write('client.js', client(2));

  await write('helper.js', padding + 'export const scale = 1;\n');
  await write(file, source('original', '2'));
  await commit('common ancestor');
  await at('branch', 'base');

  if (large) await write('client.js', client(3));

  await write(file, source('feature', '2'));
  const published = await commit('feature label');
  await at('switch', 'base');
  await write(file, baseText);
  await write('helper.js', padding + 'export const scale = 3;\n');
  const base = await commit('change divisor on base');
  await at('switch', 'feat/x');

  const patch = (from: string, to: string, ...options: string[]) =>
    at(
      '--no-replace-objects',
      'diff',
      '--patch',
      '--text',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--ignore-submodules=none',
      '--no-relative',
      ...options,
      from,
      to,
      '--',
    );

  const compare = async (role: string, from: string, to: string) =>
    `${role} ${from} ${to}\n${await patch(from, to, '--unified=0')}`;

  return { s, at, write, head, commit, patch, compare, base, published };
}

async function merge(t: TestContext, baseDivisor = '0 + 0', large = false) {
  const m = await branches(t, source('main', baseDivisor), large);
  const { at, write, commit } = m;
  await assert.rejects(at('merge', '--no-edit', 'base'), { code: 1 });
  assert.equal(await at('diff', '--name-only', '--diff-filter=U'), file + '\n');
  await write(file, merged);
  const tip = await commit('resolve label');

  return {
    ...m,
    prefix: repairPrefix,
    tip,
    outgoingPatch: await m.patch(m.published, tip),
    repairContext: await m.compare('merged-base', m.base, tip),
  };
}

async function checkMerge(
  t: TestContext,
  baseDivisor: string,
  fixed: string,
  mergeFirst = true,
) {
  const m = await branches(t, source('original', baseDivisor));
  const { at, write, head, commit, patch, compare, base, published } = m;

  if (mergeFirst) await at('merge', '--no-ff', '--no-edit', base);

  const parent = await head();
  await write(file, fixed);
  const tip = await commit('fix the check');

  return {
    ...m,
    prefix: checkPrefix,
    tip,
    outgoingPatch: await patch(published, tip),
    repairContext: mergeFirst
      ? (await compare('merged-base', base, parent)) +
        (await compare('first-parent', parent, tip)) +
        (await compare('latest-base', base, tip))
      : await compare('first-parent', published, tip),
  };
}

type Merge = Awaited<ReturnType<typeof merge>>;

type Report = { findings: Finding[]; verdicts?: FileReview['verdicts'] };

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```';

async function review(
  m: Merge,
  report: (brief: string, round: number) => Report | Promise<Report>,
  {
    files = file,
    repairHead = m.tip,
    repairContext = m.repairContext,
    outgoingPatch = m.outgoingPatch,
    correct,
    declined,
    reply,
    failRound,
    drift,
  }: {
    files?: string;
    repairHead?: string;
    repairContext?: string | null;
    outgoingPatch?: string | null;
    correct?: string;
    declined?: string;
    reply?: string;
    failRound?: 1 | 2;
    drift?: string;
  } = {},
) {
  const { s, write } = m;

  const rounds: {
    brief: string;
    prepared: string;
    helper: string;
    targets?: readonly string[];
    blockers?: number;
  }[] = [];

  s.x.coordination.router = async () => ({
    kind: 'route',
    routes:
      failRound === rounds.length + 1
        ? [claudeRoute, codexRoute]
        : [claudeRoute],
  });

  s.c.reviewers.run = async ({
    cwd,
    reviewers,
    targets,
    verificationBlockers,
  }) => {
    const path = /< '([^']+)'$/.exec(reviewers[0]!.command)![1]!;
    const brief = await readFile(path, 'utf8');

    rounds.push({
      brief,
      prepared: await readFile(join(cwd, file), 'utf8'),
      helper: await readFile(join(cwd, 'helper.js'), 'utf8'),
      targets,
      blockers: verificationBlockers,
    });

    const answer = await report(brief, rounds.length);

    return reviewers.map((reviewer, index) =>
      index === 0
        ? {
            code: 0,
            status: 'completed',
            model: reviewer.route!.model,
            report: json(answer),
          }
        : {
            code: 1,
            status: 'failed',
            model: reviewer.route!.model,
            report: 'second reviewer failed',
          },
    );
  };

  s.x.a.reply = (prompt) => {
    if (!prompt.startsWith('Witch review:')) return;

    if (reply !== undefined) return reply;

    if (correct === undefined) return json({ declined: [], screened: {} });

    return json({
      declined: [],
      screened: { [files]: createHash('sha256').update(correct).digest('hex') },
    });
  };

  const binding = await s.x.binding();
  const inputs = s.x.a.inputs;
  const continuation = () => inputs.find((i) => i.prompt.startsWith(follow));
  const helper = await readFile(join(s.cwd, 'helper.js'), 'utf8');

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(m.prefix)) {
      const result = await callControl(binding, {
        kind: 'review-repair',
        files,
        declined,
        repairHead,
        repairContext: repairContext ?? undefined,
        outgoingPatch: outgoingPatch ?? undefined,
      });

      assert.equal(result.kind, 'review', JSON.stringify(result));
      await write('helper.js', 'temporary edit\n');

      if (drift) await write(file, drift);
    } else if (prompt.startsWith('Witch review:') && correct !== undefined) {
      await write(files, correct);
    } else if (prompt.startsWith(follow)) await write('helper.js', helper);
  };

  const fields = { commit: m.published, base: 'base' };
  s.observe(m.prefix === checkPrefix ? failing(s, fields) : s.read(fields));

  await when(
    s.c,
    () =>
      !!s.c.snapshot.error ||
      (s.c.snapshot.phase === 'idle' &&
        !s.c.snapshot.automatic &&
        !!continuation()),
  );

  assert.ifError(s.c.snapshot.error);
  const outcome = continuation()!;

  const corrections = inputs.filter((i) =>
    i.prompt.startsWith('Witch review:'),
  );

  return {
    rounds,
    corrections,
    prompt: outcome.prompt,
    result: outcome.familiarReports!.join('\n'),
  };
}

test('repair links see only regular files and their directories in the screened commit', async (t) => {
  const m = await merge(t);
  const path = (name: string) => join(m.s.cwd, name);
  await mkdir(path('docs'));
  await mkdir(path('hidden'));
  await m.write('docs/guide.md', '# Guide\n');
  await symlink('missing', path('alias'));
  await symlink('missing', path('hidden/alias'));

  await m.write(
    'plan.md',
    '[guide](docs/guide.md#guide)\n[folder](docs)\n[alias](alias)\n[module](module)\n[hidden](hidden)\n`alias:1`\n',
  );

  await m.at('add', '.');

  await m.at(
    'update-index',
    '--add',
    '--cacheinfo',
    '160000,' + m.published + ',module',
  );

  await m.at('commit', '-qm', 'add local references');
  await m.write('docs/guide.md', '# Only on disk\n');

  const { rounds, result } = await review(m, () => ({ findings: [] }), {
    files: 'plan.md',
    repairHead: await m.head(),
    repairContext: null,
    outgoingPatch: null,
  });

  assert.equal(rounds.length, 1);
  const { brief } = rounds[0]!;
  assert.match(brief, /link target alias is not a regular file/);
  assert.match(brief, /link target module is not a regular file/);
  assert.match(brief, /link target hidden does not exist/);
  assert.match(brief, /citation target alias is not a regular file/);
  assert.match(result, /4 mechanical failures remain/);
});

test.for(['HEAD^{tree}', 'HEAD:plan.md', 'HEAD:guide.md'])(
  'a missing %s stops a repair with a staging refusal before reviewer launch',
  async (revision, t) => {
    const m = await merge(t);
    await m.write('plan.md', '[Guide](guide.md#guide)\n');
    await m.write('guide.md', '# Guide\n');
    const repairHead = await m.commit('add linked guide');
    const oid = (await m.at('rev-parse', revision)).trim();

    await rename(
      join(m.s.cwd, '.git/objects', oid.slice(0, 2), oid.slice(2)),
      join(m.s.cwd, 'parked-object'),
    );

    // without comparisons, the first read of the missing object belongs to staging
    const { rounds, corrections, result, prompt } = await review(
      m,
      () => ({ findings: [] }),
      {
        files: 'plan.md',
        repairHead,
        repairContext: null,
        outgoingPatch: null,
      },
    );

    assert.deepEqual(rounds, []);
    assert.deepEqual(corrections, []);
    assert.match(prompt, /could not stage .* spell review/);

    assert.match(
      result,
      /committed review context could not (?:read|be staged)/,
    );
  },
);

test('a context object lost after reviewers launch stops a repair without a spell fallback', async (t) => {
  const m = await merge(t);
  await m.write('plan.md', '[Guide](guide.md#guide)\n');
  await m.write('guide.md', '# Guide\n');
  const repairHead = await m.commit('add linked guide');
  const oid = (await m.at('rev-parse', 'HEAD:guide.md')).trim();
  const object = join(m.s.cwd, '.git/objects', oid.slice(0, 2), oid.slice(2));

  const { rounds, result, prompt } = await review(
    m,
    async () => {
      await rename(object, join(m.s.cwd, 'parked-object'));

      return { findings: [] };
    },
    { files: 'plan.md', repairHead, repairContext: null, outgoingPatch: null },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /committed review context could not read guide\.md/);
  assert.doesNotMatch(prompt, /could not stage/);
});

test('a context object lost before verification launches stops it with the spell fallback', async (t) => {
  const m = await merge(t);
  await m.write('plan.md', '[Guide](guide.md#guide)\n');
  await m.write('guide.md', '# Guide\n');
  const repairHead = await m.commit('add linked guide');
  const oid = (await m.at('rev-parse', 'HEAD:guide.md')).trim();
  const object = join(m.s.cwd, '.git/objects', oid.slice(0, 2), oid.slice(2));

  const { rounds, result, prompt } = await review(
    m,
    async () => {
      await rename(object, join(m.s.cwd, 'parked-object'));

      return { findings: [{ ...label, file: 'plan.md', blocking: true }] };
    },
    {
      files: 'plan.md',
      repairHead,
      repairContext: null,
      outgoingPatch: null,
      correct: '[Guide](guide.md#guide) again\n',
    },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /committed review context could not read guide\.md/);
  assert.match(prompt, /could not stage .* spell review/);
});

test('a repair whose checkout target differs from its screened commit gets no spell fallback', async (t) => {
  const m = await merge(t);
  await m.write('plan.md', '# Plan\n');
  const repairHead = await m.commit('add plan');
  await m.write('plan.md', '# Edited after screening\n');

  const { rounds, result, prompt } = await review(m, () => ({ findings: [] }), {
    files: 'plan.md',
    repairHead,
    repairContext: null,
    outgoingPatch: null,
  });

  assert.deepEqual(rounds, []);
  assert.match(result, /reviewed bytes do not match the prepared commit/);
  assert.doesNotMatch(prompt, /could not stage/);
});

test('both check repair turns guard base merges, publish in one push and select review by the first outgoing commit', () => {
  const repair = {
    owner: 'o',
    claim: 'c',
    pullRequest: pullRequest({ base: 'release' }),
    failed: [{ name: 'verify' }],
  };

  const initial = repairInstruction(repair);
  const continuation = repairContinuation(repair);

  const mergeFirst =
    /Make the first required merge of release before editing or committing any fix\. Commit fixes separately after it\./;

  assert.match(initial, mergeFirst);
  assert.doesNotMatch(continuation, mergeFirst);

  for (const prompt of [initial, continuation]) {
    const [beforeReview] = prompt.split('If it merges release,');
    assert.doesNotMatch(beforeReview!, /Pass --repair-head|--repair-context/);
    assert.doesNotMatch(prompt, /base merges without conflict edits/);
    let previous = -1;

    for (const step of [
      /Finish the repair's checks in the foreground and request any required \/review before this turn ends\./,
      /If reruns alone settle the checks, do not merge or push\. Merge release only when settling a check needs its changes or when the repair has a change to publish and the project's pre-publication procedure merges the base\./,
      /If the repair neither needs nor contains a base merge, .*Skip the merge steps and continue with verification\./,
      /git fetch --no-tags --no-write-fetch-head --refmap= -- "\$source" 'refs\/heads\/release:'"\$ref"/,
      /require a clean checkout, stop and report them before merging\. Before each merge of release, run the control command with --merge-collisions "\$id"/,
      /Then confirm that gh pr view https:\/\/github\.com\/o\/r\/pull\/7 --json state,headRefOid,baseRefName shows the pull request open at head a1b2c3 into release and that the checkout is on feat\/x with only this repair's commits on top of a1b2c3\. Stop if either check fails\. Merge that same commit ID into the pull request branch without rebasing\./,
      /Use --no-ff even where Git could fast-forward\. If a merge conflicts, abort it, report the conflict and stop\. When that abort leaves earlier repair commits in the checkout, keep them unpushed and report that the conflict needs a prompt/,
      /Use the fetch above for every base fetch and freshness check .*using the same fetched commit ID for both\. Whenever the base advances, repeat those steps with the new commit ID and refresh the affected checks\./,
      /For every push, with or without a merge, pin the full commit ID that passed the checks\./,
      /After the checks pass, verify that the outgoing history for the exact tip contains only this repair and its base merges\. Confirm that the checkout is still on feat\/x at that ID\. Stop and leave the branch unpushed if either check fails\./,
      /Repeat the checks and verification for every new tip\. Use only the verified ID for review and push\. Only then apply the push review rule's exemptions\./,
      /A later turn of this repair stops unless the pull request head is still a1b2c3, so publish the whole repair in one push\. While any part of it still needs a commit or a review, push none of it, not even a commit a settled review covers\./,
      /For a tip without a base merge, follow the ordinary push review rule and push without force, as a fast-forward only\. When the review used --outgoing, guard that fast-forward with the --force-with-lease that rule requires\. For a tip containing a base merge, use these push safeguards even when no review is required\. .*open into release with head feat\/x at a1b2c3 .*--force-with-lease=refs\/heads\/feat\/x:a1b2c3/,
      /If review is required, choose its mode by the first outgoing commit\. If it does not merge release, request ordinary review without --repair-head\. The push review rule governs that review in full, its final correction digest exception included\. If it merges release, review every file the repair edits, including files edited during any base merge, under the following repair instructions, which bind only a repair that starts with that merge\. .*Pass --repair-head <full screened commit ID> to --review\. Keep a1b2c3 as the published head .*--repair-context/,
      /merge's differing intermediate version of a regular UTF-8 target\. Use the screened --repair-context .*Start with the prepared commit's exact Git blob for the target\. Reverse the first-parent diffs after the initial merge, newest first\. .*matches the merge blob byte for byte\. If those comparisons are missing or the match fails, use the exact-change spell for the whole push instead of \/review\./,
      /Never use a final correction digest exception for a repair whose first outgoing commit merges the base\./,
    ]) {
      const match = step.exec(prompt);
      assert.ok(match && match.index > previous, step.source);
      previous = match.index;
    }
  }
});

test('both conflict turns merge the exact upstream base and guard the push to the head repository', () => {
  const binding = {
    owner: 'o',
    claim: 'c',
    pullRequest: pullRequest({
      branch: "feat/$USER's",
      base: 'release',
      mergeable: 'CONFLICTING',
    }),
  };

  const continuation = repairContinuation(binding);
  assert.match(continuation, /merge only when release has advanced again/);
  assert.doesNotMatch(continuation, /Proceed only on CONFLICTING/);

  for (const prompt of [repairInstruction(binding), continuation]) {
    assert.match(
      prompt,
      /store it in the shell variable source\. For each fetch, set ref to refs\/witch\/repair\/<fresh UUID> and verify that git ls-remote --get-url -- "\$source" names the repository of https:\/\/github\.com\/o\/r\/pull\/7\. Use that argument unchanged in git fetch --no-tags --no-write-fetch-head --refmap= -- "\$source" 'refs\/heads\/release:'"\$ref"\. Store the full commit ID in id with git show-ref --verify --hash "\$ref"\. Remove only that temporary ref with git update-ref --no-deref -d "\$ref" "\$id"\. Stop if any step fails and report any remaining temporary ref\./,
    );

    assert.match(
      prompt,
      /Before each merge of release, run the control command with --merge-collisions "\$id" from the checkout\. When it lists a file or fails, stop before merging, .* Merge that same commit ID into the pull request branch without rebasing\./,
    );

    assert.match(
      prompt,
      /Use the fetch above for every base fetch and freshness check in place of main from origin\. Replace every base merge in that procedure with the collision check and merge above, using the same fetched commit ID for both\. Whenever the base advances, repeat those steps with the new commit ID and refresh the affected checks\./,
    );

    assert.match(
      prompt,
      /After the checks pass, verify that the outgoing history for the exact tip contains only this repair and its base merges\. Review any new resolutions .* Repeat for every new tip\./,
    );

    assert.match(
      prompt,
      /store it in the shell variable remote\. Immediately before pushing, verify that gh pr view https:\/\/github\.com\/o\/r\/pull\/7 --json state,baseRefName,headRepositoryOwner,headRepository,headRefName,headRefOid shows the pull request open into release with head feat\/\$USER's at a1b2c3 and that "\$remote" has exactly one effective push URL pointing to that head repository\. Prove a1b2c3 is an ancestor .*git --no-replace-objects merge-base --is-ancestor\. Stop if either check fails\. Pass "\$remote" unchanged, even if Git rewrites its URL\./,
    );

    const args =
      /Push only this repair's verified tip once using git push (.+?)\. Replace the leading <verified-commit-id> inside the quotes with its full SHA\./.exec(
        prompt,
      )?.[1];

    assert.ok(args);
    const tip = 'b'.repeat(40);

    const parsed = execFileSync(
      'sh',
      [
        '-c',
        `remote=fork; printf '%s\\n' ${args.replace('<verified-commit-id>', tip)}`,
      ],
      { encoding: 'utf8' },
    );

    assert.deepEqual(parsed.trimEnd().split('\n'), [
      '--no-follow-tags',
      '--no-recurse-submodules',
      "--force-with-lease=refs/heads/feat/$USER's:a1b2c3",
      '--',
      'fork',
      `${tip}:refs/heads/feat/$USER's`,
    ]);

    assert.match(prompt, /If the lease fails, leave the repair unpushed/);
  }
});

test("a concurrent fetch cannot replace the repair's base commit", async () => {
  const cwd = await scratch('witch-repair-fetch-');
  const at = (...args: string[]) => git('-C', cwd, ...identity, ...args);
  await at('init', '-q', '-b', 'release');
  await at('commit', '-q', '--allow-empty', '-m', 'other');
  await at('branch', 'other');
  await at('commit', '-q', '--allow-empty', '-m', 'base');
  const base = (await at('rev-parse', 'HEAD')).stdout.trim();

  const prompt = repairInstruction({
    owner: 'o',
    claim: 'c',
    pullRequest: pullRequest({ base: 'release', mergeable: 'CONFLICTING' }),
  });

  const commands =
    /(git fetch [^.]+)\. Store the full commit ID in id with (git show-ref [^.]+)\. Remove only that temporary ref with (git update-ref [^.]+)\./.exec(
      prompt,
    );

  assert.ok(commands);

  const id = execFileSync(
    'sh',
    [
      '-ec',
      `source=.
ref=refs/witch/repair/test
${commands[1]}
git fetch --no-tags . refs/heads/other
id=$(${commands[2]})
${commands[3]}
echo "$id"`,
    ],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  );

  assert.equal(id.trim(), base);
  assert.notEqual((await at('rev-parse', 'FETCH_HEAD')).stdout.trim(), base);
  assert.equal((await at('for-each-ref', 'refs/witch/repair')).stdout, '');
});

test('a native run after the conflict repair settles cannot request its review', async (t) => {
  const { s, published, tip, outgoingPatch, repairContext } = await merge(t);
  const binding = await s.x.binding();
  s.observe(s.read({ commit: published }));
  await s.afterAutomatic(() => s.repairs().length === 1);
  const emit = s.x.a.sessions.at(-1)!.options.onEvent;
  emit({ type: 'running', running: true });

  try {
    const result = await callControl(binding, {
      kind: 'review-repair',
      files: file,
      repairHead: tip,
      outgoingPatch,
      repairContext,
    });

    assert.equal(result.kind, 'error');
    assert.match(result.message, /Only a conflict or check repair/);
  } finally {
    emit({ type: 'running', running: false, run: 'completed' });
  }
});

test('an ordinary turn and a blocked-merge repair cannot supply a screened head, and a conflict repair cannot omit it', async (t) => {
  const s = await setup(t);
  const binding = await s.x.binding();
  const refusals: string[] = [];

  s.x.a.onSend = async (prompt) => {
    const result = await callControl(
      binding,
      prompt.startsWith(repairPrefix)
        ? { kind: 'review', files: file }
        : { kind: 'review-repair', files: file, repairHead: 'a'.repeat(40) },
    );

    if (result.kind === 'error') refusals.push(result.message);
  };

  await s.c.send('ordinary work');
  s.observe(s.read());
  await s.afterAutomatic(() => s.repairs().length > 0);
  s.observe(s.blockedRead());

  await s.afterAutomatic(() =>
    s.x.a.inputs.some(({ prompt }) => prompt.startsWith(blockedPrefix)),
  );

  assert.equal(refusals.length, 3);
  assert.match(refusals[0]!, /Only a conflict or check repair/);
  assert.match(refusals[1]!, /requires --repair-head/);
  assert.match(refusals[2]!, /Only a conflict or check repair/);
});

test('a conflict review separates a base defect and publishes exactly the reviewed merge', async (t) => {
  const m = await merge(t);
  const remote = await scratch('conflict-remote-');
  await git('init', '--bare', remote);
  await m.at('push', remote, m.published + ':' + ref);

  const { rounds, corrections, result, prompt } = await review(m, (brief) => ({
    findings: brief.includes('-const divisor = 0 + 0;')
      ? [inherited]
      : [{ ...inherited, blocking: true }],
  }));

  assert.equal(rounds.length, 1);
  const pass = rounds[0]!;
  assert.deepEqual(pass.targets, [file]);
  assert.ok(pass.brief.includes(m.outgoingPatch));
  assert.ok(pass.brief.includes(m.repairContext));
  assert.ok(pass.brief.includes(merged));
  assert.equal(pass.helper, 'export const scale = 3;\n');
  assert.match(pass.brief, /even at an unchanged caller/);
  assert.equal(corrections.length, 0);
  assert.match(result, /Inherited from the merged base: .*division by zero/);
  assert.ok(result.includes(inherited.inherited!));
  assert.match(result, /settled: round 1 .*0 blockers sent/);

  for (const instruction of [m.s.repairs()[0]!.prompt, prompt]) {
    assert.match(instruction, /--repair-head .*--repair-context/);

    assert.match(
      instruction,
      /exact-change spell review.*Give the spell the available screened evidence/,
    );

    assert.match(
      instruction,
      /entire intended commit for secrets, even without a patch/,
    );

    assert.match(
      instruction,
      /Screen the entire --declined file independently for secrets before passing it to --review\. Send only screened summaries of the findings and reasons\. Omit unsafe details/,
    );

    assert.match(instruction, /Never use a final correction digest exception/);

    assert.match(
      instruction,
      /Withheld evidence does not authorize a spell fallback/,
    );

    assert.match(
      instruction,
      /For a settled Witch review, verify the staged commit in Witch's continuation instruction/,
    );

    assert.match(
      instruction,
      /If Witch's continuation instruction says staging failed .*verify the exact outgoing commit and its contents against what that spell reviewed/,
    );
  }

  const staged = /outside the targets from commit ([a-f0-9]+)\./.exec(
    prompt,
  )![1]!;

  assert.equal(staged, m.tip);
  assert.equal(await m.at('status', '--porcelain'), '');
  await m.at('push', remote, staged + ':' + ref);

  const read = async (...args: string[]) =>
    (await git('--git-dir', remote, ...args)).stdout;

  assert.equal((await read('rev-parse', ref)).trim(), m.tip);
  assert.equal(await read('show', ref + ':' + file), merged);
  assert.equal(await read('show', ref + ':helper.js'), pass.helper);
});

test('the same hunk with a safe base value blocks at an unchanged caller even with an inherited tag', async (t) => {
  const m = await merge(t, '1 + 1');

  const { rounds, corrections, result } = await review(m, (brief) => ({
    findings: [
      { ...inherited, blocking: brief.includes('-const divisor = 1 + 1;') },
    ],
  }));

  assert.ok(rounds[0]!.brief.includes(m.repairContext));
  assert.equal(corrections.length, 1);

  assert.match(
    corrections[0]!.familiarReports!.join('\n'),
    /1\. ratio.js:7: division by zero/,
  );

  assert.match(result, /the blockers were not applied/);
  assert.doesNotMatch(result, /Inherited from the merged base/);
});

function divisor(brief: string): Report {
  const latest = brief.split(/^latest-base /m)[1];
  assert.ok(latest);

  return {
    findings: [{ ...inherited, blocking: /^\+const divisor/m.test(latest) }],
  };
}

test('a check repair reconstructs the merge from its staged blob and leaves the inherited defect unedited in a CRLF checkout', async (t) => {
  const fixed = source('fixed', '0 + 0');
  const m = await checkMerge(t, '0 + 0', fixed);
  const checkout = fixed.replaceAll('\n', '\r\n');
  await m.at('config', 'core.autocrlf', 'true');
  await m.write(file, checkout);
  assert.match(m.outgoingPatch, /^\+const divisor = 0 \+ 0;$/m);
  const { rounds, corrections, result, prompt } = await review(m, divisor);
  assert.equal(rounds.length, 1);
  const { brief, prepared } = rounds[0]!;
  assert.ok(brief.includes(m.outgoingPatch));
  assert.ok(brief.includes(m.repairContext));
  assert.ok(brief.includes(checkout));
  assert.equal(prepared, fixed);

  assert.match(
    brief,
    /For merge reconstruction only, read the exact blob from the staged file at the target path\./,
  );

  assert.match(
    brief,
    /Review the initial merge result even when a later check fix changes the same target\. Start with the prepared commit's exact Git blob for the target\. Reverse the first-parent diffs after the initial merge, newest first\./,
  );

  const fix = /^first-parent [^\n]+\n([\s\S]+?)^latest-base /m.exec(brief)?.[1];
  assert.ok(fix);
  const [patch] = parsePatch(fix);
  assert.ok(patch);
  const mergeText = await m.at('show', `${m.tip}^:${file}`);
  assert.notEqual(mergeText, fixed);
  assert.equal(applyPatch(prepared, reversePatch(patch)), mergeText);

  assert.match(
    brief,
    /with the prepared repair and subsequent review edits\. Block misleading or wrong behavior introduced or worsened by the merge, conflict resolutions, check fixes, other repair edits or review corrections,/,
  );

  assert.equal(corrections.length, 0);
  assert.match(result, /Inherited from the merged base: .*division by zero/);
  assert.match(result, /settled: round 1 .*0 blockers sent/);
  assert.equal(await readFile(join(m.s.cwd, file), 'utf8'), checkout);

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: createHash('sha256').update(checkout).digest('hex'),
  });

  assert.match(
    prompt,
    new RegExp(`outside the targets from commit ${m.tip}\\.`),
  );
});

test("a defect a check repair's own fix introduces after its base merge blocks even with an inherited tag", async (t) => {
  const m = await checkMerge(t, '1 + 1', source('feature', '1 - 1'));
  const { corrections, result, prompt } = await review(m, divisor);
  assert.equal(corrections.length, 1);
  const report = corrections[0]!.familiarReports!.join('\n');
  assert.match(report, /Blocking:\n1\. ratio\.js:7: division by zero/);
  assert.doesNotMatch(report, /Inherited from the merged base/);
  assert.match(result, /the blockers were not applied/);
  assert.doesNotMatch(result, /Inherited from the merged base/);
  assert.doesNotMatch(prompt, /Reviewed target SHA-256 digests/);
});

test('a check repair that supplies a screened head without merging the base first stops before reviewers launch', async (t) => {
  const m = await checkMerge(t, '0 + 0', source('fixed', '2'), false);

  const { rounds, corrections, result } = await review(m, () => ({
    findings: [],
  }));

  assert.deepEqual(rounds, []);
  assert.deepEqual(corrections, []);

  assert.match(
    result,
    /The repair must start with a two-parent merge onto the published head\./,
  );
});

test('without a large outgoing patch, both parents still distinguish inheritance from a cross-file regression', async (t) => {
  const m = await merge(t, '0 + 0', true);
  assert.ok(Buffer.byteLength(m.outgoingPatch) > 512 * 1024);

  const context =
    (await m.compare('first-parent', m.published, m.tip)) + m.repairContext;

  assert.ok(Buffer.byteLength(context) < 512 * 1024);

  const { rounds, corrections, result } = await review(
    m,
    (brief) => ({
      findings: [
        inherited,
        {
          ...label,
          line: 0,
          blocking:
            brief.includes('+export const scale = 3;') &&
            brief.includes('+const limit = 3;'),
          summary:
            'helper.js:2 combined with client.js:3 makes the denominator zero',
          correction: 'handle equal values',
        },
      ],
    }),
    { outgoingPatch: null, repairContext: context },
  );

  const pass = rounds[0]!;
  assert.equal(pass.helper, await m.at('show', m.tip + ':helper.js'));
  assert.ok(pass.brief.includes(context));
  assert.doesNotMatch(pass.brief, /Outgoing patch supplied/);
  assert.match(pass.brief, /line 0 of the first target/);
  assert.deepEqual(pass.targets, [file]);
  const report = corrections[0]!.familiarReports!.join('\n');
  assert.ok(report.includes(context));
  assert.match(report, /helper\.js:2 combined with client\.js:3/);
  assert.doesNotMatch(report, /division by zero/);
  assert.match(result, /Inherited from the merged base/);
  assert.match(result, /the blockers were not applied/);
});

test('without either comparison a claimed inheritance needs a local check against the screened merge', async (t) => {
  const m = await merge(t);

  const { rounds, corrections, result } = await review(
    m,
    () => ({ findings: [inherited] }),
    { outgoingPatch: null, repairContext: null },
  );

  assert.equal(rounds[0]!.helper, 'export const scale = 3;\n');
  assert.doesNotMatch(rounds[0]!.brief, /-const divisor = 0 \+ 0;/);

  assert.match(
    corrections[0]!.prompt,
    /Verify suspected inheritance against local Git history/,
  );

  assert.match(corrections[0]!.familiarReports!.join('\n'), /division by zero/);
  assert.doesNotMatch(result, /Inherited from the merged base/);
  assert.ok(result.includes(m.tip));
});

test('a later merge can lose a base fix without changing the published target', async (t) => {
  const m = await merge(t);
  await m.at('switch', 'base');
  await m.write(file, source('new main', '4'));
  await m.write('helper.js', 'export const scale = 5;\n');
  const fixed = await m.commit('fix base divisor');
  await m.at('switch', 'feat/x');
  await assert.rejects(m.at('merge', '--no-edit', fixed), { code: 1 });
  await m.write(file, merged);
  const tip = await m.commit('retain the published divisor');
  const outgoingPatch = await m.patch(m.tip, tip);
  assert.match(outgoingPatch, /helper\.js/);
  assert.ok(!outgoingPatch.includes(file));

  const declined =
    'Issue #9 tracks the independent division by zero on the earlier base. This repair cannot change an inherited defect.';

  const { rounds, corrections, result } = await review(
    { ...m, published: m.tip, tip, outgoingPatch },
    (_, round) =>
      round === 1
        ? { findings: [{ ...inherited, blocking: true }] }
        : { findings: [], ...resolved('the corrected divisor is four') },
    { repairContext: null, declined, correct: source('both', '4') },
  );

  assert.equal(rounds.length, 2);

  for (const { brief } of rounds) {
    assert.ok(brief.includes(outgoingPatch));
    assert.ok(brief.includes(declined));

    assert.match(
      brief,
      /Mark a finding blocking only when the text would mislead or act wrongly\./,
    );

    assert.match(
      brief,
      /Report the finding again for a fresh local history check/,
    );

    assert.doesNotMatch(
      brief,
      /Report a new blocker only when the outgoing change|holds an outgoing patch that still supports it/,
    );
  }

  const correction = corrections[0]!.prompt;

  assert.match(
    correction,
    /Recheck any earlier inheritance decline against current local history/,
  );

  assert.match(correction, /use an issue-backed decline/);
  assert.doesNotMatch(correction, /neither the outgoing change nor an edit/);
  assert.match(rounds[1]!.brief, /\+const divisor = 4;/);
  assert.match(result, /settled: round 2/);
});

test('a local inheritance check can justify an issue-backed decline without sharing history', async (t) => {
  const m = await merge(t);

  const reason =
    'Issue #9 tracks the division by zero already present on the base. The independent defect is outside this repair.';

  const { rounds, corrections, result } = await review(
    m,
    (brief, round) =>
      round === 1
        ? { findings: [{ ...inherited, blocking: true }] }
        : {
            findings: [],
            verdicts: [
              {
                blocker: 1,
                verdict: brief.includes(reason) ? 'declined' : 'blocking',
                evidence:
                  'the issue tracks the independent defect outside the repair',
              },
            ],
          },
    {
      outgoingPatch: null,
      repairContext: null,
      reply: json({ declined: [{ blocker: 1, reason }], screened: {} }),
    },
  );

  assert.match(corrections[0]!.prompt, /use an issue-backed decline/);
  assert.match(rounds[1]!.brief, /locally confirmed inheritance/);
  assert.doesNotMatch(rounds[1]!.brief, /-const divisor = 0 \+ 0;/);
  assert.match(result, /settled: round 2/);
  assert.ok(result.includes(reason));
  assert.equal(await m.at('status', '--porcelain'), '');
});

test.for([
  ['failed screening of a minor finding', false, 'Screening failed.'],
  [
    'an unscreened decline',
    true,
    json({ declined: [{ blocker: 1, reason: 'withheld history' }] }),
  ],
] as const)(
  'without edits, %s stops before settlement or verification',
  async ([, blocking, reply], t) => {
    const m = await merge(t);

    const { rounds, corrections, result } = await review(
      m,
      () => ({ findings: [{ ...label, blocking }] }),
      { reply },
    );

    assert.equal(corrections.length, 1);
    assert.equal(rounds.length, 1);
    assert.match(result, /lacks a valid screening reply/);
    assert.doesNotMatch(result, /withheld history|settled: round/);
  },
);

test.for([
  ['missing', 'screening failed'],
  [
    'mismatched',
    json({
      declined: [],
      screened: { [file]: createHash('sha256').update(merged).digest('hex') },
    }),
  ],
] as const)(
  'a %s screening digest stops the correction before any verifier reads it',
  async ([, reply], t) => {
    const m = await merge(t);

    const { rounds, corrections, result } = await review(
      m,
      () => ({ findings: [label] }),
      { correct: source('withheld', '1'), reply },
    );

    assert.match(
      corrections[0]!.prompt,
      /screen every revised target, the diff .*for secrets/,
    );

    assert.equal(rounds.length, 1);

    assert.match(
      result,
      /lacks a valid screening reply|do not match a screened correction/,
    );

    assert.doesNotMatch(result, /withheld|settled: round/);
  },
);

test.for(['current', 'stale'] as const)(
  'partial conflict discovery checks the %s target before retaining inherited evidence',
  async (state, t) => {
    const m = await merge(t);

    const { rounds, corrections, result } = await review(
      m,
      async () => {
        if (state === 'stale') await m.write(file, source('later', '4'));

        return { findings: [inherited, label] };
      },
      { failRound: 1 },
    );

    assert.equal(rounds.length, 1);
    assert.equal(corrections.length, 0);
    assert.match(result, /second reviewer failed/);
    assert.doesNotMatch(result, /settled: round|stale label/);
    assert.equal(result.includes(inherited.inherited!), state === 'current');

    if (state === 'stale') {
      assert.match(result, /the targets changed during discovery/);

      assert.doesNotMatch(
        result,
        /Inherited from the merged base|division by zero/,
      );
    } else {
      assert.match(
        result,
        /Inherited from the merged base: .*division by zero/,
      );
    }
  },
);

test('a current partial verification preserves inherited evidence without settling', async (t) => {
  const m = await merge(t);

  const { rounds, result } = await review(
    m,
    (_, round) =>
      round === 1
        ? { findings: [{ ...label, blocking: true }] }
        : { findings: [inherited], ...resolved('the label is combined') },
    { correct: source('combined', '0'), failRound: 2 },
  );

  assert.equal(rounds.length, 2);
  assert.match(result, /second reviewer failed/);
  assert.match(result, /Inherited from the merged base: .*division by zero/);
  assert.ok(result.includes(inherited.inherited!));
  assert.doesNotMatch(result, /settled: round/);
});

test('a discovery nit is reviewed once and a regression introduced by that correction blocks', async (t) => {
  const m = await merge(t);

  const { rounds, corrections, result, prompt } = await review(
    m,
    (_, number) => ({
      findings:
        number === 1
          ? [inherited, label]
          : [
              {
                ...label,
                blocking: true,
                line: 7,
                summary: 'the correction broke the caller',
              },
            ],
    }),
    { correct: source('combined', 'missing') },
  );

  assert.equal(corrections.length, 1);
  assert.equal(rounds.length, 2);
  assert.equal(rounds[1]!.blockers, undefined);
  assert.match(rounds[1]!.brief, /\+const divisor = missing;/);
  assert.ok(rounds[1]!.brief.includes(m.repairContext));
  assert.match(result, /verification found unresolved or new blockers/);
  assert.match(result, /the correction broke the caller/);
  assert.doesNotMatch(prompt, /Checked target SHA-256 digests/);
});

test('a separate inherited finding cannot hide a later staging failure', async (t) => {
  const m = await merge(t);

  const { result } = await review(
    m,
    () => {
      const stage = vi
        .spyOn(expanded, 'stageCommit')
        .mockRejectedValueOnce(new Error('staging failed'));

      t.onTestFinished(() => stage.mockRestore());

      return { findings: [inherited, label] };
    },
    { correct: source('combined', '0') },
  );

  assert.match(result, /Inherited from the merged base/);
  assert.match(result, /could not complete .*staging failed/);
  assert.doesNotMatch(result, /settled: round/);
});

test('a discovery correction that only makes the target executable stops the repair', async (t) => {
  const m = await merge(t);

  const write = async (name: string, text: string) => {
    await m.write(name, text);

    if (name === file) await chmod(join(m.s.cwd, file), 0o755);
  };

  const { rounds, corrections, result, prompt } = await review(
    { ...m, write },
    () => ({ findings: [label] }),
    { correct: merged, reply: json({ declined: [], screened: {} }) },
  );

  assert.equal(corrections.length, 1);
  assert.equal(rounds.length, 1);
  assert.match(result, /a correction changed a target’s file mode/);
  assert.doesNotMatch(result, /fresh review/);
  assert.doesNotMatch(prompt, /SHA-256/);
});

test('a mode change while repair reviewers run stops before the correction', async (t) => {
  const m = await merge(t);

  const { result, corrections } = await review(
    m,
    async (_, number) => {
      if (number > 1) return { findings: [], ...resolved('label is combined') };

      await chmod(join(m.s.cwd, file), 0o755);

      return { findings: [{ ...label, blocking: true }] };
    },
    { correct: source('combined', '0') },
  );

  assert.equal(corrections.length, 0);
  assert.match(result, /file mode changed while reviewers read it/);
});

test('verification accepts a discovery fix and reports inherited and new minor findings without another edit', async (t) => {
  const m = await merge(t);
  const correct = source('combined', '0');

  const { rounds, corrections, result, prompt } = await review(
    m,
    (_, number) =>
      number === 1
        ? { findings: [{ ...label, blocking: true }] }
        : {
            findings: [
              inherited,
              { ...label, summary: 'additional wording defect' },
            ],
            ...resolved('label is combined'),
          },
    { correct },
  );

  assert.deepEqual(
    rounds.map((r) => r.blockers),
    [undefined, 1],
  );

  assert.ok(rounds[1]!.brief.includes(correct));
  assert.equal(corrections.length, 1);
  assert.match(result, /settled: round 2/);
  assert.match(result, /Inherited from the merged base: .*division by zero/);

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: createHash('sha256').update(correct).digest('hex'),
  });

  assert.match(
    result,
    /Non-blocking verification finding: .*additional wording defect/,
  );

  assert.doesNotMatch(prompt, /Checked target SHA-256 digests/);
});

test.for([
  ['screened head', /captured HEAD differs/],
  ['target', /reviewed bytes do not match/],
  ['comparison', /comparison does not match Git/],
] as const)(
  'rejects %s drift before giving reviewers any files',
  async ([fault, reason], t) => {
    const m = await merge(t);

    if (fault === 'screened head')
      await m.at('commit', '--allow-empty', '-m', 'queued work');

    const options =
      fault === 'screened head'
        ? { outgoingPatch: null, repairContext: null }
        : fault === 'target'
          ? { drift: 'queued edit\n' }
          : {
              repairContext: m.repairContext.replace(
                '-const divisor = 0 + 0;',
                '-const divisor = 1 + 1;',
              ),
            };

    const { rounds, result } = await review(
      m,
      () => ({ findings: [] }),
      options,
    );

    assert.equal(rounds.length, 0);
    assert.match(result, reason);
    assert.doesNotMatch(result, /settled: round/);
  },
);

test('a later base merge and a correction restoring base text need their own comparisons', async (t) => {
  const m = await merge(t);
  await m.write(file, source('both', '4'));
  const fixed = await m.commit('fix divisor');
  await m.at('switch', 'base');
  await m.write('other.js', 'export const value = 9;\n');
  const advanced = await m.commit('advance base');
  await m.at('switch', 'feat/x');
  await m.at('merge', '--no-edit', advanced);
  const next = await m.head();
  await m.write(file, merged);
  const restored = await m.commit('restore broken divisor');

  await assert.rejects(
    expanded.checkRepairComparisons(
      m.s.cwd,
      { published: m.published, head: restored },
      m.outgoingPatch,
      t.signal,
    ),
    /comparison does not match Git/,
  );

  const edits = [
    await m.compare('first-parent', m.published, m.tip),
    m.repairContext,
    await m.compare('first-parent', m.tip, fixed),
    await m.compare('first-parent', fixed, next),
    await m.compare('merged-base', advanced, next),
    await m.compare('first-parent', next, restored),
    await m.compare('latest-base', advanced, restored),
  ];

  const check = (context: string) =>
    expanded.checkRepairComparisons(
      m.s.cwd,
      { published: m.published, head: restored, context },
      undefined,
      t.signal,
    );

  for (const omit of [0, 1, 5, 6])
    await assert.rejects(
      check(edits.filter((_, i) => i !== omit).join('')),
      /missing or out of order/,
    );

  const { rounds, result } = await review(
    m,
    (brief) => ({
      findings: brief.includes('-const divisor = 4;')
        ? [
            {
              ...label,
              blocking: true,
              summary: 'correction restored the defect',
            },
          ]
        : [],
    }),
    {
      repairHead: restored,
      repairContext: edits.join(''),
      outgoingPatch: null,
    },
  );

  assert.ok(rounds[0]!.brief.includes(edits.join('')));
  assert.match(result, /the blockers were not applied/);
});
