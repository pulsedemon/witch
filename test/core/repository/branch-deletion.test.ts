import assert from 'node:assert/strict';
import { promises as files } from 'node:fs';
import {
  appendFile,
  chmod,
  link,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { deleteDirectBranch } from '../../../src/core/repository/branch-deletion.js';
import {
  branchHeld,
  gitIn,
} from '../../../src/core/repository/checkout-git.js';
import { resumeCheck } from '../../../src/core/repository/merged-switch.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import { git } from '../../fixtures/git.js';
import {
  freshMerged,
  idle,
  merge,
  merged,
  planned,
  pullRequest,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { exists } from '../../fixtures/within.js';
import {
  configureGitEnvironment,
  execute,
} from '../../fixtures/merged-environment.js';

configureGitEnvironment();

test('cancelling a prepared branch deletion releases both refs for retry', async () => {
  const { checkout, tip } = await withRefFormat('files');
  await git(checkout, 'switch', 'main');
  const branch = 'feat/x';
  const upstream = 'refs/remotes/origin/feat/x';
  const controller = new AbortController();
  const real = gitIn(checkout, controller.signal);

  const locks = [`refs/heads/${branch}`, upstream].map((ref) =>
    join(checkout, '.git', ref + '.lock'),
  );

  const interrupted = Object.assign(
    async (...args: string[]) => {
      if (args.includes('symbolic-ref')) {
        assert.deepEqual(await Promise.all(locks.map(exists)), [true, true]);
        controller.abort();
      }

      return real(...args);
    },
    { cwd: checkout, signal: controller.signal },
  );

  await assert.rejects(
    deleteDirectBranch(interrupted, branch, tip, { upstream, tip }),
    (error: unknown) => error === controller.signal.reason,
  );

  assert.equal(await git(checkout, 'rev-parse', branch), tip);
  assert.equal(await git(checkout, 'rev-parse', upstream), tip);
  assert.deepEqual(await Promise.all(locks.map(exists)), [false, false]);

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), branch, tip, { upstream, tip }),
    undefined,
  );

  assert.equal(await git(checkout, 'rev-parse', upstream), tip);
});

