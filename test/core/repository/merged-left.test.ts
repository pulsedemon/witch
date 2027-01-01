import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { quote } from '../../../src/shell.js';
import {
  answering,
  answeringHead,
  answeringOpenPulls,
  baseTrackingMerge,
  branches,
  duringFetch,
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
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();
const plans = (checkout: string) => join(checkout, 'docs/superpowers/plans');
const plan = '`git switch -c feat/x`.\n';

const held = {
  text: '#7 merged, but feat/x is checked out, rebased or bisected in a worktree, so it stays.',
  cleaned: false,
};

const recreated = {
  text: '#7 merged, but feat/x was recreated, so it stays.',
  cleaned: false,
};

const retracked = {
  cleaned: false,
  text: '#7 merged: feat/x was already gone, but its base tracking changed, so its config and plans stayed.',
};

beforeEach(() => {
  const timeout = AbortSignal.timeout;

  // the check after an interrupted deletion must not depend on how fast Git starts under load
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 1000 ? new AbortController().signal : timeout(ms),
  );
});

const noConfig = (checkout: string) =>
  assert.rejects(
    git(checkout, 'config', '--get-regexp', '^branch\\.feat/x\\.'),
    {
      code: 1,
    },
  );

/** two more commits on `feat/x`, so a bisect between it and `main` checks out a commit in between. returns its tip. */
async function deeper(checkout: string) {
  await git(checkout, 'commit', '--allow-empty', '-m', 'middle');
  await write(join(checkout, 'shared.txt'), 'x\n');
  await git(checkout, 'add', 'shared.txt');
  await git(checkout, 'commit', '-m', 'last');
  await git(checkout, 'push');

  return git(checkout, 'rev-parse', 'HEAD');
}

/** a branch at `main` whose upstream is gone, which the on-branch cleanup would prune. */
async function gone(checkout: string, name: string) {
  await git(checkout, 'switch', '-c', name, 'main');
  await git(checkout, 'push', '-u', 'origin', name);
  await git(checkout, 'push', 'origin', '--delete', name);
}

const failing = (command: string) =>
  `if (args.join(' ') === ${JSON.stringify(command)}) { process.stderr.write('fatal: injected\\n'); process.exit(128); }`;

const holdBaseFetch = (root: string, checkout: string) =>
  duringFetch(
    root,
    checkout,
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);',
    'after-deletion',
  );

async function hook(
  root: string,
  checkout: string,
  name: string,
  body: string,
) {
  const hooks = join(root, 'hooks');
  await write(join(hooks, name), `#!/bin/sh\n${body}\n`);
  await chmod(join(hooks, name), 0o755);
  await git(checkout, 'config', 'core.hooksPath', hooks);
}

test('a pull request that merges while its checkout sits on the base is cleaned up from there', async () => {
  const { checkout, other, tip } = await merged();
  await gone(checkout, 'feat/z');
  await git(checkout, 'switch', 'main');
  await write(join(plans(checkout), 'x.md'), plan);
  await merge(other, 'feat/x');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: stayed on main and pulled, deleted branch feat/x, and plan x.md.',
    cleaned: true,
  });

  // this cleanup prunes nothing, so feat/z stays
  assert.deepEqual(await branches(checkout), ['feat/z', 'main']);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.equal(await exists(join(plans(checkout), 'x.md')), false);
  await noConfig(checkout);
});

for (const deletes of [false, true])
  test(`a retained head is cleaned up from the base with automatic deletion ${deletes ? 'enabled' : 'disabled'}`, async () => {
    const { root, origin, checkout, other, tip } = await merged();
    await merge(other, 'feat/x', true);
    await git(checkout, 'switch', 'main');
    await write(join(plans(checkout), 'x.md'), plan);
    const mergedAt = new Date(Date.now() - 60_000).toISOString();

    assert.deepEqual(
      await withGh(root, answering(`${deletes}\nmain\nfalse\n`), () =>
        cleanUpMerge(checkout, { ...pullRequest(tip), url, mergedAt }, idle),
      ),
      {
        text: '#7 merged: stayed on main and pulled, deleted branch feat/x, and plan x.md.',
        cleaned: true,
      },
    );

    // the remote copy is still there, so only the retention lookup let the branch go
    assert.equal(await git(origin, 'rev-parse', 'feat/x'), tip);
    assert.deepEqual(await branches(checkout), ['main']);

    assert.equal(
      await git(checkout, 'rev-parse', 'main'),
      await git(other, 'rev-parse', 'HEAD'),
    );

    assert.equal(await exists(join(plans(checkout), 'x.md')), false);
    await noConfig(checkout);
  });

test("a pull request that merges while its checkout sits on a base tracking another remote fetches the head branch's own", async () => {
  const { root, origin, checkout, other, tip } = await merged();
  const upstream = join(root, 'upstream.git');
  const fork = join(root, 'fork');
  await git(checkout, 'switch', 'main');
  await git(root, 'clone', '--bare', origin, upstream);
  await git(checkout, 'remote', 'add', 'upstream', upstream);
  await git(checkout, 'fetch', 'upstream');
  await git(checkout, 'branch', '--set-upstream-to=upstream/main', 'main');
  await git(root, 'clone', upstream, fork);
  await git(fork, 'merge', '--no-ff', '-m', 'merge feat/x', 'origin/feat/x');
  await git(fork, 'push', 'origin', 'main');
  // only a fetch of origin shows feat/x gone
  await git(other, 'push', 'origin', '--delete', 'feat/x');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: stayed on main and pulled, deleted branch feat/x.',
    cleaned: true,
  });

  const landed = await git(fork, 'rev-parse', 'HEAD');
  assert.equal(await git(checkout, 'rev-parse', 'main'), landed);
  assert.equal(await git(checkout, 'rev-parse', 'upstream/main'), landed);
});

