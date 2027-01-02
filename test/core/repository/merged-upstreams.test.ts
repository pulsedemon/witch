import assert from 'node:assert/strict';
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import { deleteDirectBranch } from '../../../src/core/repository/branch-deletion.js';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import { goneUpstreams } from '../../../src/core/repository/head-retention.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { quote } from '../../../src/shell.js';
import {
  answering,
  answeringOpenPulls,
  baseTrackingMerge,
  branches,
  idle,
  merge,
  merged,
  planned,
  pullRequest,
  url,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { exists, written } from '../../fixtures/within.js';
import {
  configureGitEnvironment,
  execute,
} from '../../fixtures/merged-environment.js';

configureGitEnvironment();

test('a remote branch recreated after fetch keeps its merged local branch', async () => {
  const { root, checkout, other, origin, tip } = await merged();
  const old = await git(checkout, 'rev-parse', 'main');

  for (const name of ['feat/old', 'feat/gone']) {
    await git(checkout, 'branch', name, 'main');
    await git(checkout, 'push', '-u', 'origin', name);
    await git(other, 'push', 'origin', '--delete', name);
  }

  await merge(other, 'feat/x');

  const result = await withGit(
    root,
    ['--merged'],
    `
if (args.includes('--merged')) {
  const pushed = run(['--git-dir', ${JSON.stringify(origin)}, 'update-ref', 'refs/heads/feat/old', ${JSON.stringify(tip)}]);
  if (pushed.status !== 0) process.exit(1);
}
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.doesNotMatch(result.text, /stayed/);
  assert.equal(await git(origin, 'rev-parse', 'feat/old'), tip);
  assert.equal(await git(checkout, 'rev-parse', 'feat/old'), old);

  assert.equal(
    await git(
      checkout,
      'for-each-ref',
      '--format=%(upstream:track)',
      'refs/heads/feat/old',
    ),
    '[gone]',
  );

  assert.deepEqual(await branches(checkout), ['feat/old', 'main']);
});

test('a remote branch recreated while an earlier gone branch is pruned keeps its local branch', async () => {
  const { root, checkout, other, origin, tip } = await merged();
  const probes = join(root, 'probes');

  for (const name of ['feat/a', 'feat/b']) {
    await git(checkout, 'branch', name, 'main');
    await git(checkout, 'push', '-u', 'origin', name);
    await git(other, 'push', 'origin', '--delete', name);
  }

  await merge(other, 'feat/x');

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (!args.includes('--get-url'))
  writeFileSync(${JSON.stringify(probes)}, args.at(-1) + '\\n', { flag: 'a' });
const listed = run(args);
if (args.at(-1) === 'refs/heads/feat/a') {
  const pushed = run(['--git-dir', ${JSON.stringify(origin)}, 'update-ref', 'refs/heads/feat/b', ${JSON.stringify(tip)}]);
  if (pushed.status !== 0) process.exit(1);
}
process.exit(listed.status ?? 1);
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.doesNotMatch(result.text, /stayed/);

  assert.deepEqual((await readFile(probes, 'utf8')).trimEnd().split('\n'), [
    'refs/heads/feat/x',
    'refs/heads/feat/a',
    'refs/heads/feat/b',
  ]);

  assert.deepEqual(await branches(checkout), ['feat/b', 'main']);
});

test('a gone branch another process deletes before its deletion locks it is neither reported as staying nor as deleted', async () => {
  const { root, checkout, other, tip } = await merged();
  await git(checkout, 'branch', 'feat/a', 'main');
  await git(checkout, 'push', '-u', 'origin', 'feat/a');
  await git(other, 'push', 'origin', '--delete', 'feat/a');
  await merge(other, 'feat/x');

  // the listing of merged branches comes just before their deletions
  const result = await withGit(
    root,
    ['--merged'],
    `
const listed = run(args, 'pipe');
process.stdout.write(listed.stdout);
if (listed.stdout.includes('feat/a\t') && run(['update-ref', '-d', 'refs/heads/feat/a']).status !== 0) process.exit(1);
process.exit(listed.status ?? 1);
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);

  assert.equal(
    result.text,
    '#7 merged: switched to main and pulled, deleted branch feat/x.',
  );

  assert.deepEqual(await branches(checkout), ['main']);
});

test('a gone branch moved to another remote after its listing keeps its branch and config', async () => {
  const { root, checkout, other, origin, tip } = await merged();
  const moved = join(root, 'moved.git');
  await git(checkout, 'branch', 'feat/a', 'main');
  await git(checkout, 'push', '-u', 'origin', 'feat/a');
  await git(other, 'push', 'origin', '--delete', 'feat/a');
  await git(root, 'clone', '--bare', '--quiet', origin, moved);
  await git(checkout, 'remote', 'add', 'moved', moved);

  // fills the same tracking ref, so only the listed remote tells the two apart
  await git(
    checkout,
    'config',
    'remote.moved.fetch',
    '+refs/heads/*:refs/remotes/origin/*',
  );

  await merge(other, 'feat/x');

  const result = await withGit(
    root,
    ['--merged'],
    `
const listed = run(args, 'pipe');
process.stdout.write(listed.stdout);
if (listed.stdout.includes('feat/a\t') && run(['config', 'branch.feat/a.remote', 'moved']).status !== 0) process.exit(1);
process.exit(listed.status ?? 1);
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.match(result.text, /branch feat\/a stayed: its upstream changed/);
  assert.deepEqual(await branches(checkout), ['feat/a', 'main']);
  assert.equal(await git(checkout, 'config', 'branch.feat/a.remote'), 'moved');
});

for (const change of ['remote URL', 'fetch source'])
  test(`a gone branch whose ${change} changes during its remote check keeps its branch and config`, async () => {
    const { root, checkout, other, origin, tip } = await merged();
    const moved = join(root, 'moved.git');
    await git(checkout, 'branch', 'feat/a', 'main');
    await git(checkout, 'push', '-u', 'origin', 'feat/a');
    await git(root, 'clone', '--bare', '--quiet', origin, moved);
    await git(other, 'push', 'origin', '--delete', 'feat/a');
    await merge(other, 'feat/x');

    // the moved remote fills the same tracking ref, so only the config check can see the change
    const changes =
      change === 'remote URL'
        ? [['remote', 'set-url', 'origin', moved]]
        : [
            ['remote', 'add', 'moved', moved],
            [
              'config',
              'remote.moved.fetch',
              '+refs/heads/*:refs/remotes/origin/*',
            ],
            ['config', 'branch.feat/a.remote', 'moved'],
          ];

    const result = await withGit(
      root,
      ['ls-remote'],
      `
const listed = run(args);
if (args.at(-1) !== 'refs/heads/feat/a') process.exit(listed.status ?? 1);
for (const change of ${JSON.stringify(changes)})
  if (run(['-C', ${JSON.stringify(checkout)}, ...change]).status !== 0) process.exit(1);
process.exit(listed.status ?? 1);
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    assert.ok(typeof result === 'object' && result.cleaned);
    assert.match(result.text, /branch feat\/a stayed: Git config changed/);
    assert.deepEqual(await branches(checkout), ['feat/a', 'main']);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/a.merge'),
      'refs/heads/feat/a',
    );
  });

for (const removed of [false, true])
  test(`a changed remote at prepare keeps the config when the branch ${removed ? 'is deleted by another process on abort' : 'stays'}`, async () => {
    const { root, checkout, other, origin, tip } = await merged();
    const moved = join(root, 'moved.git');
    await git(checkout, 'branch', 'feat/a', 'main');
    await git(checkout, 'push', '-u', 'origin', 'feat/a');
    await git(other, 'push', 'origin', '--delete', 'feat/a');
    await git(root, 'clone', '--bare', '--quiet', origin, moved);
    await merge(other, 'feat/x');
    const hook = join(checkout, '.git/hooks/reference-transaction');

    await write(
      hook,
      `#!/bin/sh
if [ "$1" = aborted ] && [ "${removed}" = true ]; then
  git -c core.hooksPath=/dev/null update-ref -d refs/heads/feat/a
  exit $?
fi
[ "$1" = prepared ] || exit 0
while read -r old new ref; do
  if [ "$ref" = refs/heads/feat/a ]; then
    git remote set-url origin ${quote(moved)} || exit 1
  fi
done
`,
    );

    await chmod(hook, 0o755);
    const result = await cleanUpMerge(checkout, pullRequest(tip), idle);
    assert.ok(typeof result === 'object' && result.cleaned);

    if (removed) assert.doesNotMatch(result.text, /feat\/a/);
    else assert.match(result.text, /branch feat\/a stayed: Git config changed/);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/a.remote'),
      'origin',
    );

    assert.deepEqual(
      await branches(checkout),
      removed ? ['main'] : ['feat/a', 'main'],
    );

    assert.equal(await git(checkout, 'remote', 'get-url', 'origin'), moved);
  });

