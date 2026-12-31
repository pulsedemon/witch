import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { branchConfig } from '../../../src/core/repository/branch-refs.js';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import * as commands from '../../../src/core/repository/command.js';
import { deletePullRequestBranch } from '../../../src/core/repository/head-retention.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { parsePullRequest } from '../../../src/core/repository/pull-requests.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import { git, refFormat } from '../../fixtures/git.js';
import {
  answeringHead,
  answeringOpenPulls,
  baseTrackingMerge,
  branches,
  freshMerged,
  idle,
  interrupt,
  merge,
  merged,
  pullRequest,
  url,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { view } from '../../fixtures/repository.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

const config = (checkout: string) =>
  git(checkout, 'config', '--get-regexp', '^branch\\.feat/x\\.').catch(
    (error: { code?: number }) => {
      if (error.code === 1) return '';

      throw error;
    },
  );

const tracking =
  'branch.feat/x.remote origin\nbranch.feat/x.merge refs/heads/feat/x';

async function recreated(register: RegisterCleanup, kind = 'base') {
  register(() => void vi.unstubAllEnvs());
  vi.stubEnv('GIT_COMMITTER_DATE', '2000-01-01T00:00:00Z');
  const { root, checkout, other, origin, tip } = await baseTrackingMerge();
  await git(checkout, 'branch', '--unset-upstream');
  await merge(other, 'feat/x');
  const first = { ...pullRequest(tip), url, nodeId: 'PR_original' };

  const run = (pr: typeof first, progress: MergeCleanup = {}, busy = idle) =>
    withGh(root, answeringHead(origin), () =>
      cleanUpMerge(checkout, pr, busy, { progress }),
    );

  const publish = async (
    pr: typeof first,
    openedAt = Date.parse('2001-02-01T00:00:00Z'),
  ) => {
    const progress: MergeCleanup = { openedAt };

    assert.equal(
      await run(
        pr,
        progress,
        async () => progress.upstreamWritten?.state === 'published',
      ),
      'retry',
    );

    assert.equal(
      await git(checkout, 'config', `branch.${pr.branch}.merge`),
      `refs/heads/${pr.branch}`,
    );

    return progress;
  };

  const { tracked } = await publish(first, Date.parse('2000-02-01T00:00:00Z'));
  assert.ok(tracked);
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', '-D', 'feat/x');
  vi.stubEnv('GIT_COMMITTER_DATE', '2001-01-01T00:00:00Z');
  await git(checkout, 'switch', '--no-track', '-c', 'feat/x', tip);
  const repository = kind === 'repository' ? 'second' : 'r';
  const number = kind === 'repository' ? 7 : 8;

  const pr = {
    ...first,
    number,
    url: `https://github.test/o/${repository}/pull/${number}`,
    nodeId: 'PR_successor',
    base: 'release',
  };

  if (kind === 'repository') {
    const second = join(root, 'second.git');
    await git(root, 'clone', '--bare', origin, second);
    const ssh = join(root, 'ssh');
    await write(ssh, (await readFile(ssh, 'utf8')).replaceAll(origin, second));

    await git(
      checkout,
      'remote',
      'set-url',
      'origin',
      'git@github.test:o/second.git',
    );
  }

  await git(
    checkout,
    'push',
    'origin',
    tip + ':refs/heads/feat/x',
    tip + ':refs/heads/release',
  );

  const archive = async () => {
    const branch = 'feat/other';
    await git(checkout, 'switch', '--no-track', '-c', branch, tip);
    await git(checkout, 'push', 'origin', branch);
    await git(checkout, 'push', 'origin', '--delete', branch);

    await publish({
      ...first,
      branch,
      nodeId: 'PR_other',
      number: 9,
      url: 'https://github.test/o/r/pull/9',
    });

    await git(checkout, 'switch', 'feat/x');
    await git(checkout, 'branch', '-D', branch);
  };

  return {
    root,
    checkout,
    origin,
    first,
    pr,
    tip,
    publish,
    run,
    tracked,
    archive,
  };
}

test.for(['base', 'repository'])(
  'a new pr for another %s can register a recreated branch at the same tip',
  async (kind, t) => {
    const { checkout, first, pr, tip, publish, run, tracked, archive } =
      await recreated(t.onTestFinished, kind);

    await git(checkout, 'push', 'origin', '--delete', 'feat/x');
    const before = await run(first, { openedAt: Date.now() + 1000 });
    assert.ok(typeof before === 'object' && !before.cleaned);
    assert.equal(await config(checkout), '');

    // the head lookup fixture refuses the creation query, so there is no bound on earlier prs.
    await publish({
      ...pr,
      creation: {
        repositoryId: 'R_1',
        second: Date.parse('2001-01-01T00:00:03Z') / 1000,
      },
    });

    if (kind === 'base') await archive();

    const pending = {
      ...first,
      number: 6,
      url: 'https://github.test/o/r/pull/6',
      nodeId: 'PR_pending',
    };

    const unknown = {
      ...first,
      number: 11,
      url: 'https://github.test/o/r/pull/11',
      nodeId: 'PR_unknown',
      creation: {
        repositoryId: 'R_1',
        second: Date.parse('2001-02-02T00:00:00Z') / 1000,
      },
    };

    for (const request of [first, pending, unknown]) {
      const kept = await run(request);
      assert.ok(typeof kept === 'object' && !kept.cleaned);
      assert.match(kept.text, /branch or remote changed/);
      assert.equal(await config(checkout), tracking);
    }

    if (kind === 'base') {
      // a linked cleanup may have read tracking before this checkout published the replacement's proof.
      await git(checkout, 'switch', 'main');

      assert.equal(
        await deletePullRequestBranch(gitIn(checkout), pending, { tracked }),
        'its branch or remote changed',
      );

      assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
      await git(checkout, 'switch', 'feat/x');
    }

    const result = await run({
      ...pr,
      url: `https://github.test/o/renamed/pull/${pr.number}`,
    });

    assert.ok(typeof result === 'object' && result.cleaned);
    assert.deepEqual(await branches(checkout), ['main', 'release']);
  },
);

test.for(['missing', 'recreated'])(
  'a registered branch deleted during the tracking lookup is %s at cleanup',
  async (kind) => {
    const { root, checkout, origin, other, tip } = await baseTrackingMerge();
    await git(checkout, 'branch', '--unset-upstream');
    await merge(other, 'feat/x');
    const pr = { ...pullRequest(tip), url, nodeId: 'PR_7' };
    const published: MergeCleanup = { openedAt: Date.now() + 1000 };
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    await write(plan, 'git switch -c feat/x\n');

    await withGh(root, answeringHead(origin), async () => {
      assert.equal(
        await cleanUpMerge(
          checkout,
          pr,
          async () => published.upstreamWritten?.state === 'published',
          { progress: published },
        ),
        'retry',
      );

      assert.equal(await config(checkout), tracking);
      const proof = await git(checkout, 'config', 'witch.mergeproof');
      await git(checkout, 'switch', 'main');
      const base = await git(checkout, 'rev-parse', 'HEAD');
      const remote = await git(origin, 'rev-parse', 'main');
      assert.notEqual(base, remote);
      const run = commands.runCommand;
      let probes = 0;

      vi.spyOn(commands, 'runCommand').mockImplementation(
        async (command, args, options, input) => {
          if (
            command === 'git' &&
            options.cwd === checkout &&
            args.includes('show-ref') &&
            args.includes('--exists') &&
            args.at(-1) === 'refs/heads/feat/x'
          ) {
            probes++;

            if (probes === 1) {
              const result = await run(command, args, options, input);
              await git(checkout, 'branch', '-D', pr.branch);

              return result;
            }

            if (probes === 2 && kind === 'recreated') {
              return run(command, args, options, input).catch(
                async (error: unknown) => {
                  assert.equal((error as { code?: number }).code, 2);
                  await git(checkout, 'branch', '--no-track', pr.branch, tip);

                  throw error;
                },
              );
            }
          }

          return run(command, args, options, input);
        },
      );

      const progress: MergeCleanup =
        kind === 'recreated' ? { openedAt: published.openedAt } : {};

      const result = await cleanUpMerge(checkout, pr, idle, { progress });
      assert.ok(typeof result === 'object');
      assert.deepEqual(progress.deleted, []);
      assert.equal(await git(checkout, 'config', 'witch.mergeproof'), proof);

      if (kind === 'recreated') {
        assert.equal(result.cleaned, false);
        assert.match(result.text, /was recreated/);
        assert.equal(await git(checkout, 'rev-parse', pr.branch), tip);
        assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
        assert.equal(await git(checkout, 'rev-parse', 'HEAD'), base);
      } else {
        assert.ok(result.cleaned, result.text);
        assert.match(result.text, /was already gone/);
        assert.equal(await exists(plan), false);
        assert.equal(await git(checkout, 'rev-parse', 'HEAD'), remote);
      }
    });
  },
);

test('a linked cleanup retries a proof read split by publication of the replacement', async (t) => {
  const { root, checkout, origin, tip, pr, publish } = await recreated(
    t.onTestFinished,
  );

  await git(checkout, 'push', 'origin', '--delete', pr.branch);
  const peer = join(root, 'peer');
  await git(checkout, 'worktree', 'add', peer, 'main');
  const previous = await git(peer, 'config', 'witch.mergeproof');
  const run = commands.runCommand;
  let rotated = false;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options, input) => {
      const result = await run(command, args, options, input);

      if (
        !rotated &&
        command === 'git' &&
        options.cwd === peer &&
        args.at(-1) === 'witch.mergeproof'
      ) {
        assert.equal(result.stdout, previous + '\0');
        rotated = true;
        await publish(pr);
        await git(checkout, 'switch', '--detach');
      }

      return result;
    },
  );

  const progress: MergeCleanup = {};

  await withGh(root, answeringHead(origin), async () => {
    const attempt = () => cleanUpMerge(peer, pr, idle, { progress });
    assert.equal(await attempt(), 'retry');
    assert.ok(rotated);
    assert.match(progress.deferred!, /proof changed/);
    assert.equal(await git(peer, 'rev-parse', pr.branch), tip);
    const result = await attempt();
    assert.ok(typeof result === 'object' && result.cleaned);
    assert.ok(!(await branches(peer)).includes(pr.branch));
  });
});