test("a checkout on a base that tracks nothing, as a push by commit ID leaves it, pulls from the merged branch's remote", async () => {
  const { checkout, other, tip } = await merged();
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', '--unset-upstream', 'main');
  // no remote is named origin, so a cleanup that assumed one fails
  await git(checkout, 'remote', 'rename', 'origin', 'up');
  // release maps onto up/main, so only a fetch of main itself reads main's tip
  await git(checkout, 'remote', 'set-branches', 'up', 'feat/*');
  const release = '+refs/heads/release:refs/remotes/up/main';
  await git(checkout, 'config', '--add', 'remote.up.fetch', release);
  await merge(other, 'feat/x');
  await git(other, 'commit', '--allow-empty', '-m', 'release');
  await git(other, 'push', 'origin', 'HEAD:release');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: stayed on main and pulled, deleted branch feat/x.',
    cleaned: true,
  });

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'origin/main'),
  );

  assert.equal(
    await git(
      checkout,
      'for-each-ref',
      '--format=%(upstream)',
      'refs/heads/main',
    ),
    '',
  );
});

for (const detach of [false, true])
  test(`a checkout on other work keeps its place and loses only the merged branch${detach ? ', detached in a worktree' : ''}`, async () => {
    const { checkout, other, tip } = await merged({}, [], detach);
    await gone(checkout, 'feat/z');
    await git(checkout, 'switch', '-c', 'feat/y');
    await git(checkout, 'commit', '--allow-empty', '-m', 'y');

    if (detach) {
      await git(checkout, 'switch', '--detach', 'feat/y');
      // a linked worktree's cleanup on the merged branch would need it
      await git(checkout, 'branch', '--unset-upstream', 'main');
    }

    const head = await git(checkout, 'rev-parse', 'HEAD');
    const main = await git(checkout, 'rev-parse', 'main');
    await merge(other, 'feat/x');

    assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
      text: detach
        ? '#7 merged: left the detached checkout where it was, deleted branch feat/x.'
        : '#7 merged: left feat/y checked out, deleted branch feat/x.',
      cleaned: true,
    });

    assert.equal(
      await git(checkout, 'branch', '--show-current'),
      detach ? '' : 'feat/y',
    );

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(checkout, 'rev-parse', 'main'), main);
    assert.deepEqual(await branches(checkout), ['feat/y', 'feat/z', 'main']);
  });

test('a finished cleanup waits for the base only when the install refresh it resumes was interrupted in this checkout', async () => {
  const { checkout, other, tip } = await merged();
  await git(checkout, 'switch', '-c', 'feat/y');
  await merge(other, 'feat/x');
  const progress: MergeCleanup = {};

  const run = () =>
    cleanUpMerge(checkout, pullRequest(tip), idle, { progress });

  const done = {
    text: '#7 merged: left feat/y checked out, deleted branch feat/x.',
    cleaned: true,
  };

  assert.deepEqual(await run(), done);
  // Witch's install elsewhere, which this checkout's branch has no say in
  progress.install = { root: other };
  assert.deepEqual(await run(), done);

  progress.install = {
    root: await git(checkout, 'rev-parse', '--show-toplevel'),
  };

  assert.equal(await run(), 'changed');
  await git(checkout, 'switch', 'main');
  assert.deepEqual(await run(), done);
});

test('a left branch stays when it moved or a worktree holds it', async () => {
  {
    const { checkout, other, tip } = await merged();
    await merge(other, 'feat/x');
    await git(checkout, 'commit', '--allow-empty', '-m', 'after');
    const moved = await git(checkout, 'rev-parse', 'HEAD');
    await git(checkout, 'switch', 'main');

    assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
      text: "#7 merged, but feat/x's last commit isn't the one it merged, so it stays.",
      cleaned: false,
    });

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), moved);
  }

  for (const bisect of [false, true]) {
    const { root, checkout, other } = await merged();
    const base = await git(checkout, 'rev-parse', 'main');

    const tip = bisect
      ? await deeper(checkout)
      : await git(checkout, 'rev-parse', 'HEAD');

    await merge(other, 'feat/x');
    await git(checkout, 'switch', 'main');
    const holder = join(root, 'holder');
    await git(checkout, 'worktree', 'add', holder, 'feat/x');

    if (bisect) await git(holder, 'bisect', 'start', 'feat/x', base);

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), idle),
      held,
    );

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

    if (bisect) {
      await assert.rejects(git(holder, 'symbolic-ref', '-q', 'HEAD'));
      await git(holder, 'bisect', 'log');
    } else
      assert.equal(await git(holder, 'branch', '--show-current'), 'feat/x');
  }
});

test("a bisect of the merged branch in the checkout itself waits for it, and the on-branch cleanup runs once it's reset", async () => {
  const { checkout, other } = await merged();
  const base = await git(checkout, 'rev-parse', 'main');
  const tip = await deeper(checkout);
  await merge(other, 'feat/x');
  await git(checkout, 'bisect', 'start', 'feat/x', base);
  await assert.rejects(git(checkout, 'symbolic-ref', '-q', 'HEAD'));
  const progress: MergeCleanup = {};

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    'changed',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  await git(checkout, 'bisect', 'reset');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
      cleaned: true,
    },
  );
});