/** a branch that tracks `merges` on origin, with no remote-tracking ref of its own. */
async function tracking(checkout: string, name: string, merges: string) {
  await git(checkout, 'branch', name, 'main');
  await git(checkout, 'config', `branch.${name}.remote`, 'origin');
  await git(checkout, 'config', `branch.${name}.merge`, merges);
}

test('an advertised HEAD counts as present on its remote', async () => {
  const { checkout } = await merged();
  await tracking(checkout, 'feat/h', 'HEAD');

  await git(
    checkout,
    'config',
    '--add',
    'remote.origin.fetch',
    '+HEAD:refs/remotes/origin/feat/h',
  );

  await tracking(checkout, 'feat/none', 'refs/heads/feat/none');

  const upstreamGone = goneUpstreams(gitIn(checkout), [
    { name: 'feat/h', remote: 'origin', merges: 'HEAD' },
    { name: 'feat/none', remote: 'origin', merges: 'refs/heads/feat/none' },
  ]);

  assert.equal(await upstreamGone('feat/h'), false);
  assert.equal(await upstreamGone('feat/none'), true);
});

test('the gone upstream deadline stops a running probe and the checks after it', async (t) => {
  const { root, checkout } = await merged();
  const started = join(root, 'started');
  const budget = 123_456;
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);

  const spy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((milliseconds) =>
      milliseconds === budget ? deadline.signal : timeout(milliseconds),
    );

  t.onTestFinished(() => spy.mockRestore());
  await writeFile(started, '');
  await tracking(checkout, 'feat/a', 'refs/heads/feat/a');

  await withGit(
    root,
    ['ls-remote'],
    `
writeFileSync(${JSON.stringify(started)}, process.pid + '\\n', { flag: 'a' });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
`,
    async () => {
      const listed = [
        { name: 'feat/a', remote: 'origin', merges: 'refs/heads/feat/a' },
      ];

      const upstreamGone = goneUpstreams(gitIn(checkout), listed, budget);
      const late = /could not be checked in time/;
      const stopped = assert.rejects(upstreamGone('feat/a'), late);

      try {
        await written(
          started,
          async () => (await readFile(started, 'utf8')) !== '',
          t.signal,
        );
      } finally {
        deadline.abort();
        await stopped;
      }

      const pids = (await readFile(started, 'utf8')).trimEnd().split('\n');
      assert.equal(pids.length, 1);
      assert.throws(() => process.kill(Number(pids[0]), 0), { code: 'ESRCH' });
      await assert.rejects(upstreamGone('feat/b'), late);
      assert.equal(await readFile(started, 'utf8'), `${pids[0]}\n`);
    },
  );
});

