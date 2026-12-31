import assert from 'node:assert/strict';
import { appendFile, chmod, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  fastForward,
  gitIn,
  read,
} from '../../../src/core/repository/checkout-git.js';
import type { CheckoutProgress } from '../../../src/core/repository/checkout-git.js';
import { atSwitch } from '../../../src/core/repository/merged-switch.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import { git } from '../../fixtures/git.js';
import {
  branches,
  duringFetch,
  editAfterSwitch,
  idle,
  interrupt,
  planned,
  pullRequest,
  pushingOnBase,
  switched,
  url,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { quote } from '../../../src/shell.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

/** a branch at main with an upstream that's gone, so pruning deletes it. */
async function addOld(checkout: string, name = 'feat/old') {
  await git(checkout, 'branch', name, 'main');
  await git(checkout, 'config', `branch.${name}.remote`, 'origin');
  await git(checkout, 'config', `branch.${name}.merge`, `refs/heads/${name}`);
}

test('a cleanup whose checkout left its switch with a commit on the base finishes there without pulling', async () => {
  const { checkout, tip, plan, progress } = await switched();
  await git(checkout, 'commit', '--allow-empty', '-m', 'on main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  const request = pullRequest(tip);
  await appendFile(join(checkout, '.gitignore'), 'edit\n');

  // tracked edits hold it away from the switch too
  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'edited',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await exists(plan), true);
  await git(checkout, 'restore', '.gitignore');

  const result = {
    text: '#7 merged: switched to main, deleted branch feat/x, and plan x.md.',
    cleaned: true,
  };

  assert.deepEqual(
    await cleanUpMerge(checkout, request, idle, { progress }),
    result,
  );

  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);

  // as when its interrupted install refresh resumes where cleanup left the checkout, and not once the checkout moves
  assert.deepEqual(
    await cleanUpMerge(checkout, request, idle, { progress }),
    result,
  );

  await git(checkout, 'commit', '--allow-empty', '-m', 'after');

  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'changed',
  );

  const manual = await git(checkout, 'rev-parse', 'HEAD');

  // the refresh found the checkout already ahead and stopped during install
  progress.install = {
    root: progress.plans?.root,
    checkout: { head: manual, target: manual, done: true },
  };

  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'changed',
  );

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await exists(plan), false);
});

async function advanceFromRemote(checkout: string, other: string) {
  await git(other, 'commit', '--allow-empty', '-m', 'advance main');
  await git(other, 'push', 'origin', 'main');
  await git(checkout, 'fetch', 'origin');
  await git(checkout, 'merge', '--ff-only', 'origin/main');

  return git(checkout, 'rev-parse', 'origin/main');
}

for (const position of ['at', 'away from'])
  test(`a finished cleanup ${position} its switch resumes after its refresh stopped in post-merge`, async () => {
    const { checkout, other, tip, progress } = await switched();

    if (position === 'away from') await advanceFromRemote(checkout, other);

    const request = pullRequest(tip);
    const result = await cleanUpMerge(checkout, request, idle, { progress });
    assert.equal(typeof result, 'object');
    const head = await git(checkout, 'rev-parse', 'HEAD');
    const target = await advanceFromRemote(checkout, other);

    const refresh: CheckoutProgress = {
      head,
      target,
      published: target,
      phase: 'checking',
    };

    progress.install = { root: progress.plans?.root, checkout: refresh };

    assert.deepEqual(
      await cleanUpMerge(checkout, request, idle, { progress }),
      result,
    );

    await git(checkout, 'reset', '--hard', head);

    assert.deepEqual(
      await cleanUpMerge(checkout, request, idle, { progress }),
      result,
    );

    assert.ok(await fastForward(gitIn(checkout), 'main', refresh));
    assert.equal(refresh.head, target);
    assert.equal(refresh.done, true);

    assert.deepEqual(
      await cleanUpMerge(checkout, request, idle, { progress }),
      result,
    );
  });

for (const completed of [true, false])
  test(`a${completed ? ' completed' : 'n interrupted'} no-op refresh resumes at the finish after the upstream returns there`, async () => {
    const { checkout, origin, other, tip, progress } = await switched();
    const request = pullRequest(tip);
    const result = await cleanUpMerge(checkout, request, idle, { progress });
    assert.equal(typeof result, 'object');
    const head = await git(checkout, 'rev-parse', 'HEAD');
    const target = await advanceFromRemote(checkout, other);

    const refresh: CheckoutProgress = {
      head,
      target,
      published: target,
      phase: 'checking',
    };

    progress.install = { root: progress.plans?.root, checkout: refresh };
    await git(checkout, 'reset', '--hard', head);
    await git(origin, 'update-ref', 'refs/heads/main', head, target);

    // the retry records its plan before it checks the checkout again
    if (completed)
      assert.ok(await fastForward(gitIn(checkout), 'main', refresh));
    else refresh.target = head;

    assert.equal(refresh.done, completed || undefined);
    assert.equal(refresh.head, head);
    assert.equal(refresh.published, target);

    assert.deepEqual(
      await cleanUpMerge(checkout, request, idle, { progress }),
      result,
    );

    await git(checkout, 'merge', '--ff-only', target);

    assert.equal(
      await cleanUpMerge(checkout, request, idle, { progress }),
      'changed',
    );
  });