test('a config change during the final upstream lookup keeps an approved branch', async () => {
  const { checkout, origin, other, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const real = gitIn(checkout);

  const repointing = Object.assign(
    async (...args: string[]) => {
      if (args.includes('--format=%(upstream)'))
        await real('remote', 'set-url', 'origin', other);

      return real(...args);
    },
    { cwd: checkout, signal: undefined },
  );

  const kept = await deleteDirectBranch(repointing, 'feat/x', tip, {
    upstream: 'refs/remotes/origin/feat/x',
    tip,
    approve: async () =>
      (await real('remote', 'get-url', 'origin')) === origin
        ? undefined
        : 'its remote changed',
  });

  assert.equal(kept, 'Git config changed while its deletion was checked');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

test('a branch a linked worktree checks out during approval stays', async () => {
  const { root, checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', '--detach', linked, tip);

  await assert.rejects(
    deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      upstream: 'refs/remotes/origin/feat/x',
      tip,
      approve: async () => {
        await git(linked, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x');

        return undefined;
      },
    }),
    /branch feat\/x is held by a worktree/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

for (const heldBy of [
  'checkout',
  'deletion spelling',
  'bisect',
  'rebase update',
])
  test(`a linked worktree keeps a loose branch across case aliases (${heldBy})`, async ({
    skip,
  }) => {
    const { root, checkout, tip } = await withRefFormat('files');
    await git(checkout, 'switch', 'main');

    skip(
      !(await exists(join(checkout, '.git', 'refs/heads/Feat/X'))),
      'needs a case-insensitive filesystem',
    );

    const linked = join(root, 'linked');
    const reversed = heldBy === 'deletion spelling';
    const branch = reversed ? 'Feat/X' : 'feat/x';

    await git(
      checkout,
      'worktree',
      'add',
      linked,
      reversed ? 'feat/x' : 'Feat/X',
    );

    if (heldBy === 'bisect') {
      await git(linked, 'bisect', 'start');
      await git(linked, 'switch', '--detach', tip);
    } else if (heldBy === 'rebase update') {
      await git(linked, 'switch', '--detach', tip);
      const admin = await git(linked, 'rev-parse', '--absolute-git-dir');

      await write(
        join(admin, 'rebase-merge/update-refs'),
        `refs/heads/Feat/X\n${tip}\n${'0'.repeat(tip.length)}\n`,
      );
    }

    await assert.rejects(deleteDirectBranch(gitIn(checkout), branch, tip), {
      message: `branch ${branch} is held by a worktree`,
    });

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.equal(await git(linked, 'rev-parse', '--verify', 'HEAD'), tip);
  });

test('bisect keeps a branch whose short name starts with refs/heads/', async () => {
  const { checkout, tip } = await withRefFormat('files');
  await git(checkout, 'switch', '-c', 'refs/heads/keep');
  await git(checkout, 'branch', 'keep');
  await git(checkout, 'bisect', 'start');
  await git(checkout, 'switch', '--detach', tip);
  assert.equal(await branchHeld(gitIn(checkout), 'refs/heads/keep'), true);
  assert.equal(await branchHeld(gitIn(checkout), 'keep'), false);
});

for (const symlinked of [false, true])
  test(`a bisect through a case alias holds only its own hard link to a ${symlinked ? 'symlink' : 'file'}`, async (t) => {
    const { checkout, tip } = await withRefFormat('files');
    const heads = join(checkout, '.git/refs/heads');

    if (symlinked) {
      await write(join(checkout, '.git/tip'), tip + '\n');
      await symlink('../../tip', join(heads, 'keep'));
    } else await git(checkout, 'branch', 'keep');

    if (!(await exists(join(heads, 'Keep'))))
      t.skip('needs a case-insensitive filesystem');

    await execute('ln', ['-P', 'keep', 'drop'], { cwd: heads });
    await git(checkout, 'switch', 'Keep');
    await git(checkout, 'bisect', 'start');
    await git(checkout, 'switch', '--detach', tip);
    assert.equal(await branchHeld(gitIn(checkout), 'drop'), false);
    assert.equal(await branchHeld(gitIn(checkout), 'keep'), true);
  });

test('a loop in the bisected ref path leaves unrelated branches free', async () => {
  const { checkout } = await withRefFormat('files');
  const common = join(checkout, '.git');
  await write(join(common, 'BISECT_START'), 'alias/topic\n');
  await symlink('alias', join(common, 'refs/heads/alias'));
  assert.equal(await branchHeld(gitIn(checkout), 'main'), false);
});

test('a bisect of a non-UTF-8 ref leaves a replacement character branch free', async () => {
  const { checkout } = await withRefFormat('files');
  const common = join(checkout, '.git');
  await git(checkout, 'branch', 'topic/\uFFFD');
  await symlink('topic', join(common, 'refs/heads/alias'));

  await writeFile(
    join(common, 'BISECT_START'),
    Buffer.from('alias/\xff\n', 'latin1'),
  );

  assert.equal(await branchHeld(gitIn(checkout), 'topic/\uFFFD'), false);
});

test('a bisect name longer than a loose ref path leaves other branches free', async (t) => {
  const { checkout } = await withRefFormat('reftable');

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) !== 'reftable')
    t.skip('requires reftable support');

  const name = 'x'.repeat(1200);
  await git(checkout, 'branch', name);
  await write(join(checkout, '.git/BISECT_START'), name + '\n');
  assert.equal(await branchHeld(gitIn(checkout), 'main'), false);
  assert.equal(await branchHeld(gitIn(checkout), name), true);
});

test('a bare default branch is free while a linked checkout holds its own branch by either spelling', async (t) => {
  const { root, origin } = await withRefFormat('files');

  if (!(await exists(join(origin, 'refs/heads/Main'))))
    t.skip('needs a case-insensitive filesystem');

  const linked = join(root, 'linked');
  await git(origin, 'worktree', 'add', linked, 'feat/x');

  const explicit = gitIn(linked, undefined, undefined, {
    ...process.env,
    GIT_WORK_TREE: linked,
  });

  assert.equal(await branchHeld(explicit, 'Main'), false);
  assert.equal(await branchHeld(gitIn(linked), 'Main'), false);
  assert.equal(await branchHeld(gitIn(linked), 'Feat/X'), true);
});

test('resuming a switch checks bisect aliases in the common directory Git resolves through a symlink', async (t) => {
  const { root, checkout, tip } = await withRefFormat('files');

  if (!(await exists(join(checkout, '.git/refs/heads/Feat/X'))))
    t.skip('needs a case-insensitive filesystem');

  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', '--detach', linked, tip);
  const admin = await git(linked, 'rev-parse', '--absolute-git-dir');
  await symlink(join(checkout, '.git/refs'), join(admin, 'link'));
  await write(join(admin, 'commondir'), 'link/..\n');
  await write(join(admin, 'BISECT_START'), 'Feat/X\n');

  assert.equal(
    await resumeCheck(gitIn(linked), admin, pullRequest(tip), {
      switchHead: tip,
      moved: true,
    }),
    'changed',
  );
});

for (const descendant of [false, true])
  test(`a packed branch goes while a linked worktree checks out a separate packed ref that differs in case${descendant ? ' beside a loose descendant of a third spelling' : ''}`, async () => {
    const { root, checkout, tip } = await withRefFormat('files');
    await git(checkout, 'switch', 'main');
    const main = await git(checkout, 'rev-parse', 'main');
    await git(checkout, 'pack-refs', '--all');
    // a case-insensitive volume would give Feat/X the reflog of feat/x, which keeps the branch on its own
    await rm(join(checkout, '.git/logs/refs/heads/feat/x'));
    const unlogged = ['-c', 'core.logAllRefUpdates=false'];
    await git(checkout, ...unlogged, 'update-ref', 'refs/heads/Feat/X', main);
    await git(checkout, 'pack-refs', '--all');

    // on a case-insensitive volume both packed spellings then name this directory
    if (descendant)
      await git(
        checkout,
        ...unlogged,
        '-c',
        'core.ignorecase=false',
        'update-ref',
        'refs/heads/FEAT/X/child',
        main,
      );

    const linked = join(root, 'linked');
    await git(checkout, 'worktree', 'add', linked, 'Feat/X');

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
        upstream: 'refs/remotes/origin/feat/x',
        tip,
      }),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
    assert.equal(await git(linked, 'rev-parse', '--verify', 'HEAD'), main);
  });

test('a loose branch goes while a linked worktree checks out a separate hard link to its file', async () => {
  const { root, checkout, tip } = await withRefFormat('files');
  await git(checkout, 'switch', 'main');
  const heads = join(checkout, '.git/refs/heads');
  await link(join(heads, 'feat/x'), join(heads, 'drop'));
  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', linked, 'feat/x');

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'drop', tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'drop'), '');
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await git(linked, 'rev-parse', '--verify', 'HEAD'), tip);
});