test("a remote's failed probe keeps its other gone branches without probing them", async () => {
  const { root, checkout, other, tip } = await merged();
  const probes = join(root, 'probes');

  for (const name of ['feat/a', 'feat/b']) {
    await git(checkout, 'branch', name, 'main');
    await git(checkout, 'push', '-u', 'origin', name);
    await git(other, 'push', 'origin', '--delete', name);
  }

  await merge(other, 'feat/x');

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.includes('--get-url') || args.at(-1) === 'refs/heads/feat/x')
  process.exit(run(args).status ?? 1);
writeFileSync(${JSON.stringify(probes)}, args.join(' ') + '\\n', { flag: 'a' });
process.stderr.write('unreachable\\n');
process.exit(128);
`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.match(result.text, /feat\/a stayed: Command failed: .* ls-remote /);

  assert.match(
    result.text,
    /feat\/b stayed: an earlier check of origin failed/,
  );

  assert.equal(
    (await readFile(probes, 'utf8')).trimEnd().split('\n').length,
    1,
  );

  assert.deepEqual(await branches(checkout), ['feat/a', 'feat/b', 'main']);
});

for (const change of ['remote URL', 'upstream source'])
  test(`a retained sibling keeps its branch and config when its ${change} changes during the open pr lookup`, async () => {
    const { root, checkout, origin, other, tip } = await baseTrackingMerge();
    await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
    const old = await git(checkout, 'rev-parse', 'main');
    await git(checkout, 'branch', 'feat/old', 'main');
    await git(checkout, 'push', '-u', 'origin', 'feat/old');
    await merge(other, 'feat/x', true);
    const remap = change === 'upstream source';

    const script = answeringOpenPulls(origin, {
      'feat/x': 'echo 0',
      'feat/old': remap
        ? "git config branch.feat/old.merge refs/heads/feat/new && git config remote.origin.fetch '+refs/heads/feat/new:refs/remotes/origin/feat/old' && echo 0"
        : 'git remote set-url origin git@github.test:o/fork.git && echo 0',
    });

    const result = await withGh(root, script, () =>
      cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
    );

    assert.ok(typeof result === 'object' && result.cleaned);

    assert.match(
      result.text,
      remap
        ? /branch feat\/old stayed: its upstream changed/
        : /branch feat\/old stayed: its head remote changed/,
    );

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/old'), old);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/old.remote'),
      'origin',
    );

    assert.equal(
      await git(checkout, 'config', 'branch.feat/old.merge'),
      remap ? 'refs/heads/feat/new' : 'refs/heads/feat/old',
    );
  });

for (const elsewhere of [false, true])
  test(`a retained head and plan survive a remote URL change during the final peer check ${elsewhere ? 'off branch' : 'after switching'}`, async () => {
    const { root, checkout, origin, other, tip } = await baseTrackingMerge();
    await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
    await merge(other, 'feat/x', true);
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    await write(plan, 'git switch -c feat/x\n');
    await git(checkout, 'switch', 'main');

    const progress: MergeCleanup = elsewhere
      ? {}
      : {
          moved: true,
          switchHead: await git(checkout, 'rev-parse', 'HEAD'),
          remote: {
            name: 'origin',
            url: await git(checkout, 'remote', 'get-url', 'origin'),
          },
          retained: { upstream: 'refs/remotes/origin/feat/x', tip },
        };

    const lookup = join(root, 'lookup');

    const script = answeringOpenPulls(origin, {
      'feat/x': `touch ${quote(lookup)} && echo 0`,
    });

    const result = await withGh(root, script, () =>
      cleanUpMerge(
        checkout,
        { ...pullRequest(tip), url },
        async () => {
          if (await exists(lookup))
            await git(checkout, 'remote', 'set-url', 'origin', other);

          return false;
        },
        { progress },
      ),
    );

    assert.ok(typeof result === 'object' && !result.cleaned);
    assert.match(result.text, /head remote changed/);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.ok(await exists(plan));
  });

test('a retained head keeps its new upstream and plan when tracking changes during remote approval', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  const progress: MergeCleanup = {};
  const checked = join(root, 'checked');

  const result = await withGit(
    root,
    ['get-url'],
    `
if (existsSync(${JSON.stringify(checked)})) {
  const changed = run(['config', 'branch.feat/x.merge', 'refs/heads/main']);
  if (changed.status !== 0) process.exit(1);
}
`,
    () =>
      withGh(root, answering('false\nmain\nfalse\n'), () =>
        cleanUpMerge(
          checkout,
          { ...pullRequest(tip), url },
          async () => {
            if (progress.retained) await write(checked, '');

            return false;
          },
          { progress },
        ),
      ),
  );

  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.match(result.text, /upstream changed/);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/main',
  );

  assert.ok(await exists(plan));
});

test('a peer deferral off branch keeps the upstream change for the retry', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  const progress: MergeCleanup = {};
  const reads = join(root, 'reads');
  let peer = false;

  const cleanup = () =>
    withGh(root, answering('false\nmain\nfalse\n'), () =>
      cleanUpMerge(
        checkout,
        { ...pullRequest(tip), url },
        async () => {
          if (!progress.upstreamChanged || peer) return false;

          peer = true;

          return true;
        },
        { progress },
      ),
    );

  // the second read of the merge entries is the binding's, after the last tracking read
  const deferral = await withGit(
    root,
    ['branch.feat/x.merge'],
    `
if (args.includes('--get-all')) {
  const count = existsSync(${JSON.stringify(reads)}) ? Number(readFileSync(${JSON.stringify(reads)}, 'utf8')) + 1 : 1;
  writeFileSync(${JSON.stringify(reads)}, String(count));
  if (count === 2 && run(['config', 'branch.feat/x.merge', 'refs/heads/main']).status !== 0) process.exit(1);
}
`,
    cleanup,
  );

  assert.equal(deferral, 'retry');
  const result = await cleanup();
  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.match(result.text, /upstream changed/);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/main',
  );

  assert.ok(await exists(plan));
});

test('a peer deferral off branch keeps the recorded head remote for the retry', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  const progress: MergeCleanup = {};
  const fetched = join(root, 'fetched');
  let peer = false;

  const cleanup = () =>
    withGh(root, answering('false\nmain\nfalse\n'), () =>
      cleanUpMerge(
        checkout,
        { ...pullRequest(tip), url },
        async () => {
          if (!(await exists(fetched)) || peer) return false;

          peer = true;

          return true;
        },
        { progress },
      ),
    );

  const deferral = await withGit(
    root,
    ['fetch'],
    `
if (!existsSync(${JSON.stringify(fetched)})) {
  writeFileSync(${JSON.stringify(fetched)}, '');
  if (run(['remote', 'set-url', 'origin', ${JSON.stringify(other)}]).status !== 0) process.exit(1);
}
`,
    cleanup,
  );

  assert.equal(deferral, 'retry');
  const result = await cleanup();
  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.match(result.text, /head remote changed/);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a retained head and plan survive removal of its remote during the final peer check', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x', true);
  await git(checkout, 'switch', 'main');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');
  const progress: MergeCleanup = {};
  let removed = false;

  const result = await withGh(root, answering('false\nmain\nfalse\n'), () =>
    cleanUpMerge(
      checkout,
      { ...pullRequest(tip), url },
      async () => {
        if (progress.retained && !removed) {
          removed = true;
          await git(checkout, 'config', '--remove-section', 'remote.origin');
        }

        return false;
      },
      { progress },
    ),
  );

  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.match(result.text, /head remote changed during cleanup/);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a head deleted during an empty remote listing keeps a branch a peer turn recreates afterwards', async () => {
  const { root, checkout, tip, plan } = await planned();
  const listed = join(root, 'listed');

  const peer = async () => {
    if (
      (await exists(listed)) &&
      !(await git(checkout, 'branch', '--list', 'feat/x'))
    ) {
      await git(checkout, 'branch', 'feat/x', tip);
      await git(checkout, 'config', 'branch.feat/x.remote', 'origin');
      await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');
    }

    return false;
  };

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') {
  if (run(['branch', '-D', 'feat/x'], 'ignore').status !== 0) process.exit(1);
  writeFileSync(${JSON.stringify(listed)}, '');
}
process.exit(run(args).status ?? 1);`,
    () => cleanUpMerge(checkout, pullRequest(tip), peer),
  );

  assert.ok(await exists(listed));

  assert.ok(
    typeof result === 'object' && !result.cleaned,
    JSON.stringify(result),
  );

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );

  assert.ok(await exists(plan));
});

