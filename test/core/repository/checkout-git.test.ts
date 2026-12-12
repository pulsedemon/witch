import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  configValue,
  deleteDirectBranch,
  fastForward,
  gitIn,
  unlessExit1,
} from '../../../src/core/repository/checkout-git.js';
import type { CheckoutProgress } from '../../../src/core/repository/checkout-git.js';
import { git, identity } from '../../fixtures/git.js';
import { merge, merged, withGit } from '../../fixtures/merged.js';
import { exists } from '../../fixtures/within.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

configureGitEnvironment();

test('Git config preserves a null cancellation reason', async () => {
  const signal = AbortSignal.abort(null);

  await assert.rejects(
    configValue(gitIn(process.cwd(), signal), 'branch.main.remote'),
    (reason: unknown) => reason === signal.reason,
  );
});

test('only numeric Git exit 1 becomes the absent value', async () => {
  assert.equal(await unlessExit1(Promise.resolve('value'), 'absent'), 'value');

  assert.equal(
    await unlessExit1(Promise.reject({ code: 1 }), 'absent'),
    'absent',
  );

  for (const reason of [undefined, null, { code: '1' }, { code: 2 }])
    await assert.rejects(
      unlessExit1(Promise.reject(reason), 'absent'),
      (error: unknown) => error === reason,
    );
});

for (const mode of ['ahead', 'behind', 'annotated tag'])
  test(`fastForward checkpoints HEAD when the base is ${mode}`, async () => {
    const { checkout, other } = await merged();
    await git(checkout, 'switch', 'main');
    let target: string;

    if (mode === 'ahead') {
      await git(checkout, 'commit', '--allow-empty', '-m', 'local');
      target = await git(checkout, 'rev-parse', 'HEAD');
      assert.notEqual(target, await git(checkout, 'rev-parse', 'origin/main'));
    } else {
      await merge(other, 'feat/x');
      target = await git(other, 'rev-parse', 'HEAD');

      if (mode === 'annotated tag') {
        await git(checkout, 'fetch');
        await git(checkout, 'tag', '-a', 'release', '-m', 'release', target);
        await git(checkout, 'config', 'branch.main.remote', '.');
        await git(checkout, 'config', 'branch.main.merge', 'refs/tags/release');
        assert.notEqual(await git(checkout, 'rev-parse', 'release'), target);
      }
    }

    const progress: CheckoutProgress = {};
    assert.equal(await fastForward(gitIn(checkout), 'main', progress), true);
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), target);
    assert.deepEqual(progress, { head: target, target, done: true });
  });

test('fastForward refuses a base committed ahead during its ancestry read', async () => {
  const { root, checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  await merge(other, 'feat/x');
  const target = await git(other, 'rev-parse', 'HEAD');
  const marker = join(root, 'advanced');
  const progress: CheckoutProgress = {};

  const result = await withGit(
    root,
    ['merge-base'],
    `if (args[0] === 'merge-base' && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '');
  if (run([...${JSON.stringify(identity)}, 'merge', '--ff-only', ${JSON.stringify(target)}], 'ignore').status) process.exit(1);
  if (run([...${JSON.stringify(identity)}, 'commit', '--allow-empty', '-m', 'competing'], 'ignore').status) process.exit(1);
}`,
    () => fastForward(gitIn(checkout), 'main', progress),
  );

  assert.equal(result, false);
  const head = await git(checkout, 'rev-parse', 'HEAD');
  assert.notEqual(head, target);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD~1'), target);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(progress.head, undefined);
  assert.equal(progress.target, undefined);
  assert.equal(progress.done, undefined);
});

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
    true,
  );

  assert.equal(await git(checkout, 'rev-parse', upstream), tip);
});
