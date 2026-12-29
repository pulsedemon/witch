import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { branchConfig } from '../../../src/core/repository/branch-refs.js';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { git, refFormat } from '../../fixtures/git.js';
import {
  freshMerged,
  idle,
  interrupt,
  merge,
  merged,
  pullRequest,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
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

test('cleanup interrupted while its leftovers are held stops with the caller’s reason and finishes on retry', async ({
  signal,
}) => {
  const { root, checkout, tip, plan } = await alreadyGone();
  const marker = join(root, 'removing');
  const progress: MergeCleanup = {};

  await withGit(
    root,
    ['--remove-section'],
    `if (args[1] === '--remove-section' && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '');
  run(['-c', 'alias.hold=!sleep 30', 'hold']);
}`,
    () => interrupt(signal, checkout, tip, marker, progress),
  );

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