for (const mode of ['gone', 'retained', 'detached'])
  test(`a reset during the ${mode} sibling lookup keeps its branch and config`, async () => {
    const retained = mode === 'retained';
    const detached = mode === 'detached';

    const { root, origin, checkout, other, tip } = await merged(
      {},
      [],
      detached,
      retained,
    );

    if (retained)
      await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');

    const before = await git(checkout, 'rev-parse', 'main');
    await git(checkout, 'branch', 'feat/old', tip);
    await git(checkout, 'push', '-u', 'origin', 'feat/old');

    if (!retained) await git(other, 'push', 'origin', '--delete', 'feat/old');

    await merge(other, 'feat/x', retained);

    const cleanup = () =>
      cleanUpMerge(
        checkout,
        retained ? { ...pullRequest(tip), url } : pullRequest(tip),
        idle,
      );

    const result = retained
      ? await withGh(
          root,
          answeringOpenPulls(origin, {
            'feat/x': 'echo 0',
            'feat/old': `git reset --keep ${before} && echo 0`,
          }),
          cleanup,
        )
      : await withGit(
          root,
          ['ls-remote'],
          `
if (args.at(-1) === 'refs/heads/feat/old' && run(['reset', '--keep', '${before}']).status !== 0)
  process.exit(1);
`,
          cleanup,
        );

    assert.ok(typeof result === 'object' && result.cleaned);

    assert.match(
      result.text,
      /deleted branch feat\/x, but branch feat\/old stayed: .*update-ref/,
    );

    assert.equal(
      await git(checkout, 'branch', '--show-current'),
      detached ? '' : 'main',
    );

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), before);
    assert.equal(await git(checkout, 'rev-parse', 'feat/old'), tip);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/old.remote'),
      'origin',
    );

    assert.equal(
      await git(checkout, 'config', 'branch.feat/old.merge'),
      'refs/heads/feat/old',
    );
  });

