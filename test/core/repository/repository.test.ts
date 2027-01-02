import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, appendFile, mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  RepositoryWatch,
  parseStatus,
  statusSettings,
} from '../../../src/core/repository/repository.js';
import { parsePullRequest } from '../../../src/core/repository/pull-requests.js';
import {
  advanceIdle,
  advanceRead,
  firstRead,
  view,
} from '../../fixtures/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { onChange, until } from '../../fixtures/within.js';
import { identity } from '../../fixtures/git.js';

const execute = promisify(execFile);

async function firstStatus(watch: RepositoryWatch) {
  await onChange(
    watch.subscribe,
    () => watch.snapshot !== undefined,
    'status read',
  );

  assert.equal(watch.snapshot?.branch, 'main');
}

test("Git's status counts staged, modified and untracked entries, and the branch's distance from its upstream", async () => {
  const root = await scratch('witch-repository-');

  const git = (cwd: string, ...args: string[]) =>
    execute('git', [...identity, ...args], {
      cwd,
    });

  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'clone', remote, work);
  await writeFile(join(work, 'a.txt'), 'a\n');
  await writeFile(join(work, 'b.txt'), 'b\n');
  await git(work, 'add', '.');
  await git(work, 'commit', '-m', 'first');
  await git(work, 'push', '-u', 'origin', 'HEAD:main');
  await git(work, 'commit', '--allow-empty', '-m', 'ahead');
  await writeFile(join(work, 'a.txt'), 'changed\n');
  await writeFile(join(work, 'c.txt'), 'c\n');
  await git(work, 'add', 'c.txt');
  await writeFile(join(work, 'b.txt'), 'staged\n');
  await git(work, 'add', 'b.txt');
  await writeFile(join(work, 'b.txt'), 'and modified\n');
  await mkdir(join(work, 'new'));
  await writeFile(join(work, 'new', 'one.txt'), '1');
  await writeFile(join(work, 'new', 'two.txt'), '2');
  const { stdout } = await git(work, 'status', '--porcelain=v2', '--branch');
  const commit = (await git(work, 'rev-parse', 'HEAD')).stdout.trim();

  // b.txt is staged and modified; the new directory is one entry
  assert.deepEqual(parseStatus(stdout), {
    branch: 'main',
    commit,
    upstream: 'origin/main',
    ahead: 1,
    behind: 0,
    staged: 2,
    modified: 2,
    conflicts: 0,
    untracked: 1,
  });
});

