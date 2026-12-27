import assert from 'node:assert/strict';
import { appendFile, chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { deleteDirectBranch } from '../../../src/core/repository/branch-deletion.js';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import { git } from '../../fixtures/git.js';
import {
  freshMerged,
  idle,
  merge,
  merged,
  pullRequest,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { exists } from '../../fixtures/within.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

configureGitEnvironment();

test('cancelling a prepared branch deletion releases both refs for retry', async () => {
  const { checkout, tip } = await withRefFormat('files');
  await git(checkout, 'switch', 'main');
  const branch = 'feat/x';
  const upstream = 'refs/remotes/origin/feat/x';
  const controller = new AbortController();
  const real = gitIn(checkout, controller.signal);

  const locks = [`refs/heads/${branch}`, upstream].map((ref) =>
    join(checkout, '.git', ref + '.lock'),
  );

  const interrupted = Object.assign(
    async (...args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        assert.deepEqual(await Promise.all(locks.map(exists)), [true, true]);
        controller.abort();
      }

      return real(...args);
    },
    { cwd: checkout, signal: controller.signal },
  );

  await assert.rejects(
    deleteDirectBranch(interrupted, branch, tip, { upstream, tip }),
    (error: unknown) => error === controller.signal.reason,
  );

  assert.equal(await git(checkout, 'rev-parse', branch), tip);
  assert.equal(await git(checkout, 'rev-parse', upstream), tip);
  assert.deepEqual(await Promise.all(locks.map(exists)), [false, false]);

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), branch, tip, { upstream, tip }),
    undefined,
  );

  assert.equal(await git(checkout, 'rev-parse', upstream), tip);
});