test('a bisect this checkout starts from the merged branch during the fetch waits for it', async () => {
  const { checkout, other } = await merged();
  const base = await git(checkout, 'rev-parse', 'main');
  const tip = await deeper(checkout);
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  let calls = 0;

  const blocked = async () => {
    if (++calls === 2) {
      await git(checkout, 'switch', 'feat/x');
      await git(checkout, 'bisect', 'start', 'feat/x', base);
    }

    return false;
  };

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), blocked),
    'changed',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

test('a turn that starts in the checkout during the fetch stops the cleanup before it deletes anything', async () => {
  const { checkout, other, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const main = await git(checkout, 'rev-parse', 'main');
  await merge(other, 'feat/x');
  let calls = 0;

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), async () => ++calls === 2),
    undefined,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );

  assert.equal(await git(checkout, 'rev-parse', 'main'), main);
});

test('a checkout that goes back to the merged branch during the fetch keeps it', async () => {
  const { checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  let checks = 0;

  const blocked = async () => {
    if (++checks === 2) await git(checkout, 'switch', 'feat/x');

    return false;
  };

  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), blocked),
    'changed',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
});

function changeOwners(
  root: string,
  checkout: string,
  tip: string,
  ...commands: string[][]
) {
  return withGit(
    root,
    ['for-each-ref'],
    `
if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%09%(worktreepath)%00') {
  for (const command of ${JSON.stringify(commands)}) {
    const started = run(command, 'pipe');
    if (started.status) { process.stderr.write(started.stderr); process.exit(started.status); }
  }
}
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );
}

for (const during of ['switch', 'worktree'] as const)
  test(`a ${during === 'switch' ? 'switch back to' : 'worktree that takes'} the merged branch while its owners are scanned keeps it`, async () => {
    const { root, checkout, other, tip } = await merged();
    await merge(other, 'feat/x');
    await git(checkout, 'switch', 'main');

    const command =
      during === 'switch'
        ? ['switch', 'feat/x']
        : ['worktree', 'add', join(root, 'holder'), 'feat/x'];

    const result = await changeOwners(root, checkout, tip, command);
    assert.deepEqual(result, during === 'switch' ? 'changed' : held);
    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  });

test('a bisect that a worktree starts from the merged branch right before the deletion keeps it', async () => {
  const { root, checkout, other } = await merged();
  const base = await git(checkout, 'rev-parse', 'main');
  const tip = await deeper(checkout);
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  const holder = join(root, 'holder');

  const result = await changeOwners(
    root,
    checkout,
    tip,
    ['worktree', 'add', holder, 'feat/x'],
    ['-C', holder, 'bisect', 'start', 'feat/x', base],
  );

  assert.deepEqual(result, held);
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  await assert.rejects(git(holder, 'symbolic-ref', '-q', 'HEAD'));
  await git(holder, 'bisect', 'log');
});

test('a modified tracked file on the base stops the cleanup before it deletes anything', async () => {
  const { checkout, other, tip } = await merged({ 'a.txt': 'a\n' });
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  await write(join(plans(checkout), 'x.md'), plan);
  await write(join(checkout, 'a.txt'), 'changed\n');
  assert.equal(await cleanUpMerge(checkout, pullRequest(tip), idle), 'edited');
  assert.deepEqual(await branches(checkout), ['feat/x', 'main']);
  assert.ok(await exists(join(plans(checkout), 'x.md')));
});

test('a failed deletion off the merged branch says the branch stays, and leaves it with its config', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');

  await assert.rejects(
    withGit(root, ['update-ref'], failing('update-ref --stdin'), () =>
      cleanUpMerge(checkout, pullRequest(tip), idle),
    ),
    {
      message:
        "#7 merged: left feat/y checked out, but feat/x wasn't deleted: Command failed: git update-ref --stdin\nfatal: injected\n",
    },
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );
});

test('a run resumed after the deletion that then fails says the branch was deleted', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');
  await git(checkout, 'branch', '-D', 'feat/x');

  await assert.rejects(
    withGit(
      root,
      ['status'],
      failing(
        '-c core.fsmonitor=false --no-optional-locks status --porcelain=v2 --branch',
      ),
      () =>
        cleanUpMerge(checkout, pullRequest(tip), idle, {
          progress: { deleted: ['feat/x'] },
        }),
    ),
    {
      message:
        '#7 merged and branch feat/x was deleted, but the rest of its cleanup failed: Command failed: git -c core.fsmonitor=false --no-optional-locks status --porcelain=v2 --branch\nfatal: injected',
    },
  );
});

test("a base that can't be read after the fast-forward says what the cleanup did before it", async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  // gone already, so the sentence is the one that says whether the base was pulled
  await git(checkout, 'branch', '-D', 'feat/x');

  await assert.rejects(
    withGit(
      root,
      ['rev-parse'],
      failing('rev-parse --verify --quiet refs/heads/main'),
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    ),
    {
      message:
        "#7 merged: stayed on main and pulled. feat/x was already gone, but main couldn't be read: Command failed: git rev-parse --verify --quiet refs/heads/main\nfatal: injected",
    },
  );

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'HEAD'),
  );
});

test("a branch config that can't be read after the deletion says the branch was deleted, and leaves the config", async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');

  await assert.rejects(
    withGit(
      root,
      ['config'],
      failing('config --get-regexp ^branch\\.feat/x\\.[^.]+$'),
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    ),
    {
      message:
        '#7 merged: stayed on main and deleted branch feat/x, but could not read its config: Command failed: git config --get-regexp ^branch\\.feat/x\\.[^.]+$\nfatal: injected',
    },
  );

  assert.deepEqual(await branches(checkout), ['main']);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );
});

test('a branch that is already gone still loses its plans, and the base is still brought up to date', async () => {
  for (const pulled of [false, true]) {
    const { checkout, other, tip } = await merged();
    await merge(other, 'feat/x');
    await git(checkout, 'switch', 'main');

    if (pulled) await git(checkout, 'pull', '--ff-only');

    await git(checkout, 'branch', '-D', 'feat/x');
    await write(join(plans(checkout), 'x.md'), plan);

    // a cleanup that moved nothing doesn't refresh Witch's install again
    assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
      text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
      cleaned: !pulled,
    });

    assert.equal(await exists(join(plans(checkout), 'x.md')), false);

    assert.equal(
      await git(checkout, 'rev-parse', 'main'),
      await git(other, 'rev-parse', 'HEAD'),
    );
  }

  const { checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');
  await git(checkout, 'branch', '-D', 'feat/x');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: left feat/y checked out. feat/x was already gone.',
    cleaned: false,
  });
});

test('a branch a peer deleted as its tracking was read is already gone, and its config and plans go', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  await write(join(plans(checkout), 'x.md'), plan);

  const result = await withGit(
    root,
    ['for-each-ref'],
    `
if (args.includes('--format=%(upstream:short)%09%(upstream:track)%09%(upstream:remoteref)%09%(upstream)')) run(['update-ref', '-d', 'refs/heads/feat/x']);
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.deepEqual(result, {
    text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
    cleaned: true,
  });

  await noConfig(checkout);
  assert.equal(await exists(join(plans(checkout), 'x.md')), false);
});