test('a finished cleanup away from its switch follows its install refresh only to a commit the refresh published', async () => {
  const { checkout, other, tip, progress } = await switched();
  const head = await advanceFromRemote(checkout, other);
  const request = pullRequest(tip);
  const result = await cleanUpMerge(checkout, request, idle, { progress });
  // the refresh planned a fast-forward and was interrupted before its ref update, and the base moved there since
  const target = await advanceFromRemote(checkout, other);

  const checkpoint: CheckoutProgress = {
    phase: 'checking',
    head,
    target,
  };

  progress.install = { root: progress.plans?.root, checkout: checkpoint };

  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'changed',
  );

  await git(checkout, 'reset', '--hard', head);

  assert.deepEqual(
    await cleanUpMerge(checkout, request, idle, { progress }),
    result,
  );

  await git(checkout, 'reset', '--hard', target);
  // the same checkpoint once the refresh published that commit, which is where it left the checkout
  checkpoint.phase = 'published';
  checkpoint.published = target;

  assert.deepEqual(
    await cleanUpMerge(checkout, request, idle, { progress }),
    result,
  );
});

test('a cleanup whose base was reset after the switch leaves branches that base no longer has', async () => {
  const { checkout, tip, progress } = await planned();
  await git(checkout, 'switch', '-c', 'feat/old', 'main');
  await git(checkout, 'commit', '--allow-empty', '-m', 'old');
  await git(checkout, 'config', 'branch.feat/old.remote', 'origin');
  await git(checkout, 'config', 'branch.feat/old.merge', 'refs/heads/feat/old');
  // merged into main here only, so main has feat/old with a gone upstream when the cleanup switches
  await git(checkout, 'switch', 'main');
  await git(checkout, 'merge', '--no-ff', '-m', 'merge feat/old', 'feat/old');
  await git(checkout, 'switch', 'feat/x');
  await editAfterSwitch(checkout, pullRequest(tip), progress);
  const old = await git(checkout, 'rev-parse', 'feat/old');
  await git(checkout, 'reset', '--hard', 'origin/main');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/old'), old);
});

test('a cleanup whose pull failed after the deletion finishes where the checkout went and names its switch', async () => {
  const { root, checkout, tip, progress } = await planned();
  await duringFetch(root, checkout, 'process.exit(1);', 'after-deletion');

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      message:
        /^#7 merged: switched to main and deleted branch feat\/x, and plan x\.md, but main didn't fast-forward: /,
    },
  );

  await git(checkout, 'switch', '-c', 'feat/y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );

  assert.deepEqual(await branches(checkout), ['feat/y', 'main']);
});

for (const [leaving, leave] of [
  [
    'another branch',
    (checkout: string) => git(checkout, 'switch', '-c', 'feat/y'),
  ],
  [
    'a later commit on the base',
    (checkout: string) =>
      git(checkout, 'commit', '--allow-empty', '-m', 'later'),
  ],
  [
    'a base reset behind the pull',
    async (checkout: string, switchHead: string) => {
      await git(checkout, 'switch', '-c', 'feat/y');
      await git(checkout, 'branch', '-f', 'main', switchHead);
    },
  ],
] as const)
  test(`a cleanup that finishes away from its switch on ${leaving} counts a pull cut off after it moved the base`, async ({
    signal,
  }) => {
    const { root, checkout, other, tip, progress } = await planned();
    await git(other, 'commit', '--allow-empty', '-m', 'during pull');
    await pushingOnBase(root, checkout, other);
    const moved = join(root, 'moved');
    const hook = join(checkout, '.git/hooks/post-merge');
    // holds the pull once the base has moved, so the interruption lands before its checkpoint closes
    await write(hook, `#!/bin/sh\ntouch ${quote(moved)}\nsleep 30\n`);
    await chmod(hook, 0o755);
    await interrupt(signal, checkout, tip, moved, progress);
    await rm(hook);
    await leave(checkout, progress.switchHead!);

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      {
        text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
        cleaned: true,
      },
    );
  });

async function interruptedPull(signal: AbortSignal) {
  const state = await switched();
  const { root, checkout, other, tip, progress } = state;
  await git(other, 'commit', '--allow-empty', '-m', 'during pull');
  await pushingOnBase(root, checkout, other);
  const held = join(root, 'held');
  const hook = join(checkout, '.git/hooks/reference-transaction');

  // holds the pull's own transaction before it commits, once the checkpoint names its target
  await write(
    hook,
    `#!/bin/sh\n[ "$1" = prepared ] || exit 0\nwhile read old new ref; do\n  case "$ref" in refs/heads/main) touch ${quote(held)}; sleep 30 ;; esac\ndone\nexit 0\n`,
  );

  await chmod(hook, 0o755);
  await interrupt(signal, checkout, tip, held, progress);
  await rm(hook);
  assert.equal(progress.pull?.phase, 'checking');
  assert.equal(progress.pull?.published, undefined);

  return state;
}