test('a multiply linked loose branch a linked worktree reaches through a firmlinked parent stays', async ({
  skip,
}) => {
  const data = '/System/Volumes/Data';
  const { root, checkout, tip } = await withRefFormat('files');
  await git(checkout, 'switch', 'main');
  const heads = join(checkout, '.git/refs/heads');
  const parent = await realpath(join(heads, 'feat'));
  skip(!(await exists(join(data, parent))), 'needs a macOS firmlink');
  await link(join(heads, 'feat/x'), join(checkout, '.git/extra-link'));
  await symlink(join(data, parent), join(heads, 'alias'));
  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', linked, 'alias/x');

  await assert.rejects(
    deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      upstream: 'refs/remotes/origin/feat/x',
      tip,
    }),
    /branch feat\/x is held by a worktree/,
  );

  assert.equal(await git(linked, 'rev-parse', '--verify', 'HEAD'), tip);
});

test('pruning distinguishes a firmlinked reflog from a separate hard link', async ({
  skip,
}) => {
  const { root, checkout, tip } = await withRefFormat('files');
  const shared = join(root, 'shared-logs');
  await mkdir(shared);
  const data = join('/System/Volumes/Data', await realpath(shared));
  skip(!(await exists(data)), 'needs a macOS firmlink');
  const logs = join(checkout, '.git/logs/refs/heads');
  await symlink(shared, join(logs, 'keep'));
  await symlink(data, join(logs, 'drop'));
  await git(checkout, 'branch', 'keep/topic', tip);
  await git(checkout, 'branch', 'drop/topic', tip);

  await git(
    checkout,
    '-c',
    'core.logAllRefUpdates=false',
    'branch',
    'drop/other',
    tip,
  );

  const log = join(shared, 'topic');
  const separate = join(shared, 'other');
  await link(log, separate);

  assert.notEqual(
    await realpath(log),
    await realpath(join(logs, 'drop/topic')),
  );

  const before = await readFile(log);
  const repo = gitIn(checkout);

  assert.equal(
    await deleteDirectBranch(repo, 'drop/topic', tip),
    'it shares a reflog with refs/heads/keep/topic',
  );

  assert.equal(await deleteDirectBranch(repo, 'drop/other', tip), undefined);
  assert.equal(await git(checkout, 'branch', '--list', 'drop/other'), '');
  assert.equal(await exists(separate), false);
  assert.equal(await git(checkout, 'rev-parse', 'keep/topic'), tip);
  assert.equal(await git(checkout, 'rev-parse', 'drop/topic'), tip);
  assert.deepEqual(await readFile(log), before);
});

test('pruning removes a branch after its sibling log moves to a separate hard link', async () => {
  const { root, checkout, tip } = await withRefFormat('files');
  const logs = join(checkout, '.git/logs/refs/heads');
  const log = join(logs, 'drop/topic');
  const keep = join(logs, 'keep');
  const siblingLog = join(keep, 'topic');
  const replacement = join(root, 'replacement');
  const redirect = join(logs, 'redirect');
  await git(checkout, 'branch', 'drop/topic', tip);

  await git(
    checkout,
    '-c',
    'core.logAllRefUpdates=false',
    'branch',
    'keep/topic',
    tip,
  );

  await mkdir(replacement);
  await link(log, join(replacement, 'topic'));
  await symlink('drop', keep);
  await symlink(replacement, redirect);
  const before = await readFile(log);
  const lstat = files.lstat;
  let retargeted = false;

  const lookup = vi
    .spyOn(files, 'lstat')
    .mockImplementation(async (path, options) => {
      if (!retargeted && path.toString() === siblingLog) {
        await files.rename(redirect, keep);
        retargeted = true;
      }

      return lstat(path, options);
    });

  syncBuiltinESMExports();

  try {
    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'drop/topic', tip),
      undefined,
    );
  } finally {
    lookup.mockRestore();
    syncBuiltinESMExports();
  }

  assert.equal(retargeted, true);
  assert.equal(await git(checkout, 'branch', '--list', 'drop/topic'), '');
  assert.equal(await exists(log), false);
  assert.equal(await git(checkout, 'rev-parse', 'keep/topic'), tip);
  assert.deepEqual(await readFile(siblingLog), before);
});

test('pruning keeps a shared reflog when its backing directory moves during the last scan', async ({
  skip,
}) => {
  const { root, checkout, tip } = await withRefFormat('files');
  const dataPrefix = '/System/Volumes/Data';

  const alternate = root.startsWith(dataPrefix + '/')
    ? root.slice(dataPrefix.length)
    : join(dataPrefix, root);

  skip(!(await exists(alternate)), 'needs a macOS firmlink');

  const [here, there] = await Promise.all([
    files.stat(root, { bigint: true }),
    files.stat(alternate, { bigint: true }),
  ]);

  skip(
    here.dev !== there.dev || here.ino !== there.ino,
    'needs a macOS firmlink',
  );

  const logs = join(checkout, '.git/logs/refs/heads');
  const keep = join(logs, 'keep');
  const backing = join(root, 'backing');
  const moved = join(root, 'moved');
  const live = join(root, 'live');
  const next = join(root, 'next');
  await mkdir(backing);
  await symlink('backing', live);
  await symlink('moved', next);
  await symlink(live, join(logs, 'drop'));
  await git(checkout, 'branch', 'drop/topic', tip);

  await git(
    checkout,
    '-c',
    'core.logAllRefUpdates=false',
    'branch',
    'keep/topic',
    tip,
  );

  const log = join(backing, 'topic');
  await link(log, join(root, 'extra-log'));
  const before = await readFile(log);

  const parents = new Set(
    await Promise.all(
      [backing, join(alternate, 'backing')].map((directory) =>
        realpath(directory),
      ),
    ),
  );

  assert.equal(parents.size, 2);
  const stat = files.stat;
  let scans = 0;
  let firstParent: ReturnType<typeof stat> | undefined;

  const lookup = vi
    .spyOn(files, 'stat')
    .mockImplementation(async (file, options) => {
      const name = file.toString();

      // an earlier scan would keep the shared log before the move.
      if (name === keep && ++scans === 3)
        await symlink(join(alternate, 'live'), keep);

      if (scans === 3 && parents.has(name)) {
        if (!firstParent) {
          firstParent = stat(file, options);

          return firstParent;
        }

        await firstParent;
        await files.rename(backing, moved);
        await files.rename(next, live);
      }

      return stat(file, options);
    });

  syncBuiltinESMExports();

  try {
    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'drop/topic', tip, {
        approve: async () => undefined,
      }),
      'its reflog changed while its deletion was checked',
    );
  } finally {
    lookup.mockRestore();
    syncBuiltinESMExports();
  }

  assert.equal(await exists(backing), false);
  assert.equal(await git(checkout, 'rev-parse', 'keep/topic'), tip);
  assert.equal(await git(checkout, 'rev-parse', 'drop/topic'), tip);
  assert.deepEqual(await readFile(join(keep, 'topic')), before);
});