test('an interrupted cleanup on the base starts again from the top, with the base where it went since', async ({
  signal,
}) => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  const marker = await holdBaseFetch(root, checkout);
  const progress: MergeCleanup = {};
  await interrupt(signal, checkout, tip, marker, progress);
  assert.deepEqual(await branches(checkout), ['main']);
  await git(checkout, 'config', '--unset', 'remote.origin.uploadpack');
  await git(other, 'commit', '--allow-empty', '-m', 'newer');
  await git(other, 'push', 'origin', 'main');
  await git(checkout, 'pull', '--ff-only');
  await git(other, 'commit', '--allow-empty', '-m', 'last');
  await git(other, 'push', 'origin', 'main');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: stayed on main and pulled, deleted branch feat/x.',
      cleaned: true,
    },
  );

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'HEAD'),
  );
});

test('a deletion interrupted off the merged branch is recorded, and a branch recreated afterwards stays', async ({
  signal,
}) => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');
  const marker = join(root, 'deleting');

  await hook(
    root,
    checkout,
    'reference-transaction',
    `[ "$1" = committed ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\ntouch ${quote(marker)}\nsleep 30`,
  );

  const progress: MergeCleanup = {};
  await interrupt(signal, checkout, tip, marker, progress);
  await git(checkout, 'config', '--unset', 'core.hooksPath');
  assert.deepEqual(await branches(checkout), ['feat/y', 'main']);
  assert.deepEqual(progress.deleted, ['feat/x']);
  await git(checkout, 'commit', '--allow-empty', '-m', 'y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, {
      progress: structuredClone(progress),
    }),
    {
      text: '#7 merged: left feat/y checked out, deleted branch feat/x.',
      cleaned: true,
    },
  );

  await noConfig(checkout);
  await git(checkout, 'branch', 'feat/x', tip);
  await git(checkout, 'config', 'branch.feat/x.remote', 'origin');
  await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, {
      progress: structuredClone(progress),
    }),
    recreated,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );
});

test('a branch recreated during the peer check after a confirmed off-branch deletion keeps its config and plan', async ({
  signal,
}) => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');
  const marker = join(root, 'deleting');
  const file = join(plans(checkout), 'x.md');
  await write(file, plan);

  await hook(
    root,
    checkout,
    'reference-transaction',
    `[ "$1" = committed ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\ntouch ${quote(marker)}\nsleep 30`,
  );

  const progress: MergeCleanup = {};
  await interrupt(signal, checkout, tip, marker, progress);
  await git(checkout, 'config', '--unset', 'core.hooksPath');
  assert.deepEqual(progress.deleted, ['feat/x']);
  await git(checkout, 'switch', 'main');
  let checks = 0;

  const recreate = async () => {
    // the first check precedes the checkout lock
    if (++checks === 2) await git(checkout, 'branch', 'feat/x', tip);

    return false;
  };

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), recreate, { progress }),
    recreated,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );

  assert.ok(await exists(file));
});

