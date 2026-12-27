import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { deleteDirectBranch } from '../../../src/core/repository/branch-deletion.js';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import { git } from '../../fixtures/git.js';
import { merged, withGit } from '../../fixtures/merged.js';
import { exists } from '../../fixtures/within.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

configureGitEnvironment();

test('cancelling a prepared branch deletion releases both refs for retry', async () => {
  const { checkout, tip } = await merged();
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

test('a branch a linked worktree checks out during the final config read stays', async () => {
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
if (existsSync(${JSON.stringify(listed)}))
  run(['-C', ${JSON.stringify(linked)}, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x']);
else writeFileSync(${JSON.stringify(listed)}, '');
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
