import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  fastForward,
  gitIn,
} from '../../../src/core/repository/checkout-git.js';
import type { CheckoutProgress } from '../../../src/core/repository/checkout-git.js';
import { matchesGitHub } from '../../../src/core/repository/head-retention.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { quote } from '../../../src/shell.js';
import { exists } from '../../fixtures/within.js';
import { git } from '../../fixtures/git.js';
import {
  answeringHead,
  baseTrackingMerge,
  branches,
  duringFetch,
  idle,
  ignoredVendor,
  merge,
  merged,
  pullRequest,
  url,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

configureGitEnvironment();

for (const second of [false, true])
  test(`a stale base reaches its ${second ? 'second remote' : 'origin'} before switching over ignored replacements`, async () => {
    const { root, origin, checkout, other, tip } = await ignoredVendor();
    let target: string;

    if (second) {
      const upstream = join(root, 'upstream.git');
      const fork = join(root, 'fork');
      await git(root, 'clone', '--bare', origin, upstream);
      await git(checkout, 'remote', 'add', 'upstream', upstream);
      await git(checkout, 'fetch', 'upstream');
      await git(checkout, 'branch', '--set-upstream-to=upstream/main', 'main');
      await git(root, 'clone', upstream, fork);
      await merge(fork, 'feat/x');
      await git(checkout, 'push', 'origin', '--delete', 'feat/x');
      target = await git(fork, 'rev-parse', 'HEAD');
    } else {
      await merge(other, 'feat/x');
      target = await git(other, 'rev-parse', 'HEAD');
    }

    assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
      cleaned: true,
    });

    assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), target);
    assert.deepEqual(await branches(checkout), ['main']);

    assert.equal(
      await readFile(join(checkout, 'vendor/lib.js'), 'utf8'),
      'installed\n',
    );
  });

for (const appears of ['base', 'upstream'])
  test(`a stale ${appears} appearing during the head fetch advances before switching`, async () => {
    const { root, checkout, other, tip } = await ignoredVendor();
    await merge(other, 'feat/x');

    if (appears === 'base') await git(checkout, 'branch', '-D', 'main');
    else await git(checkout, 'branch', '--unset-upstream', 'main');

    await duringFetch(
      root,
      checkout,
      appears === 'base'
        ? `run('-C', ${JSON.stringify(checkout)}, 'branch', '--track', 'main', 'origin/main');`
        : `run('-C', ${JSON.stringify(checkout)}, 'branch', '--set-upstream-to=origin/main', 'main');`,
    );

    assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
      cleaned: true,
    });

    assert.equal(await git(checkout, 'branch', '--show-current'), 'main');

    assert.equal(
      await git(checkout, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'main'),
    );

    assert.deepEqual(await branches(checkout), ['main']);

    assert.equal(
      await readFile(join(checkout, 'vendor/lib.js'), 'utf8'),
      'installed\n',
    );
  });

test('a stale base tracking an annotated tag advances to its commit', async () => {
  const { checkout, other, tip } = await ignoredVendor();
  await merge(other, 'feat/x');
  await git(checkout, 'fetch');
  const target = await git(other, 'rev-parse', 'main');
  await git(checkout, 'tag', '-a', 'release', '-m', 'release', target);
  await git(checkout, 'config', 'branch.main.remote', '.');
  await git(checkout, 'config', 'branch.main.merge', 'refs/tags/release');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
    cleaned: true,
  });

  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), target);
  assert.deepEqual(await branches(checkout), ['main']);

  assert.equal(
    await readFile(join(checkout, 'vendor/lib.js'), 'utf8'),
    'installed\n',
  );
});