test('a branch recreated during the peer check on retry keeps its config and plan', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const pr = { ...pullRequest(tip), url };
  const progress: MergeCleanup = {};
  const file = join(plans(checkout), 'x.md');
  const ref = 'refs/heads/feat/x';
  await write(file, 'git switch -c feat/x\n');
  await merge(other, 'feat/x', true);

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    `if [ "$(git branch --show-current)" = main ]; then git update-ref -d ${ref}; fi; echo 0`,
  );

  const defer = async () => progress.deleted?.length === 0;

  assert.equal(
    await withGh(root, gh, () =>
      cleanUpMerge(checkout, pr, defer, { progress }),
    ),
    'retry',
  );

  let checks = 0;

  const recreate = async () => {
    // the first check precedes the checkout lock
    if (++checks === 2) await git(checkout, 'update-ref', ref, tip);

    return false;
  };

  assert.deepEqual(await cleanUpMerge(checkout, pr, recreate, { progress }), {
    cleaned: false,
    text: '#7 merged: switched to main, but feat/x was recreated, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', ref), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/main',
  );

  assert.ok(await exists(file));
});

for (const change of ['recreated', 'rebasing', 'unborn'])
  test(`off-branch cleanup preserves config and plans for a missing branch (${change})`, async () => {
    const { checkout, other, root, tip } = await merged();
    const file = join(plans(checkout), 'x.md');
    const ref = 'refs/heads/feat/x';
    await write(file, plan);
    await merge(other, 'feat/x');
    await git(checkout, 'switch', 'main');

    if (change === 'rebasing') {
      const linked = join(root, 'linked');
      await git(checkout, 'worktree', 'add', linked, 'feat/x');

      await assert.rejects(
        git(linked, 'rebase', '--force-rebase', '--exec', 'false', 'HEAD~1'),
      );

      const admin = await git(linked, 'rev-parse', '--absolute-git-dir');
      assert.ok(await exists(join(admin, 'rebase-merge', 'head-name')));
    }

    if (change === 'unborn')
      await git(checkout, 'worktree', 'add', join(root, 'linked'), 'feat/x');

    await git(checkout, 'update-ref', '-d', ref);
    const progress: MergeCleanup = {};

    const occupied = async () => {
      if (change === 'recreated' && progress.deleted)
        await git(checkout, 'update-ref', ref, tip);

      return false;
    };

    assert.deepEqual(
      await cleanUpMerge(checkout, pullRequest(tip), occupied, { progress }),
      change === 'recreated' ? recreated : held,
    );

    if (change === 'recreated')
      assert.equal(await git(checkout, 'rev-parse', ref), tip);

    assert.equal(await git(checkout, 'config', 'branch.feat/x.merge'), ref);
    assert.ok(await exists(file));
  });

test('a retained branch deleted during the open pr lookup and recreated at the same tip during the peer check stays', async () => {
  const { checkout, other, root, origin, tip } = await baseTrackingMerge();
  const file = join(plans(checkout), 'x.md');
  const ref = 'refs/heads/feat/x';
  const key = 'branch.feat/x.merge';
  await git(checkout, 'config', key, ref);
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  await write(file, plan);

  const gh = answeringOpenPulls(origin, {
    'feat/x': `git update-ref -d ${ref} && echo 0`,
  });

  const occupied = async () => {
    if (await git(checkout, 'branch', '--list', 'feat/x')) return false;

    await git(checkout, 'update-ref', ref, tip);

    return false;
  };

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, { ...pullRequest(tip), url }, occupied),
  );

  assert.deepEqual(result, recreated);
  assert.equal(await git(checkout, 'rev-parse', ref), tip);
  assert.equal(await git(checkout, 'config', key), ref);
  assert.ok(await exists(file));
});

test('a branch deleted and pointed at another remote during the retention lookup keeps its config and plan', async () => {
  const { checkout, other, root, origin, tip } = await merged();
  const file = join(plans(checkout), 'x.md');
  const key = 'branch.feat/x.remote';
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  await git(checkout, 'remote', 'add', 'other', origin);
  await write(file, plan);

  const gh = `git update-ref -d refs/heads/feat/x && git config ${key} other || exit 1
${answering('false\nmain\nfalse\n')}`;

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
  );

  assert.deepEqual(result, {
    cleaned: false,
    text: '#7 merged: feat/x was already gone, but its head remote changed, so its config and plans stayed.',
  });

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await git(checkout, 'config', key), 'other');
  assert.ok(await exists(file));
});

for (const change of ['retracked', 'unborn'])
  test(`a branch deleted during lookup and ${change} keeps its config and plan without a retry`, async () => {
    const { checkout, other, root, origin, tip } = await baseTrackingMerge();
    const file = join(plans(checkout), 'x.md');
    const key = 'branch.feat/x.merge';
    const progress: MergeCleanup = {};
    await merge(other, 'feat/x', true);
    await git(checkout, 'switch', 'main');
    await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
    await write(join(root, 'ignore'), 'docs/superpowers/\n');
    await write(file, plan);

    const gh = answeringHead(
      origin,
      'false\nmain\nfalse\n',
      'git update-ref -d refs/heads/feat/x && ' +
        (change === 'retracked'
          ? `git config ${key} refs/heads/other && `
          : '') +
        'echo 0',
    );

    const occupied = async () => {
      if (change === 'unborn' && progress.deleted)
        await git(checkout, 'switch', '--orphan', 'feat/x');

      return false;
    };

    const result = await withGh(root, gh, () =>
      cleanUpMerge(checkout, { ...pullRequest(tip), url }, occupied, {
        progress,
      }),
    );

    if (change === 'unborn') {
      assert.deepEqual(result, held);

      assert.equal(
        await git(checkout, 'symbolic-ref', 'HEAD'),
        'refs/heads/feat/x',
      );

      assert.equal(await git(checkout, 'config', key), 'refs/heads/main');
    } else {
      assert.deepEqual(result, retracked);
      assert.equal(await git(checkout, 'config', key), 'refs/heads/other');
    }

    assert.deepEqual(await branches(checkout), ['main']);
    assert.ok(await exists(file));
  });

