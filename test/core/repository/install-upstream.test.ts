import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  refreshInstall,
  retryDue,
} from '../../../src/core/repository/install-refresh.js';
import { quote } from '../../../src/shell.js';
import { git } from '../../fixtures/git.js';
import { installed, retried, skipped } from '../../fixtures/installed.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { exists } from '../../fixtures/within.js';

configureGitEnvironment();

async function rejectedRefresh(
  change: 'remap' | 'alternate' | 'missing' | 'local' | 'url',
) {
  const fixture = await installed();
  const { install, other, run, calls, recorded } = fixture;
  const before = await git(install, 'rev-parse', 'HEAD');
  const index = await git(install, 'ls-files', '--stage');
  const hooks = join(install, '.git/hooks');
  const post = join(hooks, 'published');
  await git(install, 'config', 'core.hooksPath', hooks);

  await git(
    install,
    'config',
    'remote.origin.fetch',
    '+refs/heads/main:refs/remotes/origin/main',
  );

  if (change === 'alternate' || change === 'remap')
    await git(other, 'push', 'origin', 'HEAD:alternate');

  await writeFile(join(other, 'a.txt'), 'old source');
  await git(other, 'commit', '-am', 'advance main');
  await git(other, 'push');
  let retarget: string;

  if (change === 'local') {
    await git(install, 'branch', 'origin/main', before);

    retarget =
      'git config branch.main.remote .\ngit config branch.main.merge refs/heads/origin/main';
  } else if (change === 'url') {
    retarget = `git remote set-url origin ${quote(other)}`;
  } else if (change === 'missing') {
    retarget = `git config branch.main.merge refs/heads/gone
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'`;
  } else {
    const destination = change === 'remap' ? 'main' : 'alternate';

    retarget = `git config branch.main.merge refs/heads/alternate
git config remote.origin.fetch +refs/heads/alternate:refs/remotes/origin/${destination}`;
  }

  await writeFile(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh
set -e
if [ "$1" = prepared ] && grep -q ' refs/heads/main$'; then
  ${retarget}
fi
`,
    { mode: 0o755 },
  );

  await writeFile(
    join(hooks, 'post-merge'),
    `#!/bin/sh\ngit rev-parse HEAD >> ${quote(post)}\n`,
    { mode: 0o755 },
  );

  assert.match(
    await refreshInstall(install, 'main', run),
    /upstream of main changed/,
  );

  assert.equal(await git(install, 'rev-parse', 'HEAD'), before);
  assert.equal(await git(install, 'ls-files', '--stage'), index);
  assert.equal(await readFile(join(install, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(await exists(post), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);

  return { ...fixture, before, post };
}

test.each(['local', 'url'] as const)(
  'a prepared %s change rolls back the install checkout',
  async (change) => {
    await rejectedRefresh(change);
  },
);

test('a successful retry fetch that finds no upstream waits for the ref', async () => {
  const { install, run, calls, recorded } = await rejectedRefresh('missing');
  assert.equal(await retryDue(install), 'main');
  assert.equal(await retried(install, run), undefined);
  assert.equal(await retryDue(install), undefined);
  assert.deepEqual(await recorded(), ['main']);
  assert.deepEqual(calls, []);
});

test("a retry waits for its source when another refspec fills the source's tracking ref", async () => {
  const { install, other, before, run, calls, recorded } =
    await rejectedRefresh('missing');

  const collision = '+refs/heads/main:refs/remotes/origin/gone';
  await git(install, 'config', '--add', 'remote.origin.fetch', collision);
  assert.equal(await retried(install, run), undefined);

  assert.equal(
    await git(install, 'rev-parse', 'refs/remotes/origin/gone'),
    await git(other, 'rev-parse', 'main'),
  );

  assert.equal(await git(install, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), 'main');

  await git(
    install,
    'config',
    '--fixed-value',
    '--unset',
    'remote.origin.fetch',
    collision,
  );

  await git(other, 'switch', '-c', 'gone');
  await git(other, 'commit', '--allow-empty', '-m', 'create the source');
  await git(other, 'push', 'origin', 'gone');
  assert.equal(await retried(install, run), undefined);

  assert.equal(
    await git(install, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'gone'),
  );

  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test.each(['origin', '.'])(
  'a marked retry builds from an abbreviated source on %s',
  async (remote) => {
    const { install, other, run, calls, recorded } =
      await rejectedRefresh('missing');

    const tip = await git(other, 'rev-parse', 'main');
    await rm(join(install, '.git/hooks/reference-transaction'));
    await git(install, 'config', 'branch.main.remote', remote);
    await git(install, 'config', 'branch.main.merge', 'gone');

    if (remote === '.') await git(install, 'branch', 'gone', tip);
    else {
      await git(other, 'push', 'origin', 'main:gone');

      await git(
        install,
        'config',
        'remote.origin.fetch',
        '+gone:refs/remotes/origin/gone',
      );
    }

    assert.equal(await retried(install, run), undefined);
    assert.equal(await git(install, 'rev-parse', 'HEAD'), tip);
    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test('a deleted local upstream with an abbreviated name waits until it is recreated', async () => {
  const { install, other, run, calls, recorded } = await installed();
  await git(install, 'branch', 'next');
  await git(install, 'config', 'branch.main.remote', '.');
  await git(install, 'config', 'branch.main.merge', 'next');
  await git(install, 'branch', '-D', 'next');

  assert.match(
    await refreshInstall(install, 'main', run),
    /once main has an upstream commit/,
  );

  assert.equal(await retryDue(install), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
  await git(other, 'commit', '--allow-empty', '-m', 'advance main');
  await git(other, 'push');
  await git(install, 'fetch', 'origin');
  await git(install, 'branch', '--no-track', 'next', 'origin/main');
  assert.equal(await retryDue(install), 'main');
  assert.equal(await retried(install, run), undefined);

  assert.equal(
    await git(install, 'rev-parse', 'HEAD'),
    await git(install, 'rev-parse', 'next'),
  );

  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('an upstream tag on a tree waits for a commit', async () => {
  const { install, other, run, calls, recorded } = await installed();
  await git(other, 'tag', 'tree', 'HEAD^{tree}');
  await git(other, 'push', 'origin', 'refs/tags/tree');
  await git(install, 'config', 'branch.main.merge', 'refs/tags/tree');

  await git(
    install,
    'config',
    '--add',
    'remote.origin.fetch',
    '+refs/tags/tree:refs/remotes/origin/tree',
  );

  assert.match(
    await refreshInstall(install, 'main', run),
    /once main has an upstream commit/,
  );

  assert.equal(await retryDue(install), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
});

test.each(['remap', 'alternate'] as const)(
  'a prepared retarget leaves a fresh fetch and build for the timer (%s)',
  async (change) => {
    const { install, origin, other, before, post, run, calls, recorded } =
      await rejectedRefresh(change);

    const upstream = await git(
      install,
      'for-each-ref',
      '--format=%(upstream)',
      'refs/heads/main',
    );

    if (change === 'remap') assert.equal(upstream, 'refs/remotes/origin/main');
    else {
      assert.equal(upstream, 'refs/remotes/origin/alternate');
      assert.equal(await git(install, 'for-each-ref', upstream), '');
    }

    assert.equal(await retryDue(install), 'main');

    if (change === 'alternate') {
      const file = join(install, 'a.txt');
      await writeFile(file, 'editing');

      assert.equal(
        await refreshInstall(install, 'main', run),
        skipped(install),
      );

      await writeFile(file, 'a\n');
      assert.equal(await retryDue(install), 'main');

      await git(
        install,
        'remote',
        'set-url',
        'origin',
        join(install, 'absent'),
      );

      assert.match((await retried(install, run)) ?? '', /will retry the fetch/);
      await git(install, 'remote', 'set-url', 'origin', origin);
      assert.equal(await retryDue(install), 'main');
    }

    await git(other, 'switch', '-c', 'alternate', before);
    await writeFile(join(other, 'a.txt'), 'new source');
    await git(other, 'commit', '-am', 'advance alternate');
    await git(other, 'push', 'origin', 'alternate');
    const target = await git(other, 'rev-parse', 'HEAD');

    const failure = await retried(install, async (command, args, options) => {
      if (args[2] === 'exec')
        assert.equal(
          await readFile(join(options.cwd, 'source/a.txt'), 'utf8'),
          'new source',
        );

      return run(command, args, options);
    });

    assert.equal(failure, undefined);
    assert.equal(await git(install, 'rev-parse', 'HEAD'), target);
    assert.equal(await readFile(post, 'utf8'), `${target}\n`);
    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);
