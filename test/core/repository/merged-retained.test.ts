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
import { git, identity } from '../../fixtures/git.js';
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

  const clean = (afterSwitch: string, blocked = idle) => {
    const script = answeringOpenPulls(origin, {
      'feat/x': `if [ "$(git branch --show-current)" = main ]; then ${afterSwitch}; else echo 0; fi`,
    });

    return withGh(root, script, () =>
      cleanUpMerge(checkout, pr, blocked, { progress }),
    );
  };

  const onMain = async () =>
    (await git(checkout, 'branch', '--show-current')) === 'main';

  return { root, checkout, origin, tip, plan, clean, onMain };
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

test('a switch back to the retained branch while its lookup finds an open pr leaves cleanup to the next attempt', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();
  assert.equal(await clean('git switch feat/x >&2; echo 1'), 'changed');
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a retained branch deleted during the lookup after the switch and recreated before the deletion stays with its plan', async () => {
  const { checkout, tip, plan, clean, onMain } = await retainedHead();

  // the peer check after the lookup is the first on the base
  const recreate = async () => {
    if ((await onMain()) && !(await branches(checkout)).includes('feat/x')) {
      await git(checkout, 'branch', 'feat/x', tip);
      await git(checkout, 'branch', '-u', 'origin/feat/x', 'feat/x');
    }

    return false;
  };

  assert.deepEqual(await clean('git branch -D feat/x >&2; echo 0', recreate), {
    cleaned: false,
    text: '#7 merged: switched to main, but feat/x was recreated, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a retained branch deleted while its lookup after the switch fails completes cleanup', async () => {
  const { checkout, plan, clean } = await retainedHead();

  assert.deepEqual(await clean('git branch -D feat/x >&2; exit 1'), {
    cleaned: true,
    text: '#7 merged: switched to main and pulled. feat/x was already gone; removed plan x.md.',
  });

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await exists(plan), false);
});

test('a retained branch deleted during the lookup after the switch and recreated while the peer check defers stays with its plan', async () => {
  const { checkout, tip, plan, clean, onMain } = await retainedHead();
  let deferred = false;

  const recreate = async () => {
    if (deferred || !(await onMain())) return false;

    await git(checkout, 'branch', 'feat/x', tip);
    await git(checkout, 'branch', '-u', 'origin/feat/x', 'feat/x');
    deferred = true;

    return true;
  };

  assert.equal(
    await clean('git branch -D feat/x >&2; echo 0', recreate),
    'retry',
  );

  assert.deepEqual(await clean('echo 0', recreate), {
    cleaned: false,
    text: '#7 merged: switched to main, but feat/x was recreated, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a retained branch whose upstream source changes while its lookup runs after the switch stays with its plan', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();

  // the branch now follows feat/y, which a fetch refspec maps onto the tracking ref the lookup already read
  const retarget =
    "git config branch.feat/x.merge refs/heads/feat/y && git config remote.origin.fetch '+refs/heads/feat/y:refs/remotes/origin/feat/x'; echo 0";

  assert.deepEqual(await clean(retarget), {
    cleaned: false,
    text: '#7 merged: switched to main, but its upstream changed, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a retained branch that moves while its lookup after the switch fails stays', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();
  const newer = `"$(git ${identity.join(' ')} commit-tree -p feat/x -m newer 'feat/x^{tree}')"`;

  assert.deepEqual(await clean(`git branch -f feat/x ${newer} >&2; exit 1`), {
    cleaned: false,
    text: "#7 merged: switched to main, but feat/x's last commit isn't the one it merged, so it stays.",
  });

  assert.notEqual(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a peer turn after the switch defers retained cleanup with its progress', async () => {
  const { checkout, plan, clean, onMain } = await retainedHead();
  let deferred = false;

  const peerOnce = async () => {
    if (deferred || !(await onMain())) return false;

    deferred = true;

    return true;
  };

  assert.equal(await clean('echo 0', peerOnce), 'retry');

  assert.deepEqual(await clean('echo 0', peerOnce), {
    cleaned: true,
    text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
  });

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await exists(plan), false);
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

test('a retained branch keeps the upstream identity captured before its initial open pr lookup', async () => {
  const { root, checkout, origin, tip, plan } = await retainedHead();

  const gh = answeringOpenPulls(origin, {
    'feat/x': `if [ "$(git branch --show-current)" = feat/x ]; then
      git config branch.feat/x.merge refs/heads/feat/y &&
      git config remote.origin.fetch '+refs/heads/feat/y:refs/remotes/origin/feat/x' || exit 1
    fi
    echo 0`,
  });

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
  );

  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});