for (const [change, during] of [
  ['unborn', 'tracking'],
  ['recreated', 'worktree scan'],
  ['recreated in a linked worktree', 'tracking'],
  ['recreated', 'status'],
  ['retracked', 'status'],
] as const)
  test(`off-branch cleanup keeps the config and plan of a branch ${change} during ${during}`, async () => {
    const { checkout, other, root, tip, origin } = await baseTrackingMerge();
    const pr = { ...pullRequest(tip), url };
    const progress: MergeCleanup = {};
    const file = join(plans(checkout), 'x.md');
    const ref = 'refs/heads/feat/x';
    const key = 'branch.feat/x.merge';
    await merge(other, 'feat/x', true);
    await git(checkout, 'switch', 'main');
    await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
    await write(join(root, 'ignore'), 'docs/superpowers/\n');
    await write(file, plan);

    const gh = answeringHead(
      origin,
      'false\nmain\nfalse\n',
      `git update-ref -d ${ref} && echo 0`,
    );

    const defer = async () => progress.deleted?.length === 0;

    assert.equal(
      await withGh(root, gh, () =>
        cleanUpMerge(checkout, pr, defer, { progress }),
      ),
      'retry',
    );

    const unborn = change === 'unborn';
    const linked = join(root, 'linked');
    const tracking = `config --get-all ${key}`;
    const scan = `for-each-ref --format=%(refname)%09%(worktreepath) ${ref}`;
    const marker = join(root, 'tracking');
    const take = change === 'recreated in a linked worktree';

    const action = unborn
      ? ['switch', '--orphan', 'feat/x']
      : take
        ? ['worktree', 'add', '-b', 'feat/x', linked, tip]
        : change === 'retracked'
          ? ['config', key, 'refs/heads/other']
          : ['update-ref', ref, tip];

    const trigger =
      during === 'status'
        ? `const marker = ${JSON.stringify(marker)};
         if (args.join(' ') === ${JSON.stringify(tracking)} && !existsSync(marker)) writeFileSync(marker, 'ready');
         const ready = args.includes('status') && existsSync(marker) && readFileSync(marker, 'utf8') === 'ready';
         if (ready) writeFileSync(marker, 'done');`
        : `const ready = args.join(' ') === ${JSON.stringify(during === 'tracking' ? tracking : scan)};`;

    const result = await withGit(
      root,
      during === 'worktree scan' ? ['for-each-ref'] : ['config', 'status'],
      `${trigger}
       if (ready && run(${JSON.stringify(action)}, 'pipe').status !== 0) process.exit(1);`,
      () => cleanUpMerge(checkout, pr, idle, { progress }),
    );

    assert.ok(await exists(file));

    if (change === 'retracked') {
      assert.equal(result, 'retry');

      assert.deepEqual(
        await cleanUpMerge(checkout, pr, idle, { progress }),
        retracked,
      );

      assert.ok(await exists(file));
      assert.deepEqual(await branches(checkout), ['main']);
      assert.equal(await git(checkout, 'config', key), 'refs/heads/other');

      return;
    }

    // a reftable update of the ref changes the stack the stamp covers, so the first attempt defers
    const settled =
      result === 'retry' && change === 'recreated' && during === 'status'
        ? await cleanUpMerge(checkout, pr, idle, { progress })
        : result;

    assert.deepEqual(settled, unborn ? held : recreated);

    if (unborn) {
      assert.equal(await git(checkout, 'symbolic-ref', 'HEAD'), ref);
      assert.deepEqual(await branches(checkout), ['main']);
    } else {
      assert.equal(await git(checkout, 'rev-parse', ref), tip);
      assert.equal(await git(checkout, 'branch', '--show-current'), 'main');

      if (take) assert.equal(await git(linked, 'symbolic-ref', 'HEAD'), ref);
    }

    assert.equal(await git(checkout, 'config', key), 'refs/heads/main');
  });

