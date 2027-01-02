import assert from 'node:assert/strict';
import { mkdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import {
  answeringHead,
  baseTrackingMerge,
  idle,
  merge,
  merged,
  pullRequest,
  url,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();
const plans = (checkout: string) => join(checkout, 'docs/superpowers/plans');
const plan = '`git switch -c feat/x`.\n';

const retracked = {
  cleaned: false,
  text: '#7 merged: feat/x was already gone, but its base tracking changed, so its config and plans stayed.',
};

async function goneAfterUpstreamChange() {
  const { checkout, other, root, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', '-D', 'feat/x');
  const file = join(plans(checkout), 'x.md');
  await write(file, plan);
  const progress: MergeCleanup = { upstreamChanged: true, deleted: [] };
  const pr = pullRequest(tip);
  const clean = (cwd: string) => cleanUpMerge(cwd, pr, idle, { progress });

  return { checkout, root, file, clean };
}

test('an inactive include through a symlink loop does not block cleanup after an upstream change', async () => {
  const { checkout, file, clean } = await goneAfterUpstreamChange();
  await symlink('loop', join(checkout, '.git/loop'));

  await git(
    checkout,
    'config',
    'includeIf.onbranch:never.path',
    'loop/../tracking',
  );

  assert.deepEqual(await clean(checkout), {
    cleaned: true,
    text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
  });

  assert.equal(await exists(file), false);
});

for (const from of ['a subdirectory', 'the root through a symlink and ..'])
  test(`off-branch cleanup from ${from} retries when a relative include gains replacement tracking during status`, async () => {
    const { checkout, root, file, clean } = await goneAfterUpstreamChange();
    const included = join(checkout, '.git/actual/tracking');
    await write(included, '');
    let cwd = checkout;

    if (from === 'a subdirectory') {
      cwd = join(checkout, 'sub');
      await mkdir(cwd);
      await git(checkout, 'config', 'include.path', 'actual/tracking');
    } else {
      await mkdir(join(checkout, '.git/actual/nested'));
      await symlink('actual/nested', join(checkout, '.git/link'));

      await git(
        checkout,
        'config',
        'includeIf.onbranch:main.path',
        'link/../tracking',
      );
    }

    const marker = join(root, 'includes-read');

    const result = await withGit(
      root,
      ['--show-origin', '--porcelain=v2'],
      `const marker = ${JSON.stringify(marker)};
       if (args.includes('--show-origin')) writeFileSync(marker, '');
       if (args.includes('status') && existsSync(marker))
         writeFileSync(${JSON.stringify(included)}, '[branch "feat/x"]\\n remote = origin\\n');`,
      () => clean(cwd),
    );

    assert.equal(result, 'retry');
    assert.equal(await readFile(file, 'utf8'), plan);

    assert.deepEqual(await clean(cwd), {
      cleaned: false,
      text: '#7 merged: stayed on main. feat/x was already gone, but its head upstream changed, so its config and plans stayed.',
    });

    assert.equal(await git(cwd, 'config', 'branch.feat/x.remote'), 'origin');
    assert.equal(await readFile(file, 'utf8'), plan);
  });

/** the pre-status stamp includes `settings`, reached through a symlink, and its `..` target. */
async function includeThroughSymlink(root: string, checkout: string) {
  const settings = join(root, 'real/sub/settings');
  await write(settings, '[include]\n path = ../tracking.gitconfig\n');
  await write(join(root, 'real/tracking.gitconfig'), '');
  await symlink(join(root, 'real/sub'), join(root, 'link'));
  await git(checkout, 'config', 'include.path', join(root, 'link/settings'));

  return join(root, 'real/tracking.gitconfig');
}

test('off-branch cleanup keeps the config and plan when tracking is written to a relative include during status', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const pr = { ...pullRequest(tip), url };
  const progress: MergeCleanup = {};
  const file = join(plans(checkout), 'x.md');
  const key = 'branch.feat/x.merge';
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
  await write(join(root, 'ignore'), 'docs/superpowers/\n');
  await write(file, plan);
  const included = await includeThroughSymlink(root, checkout);

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    'git update-ref -d refs/heads/feat/x && echo 0',
  );

  const defer = async () => progress.deleted?.length === 0;
  const sub = join(checkout, 'sub');
  await mkdir(sub, { recursive: true });
  await withGh(root, gh, () => cleanUpMerge(sub, pr, defer, { progress }));
  const marker = join(root, 'tracking');

  // the include is written during the checkout status, from a subdirectory of the checkout
  const result = await withGit(
    root,
    ['config', 'status'],
    `if (args.join(' ') === 'config --get-all ${key}' && !existsSync(${JSON.stringify(marker)})) writeFileSync(${JSON.stringify(marker)}, 'ready');
     if (args.includes('status') && existsSync(${JSON.stringify(marker)}) && readFileSync(${JSON.stringify(marker)}, 'utf8') === 'ready') {
       writeFileSync(${JSON.stringify(marker)}, 'done');
       writeFileSync(${JSON.stringify(included)}, '[branch "feat/x"]\\n merge = refs/heads/other\\n');
     }`,
    () => cleanUpMerge(sub, pr, idle, { progress }),
  );

  assert.equal(result, 'retry');
  assert.ok(await exists(file));
  assert.equal(await git(checkout, 'config', key), 'refs/heads/other');
  assert.deepEqual(await cleanUpMerge(sub, pr, idle, { progress }), retracked);
  assert.ok(await exists(file));
});

test('off-branch cleanup keeps the config and plan when the checkout switches to a branch with an onbranch include during status', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const pr = { ...pullRequest(tip), url };
  const progress: MergeCleanup = {};
  const file = join(plans(checkout), 'x.md');
  const key = 'branch.feat/x.merge';
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', 'next');
  await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
  await write(join(root, 'ignore'), 'docs/superpowers/\n');
  await write(file, plan);
  const tracking = join(root, 'next.gitconfig');
  await write(tracking, '[branch "feat/x"]\n merge = refs/heads/other\n');
  await git(checkout, 'config', 'includeIf.onbranch:next.path', tracking);

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    'git update-ref -d refs/heads/feat/x && echo 0',
  );

  const defer = async () => progress.deleted?.length === 0;
  await withGh(root, gh, () => cleanUpMerge(checkout, pr, defer, { progress }));
  const marker = join(root, 'tracking');

  const result = await withGit(
    root,
    ['config', 'status'],
    `if (args.join(' ') === 'config --get-all ${key}' && !existsSync(${JSON.stringify(marker)})) writeFileSync(${JSON.stringify(marker)}, 'ready');
     if (args.includes('status') && existsSync(${JSON.stringify(marker)}) && readFileSync(${JSON.stringify(marker)}, 'utf8') === 'ready') {
       writeFileSync(${JSON.stringify(marker)}, 'done');
       if (run(['switch', 'next'], 'pipe').status !== 0) process.exit(1);
     }`,
    () => cleanUpMerge(checkout, pr, idle, { progress }),
  );

  assert.equal(result, 'retry');
  assert.ok(await exists(file));
  assert.equal(await git(checkout, 'config', key), 'refs/heads/other');
});

