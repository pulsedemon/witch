import assert from 'node:assert/strict';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import { git } from '../../fixtures/git.js';
import {
  branches,
  duringFetch,
  idle,
  interrupt,
  planned,
  pullRequest,
  switched,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

for (const resumed of [false, true])
  test(`a cleanup ${resumed ? 'resuming after the switch' : 'starting on main'} keeps the branch and plan when the remote head returns after fetch`, async () => {
    const { root, checkout, origin, tip, plan, progress } = resumed
      ? await switched()
      : await planned();

    if (!resumed) await git(checkout, 'switch', 'main');

    const fetched = await duringFetch(root, checkout, '', 'on-main');

    const result = await cleanUpMerge(
      checkout,
      pullRequest(tip),
      async () => {
        if (await exists(fetched))
          await git(origin, 'update-ref', 'refs/heads/feat/x', tip);

        return false;
      },
      { progress },
    );

    assert.deepEqual(result, {
      cleaned: false,
      text: `#7 merged${resumed ? ': switched to main' : ''}, but feat/x is back on its remote, so it stays.`,
    });

    assert.equal(await git(origin, 'rev-parse', 'feat/x'), tip);

    assert.equal(
      await git(checkout, 'branch', '-r', '--list', 'origin/feat/x'),
      '',
    );

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.ok(await exists(plan));
  });

for (const listedFirst of [false, true])
  test(`a fetch that restores the tracking ref ${listedFirst ? 'after' : 'before'} the remote head check lists the branch keeps it`, async () => {
    const { root, checkout, origin, tip, plan, progress } = await switched();

    const restore = `if (run(['--git-dir', ${JSON.stringify(origin)}, 'update-ref', 'refs/heads/feat/x', ${JSON.stringify(tip)}], 'ignore').status !== 0) process.exit(1);
if (run(['fetch', 'origin'], 'ignore').status !== 0) process.exit(1);`;

    const result = await withGit(
      root,
      ['ls-remote'],
      listedFirst
        ? `const listed = run(args, 'pipe');
process.stdout.write(listed.stdout);
${restore}
process.exit(listed.status ?? 1);`
        : restore,
      () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    );

    assert.deepEqual(result, {
      cleaned: false,
      text: `#7 merged: switched to main, but ${listedFirst ? 'its tracking ref refs/remotes/origin/feat/x came back' : 'feat/x is back on its remote'}, so it stays.`,
    });

    assert.equal(
      await git(checkout, 'rev-parse', 'refs/remotes/origin/feat/x'),
      tip,
    );

    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.ok(await exists(plan));
  });

test('a tracked edit made while the remote head check waits keeps the branch and plan', async () => {
  const { root, checkout, tip, plan, progress } = await switched();

  const result = await withGit(
    root,
    ['ls-remote'],
    `require('node:fs').appendFileSync(${JSON.stringify(join(checkout, '.gitignore'))}, 'edit\\n');`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.equal(result, 'edited');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});

for (const switchBack of [false, true])
  test(`a failed remote head check ${switchBack ? 'yields to a switch back to the branch' : 'stops the cleanup with its error'}`, async () => {
    const { root, checkout, tip, plan, progress } = await switched();

    const result = withGit(
      root,
      ['ls-remote'],
      `${switchBack ? "run(['switch', '-q', 'feat/x'], 'ignore');" : ''}
process.stderr.write('fatal: injected\\n');
process.exit(128);`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    );

    if (switchBack) assert.equal(await result, 'changed');
    else await assert.rejects(result, /injected/);

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.ok(await exists(plan));
  });

for (const offBranch of [false, true])
  test(`a fresh cleanup ${offBranch ? 'on main' : 'on its branch'} whose branch goes while its remote lists it again treats it as already gone`, async () => {
    const { root, checkout, origin, tip, plan } = await planned();

    if (offBranch) await git(checkout, 'switch', 'main');

    const result = await withGit(
      root,
      ['ls-remote'],
      `if (args.at(-1) === 'refs/heads/feat/x') {
  if (run(['--git-dir', ${JSON.stringify(origin)}, 'update-ref', 'refs/heads/feat/x', ${JSON.stringify(tip)}], 'ignore').status !== 0) process.exit(1);
  if (run(['branch', '-D', 'feat/x'], 'ignore').status !== 0) process.exit(1);
}`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    assert.deepEqual(result, {
      text: `#7 merged: ${offBranch ? 'stayed on main' : 'switched to main'} and pulled. feat/x was already gone; removed plan x.md.`,
      cleaned: true,
    });

    assert.equal(await exists(plan), false);
  });

test('a head a hook deleted before the remote check keeps a branch a peer turn recreates afterwards', async () => {
  const { checkout, tip, plan } = await planned();
  const hook = join(checkout, '.git/hooks/post-checkout');

  await write(
    hook,
    `#!/bin/sh\n[ "$(git branch --show-current)" = main ] || exit 0\ngit branch -D feat/x >/dev/null\n`,
  );

  await chmod(hook, 0o755);
  let recreated = false;

  const peer = async () => {
    if (
      !recreated &&
      (await git(checkout, 'branch', '--show-current')) === 'main'
    ) {
      recreated = true;
      await git(checkout, 'branch', 'feat/x', tip);
      await git(checkout, 'config', 'branch.feat/x.remote', 'origin');
      await git(checkout, 'config', 'branch.feat/x.merge', 'refs/heads/feat/x');
    }

    return false;
  };

  const result = await cleanUpMerge(checkout, pullRequest(tip), peer);
  assert.ok(recreated);
  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a branch that advances while its remote check fails stays', async () => {
  const { root, checkout, tip, plan, progress } = await switched();

  const newer = await git(
    checkout,
    'commit-tree',
    '-p',
    tip,
    '-m',
    'newer',
    `${tip}^{tree}`,
  );

  const result = await withGit(
    root,
    ['ls-remote'],
    `run(['update-ref', 'refs/heads/feat/x', ${JSON.stringify(newer)}], 'ignore');
process.stderr.write('fatal: injected\\n');
process.exit(128);`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.deepEqual(result, {
    cleaned: false,
    text: "#7 merged: switched to main, but feat/x's last commit isn't the one it merged, so it stays.",
  });

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), newer);
  assert.ok(await exists(plan));
});

test('a deletion that fails on its own tip stays a failure when the tracking ref returns afterwards', async () => {
  const { root, checkout, tip, progress } = await switched();

  const newer = await git(
    checkout,
    'commit-tree',
    '-p',
    tip,
    '-m',
    'newer',
    `${tip}^{tree}`,
  );

  await assert.rejects(
    withGit(
      root,
      ['update-ref'],
      `if (args.includes('--stdin')) {
  run(['update-ref', 'refs/heads/feat/x', ${JSON.stringify(newer)}], 'ignore');
  const failed = run(args);
  run(['update-ref', 'refs/remotes/origin/feat/x', ${JSON.stringify(tip)}], 'ignore');
  process.exit(failed.status ?? 1);
}`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    ),
    /wasn't deleted/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), newer);

  assert.equal(
    await git(checkout, 'rev-parse', 'refs/remotes/origin/feat/x'),
    tip,
  );
});

test('a deletion that fails after it commits stays a failure when the tracking ref returns', async () => {
  const { root, checkout, tip, progress } = await switched();
  const hooks = join(root, 'hooks');

  await write(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh\n[ "$1" = committed ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\ngit update-ref refs/remotes/origin/feat/x ${tip}\nkill -9 $PPID\n`,
  );

  await chmod(join(hooks, 'reference-transaction'), 0o755);
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    /wasn't deleted/,
  );

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await git(checkout, 'rev-parse', 'origin/feat/x'), tip);
});

test("a hook that prints Git's restored-ref diagnostic and rejects the deletion leaves a failure", async () => {
  const { root, checkout, tip, progress } = await switched();
  const hooks = join(root, 'hooks');

  await write(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh\n[ "$1" = prepared ] || exit 0\ngrep -q ' refs/heads/feat/x$' || exit 0\necho "fatal: prepare: cannot lock ref 'refs/remotes/origin/feat/x': reference already exists" >&2\nexit 1\n`,
  );

  await chmod(join(hooks, 'reference-transaction'), 0o755);
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    /wasn't deleted/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

test('a head retargeted on its remote while its remote check fails stays', async () => {
  const { root, checkout, tip, plan, progress } = await switched();

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (run(['config', 'branch.feat/x.merge', 'refs/heads/main'], 'ignore').status !== 0) process.exit(1);
process.stderr.write('fatal: injected\\n');
process.exit(128);`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.deepEqual(result, {
    cleaned: false,
    text: '#7 merged: switched to main, but its upstream changed, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});

test('the off-branch remote listing holds the checkout against a peer turn', async () => {
  const { root, checkout, tip } = await planned();
  await git(checkout, 'switch', 'main');
  const marker = join(root, 'shared');

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') {
  const probe = spawnSync('perl', ['-e', 'open my $d, "<", "." or exit 2; exit(flock($d, 5) ? 0 : $!{EWOULDBLOCK} ? 3 : 2)']);
  writeFileSync(${JSON.stringify(marker)}, String(probe.status));
}`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.equal(await readFile(marker, 'utf8'), '3');

  assert.deepEqual(result, {
    cleaned: true,
    text: '#7 merged: stayed on main and pulled, deleted branch feat/x, and plan x.md.',
  });
});

test('off-branch cleanup retries a failed listing before deleting the branch and plan', async () => {
  const { root, checkout, tip, plan, progress } = await planned();
  await git(checkout, 'switch', 'main');

  const clean = () =>
    cleanUpMerge(checkout, pullRequest(tip), idle, { progress });

  assert.equal(
    await withGit(
      root,
      ['ls-remote'],
      "process.stderr.write('listing unavailable\\n'); process.exit(128);",
      clean,
    ),
    'retry',
  );

  assert.match(progress.deferred ?? '', /listing unavailable/);
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));

  assert.deepEqual(await clean(), {
    cleaned: true,
    text: '#7 merged: stayed on main and pulled, deleted branch feat/x, and plan x.md.',
  });

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await exists(plan), false);
});

test('off-branch cleanup stops when a failed listing leaves the local branch unconfirmed', async () => {
  const { root, checkout, tip, plan, progress } = await planned();
  await git(checkout, 'switch', 'main');
  const timeout = AbortSignal.timeout;

  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 1000
      ? AbortSignal.abort(new Error('probe unavailable'))
      : timeout(ms),
  );

  const result = await withGit(
    root,
    ['ls-remote'],
    "process.stderr.write('listing unavailable\\n'); process.exit(128);",
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.ok(typeof result === 'object' && !result.cleaned);

  assert.match(
    result.text,
    /^#7 merged, but Witch couldn't confirm whether feat\/x still exists after this error, so it stays and cleanup won't resume: could not check feat\/x on its remote: [^]*listing unavailable\.$/,
  );

  assert.equal(progress.unconfirmed, true);
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});

test('a tracked edit made while the off-branch remote listing runs keeps the branch and plan', async () => {
  const { root, checkout, tip, plan } = await planned();
  await git(checkout, 'switch', 'main');

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') require('node:fs').appendFileSync(${JSON.stringify(join(checkout, '.gitignore'))}, 'edit\\n');`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle),
  );

  assert.equal(result, 'edited');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});

for (const fails of [false, true])
  test(`a head deleted while the off-branch remote listing ${fails ? 'fails' : 'finds it again'} is recorded before cleanup yields`, async () => {
    const { root, checkout, origin, tip, progress } = await planned();
    await git(checkout, 'switch', 'main');
    const marker = join(root, 'listed');

    const result = await withGit(
      root,
      ['ls-remote'],
      `if (args.at(-1) === 'refs/heads/feat/x') {
  if (${fails ? 'false' : `run(['--git-dir', ${JSON.stringify(origin)}, 'update-ref', 'refs/heads/feat/x', ${JSON.stringify(tip)}], 'ignore').status !== 0`}) process.exit(1);
  if (run(['branch', '-D', 'feat/x'], 'ignore').status !== 0) process.exit(1);
  writeFileSync(${JSON.stringify(marker)}, '');
  ${fails ? "process.stderr.write('fatal: injected\\n'); process.exit(128);" : ''}
}`,
      () =>
        cleanUpMerge(
          checkout,
          pullRequest(tip),
          async () => {
            if (!(await exists(marker))) return false;

            // a peer turn recreates the head as the cleanup yields to it
            for (const [key, value] of [
              ['remote', 'origin'],
              ['merge', 'refs/heads/feat/x'],
            ] as const) {
              if (key === 'remote')
                await git(checkout, 'branch', 'feat/x', tip);

              await git(checkout, 'config', `branch.feat/x.${key}`, value);
            }

            return true;
          },
          { progress },
        ),
    );

    assert.equal(result, 'retry');
    assert.deepEqual(progress.deleted, []);
    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  });

test('an interrupted off-branch remote listing records a head that went meanwhile', async ({
  signal,
}) => {
  const { root, checkout, tip, progress } = await planned();
  await git(checkout, 'switch', 'main');
  const marker = join(root, 'listed');

  await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') {
  if (run(['branch', '-D', 'feat/x'], 'ignore').status !== 0) process.exit(1);
  writeFileSync(${JSON.stringify(marker)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
}`,
    () => interrupt(signal, checkout, tip, marker, progress),
  );

  assert.deepEqual(progress.deleted, []);
});

test('a bisect this checkout starts on the branch during the off-branch listing stops the cleanup for a later attempt', async () => {
  const { root, checkout, tip, plan, progress } = await planned();
  await git(checkout, 'switch', 'main');

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') {
  for (const command of [['switch', '-q', 'feat/x'], ['bisect', 'start'], ['switch', '-q', '--detach'], ['update-ref', '-d', 'refs/heads/feat/x']])
    if (run(command, 'ignore').status !== 0) process.exit(1);
}`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.equal(result, 'changed');

  // the retry after a repository update meets the same bisect
  assert.equal(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    'changed',
  );

  assert.ok(await exists(plan));
});

test('a head deleted and a tracked file edited during the off-branch listing is recorded before cleanup stops', async () => {
  const { root, checkout, tip, progress } = await planned();
  await git(checkout, 'switch', 'main');

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') {
  if (run(['branch', '-D', 'feat/x'], 'ignore').status !== 0) process.exit(1);
  require('node:fs').appendFileSync(${JSON.stringify(join(checkout, '.gitignore'))}, 'edit\\n');
}`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.equal(result, 'edited');
  assert.deepEqual(progress.deleted, []);
});

test('a head retargeted to another remote during the off-branch listing stays', async () => {
  const { root, checkout, origin, tip, plan, progress } = await planned();
  await git(checkout, 'switch', 'main');
  await git(checkout, 'remote', 'add', 'other', origin);

  const result = await withGit(
    root,
    ['ls-remote'],
    `if (args.at(-1) === 'refs/heads/feat/x') {
  if (run(['--git-dir', ${JSON.stringify(origin)}, 'update-ref', 'refs/heads/feat/x', ${JSON.stringify(tip)}], 'ignore').status !== 0) process.exit(1);
  if (run(['config', 'branch.feat/x.remote', 'other'], 'ignore').status !== 0) process.exit(1);
}`,
    () => cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
  );

  assert.deepEqual(result, {
    cleaned: false,
    text: '#7 merged, but its head remote changed during cleanup, so it stays.',
  });

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.ok(await exists(plan));
});