test('a config change during the final upstream lookup keeps an approved branch', async () => {
  const { checkout, origin, other, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const real = gitIn(checkout);

  const repointing = Object.assign(
    async (...args: string[]) => {
      if (args.includes('--format=%(upstream)'))
        await real('remote', 'set-url', 'origin', other);

      return real(...args);
    },
    { cwd: checkout, signal: undefined },
  );

  const kept = await deleteDirectBranch(repointing, 'feat/x', tip, {
    upstream: 'refs/remotes/origin/feat/x',
    tip,
    approve: async () =>
      (await real('remote', 'get-url', 'origin')) === origin
        ? undefined
        : 'its remote changed',
  });

  assert.equal(kept, 'Git config changed while its deletion was checked');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

test('a branch a linked worktree checks out during approval stays', async () => {
  const { root, checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', '--detach', linked, tip);

  await assert.rejects(
    deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      upstream: 'refs/remotes/origin/feat/x',
      tip,
      approve: async () => {
        await git(linked, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x');

        return undefined;
      },
    }),
    /branch feat\/x is held by a worktree/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

/** a fresh fixture whose refs use `format`, since the shared template keeps whichever format created it. */
async function withRefFormat(format: 'files' | 'reftable') {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', format);

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  return freshMerged();
}

for (const format of ['files', 'reftable'] as const)
  test(`a branch a linked worktree checks out during the final config read stays with ${format} refs`, async (t) => {
    const { root, checkout, tip } = await withRefFormat(format);

    if (
      format === 'reftable' &&
      (await git(checkout, 'rev-parse', '--show-ref-format')) !== format
    )
      t.skip('requires reftable support');

    await git(checkout, 'switch', 'main');
    const linked = join(root, 'linked');
    await git(checkout, 'worktree', 'add', '--detach', linked, tip);
    const listed = join(root, 'listed');

    await assert.rejects(
      withGit(
        root,
        ['--list'],
        `
const count = existsSync(${JSON.stringify(listed)}) ? readFileSync(${JSON.stringify(listed)}, 'utf8').length : 0;
if (count === 2 && run(['-C', ${JSON.stringify(linked)}, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x']).status !== 0)
  process.exit(1);
writeFileSync(${JSON.stringify(listed)}, 'x'.repeat(count + 1));
`,
        () =>
          deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
            upstream: 'refs/remotes/origin/feat/x',
            tip,
          }),
      ),
      /branch feat\/x is held by a worktree/,
    );

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.equal(await readFile(listed, 'utf8'), 'xxx');
  });

for (const change of ['tracking', 'worktree'] as const)
  test(`cleanup keeps a branch whose ${change} changes during the prepared worktree scan`, async () => {
    const { root, checkout, other, tip } = await withRefFormat('files');
    const ref = 'refs/heads/feat/x';
    const key = 'branch.feat/x.merge';
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    const linked = join(root, 'linked');
    await write(plan, '`git switch -c feat/x`.\n');
    await merge(other, 'feat/x');
    await git(checkout, 'worktree', 'add', '--detach', linked, tip);

    const action =
      change === 'tracking'
        ? ['config', '--file', '.git/config', key, 'refs/heads/main']
        : ['-C', linked, 'symbolic-ref', 'HEAD', ref];

    const format = '--format=%(refname)%09%(worktreepath)';

    const cleanup = withGit(
      root,
      [format],
      `
if (args[2] === ${JSON.stringify(ref)} && existsSync('.git/refs/heads/feat/x.lock') && !existsSync(${JSON.stringify(join(root, 'scanned'))})) {
  writeFileSync(${JSON.stringify(join(root, 'scanned'))}, '');
  const scan = run(args, 'pipe');
  if (scan.status !== 0 || scan.stdout.toString() !== ${JSON.stringify(ref + '\t\n')}) {
    process.stderr.write(scan.stderr + 'unexpected scan: ' + JSON.stringify(scan.stdout.toString()) + '\\n');
    process.exit(1);
  }
  const acted = run(${JSON.stringify(action)}, 'pipe');
  if (acted.status !== 0) {
    process.stderr.write(acted.stderr);
    process.exit(1);
  }
  process.stdout.write(scan.stdout);
  process.exit(0);
}
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    if (change === 'tracking') {
      const result = await cleanup;
      assert.ok(typeof result === 'object' && !result.cleaned);

      assert.match(
        result.text,
        /Git config changed while its deletion was checked/,
      );
    } else {
      await assert.rejects(cleanup, /branch feat\/x is held by a worktree/);
      assert.equal(await git(linked, 'symbolic-ref', 'HEAD'), ref);
    }

    assert.equal(await git(checkout, 'rev-parse', ref), tip);

    assert.equal(
      await git(checkout, 'config', '--file', '.git/config', key),
      change === 'tracking' ? 'refs/heads/main' : ref,
    );

    assert.ok(await exists(plan));
  });

test('a rebase that starts during the final config read keeps the branch', async () => {
  const { root, checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', '--detach', linked, tip);
  const listed = join(root, 'listed');

  await assert.rejects(
    withGit(
      root,
      ['--list'],
      `
const count = existsSync(${JSON.stringify(listed)}) ? readFileSync(${JSON.stringify(listed)}, 'utf8').length : 0;
if (count === 2) {
  require('node:fs').mkdirSync('.git/worktrees/linked/rebase-merge', { recursive: true });
  writeFileSync('.git/worktrees/linked/rebase-merge/update-refs', 'refs/heads/feat/x\\n' + ${JSON.stringify(tip)} + '\\n' + '0'.repeat(${tip.length}) + '\\n');
}
writeFileSync(${JSON.stringify(listed)}, 'x'.repeat(count + 1));
`,
      () =>
        deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
          upstream: 'refs/remotes/origin/feat/x',
          tip,
        }),
    ),
    /branch feat\/x is held by a worktree/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await readFile(listed, 'utf8'), 'xxx');
});

test('a committed branch deletion hook can write unrelated Git config', async () => {
  const { checkout, other, tip } = await merged();
  const hook = join(checkout, '.git/hooks/reference-transaction');
  await merge(other, 'feat/x');

  await write(
    hook,
    `#!/bin/sh
[ "$1" = committed ] || exit 0
while read -r old new ref; do
  if [ "$ref" = refs/heads/feat/x ]; then
    git config --file .git/config witch.writer ok || exit 1
  fi
done
`,
  );

  await chmod(hook, 0o755);
  const result = await cleanUpMerge(checkout, pullRequest(tip), idle);
  assert.ok(typeof result === 'object' && result.cleaned);
  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');

  assert.equal(
    await git(checkout, 'config', '--file', '.git/config', 'witch.writer'),
    'ok',
  );
});

test('a config larger than the command buffer still lets a checked branch go', async () => {
  const { checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');

  // about 1.5 MB of settings
  const lines = Array.from(
    { length: 20_000 },
    (_, i) => `\tkey${i} = ${'v'.repeat(60)}`,
  );

  await appendFile(
    join(checkout, '.git/config'),
    `[witch]\n${lines.join('\n')}\n`,
  );

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      upstream: 'refs/remotes/origin/feat/x',
      tip,
    }),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
});

test('a branch a commit moved past stays, and its deletion fails', async () => {
  const { checkout, tip } = await merged();
  await git(checkout, 'commit', '--allow-empty', '-m', 'later');
  const later = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'switch', 'main');

  await assert.rejects(
    deleteDirectBranch(gitIn(checkout), 'feat/x', tip),
    /cannot lock ref 'refs\/heads\/feat\/x'/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), later);
});

for (const tag of ['refs/remotes/origin/feat', 'refs/remotes/origin/feat/x'])
  test(`a branch whose upstream is gone goes despite a tag named ${tag}`, async () => {
    const { checkout, tip } = await merged();
    await git(checkout, 'switch', 'main');
    const upstream = 'refs/remotes/origin/feat/x';
    await git(checkout, 'update-ref', '-d', upstream);
    await git(checkout, 'tag', tag, 'main');

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, { upstream }),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
  });

test('a branch whose upstream is gone goes beside a loose parent ref that differs in case', async ({
  skip,
}) => {
  const { checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const upstream = 'refs/remotes/origin/feat/x';
  await git(checkout, 'update-ref', '-d', upstream);
  await git(checkout, 'update-ref', 'refs/remotes/origin/Feat', 'main');

  // only a case-insensitive filesystem lets Feat block the feat/x lock
  skip(
    !(await exists(join(checkout, '.git', 'refs/remotes/origin/feat'))),
    'needs a case-insensitive filesystem',
  );

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, { upstream }),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
});