test('a writer retries when a linked checkout archives the same proof but declines publication', async (t) => {
  const { root, checkout, tip, pr, run } = await recreated(t.onTestFinished);
  await git(checkout, 'push', 'origin', '--delete', pr.branch);
  const peer = join(root, 'peer');

  const other = {
    ...pr,
    branch: 'feat/y',
    number: 9,
    url: 'https://github.test/o/r/pull/9',
    nodeId: 'PR_other',
    base: 'main',
  };

  await git(
    checkout,
    'worktree',
    'add',
    '--no-track',
    '-b',
    other.branch,
    peer,
    tip,
  );

  const prior = await git(checkout, 'config', 'witch.mergeproof');
  const execute = commands.runCommand;
  let archived: string | undefined;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options, input) => {
      if (command === process.execPath && args[0] === '-e') {
        if (options.cwd === peer)
          await writeFile(join(peer, 'x.txt'), 'edited');
        else if (!archived) {
          const proof = JSON.parse(args.at(-1)!) as {
            archive: { file: string };
          };

          archived = proof.archive.file;
          assert.equal(await exists(archived), false);
          const progress: MergeCleanup = { openedAt: Date.now() + 1000 };

          assert.equal(
            await cleanUpMerge(peer, other, idle, { progress }),
            'edited',
          );

          assert.equal(progress.upstreamWritten?.state, 'declined');
          assert.equal(await readFile(archived, 'utf8'), prior + '\n');
        }
      }

      return execute(command, args, options, input);
    },
  );

  const progress: MergeCleanup = { openedAt: Date.now() + 1000 };
  assert.equal(await run(pr, progress), 'retry');
  assert.ok(archived);
  assert.equal(progress.upstreamWritten?.state, 'declined');
  assert.match(progress.deferred!, /merge proof history changed/);
  assert.ok(!progress.unconfirmed);
  assert.equal(await git(checkout, 'config', 'witch.mergeproof'), prior);
  assert.equal(await config(checkout), '');
  const result = await run(pr, progress);
  assert.ok(typeof result === 'object' && result.cleaned);
  assert.equal(await readFile(archived, 'utf8'), prior + '\n');
  assert.ok(!(await branches(checkout)).includes(pr.branch));
});