for (const change of ['recreated', 'retracked', 'removed'])
  test(`off-branch retry after lookup with the branch ${change}`, async () => {
    const { checkout, other, root, tip, origin } = await baseTrackingMerge();
    const pr = { ...pullRequest(tip), url };
    const progress: MergeCleanup = {};
    const file = join(plans(checkout), 'x.md');
    const ref = 'refs/heads/feat/x';
    await write(file, plan);
    await merge(other, 'feat/x', true);
    await git(checkout, 'switch', 'main');

    const drop =
      change === 'removed'
        ? 'git branch -D feat/x >/dev/null'
        : `git update-ref -d ${ref}`;

    const gh = answeringHead(
      origin,
      'false\nmain\nfalse\n',
      `${drop} && echo 0`,
    );

    const defer = async () => progress.deleted?.length === 0;

    assert.equal(
      await withGh(root, gh, () =>
        cleanUpMerge(checkout, pr, defer, { progress }),
      ),
      'retry',
    );

    assert.deepEqual(await branches(checkout), ['main']);
    const key = 'branch.feat/x.merge';

    if (change === 'retracked')
      await git(checkout, 'config', key, 'refs/heads/other');

    let checks = 0;

    const occupied = async () => {
      if (change === 'recreated' && ++checks === 2)
        await git(checkout, 'update-ref', ref, tip);

      return false;
    };

    const result = await cleanUpMerge(checkout, pr, occupied, { progress });

    if (change === 'recreated') {
      assert.deepEqual(result, recreated);
      assert.equal(await git(checkout, 'rev-parse', ref), tip);
      assert.equal(await git(checkout, 'config', key), 'refs/heads/main');
    } else if (change === 'retracked') {
      assert.deepEqual(result, retracked);
      assert.equal(await git(checkout, 'config', key), 'refs/heads/other');
      assert.deepEqual(await branches(checkout), ['main']);
    } else {
      assert.deepEqual(result, {
        cleaned: true,
        text: '#7 merged: stayed on main and pulled. feat/x was already gone; removed plan x.md.',
      });

      assert.deepEqual(await branches(checkout), ['main']);
      assert.equal(await git(checkout, 'config', key).catch(() => ''), '');
    }

    assert.equal(await exists(file), change !== 'removed');
  });

for (const failed of [true, false])
  test(`${failed ? 'a failed open pr lookup' : 'the open pr lookup after the peer check'} that sees the checked-out base-tracking branch gone hands cleanup to a run off it, which keeps the branch once restored`, async () => {
    const { root, origin, checkout, other, tip } = await baseTrackingMerge();
    const lookups = quote(join(root, 'lookups'));
    await write(join(plans(checkout), 'x.md'), plan);
    await merge(other, 'feat/x', true);
    const progress: MergeCleanup = {};
    // the first lookup deletes the checked-out branch and fails, or the second deletes it, and the rest find no open pr
    const lookup = `n=$(($(cat ${lookups} 2>/dev/null || echo 0) + 1)); echo $n > ${lookups}; if [ $n = ${failed ? '1' : '2'} ]; then git update-ref -d refs/heads/feat/x${failed ? '; exit 1' : ''}; fi; echo 0`;

    // every peer check puts the branch back
    const blocked = async () => {
      await git(checkout, 'update-ref', 'refs/heads/feat/x', tip);

      return false;
    };

    const run = () =>
      withGh(root, answeringHead(origin, 'false\nmain\nfalse\n', lookup), () =>
        cleanUpMerge(checkout, { ...pullRequest(tip), url }, blocked, {
          progress,
        }),
      );

    assert.equal(await run(), 'retry');
    assert.deepEqual(await run(), recreated);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.ok(await exists(join(plans(checkout), 'x.md')));

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );
  });

test('an already gone branch interrupted inside the fast-forward counts the base it moved, wherever the checkout went since', async ({
  signal,
}) => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', 'feat/y');
  await git(checkout, 'branch', '-D', 'feat/x');
  const marker = join(root, 'merging');
  await hook(root, checkout, 'post-merge', `touch ${quote(marker)}\nsleep 30`);
  const progress: MergeCleanup = {};
  await interrupt(signal, checkout, tip, marker, progress);
  await git(checkout, 'config', '--unset', 'core.hooksPath');

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, {
      progress: structuredClone(progress),
    }),
    {
      text: '#7 merged: stayed on main and pulled. feat/x was already gone.',
      cleaned: true,
    },
  );

  await git(checkout, 'switch', 'feat/y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, {
      progress: structuredClone(progress),
    }),
    {
      text: '#7 merged: left feat/y checked out. feat/x was already gone.',
      cleaned: true,
    },
  );

  await git(checkout, 'branch', 'feat/x', tip);
  await git(checkout, 'config', 'branch.feat/x.remote', 'origin');
  await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');
  await git(checkout, 'switch', 'feat/x');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, {
      progress: structuredClone(progress),
    }),
    recreated,
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );
});

test("an already gone branch interrupted inside the fast-forward's fetch doesn't count a base that never moved", async ({
  signal,
}) => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');
  await git(checkout, 'commit', '--allow-empty', '-m', 'y');
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', '-D', 'feat/x');
  const marker = await holdBaseFetch(root, checkout);
  const progress: MergeCleanup = {};
  await interrupt(signal, checkout, tip, marker, progress);
  await git(checkout, 'config', '--unset', 'remote.origin.uploadpack');
  await git(checkout, 'switch', 'feat/y');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: left feat/y checked out. feat/x was already gone.',
      cleaned: false,
    },
  );
});

test('a cleanup interrupted off the merged branch before the deletion ends as the on-branch cleanup once the checkout is back', async () => {
  const { checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', '-c', 'feat/y', 'main');
  const controller = new AbortController();
  const progress: MergeCleanup = {};
  let checks = 0;

  // the second check comes after the fetch, right before the deletion's reads
  const blocked = async () => {
    if (++checks === 2) controller.abort();

    return false;
  };

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), blocked, {
      signal: controller.signal,
      progress,
    }),
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(progress.left, 'elsewhere');
  await git(checkout, 'switch', 'feat/x');

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
      cleaned: true,
    },
  );

  // a stale one would have an unconfirmed on-branch run name a left run's steps
  assert.equal(progress.left, undefined);
});