test('a manual fast-forward to an interrupted pull target leaves other branches alone', async ({
  signal,
}) => {
  const { checkout, tip, progress } = await interruptedPull(signal);
  await addOld(checkout);
  const target = progress.pull!.target!;
  assert.notEqual(target, progress.switchHead);
  await git(checkout, 'merge', '--ff-only', target);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );

  assert.deepEqual(await branches(checkout), ['feat/old', 'main']);
});

async function completedNoOpPull(signal: AbortSignal) {
  const { checkout, tip, progress } = await interruptedPull(signal);
  const live = gitIn(checkout);
  const pull = progress.pull!;
  const target = pull.target!;
  assert.ok(atSwitch(progress, 'main', await read(live)));
  await git(checkout, 'merge', '--ff-only', target);
  assert.ok(await fastForward(live, 'main', pull));
  assert.equal(pull.head, target);
  assert.equal(pull.published, undefined);

  return { checkout, request: pullRequest(tip), progress, target };
}

test('a retry at the completed no-op pull head prunes there and records that finish', async ({
  signal,
}) => {
  const { checkout, request, progress } = await completedNoOpPull(signal);
  await addOld(checkout);
  const result = await cleanUpMerge(checkout, request, idle, { progress });
  assert.deepEqual(await branches(checkout), ['main']);

  assert.deepEqual(
    await cleanUpMerge(checkout, request, idle, { progress }),
    result,
  );

  await git(checkout, 'reset', '--hard', progress.switchHead!);

  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'changed',
  );
});

test('a reset after a no-op pull keeps a branch merged only into the later commit', async ({
  signal,
}) => {
  const { checkout, request, progress, target } =
    await completedNoOpPull(signal);

  await addOld(checkout);
  await git(checkout, 'reset', '--hard', progress.switchHead!);
  assert.notEqual(progress.switchHead, target);

  assert.deepEqual(await cleanUpMerge(checkout, request, idle, { progress }), {
    text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
    cleaned: true,
  });

  assert.equal(await git(checkout, 'rev-parse', 'feat/old'), target);
});

test('a cleanup that finishes away from its switch does not count a pull cut off before it moved the base', async ({
  signal,
}) => {
  const { checkout, tip, progress } = await interruptedPull(signal);
  await git(checkout, 'switch', '-c', 'feat/y');
  // the base reaches the fetched commit without the pull
  await git(checkout, 'branch', '-f', 'main', progress.pull!.target!);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );
});

test('a pull cut off again after an earlier one moved the base finishes from where that one left the checkout', async ({
  signal,
}) => {
  const { root, checkout, other, tip, progress } = await planned();
  await addOld(checkout);
  await git(other, 'commit', '--allow-empty', '-m', 'during the first pull');
  await pushingOnBase(root, checkout, other);
  const moved = join(root, 'moved');
  const held = join(root, 'held');
  const postMerge = join(checkout, '.git/hooks/post-merge');
  const transaction = join(checkout, '.git/hooks/reference-transaction');
  // the first pull moves the base, and its post-merge hook holds it there
  await write(postMerge, `#!/bin/sh\ntouch ${quote(moved)}\nsleep 30\n`);
  await chmod(postMerge, 0o755);
  await interrupt(signal, checkout, tip, moved, progress);
  await rm(postMerge);
  const first = await git(checkout, 'rev-parse', 'HEAD');
  await git(other, 'commit', '--allow-empty', '-m', 'main moves on');
  await git(other, 'push', 'origin', 'main');
  const later = await git(other, 'rev-parse', 'HEAD');

  // the second plans that commit and stops before it moves the base, with the checkout where the first left it
  await write(
    transaction,
    `#!/bin/sh\n[ "$1" = prepared ] || exit 0\nwhile read old new ref; do\n  case "$ref" in refs/heads/main) touch ${quote(held)}; sleep 30 ;; esac\ndone\nexit 0\n`,
  );

  await chmod(transaction, 0o755);
  await interrupt(signal, checkout, tip, held, progress);
  await rm(transaction);
  assert.equal(progress.pull?.target, later);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), first);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branches feat/x and feat/old, and plan x.md.',
      cleaned: true,
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), later);
  assert.deepEqual(await branches(checkout), ['main']);
});

test('a resumed cleanup away from its switch keeps a branch that gained a commit during the wait', async () => {
  const { checkout, origin, tip, plan, progress } = await switched();
  await git(checkout, 'switch', 'feat/x');
  await git(checkout, 'commit', '--allow-empty', '-m', 'during the wait');
  const later = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'switch', '-c', 'feat/y');
  await rm(origin, { recursive: true });

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: "#7 merged: switched to main, but feat/x's last commit isn't the one it merged, so it stays.",
      cleaned: false,
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), later);
  assert.equal(await exists(plan), true);
});

for (const host of ['GitHub', 'another host'])
  test(`a resumed cleanup keeps the config and plans a replacement upstream took over once the branch went, on ${host}`, async () => {
    const { checkout, tip, plan, progress } = await planned();

    const request =
      host === 'GitHub' ? { ...pullRequest(tip), url } : pullRequest(tip);

    await editAfterSwitch(checkout, request, progress);
    await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');
    await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');
    await git(checkout, 'switch', '-c', 'feat/y');

    assert.deepEqual(
      await cleanUpMerge(checkout, request, idle, { progress }),
      {
        text: '#7 merged: switched to main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
        cleaned: false,
      },
    );

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );

    assert.equal(await exists(plan), true);
  });