test('a later pr can clean a shared replacement while older and ambiguous prs cannot', async (t) => {
  const { checkout, tip, origin, root, pr, archive } = await recreated(
    t.onTestFinished,
  );

  const run = commands.runCommand;
  let samples = 0;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options, input) => {
      if (command !== 'gh' || !args.includes('id=' + pr.nodeId))
        return run(command, args, options, input);

      samples++;

      assert.deepEqual(args.slice(0, 4), [
        'api',
        'graphql',
        '--hostname',
        'github.test',
      ]);

      assert.match(args[5]!, /node\(id:\$id\)/);

      assert.match(
        args[5]!,
        /pullRequests\(first:1,states:\[OPEN,CLOSED,MERGED\],orderBy:\{field:CREATED_AT,direction:DESC\}\)/,
      );

      assert.ok(options.signal);
      assert.equal(options.timeout, 30_000);

      return {
        stdout: JSON.stringify({
          data: {
            node: {
              id: pr.nodeId,
              repository: {
                id: 'R_1',
                pullRequests: {
                  nodes: [{ createdAt: '2001-01-01T00:00:10Z' }],
                },
              },
            },
          },
        }),
      };
    },
  );

  const attempt = (
    request: PullRequest,
    count: number,
    progress: MergeCleanup = {},
  ) => {
    const gh = answeringOpenPulls(origin, {
      'feat/x': 'echo ' + count,
    }).replace('number=7', 'number=' + request.number);

    return withGh(root, gh, () =>
      cleanUpMerge(checkout, request, idle, { progress }),
    );
  };

  const replacement = {
    ...pr,
    creation: {
      repositoryId: 'R_1',
      second: Date.parse('2001-01-01T00:00:03Z') / 1000,
    },
  };

  const kept = await attempt(replacement, 1, {
    openedAt: Date.parse('2001-01-01T00:00:04Z'),
  });

  assert.ok(typeof kept === 'object' && !kept.cleaned);
  assert.match(kept.text, /still heads an open pull request/);
  assert.equal(samples, 1);
  assert.equal(await config(checkout), tracking);
  await git(checkout, 'push', 'origin', tip + ':refs/heads/stable');

  const sharing = (number: number, createdAt?: string, repository = 'R_1') =>
    parsePullRequest(
      view({
        number,
        id: 'PR_' + number,
        url: 'https://github.test/o/r/pull/' + number,
        state: 'MERGED',
        headRefOid: tip,
        headRefName: pr.branch,
        baseRefName: 'stable',
        isCrossRepository: false,
        headRepository: { id: repository },
        createdAt,
      }),
    );

  // even an older pr can have a late registration and a server time after the local reflog entry.
  for (const pending of [
    sharing(10, '2001-01-01T00:00:06Z'),
    sharing(11, '2001-01-01T00:00:10.999Z'),
    sharing(12),
    sharing(13, '2001-01-01T00:00:11Z', 'R_other'),
  ]) {
    const result = await attempt(pending, 0, {
      openedAt: Date.parse('2001-01-01T00:01:00Z'),
    });

    assert.ok(typeof result === 'object' && !result.cleaned);
    assert.match(result.text, /branch or remote changed/);
    assert.equal(await git(checkout, 'rev-parse', pr.branch), tip);
  }

  await archive();
  const done = await attempt(sharing(14, '2001-01-01T00:00:11Z'), 0);
  assert.ok(typeof done === 'object' && done.cleaned);
  assert.equal(samples, 1);
  assert.ok(!(await branches(checkout)).includes(pr.branch));
});

