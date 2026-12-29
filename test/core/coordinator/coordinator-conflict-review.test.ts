import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  readFile,
  rename,
  symlink,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import {
  repairContinuation,
  repairInstruction,
} from '../../../src/core/repository/pr-repair.js';
import * as expanded from '../../../src/core/review/expanded-review.js';
import type { Finding } from '../../../src/core/review/review.js';
import { callControl } from '../../../src/persistence/control.js';
import {
  branches,
  checkMerge,
  file,
  inherited,
  json,
  merge,
  merged,
  review,
  source,
  sha256,
} from '../../fixtures/conflict-review.js';
import { git } from '../../fixtures/coordination.js';
import { identity } from '../../fixtures/git.js';
import {
  blockedPrefix,
  checkPrefix,
  repairPrefix,
  setup,
} from '../../fixtures/pr-repair.js';
import { when } from '../../fixtures/coordinator.js';
import { within } from '../../fixtures/within.js';
import { claudeRoute, reviewedDigests } from '../../fixtures/review-harness.js';
import { pullRequest } from '../../fixtures/repository.js';
import { scratch } from '../../fixtures/scratch.js';

const ref = 'refs/heads/feat/x';

const label: Finding = {
  file,
  line: 1,
  blocking: false,
  summary: 'stale label',
  correction: 'use the combined label',
};