test('a base moved immediately before its advance keeps the competing commit', async () => {
  const { root, checkout, other, tip } = await merged();
  await git(checkout, 'switch', '-c', 'moved', 'main');
  await git(checkout, 'commit', '--allow-empty', '-m', 'competing');
  const moved = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'switch', 'feat/x');
  await merge(other, 'feat/x');
  const marker = join(root, 'moved');

  await withGit(
    root,
    ['update-ref'],
    `if (args[0] === 'update-ref' && args.includes('refs/heads/main') && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '');
  if (run(['update-ref', 'refs/heads/main', ${JSON.stringify(moved)}], 'ignore').status) process.exit(1);
}`,
    () => assert.rejects(cleanUpMerge(checkout, pullRequest(tip), idle)),
  );

  assert.equal(await git(checkout, 'rev-parse', 'main'), moved);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

/** `remote` holds one character per byte, since Git allows names that aren't UTF-8. */
const trackRemote = (checkout: string, remote: string, url: string) =>
  appendFile(
    join(checkout, '.git/config'),
    `[remote "${remote}"]
  url = ${url}
  fetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
  remote = ${remote}
`,
    'latin1',
  );

for (const [timing, remote] of [
  ['fetch', 'origin'],
  ['prepared hook', 'origin'],
  ['prepared hook', 'raw\x80'],
  ['prepared hook', 'e\xcc\x81'],
] as const)
  test(`a tracked pull preserves the checkout when the fetch URL of ${JSON.stringify(remote)} changes during the ${timing}`, async () => {
    const { checkout, origin, other } = await merged();
    const run = gitIn(checkout);
    await run('switch', 'main');
    const head = await run('rev-parse', 'HEAD');
    const index = await run('ls-files', '--stage');

    if (remote !== 'origin') await trackRemote(checkout, remote, origin);

    await merge(other, 'feat/x');
    const fetching = timing === 'fetch';
    const ref = fetching ? 'refs/remotes/origin/main' : 'refs/heads/main';

    const change = fetching
      ? `git config remote.origin.url ${quote(other)}`
      : `git config ${quote(`url.${other}.insteadOf`)} ${quote(origin)}`;

    await writeFile(
      join(checkout, '.git/hooks/reference-transaction'),
      `#!/bin/sh
if [ "$1" = prepared ] && grep -q ' ${ref}$'; then
  ${change}
fi
`,
      { mode: 0o755 },
    );

    const progress: CheckoutProgress = {};
    const pull = fastForward(run, 'main', progress);

    if (fetching) assert.equal(await pull, false);
    else
      await assert.rejects(
        pull,
        /main changed upstream while its fast-forward was prepared/,
      );

    assert.equal(await run('remote', 'get-url', 'origin'), other);
    assert.equal(await run('rev-parse', 'refs/heads/main'), head);
    assert.equal(await run('ls-files', '--stage'), index);
    assert.equal(await exists(join(checkout, 'x.txt')), false);
    assert.equal(await run('status', '--porcelain'), '');
    assert.equal(progress.published, undefined);
    assert.equal(progress.done, undefined);
  });

test('a tracked pull declines a detached checkout whose remotes have no default', async () => {
  const { root, origin, checkout } = await merged();
  const run = gitIn(checkout);
  await run('switch', 'main');
  await run('remote', 'rename', 'origin', 'up');
  await run('remote', 'add', 'fork', join(root, 'fork.git'));
  await run('switch', '--detach');
  const head = await run('rev-parse', 'HEAD');
  assert.equal(await run('remote', 'get-url', 'up'), origin);
  assert.equal(await fastForward(run, 'main'), false);
  assert.equal(await run('rev-parse', 'main'), head);
});

test('a checkout detached just before a tracked fetch declines the pull', async () => {
  const { origin, checkout, other } = await merged();
  const run = gitIn(checkout);
  await run('switch', 'main');
  await run('remote', 'rename', 'origin', 'fork');
  await trackRemote(checkout, 'up', origin);
  await run('fetch');
  await run('config', 'fetch.all', 'true');
  await merge(other, 'feat/x');
  const head = await run('rev-parse', 'main');
  let detached = false;

  const detaching = Object.assign(async (...args: string[]) => {
    const result = await run(...args);

    if (args.includes('status') && !detached) {
      detached = true;
      await run('switch', '--detach');
    }

    return result;
  }, run);

  assert.equal(await fastForward(detaching, 'main'), false);
  assert.equal(detached, true);
  assert.equal(await run('rev-parse', 'main'), head);
});

test("a tracked pull skips a remote group that shares its remote's name", async () => {
  const { root, origin, checkout, other } = await merged();
  const mirror = join(root, 'mirror');
  await git(root, 'clone', origin, mirror);
  await git(mirror, 'commit', '--allow-empty', '-m', 'mirror');
  const run = gitIn(checkout);
  await run('switch', 'main');

  for (const name of ['mirror1', 'mirror2']) {
    await run('remote', 'add', name, mirror);

    await run(
      'config',
      `remote.${name}.fetch`,
      '+refs/heads/*:refs/remotes/origin/*',
    );
  }

  await run('config', 'remotes.origin', 'mirror1 mirror2');
  await merge(other, 'feat/x');
  assert.equal(await fastForward(run, 'main'), true);

  assert.equal(
    await run('rev-parse', 'HEAD'),
    await git(origin, 'rev-parse', 'main'),
  );
});

test('a tracked pull stops when a rewrite of a remote without a URL changes', async () => {
  const { checkout, origin, other } = await merged();
  const run = gitIn(checkout);
  await run('switch', 'main');
  const head = await run('rev-parse', 'HEAD');
  await run('config', '--unset', 'remote.origin.url');
  await run('config', `url.${origin}.insteadOf`, 'origin');
  await merge(other, 'feat/x');

  await writeFile(
    join(checkout, '.git/hooks/reference-transaction'),
    `#!/bin/sh
if [ "$1" = prepared ] && grep -q ' refs/heads/main$'; then
  git config --unset ${quote(`url.${origin}.insteadOf`)}
  git config ${quote(`url.${other}.insteadOf`)} origin
fi
`,
    { mode: 0o755 },
  );

  await assert.rejects(
    fastForward(run, 'main'),
    /main changed upstream while its fast-forward was prepared/,
  );

  assert.equal(await run('rev-parse', 'refs/heads/main'), head);
});

test('a tracked pull with fetch.all ignores another remote that maps to the same tracking ref', async () => {
  const { root, origin, checkout, other } = await merged();
  const fork = join(root, 'fork');
  await git(root, 'clone', origin, fork);
  await git(fork, 'commit', '--allow-empty', '-m', 'fork');
  const run = gitIn(checkout);
  await run('switch', 'main');
  await run('remote', 'add', 'fork', fork);

  await run(
    'config',
    'remote.fork.fetch',
    '+refs/heads/*:refs/remotes/origin/*',
  );

  await run('config', 'fetch.all', 'true');
  await merge(other, 'feat/x');
  assert.equal(await fastForward(run, 'main'), true);

  assert.equal(
    await run('rev-parse', 'HEAD'),
    await git(origin, 'rev-parse', 'main'),
  );
});

test('an unfetched upstream leaves the advance to the later pull failure', async () => {
  const { checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'config', 'branch.main.merge', 'refs/heads/absent');

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), idle),
    /#7 merged: switched to main and deleted branch feat\/x, but main didn't fast-forward/,
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.deepEqual(await branches(checkout), ['main']);
});