/** a merged feat/x with plan x.md, checked out on feat/x when `on`, else on main. */
async function setUp(on: boolean) {
  const state = await merged();
  await merge(state.other, 'feat/x');
  const plan = join(state.checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');

  if (!on) await git(state.checkout, 'switch', 'main');

  return { ...state, plan };
}

/** feat/x's ref removed by hand, which keeps its config, so cleanup finds it already gone. */
async function alreadyGone() {
  const state = await setUp(false);
  await git(state.checkout, 'update-ref', '-d', 'refs/heads/feat/x');

  return state;
}

const stays = (on: boolean, why: string) => ({
  text: `#7 merged${on ? ': switched to main' : ''}, but ${why}, so it stays.`,
  cleaned: false,
});

for (const on of [true, false])
  test(`a branch a hook recreates after its deletion keeps its config and plan ${on ? 'on' : 'off'} the branch`, async () => {
    const { root, checkout, tip, plan } = await setUp(on);
    const hooks = join(root, 'hooks');

    await write(
      join(hooks, 'reference-transaction'),
      `#!/bin/sh\n[ "$1" = committed ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\ngit -c core.hooksPath=/dev/null update-ref refs/heads/feat/x ${tip}\n`,
    );

    await chmod(join(hooks, 'reference-transaction'), 0o755);
    await git(checkout, 'config', 'core.hooksPath', hooks);

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle),
      stays(on, 'feat/x was recreated'),
    );

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.equal(await config(checkout), tracking);
    assert.equal(await exists(plan), true);
  });