test.for(['mkdtemp', 'rm'] as const)(
  'Escape releases a repair stalled in %s on the temporary Git directory',
  async (step, t) => {
    const m = await merge(t);
    const { s, published, tip: head } = m;
    const digest = sha256(m.log(published, head));
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<string>();
    const create = fs.mkdtemp;
    const remove = fs.rm;

    const creating = vi.spyOn(fs, 'mkdtemp').mockImplementation((async (
      prefix: string,
      ...options: never[]
    ) => {
      if (step === 'mkdtemp' && String(prefix).endsWith('/remerge-')) {
        waiting.resolve();
        await release.promise;
      }

      return create(prefix, ...options);
    }) as typeof create);

    const removing = vi
      .spyOn(fs, 'rm')
      .mockImplementation(async (path, options) => {
        if (!basename(String(path)).startsWith('remerge-'))
          return remove(path, options);

        if (step === 'rm') {
          waiting.resolve();
          await release.promise;
        }

        await remove(path, options);
        removed.resolve(String(path));

        if (step === 'rm') throw new Error('late removal failure');
      });

    syncBuiltinESMExports();

    s.x.coordination.router = async () => ({
      kind: 'route',
      routes: [claudeRoute],
    });

    const launch = vi.spyOn(s.c.reviewers, 'run').mockResolvedValue([]);

    const reviewing = s.c.review(file, {
      admittedHead: head,
      conflict: { published, head, digest },
      retain: () => {},
      finalCorrection: () => assert.fail('received a correction'),
      reviewed: () => assert.fail('received reviewed digests'),
    });

    try {
      await within(waiting.promise, 5000, 'reaching the filesystem call');
      await within(s.c.interrupt(), 3000, 'interrupting the repair');
      assert.equal(await reviewing, false);
      assert.equal(s.c.snapshot.phase, 'idle');
      assert.equal(launch.mock.calls.length, 0);
      release.resolve();
      const directory = await within(removed.promise, 5000, 'late removal');
      await assert.rejects(access(directory), { code: 'ENOENT' });

      if (step === 'rm') {
        const notice = `Could not remove the staged review directory ${directory}: late removal failure`;
        await when(s.c, () => s.notices().includes(notice));
      }
    } finally {
      release.resolve();
      creating.mockRestore();
      removing.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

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
  'a missing %s prevents remerge screening before reviewer launch',
  async (revision, t) => {
    const m = await merge(t);
    await m.write('plan.md', '[Guide](guide.md#guide)\n');
    await m.write('guide.md', '# Guide\n');
    const repairHead = await m.commit('add linked guide');
    const repairDigest = sha256(m.log(m.published, repairHead));
    const oid = (await m.at('rev-parse', revision)).trim();

    await rename(
      join(m.s.cwd, '.git/objects', oid.slice(0, 2), oid.slice(2)),
      join(m.s.cwd, 'parked-object'),
    );

    const { rounds, corrections, result, prompt } = await review(
      m,
      () => ({ findings: [] }),
      { files: 'plan.md', repairHead, repairDigest },
    );

    assert.deepEqual(rounds, []);
    assert.deepEqual(corrections, []);
    assert.doesNotMatch(prompt, /Staged commit|spell fallback/);
    assert.match(result, /Could not verify the screened remerge log/);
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
    { files: 'plan.md', repairHead },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /committed review context could not read guide\.md/);
  assert.doesNotMatch(prompt, /could not stage/);
});

test('only a confirmed staging refusal before launch permits a spell fallback', async (t) => {
  const m = await merge(t);

  vi.spyOn(expanded, 'stageCommit').mockRejectedValueOnce(
    new Error('copy failed'),
  );

  const { rounds, prompt, result } = await review(m, () => ({ findings: [] }));
  assert.deepEqual(rounds, []);
  assert.match(result, /copy failed/);

  assert.match(
    prompt,
    /committed context could not be staged.*single exact-change spell fallback/,
  );

  assert.doesNotMatch(prompt, /Staged commit/);
});

test('a repair whose checkout target differs from its screened commit gets no spell fallback', async (t) => {
  const m = await merge(t);
  await m.write('plan.md', '# Plan\n');
  const repairHead = await m.commit('add plan');
  await m.write('plan.md', '# Edited after screening\n');

  const { rounds, result, prompt } = await review(m, () => ({ findings: [] }), {
    files: 'plan.md',
    repairHead,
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
    const [beforeReview] = prompt.split('If that commit merges release,');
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
      /If review is required and the first outgoing commit does not merge release, use ordinary review without --repair-head.*If that commit merges release, .*Use the merge section of the push review rule with published head a1b2c3/,
      /Leave interactions caused solely by combining untouched branches to project checks/,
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
      /After the checks pass, verify that the outgoing history for the exact tip contains only this repair and its base merges\. Apply the merge section of the push review rule.* Repeat checks for every new tip\./,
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
  const { s, published, tip, log } = await merge(t);
  const binding = await s.x.binding();
  s.observe(s.read({ commit: published }));
  await s.afterAutomatic(() => s.repairs().length === 1);
  const emit = s.x.a.sessions.at(-1)!.options.onEvent;
  emit({ type: 'running', running: true });

  try {
    const result = await callControl(binding, {
      kind: 'review-remerge',
      files: file,
      repairHead: tip,
      repairDigest: sha256(log(published, tip)),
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
        : {
            kind: 'review-remerge',
            files: file,
            repairHead: 'a'.repeat(40),
            repairDigest: 'b'.repeat(64),
          },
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

const divisor: Finding = {
  ...inherited,
  blocking: true,
  correction: 'keep the base divisor',
};

test.for(['inherited', 'introduced'] as const)(
  'a conflict with an %s zero divisor publishes only the exact covered result',
  async (kind, t) => {
    const fixed = kind === 'introduced';
    const m = await merge(t, fixed ? '3' : '0');
    const remote = await scratch('conflict-remote-');
    await git('init', '--bare', remote);
    await m.at('push', remote, m.published + ':' + ref);
    const expected = fixed ? source('both', '3') : merged;

    const { rounds, corrections, result, prompt } = await review(
      m,
      () => ({
        findings: fixed
          ? [divisor]
          : [
              {
                ...inherited,
                inherited:
                  'the base already divides by zero with its own label',
              },
            ],
      }),
      fixed
        ? {
            correct: expected,
            reply: json({
              fixed: [1],
              declined: [],
              screened: { [file]: sha256(expected) },
            }),
          }
        : {},
    );

    assert.equal(rounds.length, 1);
    const pass = rounds[0]!;
    assert.deepEqual(pass.targets, [file]);
    assert.equal(pass.prepared, merged);
    assert.ok(pass.brief.includes(m.log(m.published, m.tip).toString()));
    assert.ok(!pass.brief.includes(merged));
    assert.equal(pass.helper, 'export const scale = 3;\n');
    assert.equal(corrections.length, Number(fixed));
    assert.match(result, /settled after one merge review/);
    assert.ok(prompt.includes('published head ' + m.published));
    const staged = /Staged commit ([a-f0-9]+)\./.exec(prompt)![1]!;
    assert.equal(staged, m.tip);

    assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
      [file]: sha256(merged),
    });

    const checked =
      /Checked target SHA-256 digests by checkout-relative path: (.*)/.exec(
        prompt,
      );

    if (fixed) {
      assert.match(result, /Reported fixed/);
      assert.doesNotMatch(result, /Independent inherited finding/);
      assert.ok(checked);
      assert.deepEqual(JSON.parse(checked[1]!), { [file]: sha256(expected) });

      assert.ok(
        corrections[0]!.prompt.includes(sha256(m.log(m.published, m.tip))),
      );

      assert.doesNotMatch(
        corrections[0]!.familiarReports!.join(''),
        /diff --git/,
      );
    } else {
      assert.match(result, /Independent inherited finding: .*division by zero/);
      assert.equal(checked, null);
    }

    const expectedTip = fixed ? await m.commit('restore the divisor') : m.tip;
    const candidate = checked ? await m.head() : staged;

    if (fixed) {
      assert.equal(
        (await m.at('show', '-s', '--format=%P', candidate)).trim(),
        staged,
      );

      assert.equal(
        await m.at('diff', '--name-only', staged, candidate),
        file + '\n',
      );

      assert.equal(await m.at('diff', '--summary', staged, candidate), '');
    }

    assert.equal(await m.at('status', '--porcelain'), '');
    await m.at('merge-base', '--is-ancestor', m.published, candidate);

    await m.at(
      'push',
      `--force-with-lease=${ref}:${m.published}`,
      remote,
      candidate + ':' + ref,
    );

    const read = async (...args: string[]) =>
      (await git('--git-dir', remote, ...args)).stdout;

    assert.equal((await read('rev-parse', ref)).trim(), expectedTip);
    assert.equal(await read('show', ref + ':' + file), expected);
    assert.equal(await read('show', ref + ':helper.js'), pass.helper);
  },
);

test('the check repair shows the exact earlier merge blob and keeps the CRLF checkout digest', async (t) => {
  const fixed = source('repaired', '3');
  const m = await checkMerge(t, '0 + 0', fixed);
  await m.at('config', 'core.autocrlf', 'true');
  const raw = fixed.replaceAll('\n', '\r\n');
  await m.write(file, raw);
  const parent = (await m.at('rev-parse', 'HEAD^')).trim();

  const { rounds, corrections, prompt } = await review(
    m,
    () => ({ findings: [] }),
    {
      inspect: async (cwd, brief) => {
        const folder = /Use (\S+)\/index.json for historical/.exec(brief)![1]!;

        const index = JSON.parse(
          await readFile(join(cwd, folder, 'index.json'), 'utf8'),
        );

        const entry = index[parent].find(([name]: string[]) => name === file);
        assert.equal(entry[1], '100644');

        assert.equal(
          await readFile(join(cwd, folder, entry[2]), 'utf8'),
          source('feature', '0 + 0'),
        );
      },
    },
  );

  assert.equal(rounds.length, 1);
  assert.ok(rounds[0]!.brief.includes(raw));

  assert.ok(
    rounds[0]!.brief.includes(`commit ${parent} ${m.published} ${m.base}`),
  );

  assert.equal(rounds[0]!.prepared, fixed);
  assert.deepEqual(corrections, []);

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: sha256(raw),
  });

  assert.equal(await readFile(join(m.s.cwd, file), 'utf8'), raw);
});

test('a check fix that breaks the caller cannot hide behind a stale inheritance decline', async (t) => {
  const m = await checkMerge(t, '4', merged);
  const declined = 'division by zero previously inherited, tracked in #12';

  const { rounds, corrections, prompt, result } = await review(
    m,
    () => ({ findings: [divisor] }),
    { declined },
  );

  assert.equal(rounds.length, 1);
  assert.ok(rounds[0]!.brief.includes(declined));
  assert.equal(corrections.length, 1);
  assert.ok(corrections[0]!.familiarReports!.join('').includes(declined));
  assert.match(result, /left a blocker unresolved/);
  assert.doesNotMatch(result, /Independent inherited finding/);

  assert.doesNotMatch(
    prompt,
    /digests by|ends the review loop|fix or decline each outstanding/,
  );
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

test('a check repair that commits its fix before merging the base stops before reviewers launch', async (t) => {
  const m = await branches(t, source('original', '0 + 0'));
  await m.write(file, source('fixed', '2'));
  await m.commit('fix the check');
  await m.at('merge', '--no-ff', '--no-edit', m.base);
  const tip = await m.head();

  const { rounds, corrections, result } = await review(
    { ...m, prefix: checkPrefix, tip },
    () => ({ findings: [] }),
  );

  assert.deepEqual(rounds, []);
  assert.deepEqual(corrections, []);

  assert.match(
    result,
    /The repair must start with a two-parent merge onto the published head\./,
  );
});

test('a large untouched base file stays outside the log and the checked-out target stays in the staged tree', async (t) => {
  const m = await merge(t, '0 + 0', true);
  const { rounds, result } = await review(m, () => ({ findings: [inherited] }));
  assert.equal(rounds.length, 1);
  assert.ok(rounds[0]!.helper.length > 512 * 1024);

  assert.doesNotMatch(
    rounds[0]!.brief,
    /diff --git a\/helper.js|diff --git a\/client.js/,
  );

  assert.match(result, /settled after one merge review/);
});

test('the publisher gets a reasoned decline without another discovery', async (t) => {
  const m = await merge(t);

  const reason =
    'the base already divides by 0 + 0 and the branch changed only the label';

  const { rounds, corrections, result, prompt } = await review(
    m,
    () => ({ findings: [divisor] }),
    {
      reply: json({
        fixed: [],
        declined: [{ blocker: 1, reason }],
        screened: {},
      }),
    },
  );

  assert.equal(rounds.length, 1);
  assert.equal(corrections.length, 1);
  assert.ok(result.includes('Declined: ' + reason));
  assert.match(result, /1 declined/);

  assert.deepEqual(reviewedDigests(prompt, 'checkout'), {
    [file]: sha256(merged),
  });

  assert.doesNotMatch(prompt, /Checked target/);
});

test('a screened fix for one of two blockers leaves the branch unpushed', async (t) => {
  const m = await merge(t, '2');
  const remote = await scratch('incomplete-remote-');
  await git('init', '--bare', remote);
  await m.at('push', remote, m.published + ':' + ref);
  const correct = source('both', '2');

  const { rounds, prompt, result } = await review(
    m,
    () => ({ findings: [divisor, { ...label, blocking: true }] }),
    {
      correct,
      reply: json({
        fixed: [1],
        declined: [],
        screened: { [file]: sha256(correct) },
      }),
    },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /left a blocker unresolved/);
  assert.match(prompt, /leave the branch unpushed/);

  assert.doesNotMatch(
    prompt,
    /Staged commit|SHA-256 digests|ends the review loop/,
  );

  assert.equal(
    (await git('--git-dir', remote, 'rev-parse', ref)).stdout.trim(),
    m.published,
  );

  assert.equal(await m.head(), m.tip);
  assert.equal(await m.at('diff', '--name-only'), file + '\n');
});

test.for([
  ['failed screening of a minor finding', false, 'Screening failed.'],
  [
    'an unscreened decline',
    true,
    json({ declined: [{ blocker: 1, reason: 'withheld history' }] }),
  ],
] as const)(
  'without edits, %s stops before settlement',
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

    assert.doesNotMatch(
      result,
      /withheld history|settled after one merge review/,
    );
  },
);

test.for([
  ['missing', 'screening failed'],
  [
    'mismatched',
    json({
      fixed: [],
      declined: [],
      screened: { [file]: sha256(merged) },
    }),
  ],
] as const)(
  'a %s screening digest stops the correction before publication',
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

    assert.doesNotMatch(result, /withheld|settled after one merge review/);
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
      { failReviewer: true },
    );

    assert.equal(rounds.length, 1);
    assert.equal(corrections.length, 0);
    assert.match(result, /second reviewer failed/);
    assert.doesNotMatch(result, /settled after one merge review/);
    assert.equal(result.includes(inherited.inherited!), state === 'current');

    if (state === 'stale') {
      assert.match(result, /the targets changed during discovery/);

      assert.doesNotMatch(
        result,
        /Independent inherited finding|division by zero|stale label/,
      );
    } else {
      assert.match(result, /Independent inherited finding: .*division by zero/);

      assert.match(
        result,
        /Non-blocking finding from a completed reviewer: - ratio\.js:1: stale label/,
      );
    }
  },
);

test('a repair cannot settle a screened target when the correction also edits another file', async (t) => {
  const m = await merge(t);

  const write = async (name: string, text: string) => {
    await m.write(name, text);

    if (name === file) await m.write('client.js', 'extra\n');
  };

  const { rounds, prompt, result } = await review(
    { ...m, write },
    () => ({ findings: [label] }),
    { correct: source('combined', '0') },
  );

  assert.equal(rounds.length, 1);
  assert.match(result, /edited files outside the review targets/);
  assert.match(result, /client\.js/);
  assert.doesNotMatch(prompt, /Staged commit|digests by/);
});

test.for([
  ['unchanged', []],
  ['mixed case', []],
  ['visibility edits', ['local.txt', 'new.txt', 'original.txt', 'public.txt']],
  ['ignored edit', ['.gitignore.local']],
  ['ignored addition', ['new.local']],
] as const)(
  'a repair of .gitignore checks outside files (%s)',
  async ([state, outside], t) => {
    const m = await branches(t, source('original', '2'));
    await m.at('merge', '--no-ff', '--no-edit', 'base');
    const rules = state === 'mixed case' ? '.GitIgnore' : '.gitignore';
    await m.write(rules, 'public.txt\n.gitignore.local\n');

    if (
      state === 'mixed case' &&
      !(await fs.stat(join(m.s.cwd, '.gitignore')).catch(() => undefined))
    )
      t.skip('requires case-insensitive paths');

    const tip = await m.commit('ignore the wrong file');
    await m.write('.gitignore.local', 'build-output/\n');
    await m.write('local.txt', 'local\n');
    await m.write('public.txt', 'public\n');
    await m.write('original.txt', 'original\n');
    const correct = 'local.txt\n.gitignore.local\nnew.local\n';

    const write = async (name: string, text: string) => {
      await m.write(name, text);

      if (name !== rules || !outside.length) return;

      if (state === 'ignored addition')
        return m.write('new.local', 'created\n');

      if (state === 'ignored edit')
        return m.write('.gitignore.local', 'build/\n');

      await m.write('local.txt', 'rewritten and hidden\n');
      await m.write('public.txt', 'rewritten and visible\n');
      await rename(join(m.s.cwd, 'original.txt'), join(m.s.cwd, 'new.txt'));
    };

    const { rounds, corrections, result, prompt } = await review(
      { ...m, tip, write, prefix: checkPrefix },
      () => ({
        findings: [
          {
            file: rules,
            line: 1,
            blocking: false,
            summary: 'The ignore rule names the public file.',
            correction: 'Ignore local.txt instead.',
          },
        ],
      }),
      { files: rules, correct },
    );

    assert.equal(rounds.length, 1);
    assert.equal(corrections.length, 1);

    if (!outside.length) {
      assert.match(result, /settled after one merge review/);
      assert.ok(prompt.includes(sha256(correct)));
    } else {
      assert.match(
        result,
        /^Witch ran \/review \.gitignore: the correction edited files outside the review targets ·/m,
      );

      assert.ok(
        result.includes(
          `Files the correction edited outside the review targets: ${JSON.stringify(outside)}`,
        ),
        result,
      );

      assert.doesNotMatch(prompt, /Staged commit|digests by/);
    }
  },
);

test.for(['mode', 'HEAD'] as const)(
  'a %s change during a repair correction preserves the numbered discovery blockers',
  async (change, t) => {
    const m = await merge(t, '3');
    const correct = source('combined', '3');

    const write = async (name: string, text: string) => {
      await m.write(name, text);

      if (name !== file) return;

      if (change === 'mode') await chmod(join(m.s.cwd, file), 0o755);
      else await m.at('commit', '--allow-empty', '-m', 'move the tip');
    };

    const { result, prompt, corrections } = await review(
      { ...m, write },
      () => ({ findings: [divisor, { ...label, blocking: true }] }),
      {
        correct,
        reply: json({
          fixed: [1, 2],
          declined: [],
          screened: { [file]: sha256(correct) },
        }),
      },
    );

    assert.equal(corrections.length, 1);

    assert.match(
      result,
      change === 'mode'
        ? /a correction changed a target’s file mode/
        : /the prepared review commit changed/,
    );

    assert.match(
      result,
      /Discovery blockers .*\n1\. ratio\.js:7: division by zero/,
    );

    assert.match(result, /\n2\. ratio\.js:1: stale label/);
    assert.doesNotMatch(prompt, /Staged commit|digests by/);
  },
);

test('a discovery correction that only makes the target executable stops the repair', async (t) => {
  const m = await merge(t);

  const write = async (name: string, text: string) => {
    await m.write(name, text);

    if (name === file) await chmod(join(m.s.cwd, file), 0o755);
  };

  const { rounds, corrections, result, prompt } = await review(
    { ...m, write },
    () => ({ findings: [label] }),
    { correct: merged, reply: json({ fixed: [], declined: [], screened: {} }) },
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
    async () => {
      await chmod(join(m.s.cwd, file), 0o755);

      return { findings: [{ ...label, blocking: true }] };
    },
    { correct: source('combined', '0') },
  );

  assert.equal(corrections.length, 0);
  assert.match(result, /file mode changed while reviewers read it/);
  assert.match(result, /Discovery blockers .*\n1\. ratio\.js:1: stale label/);
});

test.for([
  ['screened head', /captured HEAD differs/],
  ['target', /reviewed bytes do not match/],
  ['digest', /Could not verify the screened remerge log/],
] as const)(
  'rejects %s drift before giving reviewers any files',
  async ([fault, reason], t) => {
    const m = await merge(t);

    if (fault === 'screened head')
      await m.at('commit', '--allow-empty', '-m', 'queued work');

    const options =
      fault === 'target'
        ? { drift: 'queued edit\n' }
        : fault === 'digest'
          ? { repairDigest: sha256('different log') }
          : {};

    const { rounds, result } = await review(
      m,
      () => ({ findings: [] }),
      options,
    );

    assert.equal(rounds.length, 0);
    assert.match(result, reason);
    assert.doesNotMatch(result, /settled after one merge review/);
  },
);

test('only a check repair without merge review retries a blocker stop', () => {
  const binding = { owner: 'o', claim: 'c', pullRequest: pullRequest() };

  const again =
    " When the review stopped on blockers and Witch's instruction above doesn't end the review loop, that outcome authorizes no push: fix or decline each outstanding blocker, commit any fixes and apply the push review rule to the resulting change. End this turn once Witch admits a /review that rule calls for, and where the rule sends the change to a spell review of the exact outgoing change, push only after that review. ";

  const check = { ...binding, failed: [{ name: 'verify' }] };
  assert.ok(repairContinuation(check).includes(again));
  assert.ok(!repairContinuation(check, false, true).includes(again));
  assert.ok(!repairContinuation(binding).includes(again));
  assert.ok(!repairContinuation({ ...binding, blocked: true }).includes(again));
});

test('the screened log preserves a modify/delete decision even with no hunk', async (t) => {
  const m = await branches(t, source('main', '3'));
  await m.at('rm', 'helper.js');
  const published = await m.commit('drop helper');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(file, source('both', '3'));
  const tip = await m.commit('keep modified helper');

  const { rounds, prompt } = await review(
    { ...m, tip, published, prefix: repairPrefix },
    () => ({ findings: [] }),
    { files: file + ' helper.js' },
  );

  const { brief, helper } = rounds[0]!;

  const header = brief.slice(
    brief.indexOf('diff --git a/helper.js'),
    brief.indexOf('diff --git a/ratio.js'),
  );

  assert.match(header, /remerge CONFLICT \(modify\/delete\)/);
  assert.doesNotMatch(header, /@@/);
  assert.equal(helper, 'export const scale = 3;\n');

  assert.equal(
    reviewedDigests(prompt, 'checkout')['helper.js'],
    sha256(helper),
  );
});

async function mergeGuide(t: TestContext, body: string) {
  const m = await branches(t, source('original', '3'));
  const guide = 'guide.md';
  await m.write('index.md', '[Setup](guide.md#setup)\n');
  await m.write(guide, '# Setup\nBranch\n');
  const published = await m.commit('branch instructions');
  await m.at('switch', 'base');
  await m.write(guide, '# Setup\nBase\n' + body);
  const base = await m.commit('base instructions');
  await m.at('switch', 'feat/x');
  await assert.rejects(m.at('merge', '--no-edit', 'base'), { code: 1 });
  await m.write(guide, '# Setup\nCombined\n' + body);
  const tip = await m.commit('combine instructions');

  return { ...m, tip, base, published, prefix: repairPrefix };
}

test.for(['same', 'new'] as const)(
  'the publisher sees each diagnostic when a label edit leaves the %s broken link',
  async (kind, t) => {
    const m = await mergeGuide(t, '[giude](missing.md)\n');
    const files = 'guide.md';

    const correct =
      '# Setup\nCombined\n[guide](missing.md)\n' +
      (kind === 'new' ? '[extra](other.md)\n' : '');

    const { rounds, corrections, prompt, result } = await review(
      m,
      () => ({
        findings: [
          {
            file: files,
            line: 3,
            blocking: false,
            summary: 'The link label misspells "guide" as "giude".',
            correction: 'Correct the spelling in the label.',
          },
        ],
      }),
      { files, correct },
    );

    assert.equal(rounds.length, 1);
    assert.equal(corrections.length, 1);

    const [before, after] = result.split(
      'Mechanical findings on the final targets:',
    );

    for (const part of [before, after])
      assert.match(part!, /guide.md:3: link target missing.md does not exist/);

    assert.doesNotMatch(before!, /other.md/);

    assert.equal(
      after!.includes('guide.md:4: link target other.md does not exist'),
      kind === 'new',
    );

    assert.match(
      prompt,
      /Verify the findings, dispositions and mechanical diagnostics/,
    );

    assert.ok(prompt.includes(sha256(correct)));
  },
);

test('a correction can break an unchanged inbound link with no diagnostic on the target', async (t) => {
  const m = await mergeGuide(t, '');
  const correct = '# Installation\nCombined\n';

  const { rounds, prompt, result } = await review(
    m,
    () => ({
      findings: [
        {
          file: 'guide.md',
          line: 1,
          blocking: false,
          summary: 'The setup heading needs to name the installation step.',
          correction: 'Use Installation for the heading.',
        },
      ],
    }),
    { files: 'guide.md', correct },
  );

  assert.equal(rounds.length, 1);

  assert.equal(
    await m.at('show', m.tip + ':index.md'),
    '[Setup](guide.md#setup)\n',
  );

  assert.match(result, /0 mechanical failures remain/);
  assert.ok(prompt.includes(sha256(correct)));
  assert.match(prompt, /Apply the merge section of the push review rule/);

  assert.match(
    m.s.repairs()[0]!.context!,
    /including unchanged callers and inbound links, even with zero diagnostics/,
  );
});

test('a conflict repair whose merge brief exceeds the reviewer input limit is sent to the exact-change spell', async (t) => {
  const m = await merge(t);
  await m.write('note.js', 'z'.repeat(1024 * 1024 - 1000) + '\n');
  const tip = await m.commit('large edit');
  // so the refusal comes from the assembled brief, not from the log alone
  assert.ok(m.log(m.published, tip).length < 1024 * 1024);

  const { rounds, prompt, result } = await review(
    { ...m, tip },
    () => ({ findings: [] }),
    { files: `${file} note.js` },
  );

  assert.deepEqual(rounds, []);
  assert.match(result, /base-merge brief too large/);

  assert.match(
    prompt,
    /merge brief exceeded the reviewer input limit.*single exact-change spell fallback[^]*Witch started this turn to finish the conflict repair/,
  );
});