test('an expression upstream cannot advance the base as a revision', async () => {
  const { checkout, other, tip } = await merged();
  const before = await git(checkout, 'rev-parse', 'main');
  await merge(other, 'feat/x');
  await git(checkout, 'fetch');
  await git(checkout, 'switch', '-c', 'other', 'origin/main');
  await git(checkout, 'commit', '--allow-empty', '-m', 'after');
  await git(checkout, 'switch', 'feat/x');
  await git(checkout, 'config', 'branch.main.remote', '.');
  await git(checkout, 'config', 'branch.main.merge', 'other~1');

  await assert.rejects(
    cleanUpMerge(checkout, pullRequest(tip), idle),
    /#7 merged: switched to main and deleted branch feat\/x, but main didn't fast-forward/,
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(await git(checkout, 'rev-parse', 'main'), before);
  assert.ok(!(await branches(checkout)).includes('feat/x'));
});

test("a base without an upstream ignores its leftover remote and pulls from the merged branch's", async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  await git(checkout, 'branch', '--unset-upstream', 'main');
  await git(checkout, 'remote', 'add', 'defunct', join(root, 'absent.git'));
  await git(checkout, 'config', 'branch.main.remote', 'defunct');

  assert.deepEqual(await cleanUpMerge(checkout, pullRequest(tip), idle), {
    text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
    cleaned: true,
  });

  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');

  assert.equal(
    await git(checkout, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(await branches(checkout), ['main']);
});

test('a cleanup resumes after switching to the advanced base without a completed status read', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  const target = await git(other, 'rev-parse', 'main');
  const marker = join(root, 'switched');
  const progress: MergeCleanup = {};

  await withGit(
    root,
    ['switch', 'status'],
    `if (args[0] === 'switch') {
  const result = run(args, 'ignore');
  writeFileSync(${JSON.stringify(marker)}, '');
  process.exit(result.status ?? 1);
}
if (args.includes('status') && existsSync(${JSON.stringify(marker)})) {
  process.stderr.write('injected status failure');
  process.exit(23);
}`,
    () =>
      assert.rejects(
        cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
        /injected status failure/,
      ),
  );

  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), target);

  assert.deepEqual(
    await cleanUpMerge(checkout, pullRequest(tip), idle, { progress }),
    {
      text: '#7 merged: switched to main and pulled, deleted branch feat/x.',
      cleaned: true,
    },
  );

  assert.deepEqual(await branches(checkout), ['main']);
});