for (const on of [true, false])
  test(`a writer cannot create the branch while its config and plan go ${on ? 'on' : 'off'} the branch`, async () => {
    const { root, checkout, tip, plan } = await setUp(on);
    const writer = join(root, 'writer');

    // tries to create feat/x as its config section goes, and as the plan is checked for removal
    const result = await withGit(
      root,
      ['--remove-section', 'check-ignore'],
      `if (args[1] === '--remove-section' || (args[0] === 'check-ignore' && args.at(-1).endsWith('/x.md'))) {
  const { status, stderr } = run(['-c', 'core.filesRefLockTimeout=0', '-c', 'reftable.lockTimeout=0', 'update-ref', 'refs/heads/feat/x', ${JSON.stringify(tip)}], 'pipe');
  require('node:fs').appendFileSync(${JSON.stringify(writer)}, JSON.stringify({ at: args[0], status, stderr: String(stderr) }) + '\\n');
}`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    assert.equal(result && typeof result === 'object' && result.cleaned, true);

    const attempts = (await readFile(writer, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    assert.deepEqual(
      attempts.map(({ at }) => at),
      ['config', 'check-ignore'],
    );

    for (const { status, stderr } of attempts) {
      assert.notEqual(status, 0);
      assert.match(String(stderr), /lock/);
    }

    assert.equal(await config(checkout), '');
    assert.equal(await exists(plan), false);
    await git(checkout, 'update-ref', 'refs/heads/feat/x', tip);
  });

test('a tag named like the branch ref does not keep a gone branch’s config and plan', async () => {
  const { checkout, tip, plan } = await alreadyGone();
  await git(checkout, 'tag', 'refs/heads/feat/x', tip);

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
    cleaned: true,
  });

  assert.equal(await config(checkout), '');
  assert.equal(await exists(plan), false);

  assert.equal(
    await git(checkout, 'rev-parse', 'refs/tags/refs/heads/feat/x'),
    tip,
  );
});

test('a tag cannot stand in for a branch that vanished after its upstream changed', async () => {
  const { checkout, tip, plan } = await alreadyGone();
  await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');
  await git(checkout, 'tag', 'refs/heads/feat/x', tip);

  const result = await cleanUpMerge(checkout, pullRequest(tip), idle, {
    progress: { upstreamChanged: true },
  });

  assert.deepEqual(result, {
    text: '#7 merged: stayed on main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
    cleaned: false,
  });

  assert.equal(
    await git(checkout, 'rev-parse', 'refs/tags/refs/heads/feat/x'),
    tip,
  );

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/main',
  );

  assert.equal(await exists(plan), true);
});

test('a child of the gone branch survives cleanup and the base fast-forwards', async () => {
  const { checkout, other, tip, plan } = await alreadyGone();
  const child = 'refs/heads/feat/x/y';
  const mergedTip = await git(other, 'rev-parse', 'main');
  assert.notEqual(await git(checkout, 'rev-parse', 'main'), mergedTip);
  await git(checkout, 'update-ref', child, tip);

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
    cleaned: true,
  });

  assert.equal(await git(checkout, 'rev-parse', child), tip);
  assert.equal(await git(checkout, 'rev-parse', 'main'), mergedTip);
  assert.equal(await config(checkout), '');
  assert.equal(await exists(plan), false);
});

