import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { quote } from '../../../src/shell.js';
import {
  answeringOpenPulls,
  baseTrackingMerge,
  branches,
  idle,
  merge,
  pullRequest,
  url,
  withGh,
  write,
} from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

async function retainedHead() {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  await merge(other, 'feat/x', true);
  const progress: MergeCleanup = {};
  const pr = { ...pullRequest(tip), url };

  const clean = (afterSwitch: string) => {
    const script = answeringOpenPulls(origin, {
      'feat/x': `if [ "$(git branch --show-current)" = main ]; then ${afterSwitch}; else echo 0; fi`,
    });

    return withGh(root, script, () =>
      cleanUpMerge(checkout, pr, idle, { progress }),
    );
  };

  return { root, checkout, origin, tip, plan, clean };
}

test('a push during the switch keeps the retained branch and plan', async () => {
  const { checkout, origin, tip, plan, clean } = await retainedHead();
  const hook = join(checkout, '.git/hooks/post-checkout');

  await write(
    hook,
    `#!/bin/sh\ngit push ${quote(origin)} HEAD:refs/heads/feat/x\n`,
  );

  await chmod(hook, 0o755);

  assert.deepEqual(await clean('echo 0'), {
    cleaned: false,
    text: "#7 merged: switched to main, but feat/x's remote branch has changed since, so it stays.",
  });

  assert.equal(
    await git(origin, 'rev-parse', 'feat/x'),
    await git(origin, 'rev-parse', 'main'),
  );

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a pr opened during the switch keeps the retained branch and plan', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();

  assert.deepEqual(await clean('echo 1'), {
    cleaned: false,
    text: '#7 merged: switched to main, but feat/x still heads an open pull request, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a failed lookup after the switch keeps the retained branch and plan for a retry', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();
  assert.equal(await clean('exit 1'), 'retry');
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));

  assert.deepEqual(await clean('echo 0'), {
    cleaned: true,
    text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
  });

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await exists(plan), false);
});

for (const during of ['switch', 'worktree'] as const)
  test(`a ${during === 'switch' ? 'switch back to' : 'worktree that takes'} the retained branch while its lookup fails keeps it`, async () => {
    const { root, checkout, tip, plan, clean } = await retainedHead();

    const command =
      during === 'switch'
        ? 'git switch feat/x'
        : `git worktree add ${quote(join(root, 'holder'))} feat/x`;

    assert.deepEqual(
      await clean(`${command} >&2; exit 1`),
      during === 'switch'
        ? 'changed'
        : {
            cleaned: false,
            text: '#7 merged: switched to main, but feat/x is checked out, rebased or bisected in a worktree, so it stays.',
          },
    );

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.ok(await exists(plan));
  });

test('a remote repointed during the lookup after the switch keeps the retained branch and plan', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();
  const repoint = 'git remote set-url origin git@github.test:o/fork.git';

  assert.deepEqual(await clean(`${repoint} && echo 0`), {
    cleaned: false,
    text: '#7 merged: switched to main, but its head remote changed during cleanup, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});