test('off-branch cleanup keeps the config and plan when tracking is written to an empty include whose condition has a line separator', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const pr = { ...pullRequest(tip), url };
  const progress: MergeCleanup = {};
  const file = join(plans(checkout), 'x.md');
  const key = 'branch.feat/x.merge';
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
  await write(join(root, 'ignore'), 'docs/superpowers/\n');
  await write(file, plan);
  const included = join(root, 'separated.gitconfig');
  await write(included, '');
  await git(checkout, 'config', 'remote.sep.url', 'https://h/\u2028x');

  await git(
    checkout,
    'config',
    'includeIf.hasconfig:remote.*.url:https://h/\u2028*.path',
    included,
  );

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    'git update-ref -d refs/heads/feat/x && echo 0',
  );

  const defer = async () => progress.deleted?.length === 0;
  await withGh(root, gh, () => cleanUpMerge(checkout, pr, defer, { progress }));
  const marker = join(root, 'tracking');

  const result = await withGit(
    root,
    ['config', 'status'],
    `if (args.join(' ') === 'config --get-all ${key}' && !existsSync(${JSON.stringify(marker)})) writeFileSync(${JSON.stringify(marker)}, 'ready');
     if (args.includes('status') && existsSync(${JSON.stringify(marker)}) && readFileSync(${JSON.stringify(marker)}, 'utf8') === 'ready') {
       writeFileSync(${JSON.stringify(marker)}, 'done');
       writeFileSync(${JSON.stringify(included)}, '[branch "feat/x"]\\n merge = refs/heads/other\\n');
     }`,
    () => cleanUpMerge(checkout, pr, idle, { progress }),
  );

  assert.equal(result, 'retry');
  assert.ok(await exists(file));
  assert.equal(await git(checkout, 'config', key), 'refs/heads/other');
});

test('a stable off-branch cleanup runs no Git command between the status read and the worktree checks', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const pr = { ...pullRequest(tip), url };
  const progress: MergeCleanup = {};
  const file = join(plans(checkout), 'x.md');
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
  await write(join(root, 'ignore'), 'docs/superpowers/\n');
  await write(file, plan);
  // an inactive include of a user that doesn't exist must not stop the stamp
  await git(checkout, 'config', 'includeIf.onbranch:never.path', '~nouser/x');

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    'git update-ref -d refs/heads/feat/x && echo 0',
  );

  const defer = async () => progress.deleted?.length === 0;
  await withGh(root, gh, () => cleanUpMerge(checkout, pr, defer, { progress }));
  const log = join(root, 'commands');

  const result = await withGit(
    root,
    ['*'],
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');`,
    () => cleanUpMerge(checkout, pr, idle, { progress }),
  );

  const commands = (await readFile(log, 'utf8')).trim().split('\n');

  const tracking = commands.findIndex((line) =>
    line.startsWith('config branch.feat/x.remote'),
  );

  const status = commands.findIndex(
    (line, i) => i > tracking && line.includes('status'),
  );

  const scan = commands.findIndex(
    (line, i) =>
      i > status &&
      line ===
        'for-each-ref --format=%(refname)%09%(worktreepath) refs/heads/feat/x',
  );

  assert.equal(typeof result, 'object');
  assert.ok(tracking >= 0 && status > tracking && scan > status);

  assert.deepEqual(commands.slice(status + 1, scan), [
    'rev-parse --path-format=absolute --git-common-dir',
  ]);
});