for (const lookup of [
  'first from main',
  'last from main',
  'before switching',
  'after switching',
] as const)
  test(`a branch recreated after the remote head lookup (${lookup}) reports it gone keeps its config and plan`, async () => {
    const { checkout, other, root, tip, origin } = await baseTrackingMerge();
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    const ref = 'refs/heads/feat/x';
    const progress: MergeCleanup = {};
    await write(plan, 'git switch -c feat/x\n');
    await merge(other, 'feat/x');

    if (lookup.endsWith('from main')) await git(checkout, 'switch', 'main');

    const seen = quote(join(root, 'seen'));

    const when = {
      'first from main': `[ ! -f ${seen} ]`,
      'last from main': `[ -f ${seen} ]`,
      'before switching': `[ ! -f ${seen} ]`,
      'after switching': '[ "$(git branch --show-current)" = main ]',
    }[lookup];

    const gh = `if ${when}; then git update-ref -d ${ref}; fi
touch ${seen}
${answeringHead(origin)}`;

    const blocked = async () => {
      await git(checkout, 'update-ref', ref, tip);

      return false;
    };

    const run = () =>
      withGh(root, gh, () =>
        cleanUpMerge(checkout, { ...pullRequest(tip), url }, blocked, {
          progress,
        }),
      );

    // a lookup that loses the checked-out branch hands cleanup to a retry off it
    if (lookup === 'before switching') assert.equal(await run(), 'retry');

    assert.deepEqual(await run(), {
      cleaned: false,
      text:
        lookup === 'after switching'
          ? '#7 merged: switched to main, but feat/x was recreated, so it stays.'
          : '#7 merged, but feat/x was recreated, so it stays.',
    });

    assert.equal(await git(checkout, 'rev-parse', ref), tip);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/main',
    );

    assert.ok(await exists(plan));
  });

test('a base-tracking branch deleted right after the read that follows a failed open pr lookup gets a retry', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  const failed = join(root, 'failed');
  await merge(other, 'feat/x', true);

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    `if [ "$(git branch --show-current)" = main ]; then touch ${quote(failed)}; exit 1; else echo 0; fi`,
  );

  // the lookup's failure marks the next read of the branch's tip, which the ref is deleted right after
  const script = `if (existsSync(${JSON.stringify(failed)}) && args.includes('show-ref') && args.includes('--hash') && args.at(-1) === 'refs/heads/feat/x') {
  require('node:fs').unlinkSync(${JSON.stringify(failed)});
  const read = run(args);
  run(['update-ref', '-d', 'refs/heads/feat/x'], 'ignore');
  process.exit(read.status ?? 1);
}`;

  const result = await withGh(root, gh, () =>
    withGit(root, ['refs/heads/feat/x'], script, () =>
      cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
    ),
  );

  assert.equal(result, 'retry');
  assert.equal(await exists(failed), false);

  await assert.rejects(
    git(checkout, 'show-ref', '--verify', 'refs/heads/feat/x'),
  );
});