test('a resumed cleanup keeps the config and plans of a replacement that lists the old upstream among others', async () => {
  const { checkout, tip, plan, progress } = await switched();
  await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');

  // the old upstream comes last, which a read of one value takes for the section it was
  await git(
    checkout,
    'config',
    '--replace-all',
    'branch.feat/x.merge',
    'refs/heads/main',
  );

  await git(
    checkout,
    'config',
    '--add',
    'branch.feat/x.merge',
    'refs/heads/feat/x',
  );

  await git(checkout, 'switch', '-c', 'feat/y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
      cleaned: false,
    },
  );

  assert.equal(
    await git(checkout, 'config', '--get-all', 'branch.feat/x.merge'),
    'refs/heads/main\nrefs/heads/feat/x',
  );

  assert.equal(await exists(plan), true);
});

for (const replacement of [false, true])
  test(`a resumed cleanup whose branch goes right after the read that finds its upstream still gone ${replacement ? 'keeps the config and plans of an upstream that took its name' : 'removes its config and plans'}`, async () => {
    const { root, checkout, tip, plan, progress } = await switched();
    const read = join(root, 'upstream-read');
    // the fetch marks the reads cleanup makes once it excludes peers
    const fetched = await duringFetch(root, checkout, '', 'on-main');

    const result = await withGit(
      root,
      ['for-each-ref'],
      `
const upstream = args.some((arg) => arg.startsWith('--format=%(upstream'));

if (upstream && existsSync(${JSON.stringify(fetched)}) && !existsSync(${JSON.stringify(read)})) {
  const first = run(args, 'pipe');
  process.stdout.write(first.stdout);
  writeFileSync(${JSON.stringify(read)}, '');
  run(['update-ref', '-d', 'refs/heads/feat/x']);
  ${replacement ? "run(['config', 'branch.feat/x.merge', 'refs/heads/main']);" : ''}
  process.exit(first.status ?? 1);
}
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    );

    await checkAbsentBranch(checkout, plan, result, replacement);
  });

for (const replacement of [false, true])
  test(`a resumed cleanup whose local branch goes after its upstream returns ${replacement ? 'keeps the replacement upstream and plan' : 'removes the stale config and plan'}`, async () => {
    const { checkout, other, tip, plan, progress } = await switched();
    await git(other, 'push', 'origin', `${tip}:refs/heads/feat/x`);
    let checks = 0;

    const peer = async () => {
      // admission, after the fetch, then after the upstream read
      if (++checks === 3) {
        await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');

        if (replacement)
          await git(
            checkout,
            'config',
            'branch.feat/x.merge',
            'refs/heads/main',
          );
      }

      return false;
    };

    const result = await cleanUpMerge(checkout, pullRequest(tip), peer, {
      progress,
    });

    await checkAbsentBranch(checkout, plan, result, replacement);
  });

for (const config of ['kept', 'deleted'] as const)
  test(`a resumed cleanup keeps a branch recreated while it reads the config ${config === 'kept' ? 'with its upstream' : 'the deletion removed'}`, async () => {
    const { root, checkout, other, tip, plan, progress } = await switched();
    await git(other, 'push', 'origin', `${tip}:refs/heads/feat/x`);
    const gone = join(root, 'branch-gone');
    let checks = 0;

    const peer = async () => {
      // admission, after the fetch, then after the upstream read
      if (++checks === 3) {
        await (config === 'kept'
          ? git(checkout, 'update-ref', '-d', 'refs/heads/feat/x')
          : git(checkout, 'branch', '-D', 'feat/x'));

        await write(gone, '');
      }

      return false;
    };

    const result = await withGit(
      root,
      ['--get-regexp'],
      `
if (existsSync(${JSON.stringify(gone)})) {
  run(['update-ref', 'refs/heads/feat/x', ${JSON.stringify(tip)}]);
}
`,
      () => cleanUpMerge(checkout, pullRequest(tip), peer, { progress }),
    );

    assert.deepEqual(result, {
      text: '#7 merged: switched to main, but feat/x was recreated, so it stays.',
      cleaned: false,
    });

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

    if (config === 'kept')
      assert.equal(
        await git(checkout, 'config', 'branch.feat/x.merge'),
        'refs/heads/feat/x',
      );

    assert.equal(await exists(plan), true);
  });

async function checkAbsentBranch(
  checkout: string,
  plan: string,
  result: Awaited<ReturnType<typeof cleanUpMerge>>,
  replacement: boolean,
) {
  assert.deepEqual(
    result,
    replacement
      ? {
          text: '#7 merged: switched to main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
          cleaned: false,
        }
      : {
          text: '#7 merged: switched to main and pulled. feat/x was already gone; removed plan x.md.',
          cleaned: true,
        },
  );

  assert.equal(await exists(plan), replacement);

  if (replacement)
    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );
  else
    await assert.rejects(git(checkout, 'config', 'branch.feat/x.merge'), {
      code: 1,
    });
}

test('a resumed cleanup keeps a branch whose upstream a hook retargets while its deletion is prepared', async () => {
  const { checkout, tip, plan, progress } = await switched();
  const hook = join(checkout, '.git/hooks/reference-transaction');

  await write(
    hook,
    `#!/bin/sh\n[ "$1" = prepared ] || exit 0\nwhile read old new ref; do\n  case "$ref" in refs/heads/feat/x) git config branch.feat/x.merge refs/heads/main ;; esac\ndone\nexit 0\n`,
  );

  await chmod(hook, 0o755);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, but its upstream changed, so it stays.',
      cleaned: false,
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await exists(plan), true);
});