test('a checkout detached for a symbolic base still prunes at the fetched commit', async () => {
  const { checkout, other, tip } = await merged();
  await git(checkout, 'symbolic-ref', 'refs/heads/main', 'refs/heads/owned');
  await git(checkout, 'branch', 'feat/old', tip);
  await git(checkout, 'config', 'branch.feat/old.remote', 'origin');
  await git(checkout, 'config', 'branch.feat/old.merge', 'refs/heads/feat/old');
  await merge(other, 'feat/x');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    cleaned: true,
    text: '#7 merged: detached at origin/main, deleted branches feat/x and feat/old.',
  });

  assert.equal(
    await git(checkout, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'main'),
  );

  assert.equal(await git(checkout, 'branch', '--list', 'feat/old'), '');
  await assert.rejects(git(checkout, 'config', 'branch.feat/old.merge'));
});

test('a ref listing over the command buffer still permits deletion', async (t) => {
  const { root, checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  await git(checkout, 'branch', 'drop', tip);
  const listed = join(root, 'listed');

  const kept = await withGit(
    root,
    ['--format=%(refname)'],
    `
writeFileSync(${JSON.stringify(listed)}, '');
const names = Array.from({ length: 5000 }, (_, i) => 'refs/heads/' + 'x'.repeat(210) + i);
process.stdout.write(names.join('\\n') + '\\n', () => process.exit(run(args).status ?? 1));
return;
`,
    () => deleteDirectBranch(gitIn(checkout), 'drop', tip),
  );

  assert.equal(kept, undefined);
  assert.ok(await exists(listed));
  assert.equal(await git(checkout, 'branch', '--list', 'drop'), '');
});

for (const leaf of ['topic', 'topic\u2028keep'])
  test(`a symlinked reflog directory keeps the branch whose log it shares as ${JSON.stringify(leaf)}`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
    await git(checkout, 'branch', `one/${leaf}`, tip);
    await symlink('one', join(logs, 'two'));
    await git(checkout, 'branch', `two/${leaf}`, tip);
    const before = await readFile(join(logs, 'one', leaf));

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), `two/${leaf}`, tip),
      `it shares a reflog with refs/heads/one/${leaf}`,
    );

    assert.equal(await git(checkout, 'rev-parse', `two/${leaf}`), tip);
    assert.deepEqual(await readFile(join(logs, 'one', leaf)), before);
  });

for (const ref of ['refs/remotes/origin/topic', 'refs/worktree/topic'])
  test(`a linked checkout keeps only the branch sharing the log of ${ref}`, async (t) => {
    const { checkout, launcher, tip } = await merged({}, [], true);

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    await git(checkout, 'update-ref', '--create-reflog', ref, tip);

    const log = await git(
      checkout,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'logs/' + ref,
    );

    await symlink(dirname(log), join(launcher, '.git/logs/refs/heads/local'));
    await git(checkout, 'branch', 'local/topic', tip);
    await git(checkout, 'branch', 'other/topic', tip);
    const before = await readFile(log);
    const repo = gitIn(checkout);

    assert.equal(
      await deleteDirectBranch(repo, 'local/topic', tip),
      `it shares a reflog with ${ref}`,
    );

    assert.equal(await deleteDirectBranch(repo, 'other/topic', tip), undefined);
    assert.equal(await git(checkout, 'branch', '--list', 'other/topic'), '');

    assert.equal(
      await git(checkout, 'rev-parse', 'refs/heads/local/topic'),
      tip,
    );

    assert.equal(await git(checkout, 'rev-parse', ref), tip);
    assert.deepEqual(await readFile(log), before);
  });

test('an invalid UTF-8 remote name does not own the replacement character log', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const logs = join(checkout, '.git/logs/refs');
  const branch = 'local/\ufffd';

  await writeFile(
    join(checkout, '.git/packed-refs'),
    Buffer.from(`${tip} refs/remotes/origin/\xff\n`, 'latin1'),
  );

  await symlink('../remotes/origin', join(logs, 'heads/local'));
  await git(checkout, 'branch', branch, tip);

  assert.ok(
    (await git(checkout, 'for-each-ref', '--format=%(refname)'))
      .split('\n')
      .includes('refs/remotes/origin/\ufffd'),
  );

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), branch, tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', branch), '');
});

for (const leaf of ['drop', 'keep'])
  test(`a case-folded remote symlink keeps only its own directory entry when pruning ${leaf}`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const logs = join(checkout, '.git/logs/refs');
    const origin = join(logs, 'remotes/origin');
    const remote = 'refs/remotes/origin/Keep';
    const branch = `local/${leaf}`;
    const noLog = ['-c', 'core.logAllRefUpdates=false'];
    await git(checkout, ...noLog, 'update-ref', remote, tip);
    await git(checkout, ...noLog, 'branch', branch, tip);
    await symlink('../remotes/origin', join(logs, 'heads/local'));
    await symlink(join(logs, 'heads/feat/x'), join(origin, 'keep'));

    if (!(await exists(join(origin, 'Keep'))))
      t.skip('requires a case-insensitive volume');

    await execute('ln', ['-P', join(origin, 'keep'), join(origin, 'drop')]);

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), branch, tip),
      leaf === 'keep' ? `it shares a reflog with ${remote}` : undefined,
    );

    assert.ok((await lstat(join(origin, 'keep'))).isSymbolicLink());

    assert.equal(
      await git(checkout, 'branch', '--list', branch),
      leaf === 'keep' ? branch : '',
    );
  });