for (const back of [false, true])
  test(`a switch made while the fast-forward resolves its target can't move another branch or bring in another branch's upstream${back ? ', switching back after' : ''}`, async () => {
    const { root, checkout, other, tip } = await merged();
    await git(checkout, 'switch', 'main');
    const base = await git(checkout, 'rev-parse', 'main');
    await merge(other, 'feat/x');
    const mergeCommit = await git(other, 'rev-parse', 'HEAD');
    await git(other, 'switch', '-c', 'feat/y');
    await git(other, 'commit', '--allow-empty', '-m', 'y');
    await git(other, 'push', '-u', 'origin', 'feat/y');
    await git(checkout, 'fetch', 'origin', 'feat/y:refs/remotes/origin/feat/y');
    await git(checkout, 'branch', 'feat/y', base);
    await git(checkout, 'branch', '--set-upstream-to=origin/feat/y', 'feat/y');
    const switched = join(root, 'switched');

    const cleanup = withGit(
      root,
      ['--format=%(refname)%00%(objectname)'],
      `if (args.includes('--stdin')) {
  if (run(['switch', 'feat/y'], 'pipe').status) process.exit(1);
  writeFileSync(${JSON.stringify(switched)}, '');
  ${
    back
      ? `const result = run(args, ['inherit', 'pipe', 'pipe']);
  run(['switch', 'main'], 'pipe');
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);`
      : ''
  }
}
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    if (back) {
      assert.deepEqual(await cleanup, {
        text: '#7 merged: stayed on main and pulled, deleted branch feat/x.',
        cleaned: true,
      });

      assert.equal(await git(checkout, 'rev-parse', 'main'), mergeCommit);
    } else {
      await assert.rejects(cleanup, {
        message:
          "#7 merged: stayed on main and deleted branch feat/x, but main didn't fast-forward: the checkout left main or changed during the fetch",
      });

      assert.equal(await git(checkout, 'rev-parse', 'main'), base);
    }

    assert.ok(await exists(switched));
    assert.equal(await git(checkout, 'rev-parse', 'feat/y'), base);
  });

for (const during of [false, true])
  test(`a retry keeps config and plans when HEAD is unborn ${during ? 'during the peer check' : 'from the start'}`, async () => {
    const { checkout, other, root, origin } = await baseTrackingMerge();
    await git(checkout, 'rm', '-r', '--', '.');
    await git(checkout, 'commit', '-m', 'empty');
    await git(checkout, 'push', 'origin', 'feat/x');
    const tip = await git(checkout, 'rev-parse', 'HEAD');
    await merge(other, 'feat/x', true);
    await git(checkout, 'config', 'core.excludesFile', join(root, 'ignore'));
    await write(join(root, 'ignore'), 'docs/superpowers/\n');
    const file = join(plans(checkout), 'x.md');
    await write(file, plan);
    const progress: MergeCleanup = {};
    const pr = { ...pullRequest(tip), url };

    const gh = answeringHead(
      origin,
      'false\nmain\nfalse\n',
      'git update-ref -d refs/heads/feat/x && echo 0',
    );

    const run = () => cleanUpMerge(checkout, pr, idle, { progress });
    assert.equal(await withGh(root, gh, run), 'retry');

    if (during) await git(checkout, 'switch', 'main');

    let checks = 0;

    const occupied = async () => {
      if (during && ++checks === 2)
        await git(checkout, 'switch', '--orphan', 'feat/x');

      return false;
    };

    assert.deepEqual(
      await cleanUpMerge(checkout, pr, occupied, { progress }),
      held,
    );

    assert.equal(
      await git(checkout, 'symbolic-ref', 'HEAD'),
      'refs/heads/feat/x',
    );

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );

    assert.ok(await exists(file));
  });

test('switching back to the existing branch after the routing read leaves cleanup pending', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'switch', 'main');

  const result = await withGit(
    root,
    ['status'],
    `if (run(['branch', '--show-current'], 'pipe').stdout.toString().trim() === 'main') {
      if (run(args).status) process.exit(1);
      process.exit(run(['switch', 'feat/x'], 'pipe').status ?? 1);
    }`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.equal(result, 'changed');
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), tip);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
});

test('a deferred lookup keeps config and plans while a linked worktree rebases the missing branch', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const pr = { ...pullRequest(tip), url };
  const progress: MergeCleanup = {};
  const file = join(plans(checkout), 'x.md');
  const linked = join(root, 'linked');
  await write(file, plan);
  await merge(other, 'feat/x', true);

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    `if [ "$(git branch --show-current)" = main ]; then
      git worktree add ${quote(linked)} feat/x >&2 || exit 1
      git -C ${quote(linked)} rebase --force-rebase --exec false HEAD~1 >&2
      git update-ref -d refs/heads/feat/x || exit 1
    fi
    echo 0`,
  );

  const defer = async () => progress.deleted?.length === 0;

  assert.equal(
    await withGh(root, gh, () =>
      cleanUpMerge(checkout, pr, defer, { progress }),
    ),
    'retry',
  );

  assert.ok(
    await exists(
      join(
        await git(linked, 'rev-parse', '--absolute-git-dir'),
        'rebase-merge',
        'head-name',
      ),
    ),
  );

  assert.deepEqual(await cleanUpMerge(checkout, pr, idle, { progress }), {
    cleaned: false,
    text: '#7 merged: switched to main, but feat/x is checked out, rebased or bisected in a worktree, so it stays.',
  });

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/main',
  );

  assert.ok(await exists(file));
});
