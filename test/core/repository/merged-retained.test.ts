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
  withGit,
  write,
} from '../../fixtures/merged.js';
import { git, identity } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

async function retainedHead(github = true) {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  await merge(other, 'feat/x', true);
  const progress: MergeCleanup = {};
  const pr = pullRequest(tip);

  if (github) pr.url = url;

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

async function changeBeforeBinding(commands: string[][], github = true) {
  const head = await retainedHead(github);
  const marker = join(head.root, 'read-base');

  const result = await withGit(
    head.root,
    ['branch.feat/x.merge'],
    `if (args.join(' ') === 'config --get-all branch.feat/x.merge') {
       const marker = ${JSON.stringify(marker)};
       if (existsSync(marker)) {
         for (const command of ${JSON.stringify(commands)})
           if (run(command, 'pipe').status !== 0) process.exit(2);
       } else writeFileSync(marker, '');
     }`,
    () => head.clean('echo 0'),
  );

  return { ...head, result };
}

test('a retarget between the tracking and merge reads keeps the branch and plan', async () => {
  const { checkout, tip, plan, result } = await changeBeforeBinding([
    ['config', 'branch.feat/x.merge', 'refs/heads/main'],
    [
      'config',
      'remote.origin.fetch',
      '+refs/heads/main:refs/remotes/origin/feat/x',
    ],
  ]);

  assert.deepEqual(result, {
    cleaned: false,
    text: '#7 merged, but its upstream changed, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

async function deletedBeforeBinding() {
  const head = await changeBeforeBinding([
    ['switch', 'main'],
    ['branch', '-D', 'feat/x'],
  ]);

  assert.equal(head.result, 'retry');

  return head;
}

for (const timing of [
  'none',
  'before retry',
  'after the first config read',
  'during the status read before the config check',
])
  test(`a branch deleted between upstream reads, replacement config: ${timing}`, async () => {
    const { root, checkout, plan, clean } = await deletedBeforeBinding();

    if (timing === 'before retry') {
      await git(checkout, 'config', 'branch.feat/x.remote', 'origin');
      await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');
    }

    const retry = () => clean('echo 0');

    const resumed =
      timing === 'after the first config read'
        ? await withGit(
            root,
            ['--get-regexp'],
            `if (args.at(-1).includes('feat/x') && run(args, 'pipe').status === 1) {
               if (run(['config', 'branch.feat/x.remote', 'origin']).status !== 0 ||
                   run(['config', 'branch.feat/x.merge', 'refs/heads/main']).status !== 0)
                 process.exit(2);
               process.exit(1);
             }`,
            retry,
          )
        : timing === 'during the status read before the config check'
          ? await withGit(
              root,
              ['--porcelain=v2'],
              `const marker = ${JSON.stringify(join(root, 'status-read'))};
               if (!existsSync(marker)) writeFileSync(marker, '');
               else if (run(['config', 'branch.feat/x.remote', 'origin']).status !== 0 ||
                        run(['config', 'branch.feat/x.merge', 'refs/heads/main']).status !== 0)
                 process.exit(2);`,
              retry,
            )
          : await retry();

    if (timing === 'none') {
      assert.ok(resumed && typeof resumed === 'object' && resumed.cleaned);
      assert.equal(await exists(plan), false);

      return;
    }

    assert.deepEqual(resumed, {
      cleaned: false,
      text: '#7 merged: stayed on main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
    });

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );

    assert.ok(await exists(plan));
  });

test('a retry after a retarget to the base keeps the original decision', async () => {
  const { checkout, clean, tip, plan, result } = await changeBeforeBinding([
    ['config', 'branch.feat/x.merge', 'refs/heads/main'],
  ]);

  assert.deepEqual(result, {
    cleaned: false,
    text: '#7 merged, but its upstream changed, so it stays.',
  });

  assert.deepEqual(await clean('echo 0'), result);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a deletion handoff pulls an untracked base and leaves a dotted neighbor alone', async () => {
  const { checkout, plan, clean, result } = await changeBeforeBinding(
    [
      ['switch', 'main'],
      ['branch', '--unset-upstream', 'main'],
      ['branch', '-D', 'feat/x'],
      ['config', 'branch.feat/x.backup.remote', 'origin'],
    ],
    false,
  );

  assert.equal(result, 'retry');
  const target = await git(checkout, 'rev-parse', 'origin/main');
  assert.notEqual(await git(checkout, 'rev-parse', 'main'), target);

  assert.deepEqual(await clean('echo 0'), {
    cleaned: true,
    text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'main'), target);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.backup.remote'),
    'origin',
  );

  assert.equal(await exists(plan), false);
});

async function fallbackCheckout() {
  const head = await changeBeforeBinding(
    [
      ['switch', 'main'],
      ['branch', '--unset-upstream', 'main'],
      ['branch', '-D', 'feat/x'],
    ],
    false,
  );

  assert.equal(head.result, 'retry');

  return head;
}

test('the fallback fetch uses the saved endpoint while origin temporarily changes', async () => {
  const { root, checkout, origin, clean, tip } = await fallbackCheckout();
  const target = await git(origin, 'rev-parse', 'main');
  const other = join(root, 'replacement.git');
  await git(root, 'clone', '--bare', origin, other);
  await git(other, 'update-ref', 'refs/heads/main', tip);
  assert.notEqual(target, tip);

  await withGit(
    root,
    ['fetch'],
    `const original = run(['remote', 'get-url', 'origin'], 'pipe').stdout.toString().trim();
     const set = url => {
       if (run(['remote', 'set-url', 'origin', url]).status !== 0) process.exit(2);
     };
     set(${JSON.stringify(other)});
     const fetched = run(args);
     set(original);
     process.exit(fetched.status ?? 1);`,
    () => clean('echo 0'),
  );

  assert.equal(await git(checkout, 'rev-parse', 'main'), target);
});

test('the fallback fetch leaves main alone if it gains an upstream', async () => {
  const { root, checkout, clean } = await fallbackCheckout();
  const before = await git(checkout, 'rev-parse', 'main');
  assert.notEqual(before, await git(checkout, 'rev-parse', 'origin/main'));

  await assert.rejects(
    withGit(
      root,
      ['fetch'],
      `if (run(['branch', '--set-upstream-to=origin/feat/x', 'main'], 'pipe').status !== 0)
         process.exit(2);`,
      () => clean('echo 0'),
    ),
    /the checkout left main or changed during the fetch/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'main'), before);
});

test('the fallback pull leaves main alone if its prepared hook adds an upstream', async () => {
  const { checkout, clean } = await fallbackCheckout();
  const before = await git(checkout, 'rev-parse', 'main');
  assert.notEqual(before, await git(checkout, 'rev-parse', 'origin/main'));
  const hook = join(checkout, '.git/hooks/reference-transaction');

  await write(
    hook,
    `#!/bin/sh
if [ "$1" = prepared ] && grep -q ' refs/heads/main$'; then
  git config branch.main.remote origin && git config branch.main.merge refs/heads/main
fi
`,
  );

  await chmod(hook, 0o755);

  await assert.rejects(
    clean('echo 0'),
    /main didn't fast-forward: main gained an upstream while its fast-forward was prepared/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'main'), before);
  assert.equal(await git(checkout, 'status', '--porcelain', '-uno'), '');

  assert.equal(
    await git(checkout, 'rev-parse', '--abbrev-ref', 'main@{upstream}'),
    'origin/main',
  );
});

test('a deletion handoff fetches the base even when its tracking ref maps to release', async () => {
  const { checkout, origin, tip, clean } = await fallbackCheckout();
  const target = await git(origin, 'rev-parse', 'refs/heads/main');
  assert.notEqual(target, tip);
  await git(origin, 'branch', 'release', tip);

  await git(
    checkout,
    'config',
    'remote.origin.fetch',
    '+refs/heads/release:refs/remotes/origin/main',
  );

  await git(checkout, 'update-ref', 'refs/remotes/origin/main', tip);
  await clean('echo 0');
  assert.equal(await git(checkout, 'rev-parse', 'main'), target);
});

for (const timing of ['before', 'during'])
  test(`an untracked base stays put when the remote changes ${timing} the fallback fetch`, async () => {
    const { root, checkout, origin, clean } = await fallbackCheckout();
    const before = await git(checkout, 'rev-parse', 'main');
    assert.notEqual(before, await git(checkout, 'rev-parse', 'origin/main'));
    const other = join(root, 'replacement.git');
    await git(root, 'clone', '--bare', origin, other);
    const repoint = ['remote', 'set-url', 'origin', other];

    if (timing === 'before') await git(checkout, ...repoint);

    await assert.rejects(
      withGit(
        root,
        ['fetch'],
        timing === 'before'
          ? 'process.exit(2);'
          : `if (run(${JSON.stringify(repoint)}, 'pipe').status !== 0) process.exit(2);`,
        () => clean('echo 0'),
      ),
      /main didn't fast-forward: the head remote changed during cleanup/,
    );

    assert.equal(await git(checkout, 'rev-parse', 'main'), before);
  });

test('writes to /dev/null with global config disabled do not defer cleanup', async () => {
  const { root, plan, clean } = await deletedBeforeBinding();

  const result = await withGit(
    root,
    ['--porcelain=v2'],
    "writeFileSync('/dev/null', 'output');",
    () => clean('echo 0'),
  );

  assert.ok(result && typeof result === 'object' && result.cleaned);
  assert.equal(await exists(plan), false);
});

for (const change of [
  'a tracked branch',
  'an unborn branch',
  'local config',
  'worktree config',
  'included config',
])
  test(`${change} created during status revalidation keeps the plan`, async () => {
    const { root, checkout, tip, plan, clean } = await deletedBeforeBinding();
    const marker = join(root, 'config-reads');
    const linked = join(root, 'linked');
    const include = join(root, 'extra');
    const setting = ['branch.feat/x.remote', 'origin'];
    let command = ['config', ...setting];
    let reads = 'xx';

    if (change === 'a tracked branch')
      command = ['branch', '--track', 'feat/x', 'origin/feat/x'];
    else if (change === 'an unborn branch') {
      await git(checkout, 'worktree', 'add', '--detach', linked);
      command = ['-C', linked, 'switch', '--orphan', 'feat/x'];
    } else if (change === 'worktree config') {
      await git(checkout, 'config', 'extensions.worktreeConfig', 'true');
      command = ['config', '--worktree', ...setting];
      reads = 'xxx';
    } else if (change === 'included config') {
      await git(checkout, 'config', 'include.path', include);
      command = ['config', '--file', include, ...setting];
      reads = 'xxx';
    }

    const resumed = await withGit(
      root,
      ['--get-regexp', '--porcelain=v2'],
      `const marker = ${JSON.stringify(marker)};
     if (args.includes('--get-regexp') && args.at(-1).includes('feat/x'))
       writeFileSync(marker, 'x', { flag: 'a' });
     if (args.includes('status') && existsSync(marker) && readFileSync(marker, 'utf8') === '${reads}')
       if (run(${JSON.stringify(command)}, 'pipe').status !== 0) process.exit(2);`,
      () => clean('echo 0'),
    );

    if (change === 'an unborn branch') {
      assert.deepEqual(resumed, {
        cleaned: false,
        text: '#7 merged, but feat/x is checked out, rebased or bisected in a worktree, so it stays.',
      });

      assert.equal(
        await git(linked, 'symbolic-ref', 'HEAD'),
        'refs/heads/feat/x',
      );

      assert.ok(await exists(plan));

      return;
    }

    if (change === 'a tracked branch') {
      assert.deepEqual(resumed, {
        cleaned: false,
        text: '#7 merged, but feat/x was recreated, so it stays.',
      });

      assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
      assert.ok(await exists(plan));

      return;
    }

    assert.equal(resumed, 'retry');
    assert.ok(await exists(plan));

    assert.deepEqual(await clean('echo 0'), {
      cleaned: false,
      text: '#7 merged: stayed on main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
    });

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.remote'),
      'origin',
    );

    assert.ok(await exists(plan));
  });

for (const timing of [
  'before lookup',
  'during negative lookup',
  'during positive lookup',
])
  test(`an edit keeps the plan (replacement config check: ${timing})`, async () => {
    const { root, plan, clean } = await deletedBeforeBinding();
    const marker = join(root, 'checked-config');

    const resumed = await withGit(
      root,
      ['--get-regexp'],
      `if (args.at(-1).includes('feat/x')) {
         const marker = ${JSON.stringify(marker)};
         const first = !existsSync(marker);
         if (first) writeFileSync(marker, '');
         if (!first && ${timing === 'during positive lookup'} &&
             run(['config', 'branch.feat/x.remote', 'origin']).status !== 0) process.exit(2);
         if (first === ${timing === 'before lookup'}) writeFileSync('.gitignore', '# edited\\n', { flag: 'a' });
         else if (!first) process.exit(2);
       }`,
      () => clean('echo 0'),
    );

    assert.equal(resumed, 'edited');
    assert.ok(await exists(plan));
  });

for (const tracking of [false, true])
  test(`a branch recreated ${tracking ? 'with' : 'without'} tracking during the last config read keeps its plan`, async () => {
    const { root, checkout, tip, plan, clean } = await deletedBeforeBinding();
    const marker = join(root, 'checked-config');

    const recreate = tracking
      ? ['branch', '--track', 'feat/x', 'origin/feat/x']
      : ['branch', '--no-track', 'feat/x', tip];

    const resumed = await withGit(
      root,
      ['--get-regexp'],
      `if (args.at(-1).includes('feat/x')) {
       const marker = ${JSON.stringify(marker)};
       writeFileSync(marker, 'x', { flag: 'a' });
       if (readFileSync(marker, 'utf8') === 'xxx' &&
           run(${JSON.stringify(recreate)}, 'pipe').status !== 0) process.exit(2);
     }`,
      () => clean('echo 0'),
    );

    assert.deepEqual(resumed, {
      cleaned: false,
      text: '#7 merged, but feat/x was recreated, so it stays.',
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

test('a retained head tracking another repository keeps its branch and plan', async () => {
  const { checkout, tip, plan, clean } = await retainedHead();

  await git(
    checkout,
    'remote',
    'set-url',
    'origin',
    'git@github.test:o/fork.git',
  );

  assert.deepEqual(await clean('echo 0'), {
    text: "#7 merged, but origin does not match the merged pull request's repository, so it stays.",
    cleaned: false,
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a retained sibling tracking another repository keeps its branch and plan', async () => {
  const { checkout, tip, origin, clean } = await retainedHead();

  await git(
    checkout,
    'remote',
    'set-url',
    'origin',
    'git@github.test:o/fork.git',
  );

  await git(checkout, 'branch', 'feat/old', tip);
  await git(checkout, 'push', '-u', 'origin', 'feat/old');
  await git(origin, 'update-ref', '-d', 'refs/heads/feat/x');
  const plan = join(checkout, 'docs/superpowers/plans/old.md');
  await write(plan, 'git switch -c feat/old\n');

  assert.deepEqual(await clean('echo 0'), {
    text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
    cleaned: true,
  });

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/old'), tip);
  assert.ok(await exists(plan));
});

for (const scheme of ['git+ssh', 'ssh+git'])
  test(`a retained branch on the same repository over ${scheme} is cleaned up`, async () => {
    const { checkout, plan, clean } = await retainedHead();

    await git(
      checkout,
      'remote',
      'set-url',
      'origin',
      `${scheme}://git@github.test/o/r.git`,
    );

    assert.deepEqual(await clean('echo 0'), {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    });

    assert.deepEqual(await branches(checkout), ['main']);
    assert.equal(await exists(plan), false);
  });

for (const [remote, same] of [
  ['git@github.com:/o/r.git', true],
  ['git@github.com:/o/%72.git', false],
  ['git@github.com:/o/other/../r.git', false],
  ['ssh://git@github%2ecom/o/r.git', true],
  ['git+ssh://git@github.com:/o/r.git', true],
  ['ssh://g%69t@ssh.github.com:443/o/r.git', true],
  ['ssh://g%69t@ssh.github.com:443/o/fork.git', false],
  ['git+ssh://other.test%2f@github.com/o/r.git', false],
] as const)
  test(`retained cleanup ${same ? 'checks' : 'rejects'} ${remote}`, async () => {
    const { checkout, root, origin, tip, plan } = await retainedHead();
    await git(checkout, 'config', 'ssh.variant', 'ssh');
    await git(checkout, 'remote', 'set-url', 'origin', remote);
    const gh = answeringOpenPulls(origin, { 'feat/x': 'echo 1' });

    const request = {
      ...pullRequest(tip),
      url: 'https://github.com/o/r/pull/7',
    };

    const result = await withGh(
      root,
      gh.replaceAll('--hostname github.test', '--hostname github.com'),
      () => cleanUpMerge(checkout, request, idle),
    );

    assert.deepEqual(result, {
      cleaned: false,
      text: same
        ? '#7 merged, but feat/x still heads an open pull request, so it stays.'
        : "#7 merged, but origin does not match the merged pull request's repository, so it stays.",
    });

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.ok(await exists(plan));
  });

for (const [remote, port, canonical, cleanup] of [
  ['git@github-work:o/r.git', 22, undefined, true],
  ['git@github-work:o/r.git', 443, undefined, false],
  ['git@github.com:o/old.git', 22, 'o/r', true],
  ['git@github.com:o/old.git', 22, 'o/other', false],
  ['git@github.com:o/old.git', 22, '', false],
  ['ssh://git@ssh.github.com/o/r.git', 443, undefined, true],
  ['ssh://git@ssh.github.com/o/r.git', 22, undefined, false],
  ['ssh://git@ssh.github.com/o/r.git', 'failed', undefined, false],
] as const)
  test(`retained identity for ${remote} on port ${port} with ${canonical === undefined ? 'no rename' : canonical || 'failed lookup'}`, async () => {
    const { checkout, root, origin, tip, plan } = await retainedHead();
    await git(checkout, 'config', '--unset', 'core.sshCommand');
    await git(checkout, 'config', 'ssh.variant', 'auto');
    await git(checkout, 'remote', 'set-url', 'origin', remote);
    const ssh = join(root, 'bin', 'ssh');
    const checked = join(root, 'checked');
    const resolved = join(root, 'resolved');
    const host = remote.split('@')[1]!.split(/[/:]/)[0]!;
    const hostname = host === 'github-work' ? 'github.com' : host;

    if (host === 'github-work')
      await git(
        checkout,
        'remote',
        'set-url',
        '--push',
        'origin',
        'git@github.com:o/r.git',
      );

    await write(
      ssh,
      `#!/bin/sh
if [ "$1" = -G ]; then
  [ "$*" = "-G -o BatchMode=yes -- git@${host}" ] || exit 1
  touch ${quote(checked)}
  ${port === 'failed' ? 'exit 1' : ''}
  echo "hostname ${hostname}"
  echo "port ${port}"
  echo "user git"
  exit
fi
exec ${quote(join(root, 'ssh'))} "$@"
`,
    );

    await chmod(ssh, 0o755);
    const gh = answeringOpenPulls(origin, { 'feat/x': 'echo 0' });

    const script = `if [ "$*" = 'repo view https://github.com/o/old --json nameWithOwner --jq .nameWithOwner' ]; then
  touch ${quote(resolved)}
  ${canonical ? 'echo ' + canonical : 'exit 1'}
  exit
fi
${gh.replaceAll('--hostname github.test', '--hostname github.com')}`;

    const request = {
      ...pullRequest(tip),
      url: 'https://github.com/o/r/pull/7',
    };

    const result = await withGh(root, script, () =>
      cleanUpMerge(checkout, request, idle),
    );

    assert.ok(await exists(checked));
    assert.equal(await exists(resolved), canonical !== undefined);

    if (canonical === '' || port === 'failed') assert.equal(result, 'retry');
    else
      assert.deepEqual(
        result,
        cleanup
          ? {
              cleaned: true,
              text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
            }
          : {
              cleaned: false,
              text: "#7 merged, but origin does not match the merged pull request's repository, so it stays.",
            },
      );

    assert.deepEqual(
      await branches(checkout),
      cleanup ? ['main'] : ['feat/x', 'main'],
    );

    assert.equal(await exists(plan), !cleanup);
  });