const shares = 'it shares a reflog with refs/heads/two/topic';
const changed = 'its reflog changed while its deletion was checked';

for (const [when, variant, reason] of [
  ['config digest 2', 'created', shares],
  ['config digest 3', 'created', shares],
  ['config digest 3', 'created without a reflog for one/topic', shares],
  ['config digest 3', 'moved to the shared parent', shares],
  ['the reflog rescan', 'created', changed],
  ['the reflog rescan', 'created through a symlinked reflog', changed],
] as const)
  test(`a sibling ${variant} during ${when} keeps the branch`, async (t) => {
    const { root, checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
    const linked = variant === 'created through a symlinked reflog';
    const moved = variant === 'moved to the shared parent';
    await git(checkout, 'branch', 'one/topic', tip);

    if (linked) {
      await git(checkout, 'branch', 'keep', tip);
      await rm(join(logs, 'one', 'topic'));
      await symlink(join('..', 'keep'), join(logs, 'one', 'topic'));
    } else if (variant === 'created without a reflog for one/topic')
      await rm(join(logs, 'one', 'topic'));

    if (moved) await git(checkout, 'branch', 'two/topic', tip);
    else await symlink('one', join(logs, 'two'));

    const counts = join(root, 'counts');

    // replacing the separate parent appends nothing to the deleted entry
    const action = moved
      ? `require('node:fs').renameSync(${JSON.stringify(join(logs, 'two'))}, ${JSON.stringify(join(root, 'aside'))});
require('node:fs').symlinkSync('one', ${JSON.stringify(join(logs, 'two'))});`
      : `if (run(['update-ref', 'refs/heads/two/topic', ${JSON.stringify(tip)}]).status !== 0) process.exit(1);`;

    const [word, count] =
      when === 'the reflog rescan'
        ? ['--format=%(refname)', 1]
        : ['--list', Number(when.at(-1)) - 1];

    const kept = await withGit(
      root,
      ['--list', '--format=%(refname)'],
      `
if (args.includes(${JSON.stringify(word)})) {
  const seen = existsSync(${JSON.stringify(counts)}) ? readFileSync(${JSON.stringify(counts)}, 'utf8').length : 0;
  writeFileSync(${JSON.stringify(counts)}, 'x'.repeat(seen + 1));
  if (seen === ${count}) {
    const status = run(args).status ?? 1;
    ${action}
    process.exit(status);
  }
}
`,
      () =>
        deleteDirectBranch(gitIn(checkout), 'one/topic', tip, {
          approve: async () => undefined,
        }),
    );

    assert.equal(await readFile(counts, 'utf8'), 'x'.repeat(count + 1));
    assert.equal(kept, reason);
    assert.equal(await git(checkout, 'rev-parse', 'one/topic'), tip);
    assert.equal(await git(checkout, 'rev-parse', 'two/topic'), tip);
    assert.ok((await readFile(join(logs, 'two', 'topic'))).length > 0);

    assert.equal(
      (await lstat(join(logs, 'one', 'topic'))).isSymbolicLink(),
      linked,
    );
  });

for (const [change, scan] of [
  ['config', 1],
  ['worktree', 2],
] as const)
  test(`a ${change} change during reflog scan ${scan} keeps the branch`, async (t) => {
    const { root, checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    await git(checkout, 'branch', 'drop', tip);
    const linked = join(root, 'linked');
    await git(checkout, 'worktree', 'add', '--detach', linked, tip);
    const scans = join(root, 'scans');

    const action =
      change === 'config'
        ? ['config', 'witch.changed', 'yes']
        : ['-C', linked, 'symbolic-ref', 'HEAD', 'refs/heads/drop'];

    const deletion = withGit(
      root,
      ['--format=%(refname)'],
      `
const seen = existsSync(${JSON.stringify(scans)}) ? readFileSync(${JSON.stringify(scans)}, 'utf8').length : 0;
writeFileSync(${JSON.stringify(scans)}, 'x'.repeat(seen + 1));
if (seen === ${scan - 1} && run(${JSON.stringify(action)}).status !== 0) process.exit(1);
`,
      () =>
        deleteDirectBranch(gitIn(checkout), 'drop', tip, {
          approve: async () => undefined,
        }),
    );

    if (change === 'config')
      assert.equal(
        await deletion,
        'Git config changed while its deletion was checked',
      );
    else await assert.rejects(deletion, /branch drop is held by a worktree/);

    assert.equal(await readFile(scans, 'utf8'), 'x'.repeat(scan));
    assert.equal(await git(checkout, 'rev-parse', 'drop'), tip);
  });

test('reflog parents that expand past the path limit still share their entry', async (t) => {
  const { root, checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  // the expanded parent fits macOS PATH_MAX of 1,024, but not with `/topic` appended
  const deep = join(root, 'deep');
  const available = 1018 - Buffer.byteLength(deep) - 1;
  const count = Math.ceil((available + 1) / 201);
  const letters = available - (count - 1);

  const target = join(
    deep,
    ...Array.from({ length: count }, (_, i) =>
      'd'.repeat(Math.floor(letters / count) + (i < letters % count ? 1 : 0)),
    ),
  );

  assert.equal(Buffer.byteLength(target), 1018);
  await mkdir(target, { recursive: true });
  const logs = join(checkout, '.git', 'logs', 'refs', 'heads');

  const relative = join(
    '..',
    '..',
    '..',
    '..',
    '..',
    target.slice(root.length + 1),
  );

  assert.equal(join(logs, relative), target);

  for (const name of ['one', 'two']) await symlink(relative, join(logs, name));

  await git(checkout, 'branch', 'one/topic', tip);
  await git(checkout, 'branch', 'two/topic', tip);
  const before = await readFile(join(logs, 'one', 'topic'));

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'two/topic', tip),
    'it shares a reflog with refs/heads/one/topic',
  );

  assert.deepEqual(await readFile(join(logs, 'one', 'topic')), before);
});

test('deleting one hard link to a reflog symlink leaves the other intact', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
  await git(checkout, 'branch', 'target', tip);
  await git(checkout, 'branch', 'drop', tip);

  await git(
    checkout,
    '-c',
    'core.logAllRefUpdates=false',
    'branch',
    'keep',
    tip,
  );

  await rm(join(logs, 'drop'));
  await symlink('target', join(logs, 'drop'));
  // link(2) without AT_SYMLINK_FOLLOW names the symlink itself
  await execute('ln', ['-P', join(logs, 'drop'), join(logs, 'keep')]);
  assert.ok((await lstat(join(logs, 'keep'))).isSymbolicLink());

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'drop', tip),
    undefined,
  );

  assert.equal(await exists(join(logs, 'drop')), false);
  assert.ok((await lstat(join(logs, 'keep'))).isSymbolicLink());
});