for (const [format, branch] of [
  ['reftable', 'cafe\u0301'],
  ['files', 'café'],
] as const)
  for (const on of [true, false])
    test(`cleanup ${on ? 'on' : 'off'} a ${format} branch with a decomposed ref and gone upstream`, async (t) => {
      vi.stubEnv('GIT_DEFAULT_REF_FORMAT', format);
      t.onTestFinished(() => void vi.unstubAllEnvs());
      const { checkout, other, tip } = await freshMerged();

      if ((await refFormat(checkout)) !== format)
        t.skip('requires reftable support');

      await merge(other, 'feat/x');
      await git(checkout, 'switch', 'main');
      await git(checkout, 'config', 'core.precomposeUnicode', 'true');

      const exact = (...args: string[]) =>
        git(checkout, '-c', 'core.precomposeUnicode=false', ...args);

      const ref = `refs/heads/${branch}`;
      // HFS+ stores the decomposed spelling even when the branch name is composed.
      await exact('update-ref', 'refs/heads/cafe\u0301', tip);

      if (format === 'files' && !(await exists(join(checkout, '.git', ref))))
        t.skip('requires a normalization-insensitive filesystem');

      await exact('config', `branch.${branch}.remote`, 'origin');
      await exact('config', `branch.${branch}.merge`, ref);

      if (on) await exact('switch', branch);

      const result = await cleanUpMerge(
        checkout,
        { ...pullRequest(tip), branch },
        idle,
      );

      assert.ok(typeof result === 'object' && result.cleaned);

      assert.equal(
        await git(checkout, 'symbolic-ref', 'HEAD'),
        'refs/heads/main',
      );

      assert.equal(
        await git(checkout, 'rev-parse', 'HEAD'),
        await git(other, 'rev-parse', 'main'),
      );

      await assert.rejects(exact('show-ref', '--exists', ref), { code: 2 });

      await assert.rejects(exact('config', `branch.${branch}.merge`), {
        code: 1,
      });
    });

test('reftable cleanup targets the decomposed branch’s config and preserves its composed neighbor', async (t) => {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'reftable');
  t.onTestFinished(() => void vi.unstubAllEnvs());
  const { checkout, tip, origin } = await freshMerged();

  if ((await refFormat(checkout)) !== 'reftable')
    t.skip('requires reftable support');

  const branch = 'cafe\u0301';
  const request = { ...pullRequest(tip), branch };

  const exact = (...args: string[]) =>
    git(checkout, '-c', 'core.precomposeUnicode=false', ...args);

  await git(checkout, 'config', 'core.precomposeUnicode', 'true');
  await exact('symbolic-ref', 'refs/heads/café', 'refs/heads/main');
  await exact('config', 'branch.café.description', 'keep');
  await exact('config', `branch.${branch}.remote`, 'origin');
  await exact('config', `branch.${branch}.merge`, `refs/heads/${branch}`);

  assert.equal(
    await branchConfig(gitIn(checkout), branch),
    `branch.${branch}.remote\norigin\0branch.${branch}.merge\nrefs/heads/${branch}\0`,
  );

  const tracked = {
    name: 'origin',
    url: origin,
    merge: `refs/heads/${branch}`,
    upstream: `refs/remotes/origin/${branch}`,
  };

  assert.deepEqual(
    await cleanUpMerge(checkout, request, idle, {
      progress: { deleted: [], tracked },
    }),
    {
      text: `#7 merged: left feat/x checked out. ${branch} was already gone.`,
      cleaned: false,
    },
  );

  assert.equal(await branchConfig(gitIn(checkout), branch), '');
  assert.equal(await exact('config', 'branch.café.description'), 'keep');

  assert.equal(
    await exact('symbolic-ref', 'refs/heads/café'),
    'refs/heads/main',
  );
});