for (const bare of [false, true])
  test(`an unreadable peer lock leaves the ${bare ? 'bare default branch free' : 'main checkout held'} across case aliases`, async (t) => {
    if (process.getuid?.() === 0) t.skip('root reads any lock reason');

    const { root, checkout, origin } = await withRefFormat('files');
    const repo = bare ? origin : checkout;
    const common = bare ? origin : join(checkout, '.git');

    if (!(await exists(join(common, 'refs/heads/Main'))))
      t.skip('needs a case-insensitive filesystem');

    const peer = join(root, 'peer');
    await git(repo, 'worktree', 'add', '-b', 'peer', peer, 'main');
    await git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/Main');
    await git(repo, 'worktree', 'lock', '--reason', 'away', peer);
    const reason = join(common, 'worktrees/peer/locked');
    await chmod(reason, 0);

    try {
      assert.equal(await branchHeld(gitIn(peer), 'main'), !bare);
    } finally {
      await chmod(reason, 0o644);
    }
  });

test("a peer's unreadable lock reason leaves a free branch deletable", async ({
  skip,
}) => {
  skip(process.getuid?.() === 0, 'root reads any lock reason');
  const { root, checkout, tip } = await withRefFormat('files');
  await git(checkout, 'switch', 'main');
  const peer = join(root, 'peer');
  await git(checkout, 'worktree', 'add', '-b', 'peer', peer, 'main');
  await git(checkout, 'worktree', 'lock', '--reason', 'away', peer);
  const reason = join(checkout, '.git/worktrees/peer/locked');
  await chmod(reason, 0);

  onTestFinished(async () => {
    await chmod(reason, 0o644);
  });

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      upstream: 'refs/remotes/origin/feat/x',
      tip,
    }),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
});

/** a fresh fixture whose refs use `format`, since the shared template keeps whichever format created it. */
async function withRefFormat(format: 'files' | 'reftable') {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', format);

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  return freshMerged();
}

test('a prepared deletion keeps a decomposed symbolic branch that points to the expected tip', async (t) => {
  const { checkout, tip } = await withRefFormat('reftable');

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) !== 'reftable')
    t.skip('requires reftable support');

  const branch = 'cafe\u0301';
  const ref = `refs/heads/${branch}`;
  const symbolic = ['-c', 'core.precomposeUnicode=false', 'symbolic-ref', ref];
  await git(checkout, 'config', 'core.precomposeUnicode', 'true');
  await git(checkout, ...symbolic, 'refs/heads/feat/x');

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), branch, tip),
    `${branch} is a symbolic ref`,
  );

  assert.equal(await git(checkout, ...symbolic), 'refs/heads/feat/x');
});