for (const [change, why] of [
  [
    'back on its remote',
    'its tracking ref refs/remotes/origin/feat/x came back',
  ],
  ['retargeted to main', 'its upstream changed'],
] as const)
  test(`a resumed cleanup keeps a branch whose gone upstream is ${change}`, async () => {
    const { checkout, other, tip, plan, progress } = await switched();

    if (change === 'back on its remote')
      await git(other, 'push', 'origin', `${tip}:refs/heads/feat/x`);
    else
      await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      {
        text: `#7 merged: switched to main, but ${why}, so it stays.`,
        cleaned: false,
      },
    );

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.equal(await exists(plan), true);
  });

for (const [change, edit, why] of [
  [
    'retargets the branch',
    ['config', 'branch.feat/x.merge', 'refs/heads/main'],
    'its upstream changed',
  ],
  [
    'moves its tracking ref',
    ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/mirror/*'],
    'its upstream changed',
  ],
  [
    'drops its remote',
    ['config', '--remove-section', 'remote.origin'],
    'its head remote changed during cleanup',
  ],
] as const)
  test(`a resumed cleanup keeps a branch a peer ${change} after its upstream fetch`, async () => {
    const { root, checkout, other, tip, plan, progress } = await switched();
    // the remote branch is back, so the fetch brings its tracking ref back with it
    await git(other, 'push', 'origin', `${tip}:refs/heads/feat/x`);
    const fetched = await duringFetch(root, checkout, '', 'on-main');
    // a peer turn that edits the config after the fetch and ends before cleanup excludes peers
    let edited = false;

    const peer = async () => {
      if (!edited && (await exists(fetched))) {
        edited = true;
        await git(checkout, ...edit);
      }

      return false;
    };

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), peer, { progress }),
      {
        text: `#7 merged: switched to main, but ${why}, so it stays.`,
        cleaned: false,
      },
    );

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.equal(await exists(plan), true);
  });

for (const [read, nth] of [
  ['before its fetch', 1],
  ['after it excludes peers', 2],
] as const)
  test(`a resumed cleanup whose branch is deleted just as it reads the upstream ${read} finds it gone, not changed`, async () => {
    const { root, checkout, tip, plan, progress } = await switched();
    const reads = join(root, 'reads');

    const result = await withGit(
      root,
      ['--format=%(upstream)%09%(upstream:track)'],
      `
const reads = ${JSON.stringify(reads)};
const count = existsSync(reads) ? Number(readFileSync(reads, 'utf8')) + 1 : 1;
writeFileSync(reads, String(count));
if (count === ${nth}) run(['update-ref', '-d', 'refs/heads/feat/x']);
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    );

    assert.deepEqual(result, {
      text: '#7 merged: switched to main and pulled. feat/x was already gone; removed plan x.md.',
      cleaned: true,
    });

    await assert.rejects(git(checkout, 'config', 'branch.feat/x.merge'), {
      code: 1,
    });

    assert.equal(await exists(plan), false);
  });

for (const change of ['repointed', 'removed'])
  test(`a resumed cleanup keeps a branch whose remote was ${change} after the switch, and fetches nothing from it`, async () => {
    const { root, checkout, tip, plan, progress } = await switched();

    if (change === 'repointed') {
      const repointed = join(root, 'repointed.git');
      await git(root, 'init', '--bare', repointed);
      await git(checkout, 'remote', 'set-url', 'origin', repointed);
    } else await git(checkout, 'config', '--remove-section', 'remote.origin');

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      {
        text: '#7 merged: switched to main, but its head remote changed during cleanup, so it stays.',
        cleaned: false,
      },
    );

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.equal(await exists(plan), true);
    // a fetch that prunes from an empty repository would have removed it
    await git(checkout, 'rev-parse', '--verify', 'refs/remotes/origin/main');
  });

test('a resumed cleanup waits when a failed fetch overlaps a switch back to the merged branch', async () => {
  const { root, checkout, tip, plan, progress } = await switched();
  const request = pullRequest(tip);

  await duringFetch(
    root,
    checkout,
    `run('-C', ${JSON.stringify(checkout)}, 'switch', 'feat/x'); process.exit(1);`,
    'on-main',
  );

  assert.equal(
    await cleanUpMerge(checkout, request, idle, { progress }),
    'changed',
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
  assert.equal(await exists(plan), true);
  await git(checkout, 'switch', 'main');

  assert.deepEqual(await cleanUpMerge(checkout, request, idle, { progress }), {
    text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
    cleaned: true,
  });

  assert.equal(await exists(plan), false);
});

test('a resumed cleanup whose branch went during the wait removes its config and plans before it needs the remote', async () => {
  const { origin, checkout, tip, plan, progress } = await switched();
  await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');
  // the remote keeps its name and address, so only the pull finds nothing there
  await rm(origin, { recursive: true });

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      message:
        /^#7 merged: switched to main\. feat\/x was already gone; removed plan x\.md, but main didn't fast-forward: /,
    },
  );

  await assert.rejects(git(checkout, 'config', 'branch.feat/x.merge'), {
    code: 1,
  });

  assert.equal(await exists(plan), false);
});

test('a resumed cleanup that saw its branch gone reports it deleted when pruning removes one the pull recreated', async () => {
  const { root, checkout, other, tip, progress } = await switched();
  await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');
  await git(other, 'commit', '--allow-empty', '-m', 'during pull');
  await pushingOnBase(root, checkout, other);
  const hook = join(checkout, '.git/hooks/post-merge');

  await write(
    hook,
    '#!/bin/sh\nset -eu\ngit branch feat/x HEAD\ngit config branch.feat/x.remote origin\ngit config branch.feat/x.merge refs/heads/feat/x\n',
  );

  await chmod(hook, 0o755);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );

  assert.deepEqual(await branches(checkout), ['main']);
});

test('a checkout taken back to the merged branch keeps the switch while it is there or bisects it', async () => {
  const { checkout, tip, progress } = await switched();
  await addOld(checkout);
  await git(checkout, 'switch', 'feat/x');

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    'changed',
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
  // the state `git bisect start feat/x <good>` leaves: started from feat/x, with HEAD detached at a commit to test
  await git(checkout, 'bisect', 'start');
  await git(checkout, 'switch', '--detach', 'main');

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    'changed',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  await git(checkout, 'bisect', 'reset');
  await git(checkout, 'switch', 'main');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branches feat/x and feat/old, and plan x.md.',
      cleaned: true,
    },
  );
});

test('a cleanup whose checkout went to an unborn branch after the switch waits', async () => {
  const { checkout, tip, progress } = await switched();
  await git(checkout, 'switch', '--orphan', 'feat/z');

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    'changed',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

test('a resumed cleanup whose branch went during a failed upstream fetch removes its config and plans', async () => {
  const { root, checkout, tip, plan, progress } = await switched();

  await duringFetch(
    root,
    checkout,
    `run('-C', ${JSON.stringify(checkout)}, 'update-ref', '-d', 'refs/heads/feat/x'); process.exit(1);`,
    'on-main',
  );

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled. feat/x was already gone; removed plan x.md.',
      cleaned: true,
    },
  );

  await assert.rejects(git(checkout, 'config', 'branch.feat/x.merge'), {
    code: 1,
  });

  assert.equal(await exists(plan), false);
});

test("a resumed cleanup's upstream fetch leaves the checkout to a turn", async () => {
  const { root, checkout, tip, progress } = await switched();
  const probe = join(root, 'probe');

  const share =
    'sysopen(my $h, $ARGV[0], O_RDONLY) or die; exit(flock($h, LOCK_SH | LOCK_NB) ? 0 : 1)';

  // a turn shares this lock on the checkout, which cleanup's writer holds exclusively
  await duringFetch(
    root,
    checkout,
    `writeFileSync(${JSON.stringify(probe)}, String(spawnSync('/usr/bin/perl', ${JSON.stringify(['-MFcntl=:flock,O_RDONLY', '-e', share, checkout])}).status));`,
    'on-main',
  );

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );

  assert.equal(await readFile(probe, 'utf8'), '0');
});

test('a cleanup that finishes away from its switch after pruning names what pruning deleted and left', async () => {
  const { root, checkout, other, tip, progress } = await switched();
  await addOld(checkout);
  await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');
  await git(other, 'commit', '--allow-empty', '-m', 'during pull');
  await pushingOnBase(root, checkout, other);
  const lock = join(checkout, '.git/config.lock');
  const hook = join(checkout, '.git/hooks/post-merge');
  // runs after the fast-forward, so only pruning meets the locked config
  await write(hook, `#!/bin/sh\ntouch '${lock}'\n`);
  await chmod(hook, 0o755);

  const result = {
    text: '#7 merged: switched to main and pulled, deleted branch feat/old. feat/x was already gone; removed plan x.md, but config section branch.feat/old stayed.',
    cleaned: true,
  };

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    result,
  );

  // the record an interruption while pruning a later branch leaves
  delete progress.result;
  await rm(lock);
  await addOld(checkout, 'feat/older');
  await git(checkout, 'switch', '-c', 'feat/y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    result,
  );

  // pruning ran at the switch, so a branch it would delete stays
  assert.deepEqual(await branches(checkout), ['feat/older', 'feat/y', 'main']);
});

test('a cleanup that finishes away from its switch counts the switch an earlier attempt made', async () => {
  const { checkout, tip, progress } = await switched();
  await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x');
  // a peer turn starts once the attempt has seen the branch gone
  const busy = async () => progress.deleted !== undefined;

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), busy, { progress }),
    'retry',
  );

  await git(checkout, 'switch', '-c', 'feat/y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main. feat/x was already gone; removed plan x.md.',
      cleaned: true,
    },
  );
});

test('an interrupted resume leaves a branch a peer deleted during its upstream fetch to the replacement check', async ({
  signal,
}) => {
  const { root, checkout, tip, plan, progress } = await switched();
  const deleted = join(root, 'deleted');

  // a peer turn deletes the branch while cleanup fetches, before it excludes peers, and the fetch is then interrupted
  await duringFetch(
    root,
    checkout,
    `run('-C', ${JSON.stringify(checkout)}, 'branch', '-D', 'feat/x'); writeFileSync(${JSON.stringify(deleted)}, ''); spawnSync('/bin/sleep', ['30']);`,
    'on-main',
  );

  await interrupt(signal, checkout, tip, deleted, progress);
  await git(checkout, 'branch', 'feat/x', tip);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, but feat/x was recreated, so it stays.',
      cleaned: false,
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await exists(plan), true);
});

for (const replacement of [false, true])
  test(`an interrupted resume credits cleanup with the deletion it committed${replacement ? ' and keeps a replacement upstream' : ''}`, async ({
    signal,
  }) => {
    const { root, checkout, tip, plan, progress } = await switched();
    const committed = join(root, 'committed');
    const hook = join(checkout, '.git/hooks/reference-transaction');

    // holds the committed deletion, so the interruption lands before cleanup records it
    await write(
      hook,
      `#!/bin/sh\n[ "$1" = committed ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\ntouch ${quote(committed)}\nsleep 30\n`,
    );

    await chmod(hook, 0o755);
    await interrupt(signal, checkout, tip, committed, progress);
    await rm(hook);

    if (replacement) {
      await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');
      await git(checkout, 'switch', '-c', 'feat/y');
    }

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      replacement
        ? {
            text: '#7 merged: switched to main, deleted branch feat/x, but its head upstream changed, so its config and plans stayed.',
            cleaned: false,
          }
        : {
            text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plan x.md.',
            cleaned: true,
          },
    );

    assert.equal(await exists(plan), replacement);
  });

for (const afterSwitch of [true, false])
  test(`a cleanup interrupted after removing branch config keeps replacement config and plans ${afterSwitch ? 'after its switch' : 'when the branch was already gone'}`, async ({
    signal,
  }) => {
    const { root, checkout, tip, plan, progress } = await (afterSwitch
      ? switched()
      : planned());

    if (!afterSwitch) {
      await git(checkout, 'switch', 'main');
      await git(checkout, 'branch', '-D', 'feat/x');
      await git(checkout, 'config', 'branch.feat/x.remote', 'origin');
      await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');
    }

    const included = join(root, 'included');
    await write(included, '[branch "feat/x"]\n description = retained\n');
    await git(checkout, 'config', 'include.path', included);
    const removed = join(root, 'config-removed');

    await withGit(
      root,
      ['--remove-section'],
      `
if (!args.includes('--file') && args.includes('branch.feat/x')) {
  const result = run(args);
  if (result.status !== 0) process.exit(result.status ?? 1);
  writeFileSync(${JSON.stringify(removed)}, '');
  spawnSync('/bin/sleep', ['30']);
  process.exit(0);
}
  `,
      () => interrupt(signal, checkout, tip, removed, progress),
    );

    assert.equal(progress.unset, '');
    assert.equal(await exists(plan), true);
    await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      {
        text: afterSwitch
          ? '#7 merged: switched to main and deleted branch feat/x, but its config was replaced, so its config and plans stayed.'
          : '#7 merged: stayed on main. feat/x was already gone, but its config was replaced, so its config and plans stayed.',
        cleaned: false,
      },
    );

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );

    assert.equal(await exists(plan), true);
  });

for (const replacement of [false, true])
  test(`interruption during config verification ${replacement ? 'preserves an included replacement' : 'records the completed removal'}`, async ({
    signal,
  }) => {
    const { root, checkout, tip, plan, progress } = await switched();
    const included = join(root, 'included');
    const removed = join(root, 'removed');
    const verifying = join(root, 'verifying');
    await write(included, '[branch "feat/x"]\n description = original\n');
    await git(checkout, 'config', 'include.path', included);

    await withGit(
      root,
      ['--remove-section', '--show-origin'],
      `
if (args.includes('--remove-section') && !args.includes('--file')) {
  const result = run(args);
  if (result.status !== 0) process.exit(result.status ?? 1);
  writeFileSync(${JSON.stringify(removed)}, '');
  process.exit(0);
}
if (args.includes('--show-origin') && existsSync(${JSON.stringify(removed)}) &&
    readFileSync(${JSON.stringify(verifying)}, 'utf8') === 'waiting') {
  ${replacement ? `writeFileSync(${JSON.stringify(included)}, '[branch "feat/x"]\\n description = replacement\\n');` : ''}
  writeFileSync(${JSON.stringify(verifying)}, 'verifying');
  spawnSync('/bin/sleep', ['30']);
}
`,
      () => interrupt(signal, checkout, tip, verifying, progress),
    );

    assert.equal(await exists(plan), true);

    if (replacement) {
      assert.equal(progress.unset, '');
      assert.equal(progress.unconfirmed, undefined);

      assert.equal(
        await git(checkout, 'config', 'branch.feat/x.description'),
        'replacement',
      );

      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress });
      assert.equal(await exists(plan), true);
    } else {
      assert.equal(progress.unset, '');
      assert.equal(progress.unconfirmed, undefined);

      assert.equal(
        await git(checkout, 'config', 'branch.feat/x.description'),
        'original',
      );

      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress });
      assert.equal(await exists(plan), false);
    }
  });

for (const replacement of [false, true])
  test(`a cleanup interrupted between plans ${replacement ? 'keeps the remaining plan when included config changes' : 'resumes when included config survives unchanged'}`, async ({
    signal,
  }) => {
    const { root, checkout, tip, plan, progress } = await switched();
    const included = join(root, 'included');
    const next = join(checkout, 'docs/superpowers/plans/z.md');
    const checking = join(root, 'checking');
    await write(included, '[branch "feat/x"]\n description = retained\n');
    await git(checkout, 'config', '--add', 'include.path', included);
    await write(next, 'git switch -c feat/x\n');

    await withGit(
      root,
      ['check-ignore'],
      `
if (args.includes(${JSON.stringify(next)})) {
  writeFileSync(${JSON.stringify(checking)}, '');
  spawnSync('/bin/sleep', ['30']);
  process.exit(0);
}
`,
      () => interrupt(signal, checkout, tip, checking, progress),
    );

    assert.equal(progress.unset, '');
    assert.equal(await exists(plan), false);
    assert.equal(await exists(next), true);

    if (replacement) await appendFile(included, ' merge = refs/heads/main\n');

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
      replacement
        ? {
            text: '#7 merged: switched to main and deleted branch feat/x; removed plan x.md, but its config was replaced, so its config and remaining plans stayed.',
            cleaned: false,
          }
        : {
            text: '#7 merged: switched to main and pulled, deleted branch feat/x, and plans x.md and z.md.',
            cleaned: true,
          },
    );

    assert.equal(await exists(next), replacement);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.description'),
      'retained',
    );
  });

test('a resumed cleanup away from its switch finds the tracked edit a peer left before it excluded peers, with its deletion recorded', async ({
  signal,
}) => {
  const { root, checkout, tip, plan, progress } = await switched();
  const committed = join(root, 'committed');
  const hook = join(checkout, '.git/hooks/reference-transaction');

  await write(
    hook,
    `#!/bin/sh\n[ "$1" = committed ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\ntouch ${quote(committed)}\nsleep 30\n`,
  );

  await chmod(hook, 0o755);
  await interrupt(signal, checkout, tip, committed, progress);
  await rm(hook);
  await git(checkout, 'switch', '-c', 'feat/y');
  let asked = 0;

  // a peer turn edits a tracked file after cleanup's first look and ends before it excludes peers
  const peer = async () => {
    if (++asked === 2) await appendFile(join(checkout, '.gitignore'), 'edit\n');

    return false;
  };

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), peer, { progress }),
    'edited',
  );

  assert.equal(await exists(plan), true);
  await git(checkout, 'restore', '.gitignore');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, deleted branch feat/x, and plan x.md.',
      cleaned: true,
    },
  );
});

for (const ref of ['feat', 'feat/x/child'])
  test(`a resumed cleanup removes its branch when the remote replaces its upstream with ${ref}`, async () => {
    const { checkout, other, tip, plan, progress } = await switched();
    await git(other, 'push', 'origin', `${tip}:refs/heads/${ref}`);

    const result = await cleanUpMerge(checkout, pullRequest(tip), idle, {
      progress,
    });

    assert.ok(typeof result === 'object' && result.cleaned);
    assert.deepEqual(await branches(checkout), ['main']);

    assert.equal(
      await git(checkout, 'rev-parse', `refs/remotes/origin/${ref}`),
      tip,
    );

    assert.equal(await exists(plan), false);
  });

test('a worktree holding the resumed head keeps it even when its remote cannot be fetched', async () => {
  const { root, origin, checkout, tip, plan, progress } = await switched();
  await git(checkout, 'worktree', 'add', join(root, 'linked'), 'feat/x');
  await rm(origin, { recursive: true });

  const result = await cleanUpMerge(checkout, pullRequest(tip), idle, {
    progress,
  });

  assert.deepEqual(result, {
    cleaned: false,
    text: '#7 merged: switched to main, but feat/x is checked out, rebased or bisected in a worktree, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a worktree that takes the resumed head during a failed fetch keeps it', async () => {
  const { root, checkout, tip, plan, progress } = await switched();
  const linked = join(root, 'linked');

  await duringFetch(
    root,
    checkout,
    `run('-C', ${JSON.stringify(checkout)}, 'worktree', 'add', ${JSON.stringify(linked)}, 'feat/x'); process.exit(1);`,
    'on-main',
  );

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main, but feat/x is checked out, rebased or bisected in a worktree, so it stays.',
      cleaned: false,
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await exists(plan), true);
});

test('a resumed cleanup removes the plan after a peer deletes a head that failed preflight', async () => {
  const { checkout, tip, plan, progress } = await switched();
  await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/main');
  let checks = 0;

  const peer = async () => {
    if (++checks === 2) await git(checkout, 'branch', '-D', 'feat/x');

    return false;
  };

  const result = await cleanUpMerge(checkout, pullRequest(tip), peer, {
    progress,
  });

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await exists(plan), false);
});