test('a base-tracking branch that becomes a dangling symbolic ref during a failed open pr lookup stays as one', async () => {
  const { checkout, other, root, tip, origin } = await baseTrackingMerge();
  await merge(other, 'feat/x', true);
  const dangle = 'git symbolic-ref refs/heads/feat/x refs/heads/missing';

  const gh = answeringHead(
    origin,
    'false\nmain\nfalse\n',
    `if [ "$(git branch --show-current)" = main ]; then ${dangle}; exit 1; else echo 0; fi`,
  );

  assert.deepEqual(
    await withGh(root, gh, () =>
      cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle),
    ),
    {
      cleaned: false,
      text: '#7 merged: switched to main, but feat/x is a symbolic ref, so it stays.',
    },
  );

  assert.equal(
    await git(checkout, 'symbolic-ref', 'refs/heads/feat/x'),
    'refs/heads/missing',
  );
});

test('SSH repository matching preserves the path Git sends', () => {
  const request = {
    ...pullRequest('a'.repeat(40)),
    url: 'https://github.com/o/r/pull/7',
  };

  for (const remote of [
    'ssh://git@ssh.github.com:0443/o/r.git',
    'ssh://git@ssh.github.com:443/o/%72.git',
    'ssh://git@github.com:22/o%2Fr.git',
    'git@github.com:/o/r.git',
  ])
    assert.equal(matchesGitHub(remote, request), true, remote);

  for (const remote of [
    'git@github.com:o/%72.git',
    'git@github.com:/o/%2e%2e/o/r.git',
    'git@github.com:o/other/../r.git',
    'ssh://git@github.com/o/r.git?',
    'ssh://git@github.com/o/r.git#',
    'ssh://git@github.com/o/other/../r.git',
    'ssh://git@github.com/o/%73.git',
    'ssh://git@github.com/o/%ff.git',
    'SSH://git@ssh.github.com:443/o/r.git',
    'ssh://git@ssh.github.com:4\t43/o/r.git',
    'ssh://git@ssh.github.com:443/o/other/../r.git',
    'ssh://git@ssh.github.com:443/o/r.git\x01',
  ])
    assert.equal(matchesGitHub(remote, request), false, remote);
});

test('GitHub SSH on port 443 folds ASCII case but keeps the Kelvin sign distinct from K', () => {
  const request = {
    ...pullRequest('a'.repeat(40)),
    url: 'https://github.com/o/link/pull/7',
  };

  assert.equal(
    matchesGitHub('ssh://git@ssh.github.com:443/o/linK.git', request),
    true,
  );

  assert.equal(
    matchesGitHub('ssh://git@ssh.github.com:443/o/lin\u212A.git', request),
    false,
  );
});

for (const [remote, checks] of [
  ['ssh://git@ssh.github.com:443/o/r.git', true],
  ['ssh://git@ssh.github.com:443/o/other.git', false],
  ['ssh://git@ssh.github.com:443/o/r.git?', false],
  ['git@github.com:o/r.git', true],
  ['git@github.com:/o/r.git', true],
  ['git@github.com:/o/other.git', false],
] as const)
  test(`a base-tracking head on the GitHub SSH remote ${remote} ${checks ? 'checks' : 'skips'} the open pr lookup`, async () => {
    const { checkout, other, root, tip, origin } = await baseTrackingMerge();
    await merge(other, 'feat/x', true);
    await git(checkout, 'config', 'ssh.variant', 'ssh');
    await git(checkout, 'remote', 'set-url', 'origin', remote);
    await git(checkout, 'switch', 'main');
    const gh = answeringHead(origin, 'false\nmain\nfalse\n', 'echo 1');

    const result = await withGh(
      root,
      gh.replaceAll('--hostname github.test', '--hostname github.com'),
      () =>
        cleanUpMerge(
          checkout,
          { ...pullRequest(tip), url: 'https://github.com/o/r/pull/7' },
          idle,
        ),
    );

    assert.deepEqual(result, {
      cleaned: false,
      text: `#7 merged, but feat/x ${checks ? 'still heads an open pull request' : 'tracks origin/main rather than its own remote branch'}, so it stays.`,
    });
  });