for (const scan of [2, 3])
  test(`retargeting the pr branch during reflog scan ${scan} keeps its tip, upstream and plan`, async (t) => {
    const { root, checkout, tip, plan } = await planned();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const scans = join(root, 'scans');

    const result = await withGit(
      root,
      ['--format=%(refname)'],
      `
const scans = ${JSON.stringify(scans)};
writeFileSync(scans, 'x', { flag: 'a' });
if (readFileSync(scans).length === ${scan} && run(['config', 'branch.feat/x.merge', 'refs/heads/main']).status !== 0) process.exit(1);
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    assert.ok(
      typeof result === 'object' && !result.cleaned,
      JSON.stringify(result),
    );

    assert.match(result.text, /Git config changed/);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);

    assert.equal(
      await git(
        checkout,
        'rev-parse',
        '--symbolic-full-name',
        'feat/x@{upstream}',
      ),
      'refs/remotes/origin/main',
    );

    assert.ok(await exists(plan));
  });

const finalConfigRead = 4;

for (const created of ['before', 'during'])
  test(`a sibling created ${created} the final config read and moved onto the branch reflog keeps both branches`, async () => {
    const { root, checkout, tip } = await withRefFormat('files');
    const logs = join(checkout, '.git', 'logs', 'refs', 'heads');
    const listed = join(root, 'listed');
    await git(checkout, 'branch', 'one/topic', tip);

    if (created === 'before') await git(checkout, 'branch', 'two/topic', tip);

    const original = await readFile(join(logs, 'one', 'topic'));

    const kept = await withGit(
      root,
      ['--list'],
      `
const listed = ${JSON.stringify(listed)};
writeFileSync(listed, 'x', { flag: 'a' });
if (readFileSync(listed).length === ${finalConfigRead}) {
  if (${created === 'during'} && run(['update-ref', 'refs/heads/two/topic', ${JSON.stringify(tip)}]).status !== 0) process.exit(1);
  const sibling = ${JSON.stringify(join(logs, 'two'))};
  require('node:fs').renameSync(sibling, ${JSON.stringify(join(root, 'aside'))});
  require('node:fs').symlinkSync('one', sibling);
}
`,
      () =>
        deleteDirectBranch(gitIn(checkout), 'one/topic', tip, {
          approve: async () => undefined,
        }),
    );

    assert.equal(kept, 'its reflog changed while its deletion was checked');
    assert.equal(await git(checkout, 'rev-parse', 'one/topic'), tip);
    assert.equal(await git(checkout, 'rev-parse', 'two/topic'), tip);
    assert.deepEqual(await readFile(join(logs, 'two', 'topic')), original);
  });

for (const format of ['files', 'reftable'] as const)
  test(`a branch a linked worktree checks out during the final config read stays with ${format} refs`, async (t) => {
    const { root, checkout, tip } = await withRefFormat(format);

    if (
      format === 'reftable' &&
      (await git(checkout, 'rev-parse', '--show-ref-format')) !== format
    )
      t.skip('requires reftable support');

    await git(checkout, 'switch', 'main');
    const linked = join(root, 'linked');
    await git(checkout, 'worktree', 'add', '--detach', linked, tip);
    const listed = join(root, 'listed');

    await assert.rejects(
      withGit(
        root,
        ['--list'],
        `
const count = existsSync(${JSON.stringify(listed)}) ? readFileSync(${JSON.stringify(listed)}, 'utf8').length : 0;
if (count + 1 === ${finalConfigRead} && run(['-C', ${JSON.stringify(linked)}, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x']).status !== 0)
  process.exit(1);
writeFileSync(${JSON.stringify(listed)}, 'x'.repeat(count + 1));
`,
        () =>
          deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
            upstream: 'refs/remotes/origin/feat/x',
            tip,
          }),
      ),
      /branch feat\/x is held by a worktree/,
    );

    assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
    assert.equal(await readFile(listed, 'utf8'), 'x'.repeat(finalConfigRead));
  });

for (const change of ['tracking', 'worktree'] as const)
  test(`cleanup keeps a branch whose ${change} changes during the prepared worktree scan`, async () => {
    const { root, checkout, other, tip } = await withRefFormat('files');
    const ref = 'refs/heads/feat/x';
    const key = 'branch.feat/x.merge';
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    const linked = join(root, 'linked');
    await write(plan, '`git switch -c feat/x`.\n');
    await merge(other, 'feat/x');
    await git(checkout, 'worktree', 'add', '--detach', linked, tip);

    const action =
      change === 'tracking'
        ? ['config', '--file', '.git/config', key, 'refs/heads/main']
        : ['-C', linked, 'symbolic-ref', 'HEAD', ref];

    const format = '--format=%(refname)%09%(worktreepath)';

    const cleanup = withGit(
      root,
      [format],
      `
if (args[2] === ${JSON.stringify(ref)} && existsSync('.git/refs/heads/feat/x.lock') && !existsSync(${JSON.stringify(join(root, 'scanned'))})) {
  writeFileSync(${JSON.stringify(join(root, 'scanned'))}, '');
  const scan = run(args, 'pipe');
  if (scan.status !== 0 || scan.stdout.toString() !== ${JSON.stringify(ref + '\t\n')}) {
    process.stderr.write(scan.stderr + 'unexpected scan: ' + JSON.stringify(scan.stdout.toString()) + '\\n');
    process.exit(1);
  }
  const acted = run(${JSON.stringify(action)}, 'pipe');
  if (acted.status !== 0) {
    process.stderr.write(acted.stderr);
    process.exit(1);
  }
  process.stdout.write(scan.stdout);
  process.exit(0);
}
`,
      () => cleanUpMerge(checkout, pullRequest(tip), idle),
    );

    if (change === 'tracking') {
      const result = await cleanup;
      assert.ok(typeof result === 'object' && !result.cleaned);

      assert.match(
        result.text,
        /Git config changed while its deletion was checked/,
      );
    } else {
      await assert.rejects(cleanup, /branch feat\/x is held by a worktree/);
      assert.equal(await git(linked, 'symbolic-ref', 'HEAD'), ref);
    }

    assert.equal(await git(checkout, 'rev-parse', ref), tip);

    assert.equal(
      await git(checkout, 'config', '--file', '.git/config', key),
      change === 'tracking' ? 'refs/heads/main' : ref,
    );

    assert.ok(await exists(plan));
  });

test('a rebase that starts during the final config read keeps the branch', async () => {
  const { root, checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const linked = join(root, 'linked');
  await git(checkout, 'worktree', 'add', '--detach', linked, tip);
  const listed = join(root, 'listed');

  await assert.rejects(
    withGit(
      root,
      ['--list'],
      `
const count = existsSync(${JSON.stringify(listed)}) ? readFileSync(${JSON.stringify(listed)}, 'utf8').length : 0;
if (count + 1 === ${finalConfigRead}) {
  require('node:fs').mkdirSync('.git/worktrees/linked/rebase-merge', { recursive: true });
  writeFileSync('.git/worktrees/linked/rebase-merge/update-refs', 'refs/heads/feat/x\\n' + ${JSON.stringify(tip)} + '\\n' + '0'.repeat(${tip.length}) + '\\n');
}
writeFileSync(${JSON.stringify(listed)}, 'x'.repeat(count + 1));
`,
      () =>
        deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
          upstream: 'refs/remotes/origin/feat/x',
          tip,
        }),
    ),
    /branch feat\/x is held by a worktree/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await readFile(listed, 'utf8'), 'x'.repeat(finalConfigRead));
});

test('a committed branch deletion hook can write unrelated Git config', async () => {
  const { checkout, other, tip } = await merged();
  const hook = join(checkout, '.git/hooks/reference-transaction');
  await merge(other, 'feat/x');

  await write(
    hook,
    `#!/bin/sh
[ "$1" = committed ] || exit 0
while read -r old new ref; do
  if [ "$ref" = refs/heads/feat/x ]; then
    git config --file .git/config witch.writer ok || exit 1
  fi
done
`,
  );

  await chmod(hook, 0o755);
  const result = await cleanUpMerge(checkout, pullRequest(tip), idle);
  assert.ok(typeof result === 'object' && result.cleaned);
  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');

  assert.equal(
    await git(checkout, 'config', '--file', '.git/config', 'witch.writer'),
    'ok',
  );
});

test('a config larger than the command buffer still lets a checked branch go', async () => {
  const { checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');

  // about 1.5 MB of settings
  const lines = Array.from(
    { length: 20_000 },
    (_, i) => `\tkey${i} = ${'v'.repeat(60)}`,
  );

  await appendFile(
    join(checkout, '.git/config'),
    `[witch]\n${lines.join('\n')}\n`,
  );

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      upstream: 'refs/remotes/origin/feat/x',
      tip,
    }),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
});

test('a branch a commit moved past stays, and its deletion fails', async () => {
  const { checkout, tip } = await merged();
  await git(checkout, 'commit', '--allow-empty', '-m', 'later');
  const later = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'switch', 'main');

  await assert.rejects(
    deleteDirectBranch(gitIn(checkout), 'feat/x', tip),
    /cannot lock ref 'refs\/heads\/feat\/x'/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), later);
});

for (const tag of ['refs/remotes/origin/feat', 'refs/remotes/origin/feat/x'])
  test(`a branch whose upstream is gone goes despite a tag named ${tag}`, async () => {
    const { checkout, tip } = await merged();
    await git(checkout, 'switch', 'main');
    const upstream = 'refs/remotes/origin/feat/x';
    await git(checkout, 'update-ref', '-d', upstream);
    await git(checkout, 'tag', tag, 'main');

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, { upstream }),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
  });

test('a branch whose upstream is gone goes beside a loose parent ref that differs in case', async ({
  skip,
}) => {
  const { checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const upstream = 'refs/remotes/origin/feat/x';
  await git(checkout, 'update-ref', '-d', upstream);
  await git(checkout, 'update-ref', 'refs/remotes/origin/Feat', 'main');

  // only a case-insensitive filesystem lets Feat block the feat/x lock
  skip(
    !(await exists(join(checkout, '.git', 'refs/remotes/origin/feat'))),
    'needs a case-insensitive filesystem',
  );

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, { upstream }),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
});

test('a symbolic alias at the same commit cannot substitute for the checked-out base', async () => {
  const { checkout, tip } = await merged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  await git(checkout, 'symbolic-ref', 'HEAD', 'refs/heads/alias');

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
      base: { branch: 'main', head },
    }),
    'the checkout changed',
  );

  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
});

for (const upstream of [
  'refs/heads/main/old',
  'refs/heads/Main/old',
  'refs/heads/Main',
  'refs/Heads/Main',
])
  test(`a gone local upstream ${upstream} can share the base lock`, async () => {
    const { checkout, tip } = await merged();
    await git(checkout, 'switch', 'main');
    const head = await git(checkout, 'rev-parse', 'main');
    await git(checkout, 'config', 'branch.feat/x.remote', '.');
    await git(checkout, 'config', 'branch.feat/x.merge', upstream);

    if (upstream.endsWith('/Main')) await git(checkout, 'pack-refs', '--all');

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'feat/x', tip, {
        upstream,
        base: { branch: 'main', head },
      }),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', 'feat/x'), '');
    assert.equal(await git(checkout, 'rev-parse', 'main'), head);

    assert.equal(
      await git(checkout, 'reflog', '-1', '--format=%H %gs'),
      head + ' witch: prune merged feat/x',
    );
  });

for (const mode of ['attached', 'detached'])
  test(`the ${mode} base stays locked until Git receives the sibling deletion commit`, async () => {
    const detached = mode === 'detached';
    const { root, checkout, tip } = await merged({}, [], detached);
    const head = await git(checkout, 'rev-parse', 'main');
    const branch = 'feat/x';
    await git(checkout, 'switch', ...(detached ? ['--detach'] : []), 'main');
    const target = detached ? 'HEAD' : 'refs/heads/main';
    const real = (await execute('/usr/bin/which', ['git'])).stdout.trim();
    const probe = join(root, 'competing-write');

    const update = [
      '-c',
      'core.filesRefLockTimeout=0',
      'update-ref',
      target,
      tip,
      head,
    ];

    const kept = await withGit(
      root,
      ['update-ref'],
      `
const child = require('node:child_process').spawn(${JSON.stringify(real)}, args, { stdio: ['pipe', 'inherit', 'inherit'] });
const lines = require('node:readline').createInterface({ input: process.stdin });
const commands = [];
lines.on('line', line => {
  commands.push(line);
  if (line === 'commit') {
    const write = run(${JSON.stringify(update)}, 'pipe');
    writeFileSync(${JSON.stringify(probe)}, commands.join('\\n') + '\\n' + write.stderr);
  }
  child.stdin.write(line + '\\n');
});
lines.on('close', () => child.stdin.end());
child.on('exit', code => process.exit(code ?? 1));
return;
`,
      () =>
        deleteDirectBranch(gitIn(checkout), branch, tip, {
          base: { head, branch: 'main', detached },
        }),
    );

    assert.equal(kept, undefined);
    const trace = await readFile(probe, 'utf8');
    assert.match(trace, /cannot lock ref/);

    if (detached)
      assert.match(trace, /delete refs\/heads\/feat\/x .*\nupdate HEAD /);

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(checkout, 'branch', '--list', branch), '');
    await git(checkout, ...update);
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), tip);
  });

async function checkReflogOwner(
  checkout: string,
  tip: string,
  leaf: string,
  owner: string,
  log: string | Buffer,
) {
  const branch = `local/${leaf}`;
  const separate = leaf === 'other' ? 'local/separate' : 'local/other';
  await git(checkout, 'branch', branch, tip);
  await git(checkout, 'branch', separate, tip);
  const before = await readFile(log);
  const repo = gitIn(checkout);

  assert.equal(
    await deleteDirectBranch(repo, branch, tip),
    `it shares a reflog with ${owner}`,
  );

  assert.equal(await git(checkout, 'rev-parse', `refs/heads/${branch}`), tip);
  assert.deepEqual(await readFile(log), before);
  assert.equal(await deleteDirectBranch(repo, separate, tip), undefined);
  assert.equal(await git(checkout, 'branch', '--list', separate), '');
  assert.deepEqual(await readFile(log), before);
}

for (const owner of [
  'main-worktree/HEAD',
  'worktrees/checkout/refs/worktree/topic',
  'worktrees/checkout/AUTO_MERGE',
  'refs/remotes/origin/topic',
])
  test(`a symlinked log directory keeps the branch sharing the unlisted log of ${owner}`, async (t) => {
    const { checkout, launcher, tip } = await merged({}, [], true);

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const common = join(launcher, '.git');
    const leaf = owner.slice(owner.lastIndexOf('/') + 1);
    // the main worktree prunes another worktree's private log, the linked checkout the rest
    const from = owner.startsWith('worktrees/') ? launcher : checkout;
    let directory = join(common, 'logs');

    if (leaf === 'AUTO_MERGE') {
      await git(checkout, 'update-ref', '--create-reflog', leaf, 'HEAD^{tree}');
      directory = join(common, 'worktrees/checkout/logs');
    } else if (owner.startsWith('worktrees/')) {
      await git(
        checkout,
        'update-ref',
        '--create-reflog',
        'refs/worktree/topic',
        tip,
      );

      directory = join(common, 'worktrees/checkout/logs/refs/worktree');
    } else if (owner.startsWith('refs/')) {
      await git(from, 'update-ref', '--create-reflog', owner, tip);
      await git(from, 'symbolic-ref', owner, 'refs/heads/missing');
      directory = join(common, 'logs/refs/remotes/origin');
      // rev-parse would resolve refs/remotes/origin/other to this tag
      await git(from, 'tag', 'refs/remotes/origin/other', tip);
    } else
      // a literal shared ref, logged at logs/main-worktree/other
      await git(
        from,
        'update-ref',
        '--create-reflog',
        'main-worktree/other',
        tip,
      );

    await symlink(directory, join(common, 'logs/refs/heads/local'));
    await checkReflogOwner(from, tip, leaf, owner, join(directory, leaf));
  });

test('a folded log name keeps the main worktree HEAD and ignores Git metadata', async (t) => {
  const { checkout, tip } = await merged();
  const logs = join(checkout, '.git/logs');

  if (!(await exists(join(logs, 'head'))))
    t.skip('requires case-insensitive loose reflogs');

  await symlink(logs, join(logs, 'refs/heads/local'));

  await checkReflogOwner(
    checkout,
    tip,
    'head',
    'main-worktree/HEAD',
    join(logs, 'HEAD'),
  );

  await git(checkout, 'branch', 'local/config', tip);

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'local/config', tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'local/config'), '');
});

for (const owner of ['other', 'main-worktree/other', 'other/subdir/topic'])
  test(`a literal shared ref keeps its log at logs/${owner}`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    await git(checkout, 'update-ref', '--create-reflog', owner, tip);
    const logs = join(checkout, '.git/logs');
    const log = join(logs, owner);
    await symlink(dirname(log), join(logs, 'refs/heads/local'));
    await checkReflogOwner(checkout, tip, owner.split('/').at(-1)!, owner, log);
  });

for (const layout of [
  'shared worktree root',
  'remote linked to local',
  'two links outside',
])
  test(`a dangling remote keeps a shared log with ${layout}`, async (t) => {
    const shared = layout === 'shared worktree root';

    const { checkout, launcher, root, tip } = shared
      ? await merged({}, [], true)
      : await merged();

    const from = shared ? launcher : checkout;

    if ((await git(from, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const common = join(from, '.git');
    const logs = join(common, 'logs');
    const local = join(logs, 'refs/heads/local');
    const remote = join(logs, 'refs/remotes/mirror');
    const owner = 'refs/remotes/mirror/topic';

    if (shared) {
      const peer = join(common, 'worktrees/checkout/logs');
      await rename(peer, peer + '-original');
      await symlink(logs, peer);
      await symlink(remote, local);
    } else if (layout === 'remote linked to local') {
      await mkdir(local);
      await symlink(local, remote);
    } else {
      const outside = join(root, 'outside');
      await mkdir(outside);
      await symlink(outside, remote);
      await symlink(outside, local);
    }

    await git(from, 'update-ref', '--create-reflog', owner, tip);
    await git(from, 'symbolic-ref', owner, 'refs/heads/missing');
    await checkReflogOwner(from, tip, 'topic', owner, join(remote, 'topic'));
  });

test('a detached worktree with a raw byte in its ID keeps its HEAD log', async (t) => {
  const { root, checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const side = join(root, 'side');
  await git(checkout, 'worktree', 'add', '--detach', side, tip);
  const worktrees = join(checkout, '.git/worktrees');

  const admin = Buffer.concat([
    Buffer.from(worktrees + '/'),
    Buffer.from([0xff]),
  ]);

  try {
    await rename(join(worktrees, 'side'), admin);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EILSEQ') throw error;

    t.skip('requires a volume that accepts invalid UTF-8 names');
  }

  await writeFile(
    join(side, '.git'),
    Buffer.concat([Buffer.from('gitdir: '), admin, Buffer.from('\n')]),
  );

  assert.equal(await git(side, 'rev-parse', 'HEAD'), tip);
  const logs = Buffer.concat([admin, Buffer.from('/logs')]);
  await symlink(logs, join(checkout, '.git/logs/refs/heads/local'));

  await checkReflogOwner(
    checkout,
    tip,
    'HEAD',
    'worktrees/\\xff/HEAD',
    Buffer.concat([logs, Buffer.from('/HEAD')]),
  );
});

for (const kind of ['listed', 'dangling', 'replacement character'])
  test(`pruning distinguishes a raw byte from U+FFFD for a ${kind} remote`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const common = join(checkout, '.git');
    const remote = Buffer.from('refs/remotes/\xff', 'latin1');
    const directory = Buffer.concat([Buffer.from(common + '/logs/'), remote]);

    try {
      await mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EILSEQ') throw error;

      t.skip('requires a volume that accepts invalid UTF-8 names');
    }

    const ref = Buffer.concat([Buffer.from(common + '/'), remote]);
    await mkdir(ref);

    await writeFile(
      Buffer.concat([ref, Buffer.from('/topic')]),
      kind === 'dangling' ? 'ref: refs/heads/missing\n' : tip + '\n',
    );

    const valid = 'refs/remotes/\ufffd/topic';
    await git(checkout, 'update-ref', '--create-reflog', valid, tip);
    const replacement = kind === 'replacement character';
    const owner = replacement ? valid : 'refs/remotes/\\xff/topic';

    const parent = replacement
      ? Buffer.from(join(common, 'logs', dirname(valid)))
      : directory;

    await symlink(parent, join(common, 'logs/refs/heads/local'));

    await checkReflogOwner(
      checkout,
      tip,
      'topic',
      owner,
      Buffer.concat([parent, Buffer.from('/topic')]),
    );
  });

test('a near-limit composed branch prunes despite a second hard link to its decomposed ref', async (t) => {
  const { checkout, tip, root } = await merged();
  const heads = join(checkout, '.git/refs/heads');

  if (!(await exists(join(heads, 'feat/x')))) t.skip('requires loose refs');

  const available = 1014 - Buffer.byteLength(heads + '/café');
  const prefix = ('b'.repeat(179) + '/').repeat(Math.floor(available / 180));
  const branch = prefix + 'b'.repeat(available % 180) + 'café';
  const ref = 'refs/heads/' + branch;
  await git(checkout, 'config', 'core.precomposeUnicode', 'true');

  await git(
    checkout,
    '-c',
    'core.precomposeUnicode=false',
    'update-ref',
    ref.normalize('NFD'),
    tip,
  );

  const file = join(checkout, '.git', ref);

  if (!(await exists(file)))
    t.skip('requires normalization-insensitive lookup');

  const extra = join(root, 'extra');
  await link(file, extra);

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), branch, tip),
    undefined,
  );

  assert.equal(await exists(file), false);
  assert.equal((await readFile(extra, 'utf8')).trim(), tip);
});

test('a symlink to a ref directory does not own a branch log', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const common = join(checkout, '.git');
  await git(checkout, 'update-ref', 'refs/remotes/mirror/topic', tip);
  await symlink('../mirror', join(common, 'refs/remotes/origin/other'));
  await symlink('../remotes/origin', join(common, 'logs/refs/heads/local'));
  await git(checkout, 'branch', 'local/other', tip);

  assert.equal(
    await deleteDirectBranch(gitIn(checkout), 'local/other', tip),
    undefined,
  );

  assert.equal(await git(checkout, 'branch', '--list', 'local/other'), '');

  assert.equal(
    await git(checkout, 'rev-parse', 'refs/remotes/origin/other/topic'),
    tip,
  );
});

test('a dangling remote below a directory link whose text starts with refs/ keeps its shared log', async (t) => {
  const { checkout, tip } = await merged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
    t.skip('requires loose reflogs');

  const common = join(checkout, '.git');
  const mirror = join(common, 'refs/remotes/refs/mirror');
  await mkdir(mirror, { recursive: true });
  await writeFile(join(mirror, 'topic'), 'ref: refs/heads/missing\n');
  // relative to refs/remotes, so the link is a directory, not a symbolic ref
  await symlink('refs/mirror', join(common, 'refs/remotes/upstream'));
  const logs = join(common, 'logs/refs/remotes/upstream');
  await mkdir(logs, { recursive: true });
  await writeFile(join(logs, 'topic'), `${'0'.repeat(tip.length)} ${tip}\n`);
  await symlink(logs, join(common, 'logs/refs/heads/local'));

  await checkReflogOwner(
    checkout,
    tip,
    'topic',
    'refs/remotes/upstream/topic',
    join(logs, 'topic'),
  );
});

for (const contents of ['a wide object ID', 'an uppercase ref prefix'])
  test(`a malformed loose remote with ${contents} doesn't own a branch log`, async (t) => {
    const { checkout, tip } = await merged();

    if ((await git(checkout, 'rev-parse', '--show-ref-format')) === 'reftable')
      t.skip('requires loose reflogs');

    const common = join(checkout, '.git');
    const local = join(common, 'logs/refs/heads/local');
    await mkdir(local);
    await symlink(local, join(common, 'logs/refs/remotes/mirror'));
    await mkdir(join(common, 'refs/remotes/mirror'));

    await writeFile(
      join(common, 'refs/remotes/mirror/topic'),
      contents === 'a wide object ID'
        ? 'a'.repeat(tip.length === 40 ? 64 : 40) + '\n'
        : 'REF: refs/heads/main\n',
    );

    await git(checkout, 'branch', 'local/topic', tip);

    assert.equal(
      await deleteDirectBranch(gitIn(checkout), 'local/topic', tip),
      undefined,
    );

    assert.equal(await git(checkout, 'branch', '--list', 'local/topic'), '');
  });