/** runs cleanup with `command` run in the checkout as the hold starts, once. */
const atHold = (
  root: string,
  checkout: string,
  tip: string,
  command: string[],
) =>
  withGit(
    root,
    ['update-ref'],
    `if (args.at(-1) === '--stdin' && args.includes('core.hooksPath=/dev/null') && !existsSync(${JSON.stringify(join(root, 'held'))})) {
  writeFileSync(${JSON.stringify(join(root, 'held'))}, '');
  if (run(${JSON.stringify(['-C', checkout, ...command])}).status) process.exit(1);
}`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

test('a change to the branch’s config section as the hold starts keeps the config and plan', async () => {
  const { root, checkout, tip, plan } = await alreadyGone();

  assert.deepEqual(
    await atHold(root, checkout, tip, [
      'config',
      'branch.feat/x.description',
      'edited',
    ]),
    {
      text: '#7 merged: stayed on main. feat/x was already gone, but its config changed, so its config and plans stayed.',
      cleaned: false,
    },
  );

  assert.equal(
    await config(checkout),
    `${tracking}\nbranch.feat/x.description edited`,
  );

  assert.equal(await exists(plan), true);
});

test('an unrelated config change as the hold starts still removes the branch’s config and plan', async () => {
  const { root, checkout, tip, plan } = await alreadyGone();

  await atHold(root, checkout, tip, [
    'config',
    'branch.other.description',
    'x',
  ]);

  assert.equal(await config(checkout), '');
  assert.equal(await exists(plan), false);
  assert.equal(await git(checkout, 'config', 'branch.other.description'), 'x');
});

test('a worktree that claims the gone branch as the hold starts keeps its config and plan', async () => {
  const { root, checkout, tip, plan } = await alreadyGone();

  assert.deepEqual(
    await atHold(root, checkout, tip, [
      'worktree',
      'add',
      '--orphan',
      '-b',
      'feat/x',
      join(root, 'unborn'),
    ]),
    stays(false, 'feat/x is checked out, rebased or bisected in a worktree'),
  );

  assert.equal(await config(checkout), tracking);
  assert.equal(await exists(plan), true);
});

/** cleanup with a lock on feat/x's ref appearing just before its leftovers go. */
async function lockedLeftovers(
  root: string,
  checkout: string,
  tip: string,
  progress: MergeCleanup,
) {
  const lock = join(checkout, '.git/refs/heads/feat/x.lock');

  const result = await withGit(
    root,
    ['--null'],
    `if (args[0] === 'config' && args.includes('--get-regexp')) { require('node:fs').mkdirSync(${JSON.stringify(join(lock, '..'))}, { recursive: true }); writeFileSync(${JSON.stringify(lock)}, ''); }`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  return { result, lock };
}

for (const on of [true, false])
  test(`a locked branch ref defers its leftovers, and a branch recreated meanwhile stays ${on ? 'on' : 'off'} the branch`, async (t) => {
    const { root, checkout, tip, plan } = await setUp(on);

    if ((await refFormat(checkout)) !== 'files') t.skip('requires loose refs');

    const progress: MergeCleanup = {};

    const { result, lock } = await lockedLeftovers(
      root,
      checkout,
      tip,
      progress,
    );

    assert.equal(result, 'retry');
    assert.equal(progress.deferred, "feat/x's ref is locked");
    assert.deepEqual(progress.deleted, ['feat/x']);
    assert.equal(await config(checkout), tracking);
    assert.equal(await exists(plan), true);
    await rm(lock);
    await git(checkout, 'branch', 'feat/x', tip);

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      stays(on, 'feat/x was recreated'),
    );

    assert.equal(await config(checkout), tracking);
    assert.equal(await exists(plan), true);
  });

test('finished config and plan checkpoints are not held again', async (t) => {
  const { checkout, tip } = await alreadyGone();

  if ((await refFormat(checkout)) !== 'files') t.skip('requires loose refs');

  await mkdir(join(checkout, '.git/refs/heads/feat'), { recursive: true });
  await writeFile(join(checkout, '.git/refs/heads/feat/x.lock'), '');

  const progress: MergeCleanup = {
    deleted: [],
    unset: '',
    plans: { removed: [], stayed: [], mentioned: [], ledgers: [], done: true },
  };

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: stayed on main and pulled. feat/x was already gone.',
      cleaned: true,
    },
  );
});

for (const replacement of [false, true])
  test(`retry of an interrupted removal ${replacement ? 'keeps replacement config' : 'ignores unrelated config writes'}`, async ({
    signal,
  }) => {
    const { root, checkout, tip, plan } = await alreadyGone();
    const marker = join(root, 'removing');
    const progress: MergeCleanup = {};

    await withGit(
      root,
      ['--remove-section'],
      `if (args[1] === '--remove-section') {
  writeFileSync(${JSON.stringify(marker)}, '');
  run(['-c', 'alias.hold=!sleep 30', 'hold']);
}`,
      () => interrupt(signal, checkout, tip, marker, progress),
    );

    assert.equal(progress.unset, undefined);
    assert.equal(await exists(plan), true);
    await git(checkout, 'config', 'branch.other.remote', 'other');

    if (replacement)
      await git(checkout, 'config', 'branch.feat/x.description', 'replacement');

    if (replacement) {
      assert.deepEqual(
        await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
        {
          text: '#7 merged: stayed on main. feat/x was already gone, but its config changed, so its config and plans stayed.',
          cleaned: false,
        },
      );

      assert.equal(
        await git(checkout, 'config', 'branch.feat/x.description'),
        'replacement',
      );

      assert.equal(await exists(plan), true);

      return;
    }

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      {
        text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
        cleaned: true,
      },
    );

    assert.equal(await config(checkout), '');
    assert.equal(await exists(plan), false);
    await git(checkout, 'update-ref', 'refs/heads/feat/x', tip);
  });