test("the watch's status read never runs the repository's fsmonitor command", async () => {
  const root = await scratch('witch-repository-');
  const work = join(root, 'work');
  const marker = join(root, 'ran');
  const monitor = join(root, 'monitor.sh');
  await execute('git', ['init', '--quiet', '-b', 'main', work]);
  await writeFile(monitor, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  await execute('git', ['config', 'core.fsmonitor', monitor], { cwd: work });

  const watch = new RepositoryWatch(work, async (command, args, options) => {
    if (command === 'gh') throw new Error('no pull requests found');

    return execute(command, args, options);
  });

  try {
    await firstStatus(watch);
    await assert.rejects(access(marker), { code: 'ENOENT' });
  } finally {
    watch.close();
  }
});

test.each([true, false])(
  'a partial clone leaves unavailable status out without SSH and keeps rename counts (no-fetch support: %s)',
  async (noFetchSupport) => {
    const root = await scratch('witch-repository-');
    const source = join(root, 'source');
    const work = join(root, 'work');
    const marker = join(root, 'ran');
    const ssh = join(root, 'ssh.sh');
    const contents = 'unchanged\n'.repeat(20);

    const git = (cwd: string, ...args: string[]) =>
      execute('git', [...identity, ...args], {
        cwd,
      });

    await git(root, 'init', '--quiet', '-b', 'main', source);
    await writeFile(join(source, 'a'), contents);
    await git(source, 'add', 'a');
    await git(source, 'commit', '--quiet', '-m', 'source');
    await git(source, 'config', 'uploadpack.allowFilter', 'true');

    await git(
      root,
      'clone',
      '--quiet',
      '--filter=blob:none',
      '--no-checkout',
      pathToFileURL(source).href,
      work,
    );

    await git(work, 'read-tree', 'HEAD');
    await git(work, 'rm', '--cached', 'a');
    await writeFile(join(work, 'b'), `${contents}changed\n`);
    await git(work, 'add', 'b');

    const { stdout: objects } = await git(
      work,
      'rev-list',
      '--objects',
      '--all',
      '--missing=print',
    );

    assert.match(objects, /^\?[0-9a-f]+$/m);

    await writeFile(ssh, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, {
      mode: 0o755,
    });

    await git(
      work,
      'config',
      'remote.origin.url',
      'ssh://example.invalid/source',
    );

    await git(work, 'config', 'core.sshCommand', ssh);
    await git(work, 'config', 'protocol.ssh.allow', 'always');
    let reads = 0;

    const watch = new RepositoryWatch(
      work,
      async (command, args, options) => {
        if (command === 'gh') throw new Error('no pull requests found');

        try {
          return await execute(command, args, {
            ...options,
            env: {
              ...process.env,
              ...options.env,
              // unpatched Git 2.43 ignores the no-fetch setting
              ...(!noFetchSupport && { GIT_NO_LAZY_FETCH: '0' }),
            },
          });
        } finally {
          if (args.includes('status')) reads++;
        }
      },
      undefined,
      { interval: 50 },
    );

    try {
      await until('missing-blob status read', () => reads > 0);
      await assert.rejects(access(marker), { code: 'ENOENT' });
      const unavailable = watch.snapshot;
      assert.equal(unavailable, undefined);
      await git(work, 'hash-object', '-w', join(source, 'a'));
      // delivers the change itself, since FSEvents can drop the event while the disk is busy
      watch['changed']();
      await until('rename status', () => watch.snapshot?.staged === 1);
      assert.equal(watch.snapshot?.branch, 'main');
      assert.equal(watch.snapshot?.modified, 0);
      await assert.rejects(access(marker), { code: 'ENOENT' });
    } finally {
      watch.close();
    }
  },
);

test.each([false, true])(
  'the status environment keeps repository config visible to later reads (local filter: %s)',
  async (localFilter) => {
    const cwd = await scratch('witch-repository-');
    await execute('git', ['init', '--quiet'], { cwd });
    await execute('git', ['config', 'test.source', 'repository'], { cwd });

    if (localFilter)
      await execute('git', ['config', 'filter.probe.clean', 'cat'], { cwd });

    vi.stubEnv('GIT_CONFIG', '/dev/null');

    try {
      const { env, filtersDisabled } = await statusSettings(execute, cwd);
      assert.equal(filtersDisabled, localFilter);

      const { stdout } = await execute(
        'git',
        ['config', '--get', 'test.source'],
        { cwd, env },
      );

      assert.equal(stdout.trim(), 'repository');
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test("the watch's status read runs no filter driver from the repository's config, and keeps the user's own config", async () => {
  const root = await scratch('witch-repository-');
  const work = join(root, 'work');
  const marker = join(root, 'ran');
  const kept = join(root, 'kept');
  const filter = join(root, 'filter.sh');
  const global = join(root, 'global');

  const git = (...args: string[]) =>
    execute('git', [...identity, ...args], {
      cwd: work,
    });

  await execute('git', ['init', '--quiet', '-b', 'main', work]);

  for (const name of ['a', 'b', 'c', 'e'])
    await writeFile(join(work, name), `${name}\n`);

  await git('add', 'a', 'b', 'c', 'e');
  await git('commit', '--quiet', '-m', 'first');
  await writeFile(join(work, 'd'), 'd\n');

  await writeFile(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, {
    mode: 0o755,
  });

  // a `;` outside quotes starts a config comment
  await writeFile(global, `[filter "g"]\n\tclean = "touch '${kept}'; cat"\n`);
  // `-c` would split `x=y`, `(.*)` keeps the empty name, and `.` without the `s` flag stops at U+2028
  await git('config', 'filter.x=y.clean', filter);
  await git('config', 'filter.x=y.required', 'true');
  await git('config', 'filter..clean', filter);
  await git('config', 'filter.p\u2028q.process', filter);
  await mkdir(join(work, '.git', 'info'), { recursive: true });

  await writeFile(
    join(work, '.git', 'info', 'attributes'),
    'a filter=x=y\nb filter=\nc filter=p\u2028q\ne filter=g\n',
  );

  await writeFile(join(work, 'a'), 'x\n');
  const later = new Date(Date.now() + 60_000);

  for (const name of ['a', 'b', 'c', 'e'])
    await utimes(join(work, name), later, later);

  const inherited: Record<string, string> = {
    GIT_CONFIG: '/dev/null',
    GIT_CONFIG_GLOBAL: global,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'status.showUntrackedFiles',
    GIT_CONFIG_VALUE_0: 'no',
  };

  const earlier = Object.fromEntries(
    Object.keys(inherited).map((key) => [key, process.env[key]]),
  );

  Object.assign(process.env, inherited);

  const watch = new RepositoryWatch(work, async (command, args, options) => {
    if (command === 'gh') throw new Error('no pull requests found');

    return execute(command, args, options);
  });

  try {
    await firstStatus(watch);
    await assert.rejects(access(marker), { code: 'ENOENT' });
    await access(kept);
    assert.equal(watch.snapshot?.modified, 1);
    assert.equal(watch.snapshot?.untracked, 0);
  } finally {
    watch.close();

    for (const [key, value] of Object.entries(earlier))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

test("a submodule's own filter driver never runs, and changes inside its work tree don't count", async () => {
  const root = await scratch('witch-repository-');
  const sub = join(root, 'sub');
  const top = join(root, 'top');
  const marker = join(root, 'ran');
  const filter = join(root, 'filter.sh');

  const git = (cwd: string, ...args: string[]) =>
    execute('git', [...identity, '-c', 'protocol.file.allow=always', ...args], {
      cwd,
    });

  await execute('git', ['init', '--quiet', '-b', 'main', sub]);
  await writeFile(join(sub, 's'), 's\n');
  await writeFile(join(sub, 't'), 't\n');
  await git(sub, 'add', 's', 't');
  await git(sub, 'commit', '--quiet', '-m', 'first');
  await execute('git', ['init', '--quiet', '-b', 'main', top]);
  await git(top, 'submodule', '--quiet', 'add', sub, 'sub');
  await git(top, 'commit', '--quiet', '-m', 'sub');

  await writeFile(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, {
    mode: 0o755,
  });

  const modules = join(top, '.git', 'modules', 'sub');

  await execute('git', ['config', 'filter.z.clean', filter], {
    cwd: join(top, 'sub'),
  });

  await mkdir(join(modules, 'info'), { recursive: true });
  await writeFile(join(modules, 'info', 'attributes'), 's filter=z\n');
  const later = new Date(Date.now() + 60_000);
  await utimes(join(top, 'sub', 's'), later, later);
  await writeFile(join(top, 'sub', 't'), 'changed\n');

  const watch = new RepositoryWatch(
    top,
    async (command, args, options) => {
      if (command === 'gh') throw new Error('no pull requests found');

      return execute(command, args, options);
    },
    undefined,
    { interval: 50 },
  );

  try {
    await firstStatus(watch);
    await assert.rejects(access(marker), { code: 'ENOENT' });
    assert.equal(watch.snapshot?.modified, 0);

    // a submodule at another commit still counts, and watchMerges relies on it
    await git(
      join(top, 'sub'),
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'moved',
    );

    await onChange(
      watch.subscribe,
      () => watch.snapshot?.modified === 1,
      'moved submodule',
    );
  } finally {
    watch.close();
  }
});

test("a filter driver whose name isn't valid UTF-8 leaves Git out without running status", async () => {
  const root = await scratch('witch-repository-');
  const work = join(root, 'work');
  const marker = join(root, 'ran');
  const filter = join(root, 'filter.sh');
  await execute('git', ['init', '--quiet', '-b', 'main', work]);
  await writeFile(join(work, 'a'), 'a\n');
  await execute('git', ['add', 'a'], { cwd: work });

  await execute('git', [...identity, 'commit', '--quiet', '-m', 'a'], {
    cwd: work,
  });

  await writeFile(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, {
    mode: 0o755,
  });

  // the default UTF-8 encoding would write `\xff` as C3 BF, which is valid UTF-8
  await appendFile(
    join(work, '.git', 'config'),
    Buffer.from(`[filter "b\xffd"]\n\tclean = ${filter}\n`, 'latin1'),
  );

  await mkdir(join(work, '.git', 'info'), { recursive: true });

  await writeFile(
    join(work, '.git', 'info', 'attributes'),
    Buffer.from('a filter=b\xffd\n', 'latin1'),
  );

  const later = new Date(Date.now() + 60_000);
  await utimes(join(work, 'a'), later, later);
  let listings = 0;
  let statuses = 0;

  const watch = new RepositoryWatch(
    work,
    async (command, args, options) => {
      if (command === 'gh') throw new Error('no pull requests found');

      if (args.includes('config')) listings++;

      if (args.includes('status')) statuses++;

      return execute(command, args, options);
    },
    undefined,
    { interval: 50 },
  );

  try {
    // reads don't overlap, so a second listing means the first read has finished
    await until('second listing', () => listings >= 2);
    assert.equal(statuses, 0);
    assert.equal(watch.snapshot, undefined);
  } finally {
    watch.close();
  }
});

test('a detached head reads as HEAD, and branch.ab and unmerged entries count', () => {
  assert.deepEqual(
    parseStatus(
      [
        '# branch.oid 0123',
        '# branch.head (detached)',
        '# branch.ab +0 -3',
        'u UU N... 100644 100644 100644 100644 a b c conflicted.txt',
        '',
      ].join('\n'),
    ),
    {
      branch: 'HEAD',
      commit: '0123',
      ahead: 0,
      behind: 3,
      staged: 0,
      modified: 0,
      conflicts: 1,
      untracked: 0,
    },
  );
});

test('a failing pull request lists its failed runs with their workflows and its failed statuses, with their details pages', () => {
  const read = (rollup: object[]) =>
    parsePullRequest(view({ state: 'OPEN', statusCheckRollup: rollup }));

  const run = (name: string, conclusion: string, detailsUrl?: string) => ({
    __typename: 'CheckRun',
    name,
    status: 'COMPLETED',
    conclusion,
    detailsUrl,
  });

  assert.deepEqual(
    read([
      run('verify', 'FAILURE', 'https://x.test/job/1'),
      run('lint', 'SUCCESS', 'https://x.test/job/2'),
      run('deploy', 'TIMED_OUT'),
      { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS' },
      {
        __typename: 'StatusContext',
        context: 'external',
        state: 'ERROR',
        targetUrl: 'https://ci.test/3',
      },
      { __typename: 'StatusContext', context: 'pending', state: 'PENDING' },
    ]).failed,
    [
      { name: 'verify', url: 'https://x.test/job/1' },
      { name: 'deploy' },
      { name: 'external', url: 'https://ci.test/3', status: true },
    ],
  );

  assert.deepEqual(
    read([
      { __typename: 'StatusContext', context: 'verify', state: 'FAILURE' },
      run('verify', 'FAILURE', 'https://x.test/job/1'),
    ]).failed,
    [
      { name: 'verify', status: true },
      { name: 'verify', url: 'https://x.test/job/1' },
    ],
  );

  assert.equal(read([run('lint', 'SUCCESS')]).failed, undefined);

  assert.deepEqual(
    read([
      { ...run('build', 'FAILURE'), workflowName: 'CI' },
      { ...run('build', 'FAILURE'), workflowName: '' },
      {
        __typename: 'StatusContext',
        context: 'build',
        state: 'FAILURE',
      },
    ]).failed,
    [
      { name: 'build', workflow: 'CI' },
      { name: 'build', workflow: '' },
      { name: 'build', status: true },
    ],
  );
});

test('a stale status preserves the recorded outcome and names only finished checks still marked unfinished', () => {
  const run = {
    __typename: 'CheckRun',
    status: 'IN_PROGRESS',
    name: 'verify',
    detailsUrl: 'https://ci.test/job/1',
  };

  const read = (...checks: object[]) =>
    parsePullRequest(view({ state: 'OPEN', statusCheckRollup: checks }));

  const finished = { ...run, completedAt: '2026-12-03T20:43:15Z' };
  const success = { ...finished, conclusion: 'SUCCESS' };

  const running = {
    ...run,
    name: 'lint',
    conclusion: '',
    completedAt: '0001-01-01T00:00:00Z',
  };

  const passing = read(success);
  assert.equal(passing.checks, 'passing');
  assert.deepEqual(passing.staleChecks, ['verify']);
  assert.equal(passing.failed, undefined);
  const pending = read(success, running);
  assert.equal(pending.checks, 'pending');
  assert.deepEqual(pending.staleChecks, ['verify']);
  const failing = read({ ...run, conclusion: 'FAILURE' }, running);
  assert.equal(failing.checks, 'failing');
  assert.deepEqual(failing.staleChecks, ['verify']);
  assert.deepEqual(failing.failed, [{ name: 'verify', url: run.detailsUrl }]);
  const unknown = read({ ...finished, conclusion: '' });
  assert.equal(unknown.checks, 'failing');
  assert.deepEqual(unknown.staleChecks, ['verify']);
  assert.equal(unknown.failed, undefined);

  const awaitingConclusion = read({
    ...finished,
    status: 'COMPLETED',
    conclusion: null,
  });

  assert.equal(awaitingConclusion.checks, 'failing');
  assert.equal(awaitingConclusion.failed, undefined);
  assert.equal(awaitingConclusion.staleChecks, undefined);

  assert.equal(
    read({ ...success, status: 'COMPLETED' }).staleChecks,
    undefined,
  );
});

test("a pull request's check rollup distinguishes no checks, running checks and completed checks, and only an open one carries its mergeability", () => {
  const checks = (rollup: object[]) =>
    parsePullRequest(view({ state: 'OPEN', statusCheckRollup: rollup })).checks;

  const done = (conclusion: string) => ({
    __typename: 'CheckRun',
    name: conclusion.toLowerCase(),
    status: 'COMPLETED',
    conclusion,
  });

  assert.equal(checks([]), 'none');
  assert.equal(checks([done('SUCCESS'), done('SKIPPED')]), 'passing');

  assert.equal(
    checks([
      done('SUCCESS'),
      { __typename: 'CheckRun', name: 'running', status: 'IN_PROGRESS' },
    ]),
    'pending',
  );

  assert.equal(
    checks([
      done('FAILURE'),
      {
        __typename: 'CheckRun',
        name: 'queued',
        status: 'QUEUED',
        conclusion: null,
      },
    ]),
    'failing',
  );

  assert.equal(
    checks([{ __typename: 'StatusContext', context: 'ci', state: 'ERROR' }]),
    'failing',
  );

  assert.equal(
    checks([{ __typename: 'StatusContext', context: 'ci', state: 'EXPECTED' }]),
    'pending',
  );

  assert.equal(
    parsePullRequest(
      view({ state: 'OPEN', statusCheckRollup: [], mergeable: 'CONFLICTING' }),
    ).mergeable,
    'CONFLICTING',
  );

  assert.deepEqual(
    parsePullRequest(
      view({
        state: 'MERGED',
        statusCheckRollup: [],
        mergeCommit: { oid: 'b'.repeat(40) },
        mergedAt: '2026-11-05T04:02:04Z',
      }),
    ),
    {
      number: 4,
      url: 'https://x.test/4',
      state: 'MERGED',
      branch: 'feat/x',
      commit: 'a1b2c3',
      base: 'develop',
      mergeCommit: 'b'.repeat(40),
      mergedAt: '2026-11-05T04:02:04Z',
    },
  );
});

const passed = { __typename: 'StatusContext', context: 'ci', state: 'SUCCESS' };

const blockedView = {
  state: 'OPEN',
  mergeStateStatus: 'BLOCKED',
  reviewDecision: '',
  isDraft: false,
  statusCheckRollup: [passed],
};

test('a blocked merge with passing checks and no awaited review is blocked', () => {
  assert.equal(parsePullRequest(view(blockedView)).blocked, true);
});

test.each([
  {
    name: 'a pending check',
    fields: {
      statusCheckRollup: [
        passed,
        { __typename: 'StatusContext', context: 'build', state: 'PENDING' },
      ],
    },
  },
  {
    name: 'a failed check',
    fields: {
      statusCheckRollup: [
        passed,
        { __typename: 'StatusContext', context: 'build', state: 'FAILURE' },
      ],
    },
  },
  { name: 'an empty rollup', fields: { statusCheckRollup: [] } },
  { name: 'required review', fields: { reviewDecision: 'REVIEW_REQUIRED' } },
  {
    name: 'requested changes',
    fields: { reviewDecision: 'CHANGES_REQUESTED' },
  },
  { name: 'a draft', fields: { isDraft: true } },
  ...[
    { isDraft: true },
    { reviewDecision: 'REVIEW_REQUIRED' },
    { reviewDecision: 'CHANGES_REQUESTED' },
    { statusCheckRollup: [] },
  ].map((fields) => ({
    name: `an uncomputed merge state and ${JSON.stringify(fields)}`,
    fields: { ...fields, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
  })),
  { name: 'a conflict', fields: { mergeable: 'CONFLICTING' } },
  { name: 'a clean merge state', fields: { mergeStateStatus: 'CLEAN' } },
  {
    name: 'an unrecognized merge state',
    fields: { mergeStateStatus: 'NEW_STATE' },
  },
])('a merge is confirmed not blocked with $name', ({ fields }) => {
  assert.equal(
    parsePullRequest(view({ ...blockedView, ...fields })).blocked,
    false,
  );
});

test.each([
  { name: 'uncomputed mergeability', fields: { mergeable: 'UNKNOWN' } },
  {
    name: 'an uncomputed merge state',
    fields: { mergeStateStatus: 'UNKNOWN' },
  },
  {
    name: 'a view without the new fields',
    fields: {
      mergeStateStatus: undefined,
      reviewDecision: undefined,
      isDraft: undefined,
    },
  },
])('blocked stays unset with $name', ({ fields }) => {
  assert.equal(
    parsePullRequest(view({ ...blockedView, ...fields })).blocked,
    undefined,
  );
});

test.each<{
  name: string;
  expected: 'none' | 'pending';
  headWorkflow?: boolean;
  baseWorkflow?: boolean;
  baseChecks?: boolean;
  protection?: boolean;
  rules?: { type: string }[][];
  failure?: 'graphql' | 'branch' | 'rules' | 'confirmation';
  moved?: 'head' | 'base' | 'late-head' | 'late-base';
}>([
  { name: 'no workflow files or required checks', expected: 'none' },
  {
    name: 'a workflow added on the head',
    expected: 'pending',
    headWorkflow: true,
  },
  { name: 'a workflow on the base', expected: 'pending', baseWorkflow: true },
  {
    name: 'checks reported on the base without workflows',
    expected: 'pending',
    baseChecks: true,
  },
  {
    name: 'classic required checks visible to a reader',
    expected: 'pending',
    protection: true,
  },
  {
    name: 'required code scanning',
    expected: 'pending',
    rules: [[{ type: 'code_scanning' }]],
  },
  {
    name: 'required checks on a later rules page',
    expected: 'pending',
    rules: [[{ type: 'pull_request' }], [{ type: 'required_status_checks' }]],
  },
  {
    name: 'required workflows',
    expected: 'pending',
    rules: [[{ type: 'workflows' }]],
  },
  {
    name: 'automatic Copilot reviews',
    expected: 'pending',
    rules: [[{ type: 'copilot_code_review' }]],
  },
  {
    name: 'unrelated rules',
    expected: 'none',
    rules: [[{ type: 'pull_request' }]],
  },
  {
    name: 'unavailable workflow configuration',
    expected: 'pending',
    failure: 'graphql',
  },
  { name: 'unavailable rules', expected: 'pending', failure: 'rules' },
  {
    name: 'unavailable branch protection',
    expected: 'pending',
    failure: 'branch',
  },
  { name: 'a changed head', expected: 'pending', moved: 'head' },
  { name: 'a changed base', expected: 'pending', moved: 'base' },
  {
    name: 'a head changed during the REST reads',
    expected: 'pending',
    moved: 'late-head',
  },
  {
    name: 'a base changed during the REST reads',
    expected: 'pending',
    moved: 'late-base',
  },
  {
    name: 'an unavailable final confirmation',
    expected: 'pending',
    failure: 'confirmation',
  },
])(
  'an empty rollup with $name shows $expected',
  async ({
    expected,
    headWorkflow,
    baseWorkflow,
    baseChecks,
    protection,
    rules = [[]],
    failure,
    moved,
  }) => {
    const calls: string[][] = [];
    let rulesRead = false;
    let confirmation: string[] | undefined;

    const workflow = {
      __typename: 'Tree',
      entries: [{ name: 'ci.yml', type: 'blob' }],
    };

    const watch = new RepositoryWatch('/work', async (command, args) => {
      if (command === 'git') return { stdout: '# branch.head feat/x\n' };

      if (args[0] === 'pr' && args[2] !== '--json') {
        confirmation = args;

        if (failure === 'confirmation') throw new Error('unavailable');

        return {
          stdout: JSON.stringify({
            headRefOid:
              rulesRead && moved === 'late-head' ? 'new-head' : 'a1b2c3',
            baseRefName:
              rulesRead && moved === 'late-base'
                ? 'different-base'
                : 'release/next',
          }),
        };
      }

      if (args[0] === 'pr')
        return {
          stdout: view({
            state: 'OPEN',
            url: 'https://github.example/owner/repo/pull/4',
            baseRefName: 'release/next',
            statusCheckRollup: [],
          }),
        };

      calls.push(args);
      const graphql = args.includes('graphql');
      const branch = args[3]?.startsWith('repos/owner/repo/branches/');

      if (failure === (graphql ? 'graphql' : branch ? 'branch' : 'rules'))
        throw new Error('unavailable');

      if (branch)
        return {
          stdout: JSON.stringify({
            protection: {
              required_status_checks: {
                contexts: protection ? ['external-ci'] : [],
              },
            },
          }),
        };

      if (!graphql) rulesRead = true;

      return {
        stdout: JSON.stringify(
          graphql
            ? {
                data: {
                  repository: {
                    object: baseWorkflow ? workflow : null,
                    pullRequest: {
                      headRefOid: moved === 'head' ? 'new-head' : 'a1b2c3',
                      baseRefName:
                        moved === 'base' ? 'different-base' : 'release/next',
                      baseRef: {
                        target: {
                          statusCheckRollup: baseChecks
                            ? { contexts: { totalCount: 1 } }
                            : null,
                        },
                      },
                      headRepository: {
                        object: headWorkflow
                          ? workflow
                          : {
                              __typename: 'Tree',
                              entries: [{ name: '.gitkeep', type: 'blob' }],
                            },
                      },
                    },
                  },
                },
              }
            : rules,
        ),
      };
    });

    try {
      await until('pull request checks', () => !!watch.snapshot?.pullRequest);
      assert.equal(watch.snapshot?.pullRequest?.checks, expected);
      assert.equal(watch.snapshot?.pullRequest?.commit, 'a1b2c3');
      assert.equal(watch.snapshot?.pullRequest?.base, 'release/next');
      assert.ok(calls[0]?.includes('head=a1b2c3:.github/workflows'));

      assert.ok(
        calls[0]?.includes('base=refs/heads/release/next:.github/workflows'),
      );

      assert.ok(calls[0]?.includes('owner=owner'));
      assert.ok(calls[0]?.includes('name=repo'));
      assert.ok(calls[0]?.includes('number=4'));

      for (const args of calls)
        assert.deepEqual(args.slice(0, 3), [
          'api',
          '--hostname',
          'github.example',
        ]);

      if (calls.length > 1)
        assert.deepEqual(calls[1]?.slice(3), [
          'repos/owner/repo/branches/release%2Fnext',
        ]);

      if (calls.length > 2)
        assert.deepEqual(calls[2]?.slice(3), [
          'repos/owner/repo/rules/branches/release%2Fnext?per_page=100',
          '--paginate',
          '--slurp',
        ]);

      if (
        expected === 'none' ||
        moved?.startsWith('late-') ||
        failure === 'confirmation'
      )
        assert.deepEqual(confirmation, [
          'pr',
          'view',
          'https://github.example/owner/repo/pull/4',
          '--json',
          'headRefOid,baseRefName',
        ]);
    } finally {
      watch.close();
    }
  },
);

test('reported checks skip configuration reads and replace a previous no-check state', async () => {
  let rollup: object[] = [];
  let configurationReads = 0;

  const watch = new RepositoryWatch(
    '/work',
    async (command, args) => {
      if (command === 'git') return { stdout: '# branch.head feat/x\n' };

      if (args[0] === 'pr')
        return {
          stdout: view({
            state: 'OPEN',
            url: 'https://github.com/owner/repo/pull/4',
            statusCheckRollup: rollup,
          }),
        };

      configurationReads++;

      if (args[3]?.startsWith('repos/owner/repo/branches/'))
        return {
          stdout: JSON.stringify({
            protection: { required_status_checks: { contexts: [] } },
          }),
        };

      return {
        stdout: JSON.stringify(
          args.includes('graphql')
            ? {
                data: {
                  repository: {
                    object: null,
                    pullRequest: {
                      headRefOid: 'a1b2c3',
                      baseRefName: 'develop',
                      baseRef: { target: { statusCheckRollup: null } },
                      headRepository: { object: null },
                    },
                  },
                },
              }
            : [[]],
        ),
      };
    },
    undefined,
    { interval: 5 },
  );

  try {
    await until(
      'no checks',
      () => watch.snapshot?.pullRequest?.checks === 'none',
    );

    assert.equal(configurationReads, 3);
    rollup = [{ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS' }];
    watch.refreshPullRequest();

    await until(
      'running check',
      () => watch.snapshot?.pullRequest?.checks === 'pending',
    );

    assert.equal(configurationReads, 3);

    rollup = [
      {
        __typename: 'CheckRun',
        name: 'ci',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
      },
    ];

    watch.refreshPullRequest();

    await until(
      'failed check',
      () => watch.snapshot?.pullRequest?.checks === 'failing',
    );

    assert.deepEqual(watch.snapshot?.pullRequest?.failed, [{ name: 'ci' }]);
    assert.equal(configurationReads, 3);
  } finally {
    watch.close();
  }
});

test('the watch reads the pull request once per branch, again when the branch changes or 90 seconds pass, and publishes only changes', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let branch = 'main';
  const reads: string[] = [];
  const named: string[] = [];
  let fields: string | undefined;

  const watch = new RepositoryWatch('/work', async (command, args) => {
    if (command === 'gh') {
      // a branch left with no pull request of its own is read once by name
      if (args[2] === '--json') reads.push(branch);
      else named.push(args[2]!);

      fields = args.at(-1);
    }

    return {
      stdout:
        command === 'gh'
          ? view({ state: 'OPEN', statusCheckRollup: [] })
          : `# branch.head ${branch}\n`,
    };
  });

  let published = 0;
  watch.subscribe(() => published++);

  try {
    await firstRead(watch);
    assert.equal(watch.snapshot?.pullRequest?.number, 4);
    assert.equal(watch.snapshot?.pullRequest?.checks, 'pending');

    assert.match(
      fields ?? '',
      /,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,isDraft,mergedAt,mergeCommit$/,
    );

    const settled = published;
    await advanceIdle();
    assert.equal(published, settled);
    branch = 'feat/x';
    await advanceRead(watch);
    await until('the read by name', () => named.length === 1);
    assert.equal(watch.snapshot?.branch, 'feat/x');
    assert.deepEqual(reads, ['main', 'feat/x']);
    assert.deepEqual(named, ['main']);
    await advanceIdle(85_000);
    assert.deepEqual(reads, ['main', 'feat/x']);
    await advanceRead(watch);
    assert.deepEqual(reads, ['main', 'feat/x', 'feat/x']);
    assert.deepEqual(named, ['main']);
  } finally {
    watch.close();
  }
});

test('a failed git read leaves Git out, and a failed gh read leaves the pull request out until the next read 90 seconds on', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let repository = false;
  let reads = 0;

  const watch = new RepositoryWatch('/work', async (command) => {
    if (command === 'gh') {
      reads++;

      throw new Error('no pull requests found for branch "main"');
    }

    if (!repository) throw new Error('fatal: not a git repository');

    return { stdout: '# branch.head main\n' };
  });

  try {
    await setImmediate();
    assert.equal(watch.snapshot?.branch, undefined);
    repository = true;
    await vi.advanceTimersByTimeAsync(5000);
    await until('the branch', () => watch.snapshot?.branch === 'main');
    assert.equal(watch.snapshot?.pullRequest, undefined);
    assert.equal(reads, 1);
    await advanceIdle(85_000);
    assert.equal(reads, 1);
    await vi.advanceTimersByTimeAsync(5000);
    await until('the second read', () => reads === 2);
    repository = false;
    await vi.advanceTimersByTimeAsync(5000);
    await until('Git left out', () => watch.snapshot?.branch === undefined);
  } finally {
    watch.close();
  }
});

test('a read still running skips the next ticks, and a pull request read for a branch left meanwhile is dropped', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let branch = 'main';
  const git: PromiseWithResolvers<{ stdout: string }>[] = [];
  const gh: PromiseWithResolvers<{ stdout: string }>[] = [];
  const selectors: string[] = [];

  const watch = new RepositoryWatch('/work', (command, args) => {
    // no branch has a push remote
    if (args[0] === 'config' || args[0] === 'for-each-ref')
      return Promise.resolve({ stdout: '' });

    const read = Promise.withResolvers<{ stdout: string }>();
    (command === 'gh' ? gh : git).push(read);

    if (command === 'gh') selectors.push(args[2]!);

    return read.promise;
  });

  try {
    vi.advanceTimersByTime(5000);
    vi.advanceTimersByTime(5000);
    await until('the status read', () => git.length > 0);
    assert.equal(git.length, 1);
    git[0]!.resolve({ stdout: `# branch.head ${branch}\n` });
    await until('the first branch', () => watch.snapshot?.branch === 'main');
    assert.equal(gh.length, 1);
    branch = 'feat/x';

    for (let tick = 0; tick < 3; tick++) {
      const before = git.length;
      await vi.advanceTimersByTimeAsync(5000);
      await until('the status read', () => git.length > before);
      git.at(-1)!.resolve({ stdout: `# branch.head ${branch}\n` });
    }

    await until('the new branch', () => watch.snapshot?.branch === 'feat/x');
    await setImmediate();
    assert.equal(watch.snapshot?.branch, 'feat/x');
    // the branch's own read is still running, and leaving main reads main's pull request by name
    assert.deepEqual(selectors, ['--json', 'main']);
    gh[0]!.resolve({ stdout: view({ state: 'OPEN', statusCheckRollup: [] }) });
    await firstRead(watch);
    assert.equal(watch.snapshot?.pullRequest, undefined);
  } finally {
    watch.close();
  }
});