test('a read-only logs directory still permits deleting a nested branch', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const logs = join(checkout, '.git', 'logs');
  await git(checkout, 'branch', 'feat/drop', tip);
  await chmod(logs, 0o555);

  try {
    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'feat/drop', tip),
      undefined,
    );
  } finally {
    await chmod(logs, 0o755);
  }

  assert.equal(await git(checkout, 'branch', '--list', 'feat/drop'), '');
});

for (const linked of [false, true])
  test(`pruning near the path limit with a ${linked ? 'hard-linked symlink' : 'regular log'}`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    // adding a 14-byte probe component reaches macOS PATH_MAX of 1,024.
    const prefix = join(checkout, '.git', 'logs', 'refs', 'heads') + '/';
    const available = 1010 - Buffer.byteLength(prefix);
    const count = Math.ceil((available + 1) / 201);
    const letters = available - (count - 1);

    const branch = Array.from({ length: count }, (_, i) =>
      'b'.repeat(Math.floor(letters / count) + (i < letters % count ? 1 : 0)),
    ).join('/');

    assert.equal(Buffer.byteLength(prefix + branch), 1010);
    await git(checkout, 'branch', branch, tip);
    const keep = branch.slice(0, -1) + 'c';

    if (linked) {
      const noLog = ['-c', 'core.logAllRefUpdates=false'];
      await git(checkout, ...noLog, 'branch', keep, tip);
      await rm(prefix + branch);
      await symlink(prefix + 'feat/x', prefix + branch);
      await execute('ln', ['-P', prefix + branch, prefix + keep]);
    }

    assert.ok(await exists(prefix + branch));

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), branch, tip),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', branch), '');

    if (linked) assert.ok((await lstat(prefix + keep)).isSymbolicLink());
  });

for (const leaf of ['drop', 'Drop'])
  test(`deleting one hard link leaves the other branch’s reflog intact when the log is named ${leaf}`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
    await git(checkout, 'branch', 'drop', tip);
    await rename(join(logs, 'drop'), join(logs, leaf));

    if (!(await exists(join(logs, 'drop'))))
      t.skip('requires a case-insensitive volume');

    assert.equal(
      await realpath(join(logs, 'drop')),
      await realpath(join(logs, leaf)),
    );

    await git(
      checkout,
      '-c',
      'core.logAllRefUpdates=false',
      'branch',
      'keep',
      tip,
    );

    const keep = join(logs, 'keep');
    await link(join(logs, leaf), keep);
    const before = await readFile(keep);

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'drop', tip),
      undefined,
    );

    assert.equal(await exists(join(logs, 'drop')), false);
    assert.deepEqual(await readFile(keep), before);
  });

test('deleting a branch whose reflog is a symlink leaves the target log intact', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
  await git(checkout, 'branch', 'two/keep', tip);
  await git(checkout, 'branch', 'one/drop', tip);
  await rm(join(logs, 'one', 'drop'));
  await symlink(join('..', 'two', 'keep'), join(logs, 'one', 'drop'));
  const before = await readFile(join(logs, 'two', 'keep'));

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'one/drop', tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'one/drop'), '');
  assert.deepEqual(await readFile(join(logs, 'two', 'keep')), before);
});

test('a packed sibling whose reflog path exceeds the path limit does not block deletion', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  await git(checkout, 'branch', 'drop', tip);
  await git(checkout, 'pack-refs', '--all');
  // the ref path fits macOS PATH_MAX of 1,024 while its reflog path, 5 bytes longer, does not
  const refs = join(checkout, '.git') + '/refs/heads/';
  const available = 1021 - Buffer.byteLength(refs);
  const count = Math.ceil((available + 1) / 251);
  const letters = available - (count - 1);

  const long =
    'refs/heads/' +
    Array.from({ length: count }, (_, i) =>
      'l'.repeat(Math.floor(letters / count) + (i < letters % count ? 1 : 0)),
    ).join('/');

  // the file declares itself sorted, so Git skips an entry out of order
  const packed = join(checkout, '.git', 'packed-refs');

  const [header, ...lines] = (await readFile(packed, 'utf8'))
    .trimEnd()
    .split('\n');

  lines.push(`${tip} ${long}`);
  lines.sort((a, b) => (a.split(' ')[1]! < b.split(' ')[1]! ? -1 : 1));
  await writeFile(packed, [header, ...lines].join('\n') + '\n');

  assert.ok(
    (await git(checkout, 'for-each-ref', '--format=%(refname)'))
      .split('\n')
      .includes(long),
  );

  assert.equal(await git(checkout, 'rev-parse', long), tip);

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'drop', tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'drop'), '');
});

test('an unreadable reflog directory still permits deleting a branch in it', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const dir = join(checkout, '.git', 'logs', 'refs', 'heads', 'feat');
  await git(checkout, 'branch', 'feat/drop', tip);
  await chmod(dir, 0o300);

  try {
    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'feat/drop', tip),
      undefined,
    );
  } finally {
    await chmod(dir, 0o755);
  }

  assert.equal(await git(checkout, 'branch', '--list', 'feat/drop'), '');
});

test('a looping sibling reflog directory does not block deletion', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
  await git(checkout, 'branch', 'private/x', tip);
  await git(checkout, 'branch', 'other/drop', tip);
  await rm(join(logs, 'private'), { recursive: true });
  await symlink('private', join(logs, 'private'));

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'other/drop', tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'other/drop'), '');
});

test('an inaccessible sibling reflog directory does not block deletion', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const dir = join(checkout, '.git', 'logs', 'refs', 'heads', 'feat');
  await git(checkout, 'branch', 'other/drop', tip);
  await chmod(dir, 0);

  try {
    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'other/drop', tip),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', 'other/drop'), '');
  } finally {
    await chmod(dir, 0o755);
  }
});

test('pruning preserves the raw reflog of an untracked packed sibling', async (t) => {
  const { checkout, other, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  await git(checkout, 'branch', 'Topic', 'main');
  await git(checkout, 'pack-refs', '--all');

  for (const name of ['topic', 'other']) {
    await git(checkout, 'branch', name, 'main');
    await git(checkout, 'config', `branch.${name}.remote`, 'origin');
    await git(checkout, 'config', `branch.${name}.merge`, `refs/heads/${name}`);
  }

  await git(checkout, 'pack-refs', '--all');
  const log = join(checkout, '.git', 'logs', 'refs', 'heads', 'Topic');
  const before = await readFile(log);
  assert.ok(before.length);
  const shared = await exists(join(checkout, '.git', 'head'));
  await merge(other, 'feat/x');
  const result = await cleanUpMerge(checkout, pullRequest(tip), idle);
  assert.ok(typeof result === 'object' && result.cleaned);
  assert.deepEqual(await readFile(log), before);

  assert.deepEqual(
    await branches(checkout),
    shared ? ['Topic', 'main', 'topic'] : ['Topic', 'main'],
  );
});

for (const linked of [false, true])
  test(`pruning preserves the base reflog for packed case variants in a ${linked ? 'linked' : 'main'} worktree`, async () => {
    const { checkout, launcher, other, tip } = await merged({}, [], linked);
    const main = linked ? launcher : checkout;
    await merge(other, 'feat/x');
    await git(checkout, 'fetch', '--prune');

    if (!linked) await git(checkout, 'branch', '-f', 'main', 'origin/main');

    const head = await git(checkout, 'rev-parse', 'origin/main');
    await git(checkout, 'pack-refs', '--all');
    await git(checkout, 'branch', 'Main', tip);
    await git(checkout, 'config', 'branch.Main.remote', '.');
    await git(checkout, 'config', 'branch.Main.merge', 'refs/heads/gone');
    await git(checkout, 'pack-refs', '--all');
    const log = await git(checkout, 'reflog', 'show', 'main');
    assert.ok(log);

    const shared =
      (await exists(join(main, '.git', 'head'))) &&
      (await git(checkout, 'rev-parse', '--show-ref-format')) !== 'reftable';

    const result = await cleanUpMerge(checkout, pullRequest(tip), idle);
    assert.ok(typeof result === 'object' && result.cleaned);

    assert.equal(
      await git(checkout, 'branch', '--show-current'),
      linked ? '' : 'main',
    );

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(main, 'reflog', 'show', 'main'), log);

    assert.equal(
      await git(checkout, 'config', 'branch.main.merge'),
      'refs/heads/main',
    );

    if (shared) {
      assert.match(
        result.text,
        /branch Main stayed: it shares the base branch lock/,
      );

      assert.equal(await git(checkout, 'rev-parse', 'refs/heads/Main'), tip);

      assert.equal(
        await git(checkout, 'config', 'branch.Main.merge'),
        'refs/heads/gone',
      );
    } else {
      assert.deepEqual(await branches(checkout), ['main']);
      await assert.rejects(git(checkout, 'config', 'branch.Main.merge'));
    }
  });
