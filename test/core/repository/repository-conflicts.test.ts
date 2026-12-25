import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import {
  RepositoryWatch,
  parseStatus,
  pullRequestForStatus,
} from '../../../src/core/repository/repository.js';
import type { Run } from '../../../src/core/repository/repository.js';
import {
  advanceIdle,
  advanceRead,
  firstRead,
  view,
} from '../../fixtures/repository.js';
import { onChange, until } from '../../fixtures/within.js';

/** a watch on `main` whose pull request reads answer with `answer`, recording each tip lookup's arguments. */
function conflictWatch(options: {
  answer: () => object | Error;
  tip?: () => string | Error;
  branch?: () => string;
  project?: () => Promise<string>;
}) {
  const reads = { pr: 0, tips: [] as string[][] };

  const watch = new RepositoryWatch(
    '/work',
    async (command, args) => {
      if (command !== 'gh')
        return { stdout: `# branch.head ${options.branch?.() ?? 'main'}\n` };

      if (args.includes('graphql'))
        throw new Error('configuration unavailable');

      if (args[0] === 'api') {
        reads.tips.push(args);
        const tip = options.tip?.() ?? 'f00';

        if (tip instanceof Error) throw tip;

        return { stdout: `${tip}\n` };
      }

      reads.pr++;
      const answer = options.answer();

      if (answer instanceof Error) throw answer;

      return {
        stdout: view({
          url: 'https://github.com/o/r/pull/4',
          state: 'OPEN',
          statusCheckRollup: [],
          ...answer,
        }),
      };
    },
    options.project,
  );

  return { watch, reads };
}

const older = { sha: 'c1', parents: ['c0'] };

test.for([
  [
    'the tip of the base branch is on it',
    'c0',
    { behind: 0, ahead: 0, commits: [] },
    true,
  ],
  [
    'an older tip that first parents reach is on the base branch',
    'c0',
    {
      behind: 0,
      ahead: 3,
      commits: [
        { sha: 't1', parents: ['p'] },
        older,
        { sha: 'm2', parents: ['c1', 't1'] },
      ],
    },
    true,
  ],
  [
    'a topic tip that only a second parent reaches is not on the base branch',
    't0',
    {
      behind: 0,
      ahead: 2,
      commits: [
        { sha: 'c0', parents: ['p'] },
        { sha: 'm1', parents: ['c0', 't0'] },
      ],
    },
    false,
  ],
  [
    'a commit with history the base lacks is not on the base branch',
    'c0',
    { behind: 1, ahead: 1, commits: [older] },
    false,
  ],
] as const)('%s', async ([, commit, comparison, expected], t) => {
  const { watch, reads } = conflictWatch({
    answer: () => ({}),
    tip: () => JSON.stringify(comparison),
  });

  t.onTestFinished(() => watch.close());

  assert.equal(
    await watch.onBase(
      { url: 'https://github.com/o/r/pull/4', base: 'release/next' },
      commit,
      new AbortController().signal,
    ),
    expected,
  );

  assert.deepEqual(
    reads.tips.map((args) => args.slice(0, 4)),
    [
      [
        'api',
        '--hostname',
        'github.com',
        `repos/o/r/compare/${commit}...heads/release%2Fnext`,
      ],
    ],
  );
});

test.for([
  [
    'a failed base branch comparison',
    () => new Error('gh failed'),
    /gh failed/,
  ],
  [
    'a comparison that returns fewer commits than the base is ahead',
    () => JSON.stringify({ behind: 0, ahead: 2, commits: [older] }),
    /GitHub returned 1 of the 2 commits main has past c0\./,
  ],
] as const)('%s rejects', async ([, tip, reason], t) => {
  const { watch } = conflictWatch({ answer: () => ({}), tip });
  t.onTestFinished(() => watch.close());

  await assert.rejects(
    watch.onBase(
      { url: 'https://github.com/o/r/pull/4', base: 'main' },
      'c0',
      new AbortController().signal,
    ),
    reason,
  );
});

test('an inconclusive read preserves the conflict and its base tip, and a mergeable or closed read clears them', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let answer: object | Error = { mergeable: 'CONFLICTING' };
  let tip: string | Error = 'f00';

  const { watch, reads } = conflictWatch({
    answer: () => answer,
    tip: () => tip,
  });

  // a function, so an assertion that it's unset doesn't narrow later reads
  const conflict = () => watch.snapshot?.conflict;

  const read = async (next: object | Error) => {
    answer = next;
    watch.refreshPullRequest();
    await advanceRead(watch);
  };

  try {
    await firstRead(watch);

    assert.deepEqual(reads.tips, [
      [
        'api',
        '--hostname',
        'github.com',
        'repos/o/r/commits/heads/develop',
        '--jq',
        '.sha',
      ],
    ]);

    assert.equal(conflict()?.baseTip, 'f00');
    assert.equal(conflict()?.pullRequest.commit, 'a1b2c3');
    await read({ mergeable: 'UNKNOWN' });
    assert.equal(watch.snapshot?.pullRequest?.mergeable, 'UNKNOWN');
    assert.equal(conflict()?.baseTip, 'f00');
    await read(new Error('network'));
    assert.equal(watch.snapshot?.pullRequest, undefined);
    assert.equal(conflict()?.baseTip, 'f00');
    await read({ mergeable: 'UNKNOWN' });
    assert.equal(conflict()?.baseTip, 'f00');
    assert.equal(reads.tips.length, 1);
    await read({ mergeable: 'UNKNOWN', headRefOid: 'd4e5f6' });
    assert.equal(conflict()?.pullRequest.commit, 'a1b2c3', 'a pushed head');
    tip = new Error('not found');
    await read({ mergeable: 'CONFLICTING' });
    assert.ok(conflict());
    assert.equal(conflict()?.baseTip, undefined);
    await read({ mergeable: 'UNKNOWN', baseRefName: 'main' });
    assert.equal(conflict()?.pullRequest.base, 'develop', 'a new base');
    await read({ mergeable: 'MERGEABLE' });
    assert.equal(conflict(), undefined);
    await read({ mergeable: 'CONFLICTING' });
    await read({ state: 'MERGED' });
    assert.equal(conflict(), undefined);
    assert.equal(reads.tips.length, 3);
  } finally {
    watch.close();
  }
});

test('the base tip lookup names a branch, with a # in its name encoded', async (t) => {
  const { watch, reads } = conflictWatch({
    answer: () => ({ mergeable: 'CONFLICTING', baseRefName: 'release#next' }),
  });

  t.onTestFinished(() => watch.close());
  await firstRead(watch);

  assert.deepEqual(
    reads.tips.map((args) => args[3]),
    ['repos/o/r/commits/heads/release%23next'],
  );
});

test('confirmed absence clears the branch conflict and reveals the followed pull request', async (t) => {
  let branch = 'feat/x';

  let answer: object | Error = {
    mergeStateStatus: 'BLOCKED',
    reviewDecision: '',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'StatusContext', context: 'ci', state: 'SUCCESS' },
    ],
  };

  const { watch } = conflictWatch({
    branch: () => branch,
    answer: () => answer,
  });

  t.onTestFinished(() => watch.close());
  await watch.readPullRequest();
  const previous = watch.snapshot?.pullRequest;
  assert.ok(previous?.blocked);
  branch = 'feat/y';

  const current = {
    number: 5,
    url: 'https://github.com/o/r/pull/5',
    headRefName: branch,
  };

  answer = { ...current, mergeable: 'CONFLICTING' };
  await watch.readPullRequest();
  assert.equal(watch.snapshot?.conflict?.pullRequest.number, 5);
  answer = new Error('no pull requests found for branch "feat/y"');
  await watch.readPullRequest();
  assert.equal(watch.snapshot?.pullRequestAbsent, true);
  assert.equal(watch.snapshot?.conflict, undefined);
  assert.deepEqual(pullRequestForStatus(watch.snapshot), previous);
  answer = { ...current, mergeable: 'UNKNOWN' };
  await watch.readPullRequest();
  assert.equal(watch.snapshot?.conflict, undefined);
});

test("a branch switch before gh looks up the pull request cannot clear the original branch's conflict", async (t) => {
  let branch = 'feat/x';
  let leave = false;
  let mergeable = 'CONFLICTING';

  const { watch } = conflictWatch({
    branch: () => branch,
    project: async () => {
      if (leave) branch = 'feat/y';

      return 'project';
    },
    answer: () =>
      branch === 'feat/y'
        ? new Error('no pull requests found for branch "feat/y"')
        : { mergeable },
  });

  t.onTestFinished(() => watch.close());
  const absent: string[] = [];

  t.onTestFinished(
    watch.subscribe(() => {
      if (watch.snapshot?.pullRequestAbsent) absent.push(watch.snapshot.branch);
    }),
  );

  await watch.readPullRequest();
  const conflict = watch.snapshot?.conflict;
  assert.ok(conflict);
  leave = true;
  await watch.readPullRequest();

  await onChange(
    watch.subscribe,
    () => !!watch.snapshot?.pullRequestAbsent,
    t.signal,
  );

  assert.deepEqual(absent, ['feat/y']);
  leave = false;
  branch = 'feat/x';
  mergeable = 'UNKNOWN';
  await watch.readPullRequest();
  assert.deepEqual(watch.snapshot?.conflict, conflict);
});

test('an uncomputed mergeability is read again after 10 seconds, while a status read in between keeps a conflict', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let answer: object = { mergeable: 'CONFLICTING' };
  const { watch, reads } = conflictWatch({ answer: () => answer });

  try {
    await firstRead(watch);
    answer = { mergeable: 'UNKNOWN' };
    watch.refreshPullRequest();
    await advanceRead(watch);
    assert.equal(reads.pr, 2);
    await advanceIdle();
    assert.equal(reads.pr, 2);
    assert.ok(watch.snapshot?.conflict);
    await advanceRead(watch);
    assert.equal(reads.pr, 3);
  } finally {
    watch.close();
  }
});

test('another local branch leaves a conflict out of the snapshot, and a read for another project leaves it in place', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let branch = 'main';
  let answer: object | Error = { mergeable: 'CONFLICTING' };
  let project = 'a';
  let asked = 0;

  const { watch } = conflictWatch({
    answer: () => answer,
    branch: () => branch,
    // the second call checks the project hasn't changed while gh ran
    project: async () => (asked++ % 2 ? project : 'a'),
  });

  try {
    await firstRead(watch);
    assert.ok(watch.snapshot?.conflict);
    project = 'b';
    answer = { mergeable: 'MERGEABLE' };
    watch.refreshPullRequest();
    await advanceRead(watch);
    assert.ok(watch.snapshot?.conflict);
    project = 'a';
    answer = new Error('no pull requests found');
    branch = 'feat/y';
    await advanceRead(watch);
    assert.equal(watch.snapshot?.branch, 'feat/y');
    assert.equal(watch.snapshot?.conflict, undefined);
  } finally {
    watch.close();
  }
});

test('a refresh asked for while a pull request read runs reads again once it ends', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  const gh: PromiseWithResolvers<{ stdout: string }>[] = [];

  const watch = new RepositoryWatch('/work', (command) => {
    if (command !== 'gh')
      return Promise.resolve({ stdout: '# branch.head main\n' });

    const read = Promise.withResolvers<{ stdout: string }>();
    gh.push(read);

    return read.promise;
  });

  try {
    await until('the first read', () => gh.length === 1);
    watch.refreshPullRequest();
    await advanceIdle();
    assert.equal(gh.length, 1);
    gh[0]!.resolve({ stdout: view({ state: 'OPEN', statusCheckRollup: [] }) });
    await firstRead(watch);
    await vi.advanceTimersByTimeAsync(5000);
    await until('the second read', () => gh.length === 2);
  } finally {
    watch.close();
  }
});

test('a detached head reads no pull request', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  const calls: Parameters<Run>[] = [];

  const watch = new RepositoryWatch('/work', async (...args) => {
    calls.push(args);

    return { stdout: '# branch.head (detached)\n' };
  });

  const statuses = () => calls.filter(([, args]) => args.includes('status'));

  try {
    await until('the first status', () => statuses().length === 1);
    await vi.advanceTimersByTimeAsync(5000);
    await until('the second status', () => statuses().length === 2);
    await setImmediate();
    assert.equal(watch.snapshot?.branch, 'HEAD');
    assert.equal(calls.length, 5);

    for (const [command, args, { cwd, timeout, env }] of calls) {
      assert.equal(command, 'git');
      assert.equal(cwd, '/work');
      assert.equal(timeout, 10_000);

      assert.deepEqual(
        args,
        args.includes('status')
          ? [
              '-c',
              'core.fsmonitor=false',
              '--no-optional-locks',
              'status',
              '--porcelain=v2',
              '--branch',
              '--ignore-submodules=dirty',
            ]
          : args[0] === 'rev-parse'
            ? [
                'rev-parse',
                '--verify',
                '--quiet',
                '--symbolic-full-name',
                '@{-1}',
              ]
            : ['config', '-z', '--name-only', '--show-scope', '--list'],
      );

      if (args.includes('status')) {
        assert.equal(env?.GIT_NO_LAZY_FETCH, '1');
        assert.equal(env?.GIT_ALLOW_PROTOCOL, '');
      }
    }

    assert.equal(statuses().length, 2);
    assert.equal(calls.filter(([, args]) => args[0] === 'rev-parse').length, 1);
  } finally {
    watch.close();
  }
});

test('a cached pull request keeps its observed project until a fresh scoped read', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let project = 'project-a';

  const watch = new RepositoryWatch(
    '/work',
    async (command) => ({
      stdout:
        command === 'gh' ? view({ state: 'MERGED' }) : '# branch.head feat/x\n',
    }),
    async () => project,
  );

  try {
    await until(
      'initial scoped observation',
      () => watch.snapshot?.pullRequestProject === 'project-a',
    );

    project = 'project-b';
    await advanceIdle();
    assert.equal(watch.snapshot?.pullRequestProject, 'project-a');
    await vi.advanceTimersByTimeAsync(85_000);

    await until(
      'fresh scoped observation',
      () => watch.snapshot?.pullRequestProject === 'project-b',
    );

    assert.equal(watch.snapshot?.pullRequest?.state, 'MERGED');
  } finally {
    watch.close();
  }
});

test('a project change during a pull request read invalidates the observation', async () => {
  let project = 'project-a';
  let scopeReads = 0;

  const watch = new RepositoryWatch(
    '/work',
    async (command) => {
      if (command === 'git') return { stdout: '# branch.head feat/x\n' };

      project = 'project-b';

      return { stdout: view({ state: 'MERGED' }) };
    },
    async () => {
      scopeReads++;

      return project;
    },
  );

  try {
    await until('scope recheck', () => scopeReads === 2);
    await setImmediate();
    assert.equal(watch.snapshot?.pullRequest, undefined);
  } finally {
    watch.close();
  }
});

test('head and upstream status changes refresh the pull request, while file edits keep its cache', async (t) => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let commit = 'a1b2c3',
    ahead = 0,
    upstream = 'origin/feat/x',
    dirty = false;

  let reads = 0;
  let statuses = 0;

  const watch = new RepositoryWatch('/work', async (command, args) => {
    if (command === 'gh') {
      reads++;

      return { stdout: view({ state: 'OPEN', headRefOid: commit }) };
    }

    if (args.includes('status')) statuses++;

    return {
      stdout: `# branch.head feat/x\n# branch.oid ${commit}\n# branch.upstream ${upstream}\n# branch.ab +${ahead} -0\n${dirty ? '? file.txt\n' : ''}`,
    };
  });

  t.onTestFinished(() => watch.close());

  await until(
    'initial pull request',
    () => reads === 1 && !!watch.snapshot?.pullRequest,
  );

  const step = async () => {
    const before = statuses;
    await vi.advanceTimersByTimeAsync(5000);
    await until('the status read', () => statuses > before);
    await setImmediate();
  };

  dirty = true;
  await step();
  assert.equal(watch.snapshot?.untracked, 1);
  assert.equal(reads, 1);
  commit = 'd4e5f6';
  ahead = 1;
  await step();
  assert.equal(watch.snapshot?.pullRequest?.commit, 'd4e5f6');
  assert.equal(reads, 2);
  ahead = 0;
  await step();
  assert.equal(watch.snapshot?.ahead, 0);
  assert.equal(reads, 3, 'pushing the already observed commit');
  upstream = 'other/feat/x';
  await step();
  assert.equal(watch.snapshot?.upstream, 'other/feat/x');
  assert.equal(reads, 4);
  await step();
  assert.equal(reads, 4, 'unchanged status');

  assert.equal(
    parseStatus('# branch.head new\n# branch.oid (initial)\n').commit,
    undefined,
  );
});

test('an awaited admission refresh reads after an older request and publishes before it resolves', async (t) => {
  const pending = Promise.withResolvers<{ stdout: string }>();
  let reads = 0;

  const watch = new RepositoryWatch('/work', async (command) => {
    if (command !== 'gh')
      return { stdout: '# branch.head feat/x\n# branch.oid a1b2c3\n' };

    if (++reads === 1) return pending.promise;

    return { stdout: view({ state: 'OPEN', mergeable: 'MERGEABLE' }) };
  });

  t.onTestFinished(() => watch.close());
  await until('old read', () => reads === 1);
  let finished = false;

  const fresh = watch.readPullRequest().then(() => {
    finished = true;
  });

  await setImmediate();
  assert.equal(finished, false);
  assert.equal(reads, 1);
  pending.resolve({ stdout: view({ state: 'OPEN', mergeable: 'UNKNOWN' }) });
  await fresh;
  assert.equal(reads, 2);
  assert.equal(watch.snapshot?.pullRequest?.mergeable, 'MERGEABLE');
  assert.equal(watch.snapshot?.commit, 'a1b2c3');
});

test('an awaited refresh retains a confirmed conflict on failure or UNKNOWN without retaining repair eligibility', async (t) => {
  let answer: object | Error = { mergeable: 'CONFLICTING' };
  const { watch, reads } = conflictWatch({ answer: () => answer });
  t.onTestFinished(() => watch.close());
  await until('conflict', () => !!watch.snapshot?.conflict);
  const conflict = watch.snapshot!.conflict;
  const current = () => watch.snapshot?.pullRequest;
  answer = new Error('network unavailable');
  await watch.readPullRequest();
  assert.equal(current(), undefined);
  assert.deepEqual(watch.snapshot?.conflict, conflict);
  answer = { mergeable: 'UNKNOWN' };
  await watch.readPullRequest();
  assert.equal(current()?.mergeable, 'UNKNOWN');
  assert.deepEqual(watch.snapshot?.conflict, conflict);
  answer = { mergeable: 'MERGEABLE' };
  await watch.readPullRequest();
  assert.equal(watch.snapshot?.conflict, undefined);
  assert.equal(reads.pr, 4);
});

test('a head change during the base-tip lookup cannot publish the old conflicting read', async (t) => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  let commit = 'a1b2c3';
  const tip = Promise.withResolvers<{ stdout: string }>();
  let lookingUp = false;

  const watch = new RepositoryWatch('/work', async (command, args) => {
    if (command !== 'gh')
      return { stdout: `# branch.head feat/x\n# branch.oid ${commit}\n` };

    if (args[0] === 'api') {
      lookingUp = true;

      return tip.promise;
    }

    return {
      stdout: view({
        state: 'OPEN',
        url: 'https://github.com/o/r/pull/4',
        headRefOid: commit,
        mergeable: commit === 'a1b2c3' ? 'CONFLICTING' : 'MERGEABLE',
      }),
    };
  });

  t.onTestFinished(() => watch.close());
  const conflicts: string[] = [];

  watch.subscribe(() => {
    if (watch.snapshot?.conflict)
      conflicts.push(watch.snapshot.conflict.pullRequest.commit);
  });

  await until('base-tip read', () => lookingUp);
  commit = 'd4e5f6';
  vi.advanceTimersByTime(5000);
  await until('new local head', () => watch.snapshot?.commit === commit);
  tip.resolve({ stdout: 'f00\n' });
  await watch.readPullRequest();
  assert.deepEqual(conflicts, []);
  assert.equal(watch.snapshot?.pullRequest?.commit, 'd4e5f6');
  assert.equal(watch.snapshot?.conflict, undefined);
});

for (const kind of ['status', 'pull request'] as const) {
  test(`closing during a ${kind} read prevents later publication or refresh`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<{ stdout: string }>();
    const reads = { status: 0, pullRequest: 0 };

    const watch = new RepositoryWatch('/work', async (command, args) => {
      if (args.includes('status')) reads.status++;

      if (command === 'gh' && args[0] === 'pr') reads.pullRequest++;

      if (
        (kind === 'status' && args.includes('status')) ||
        (kind === 'pull request' && command === 'gh')
      ) {
        entered.resolve();

        return response.promise;
      }

      return {
        stdout:
          command === 'gh'
            ? view({ state: 'OPEN' })
            : '# branch.head feat/x\n# branch.oid a1b2c3\n',
      };
    });

    t.onTestFinished(() => watch.close());
    let publications = 0;
    watch.subscribe(() => publications++);
    await entered.promise;
    const snapshot = watch.snapshot;
    const before = publications;
    const reading = watch.readPullRequest();
    watch.close();
    const readsAtClose = { ...reads };

    response.resolve({
      stdout:
        kind === 'status'
          ? '# branch.head feat/x\n# branch.oid a1b2c3\n'
          : view({ state: 'OPEN' }),
    });

    await reading;
    assert.equal(watch.snapshot, snapshot);
    assert.equal(publications, before);
    assert.deepEqual(reads, readsAtClose);
  });
}

for (const change of ['head', 'upstream status'] as const) {
  test(`status recovery refreshes a cached conflict after the ${change} changes`, async (t) => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'Date'],
      now: 0,
    });

    let fail = false,
      reads = 0;

    let commit = 'a1b2c3',
      ahead = 1,
      mergeable = 'CONFLICTING';

    const watch = new RepositoryWatch('/work', async (command, args) => {
      if (command !== 'gh') {
        if (args.includes('status') && fail)
          throw Object.assign(new Error('status unavailable'), { code: 128 });

        return {
          stdout: `# branch.head feat/x\n# branch.oid ${commit}\n# branch.upstream origin/feat/x\n# branch.ab +${ahead} -0\n`,
        };
      }

      if (args[0] === 'api') return { stdout: 'f00\n' };

      reads++;

      return {
        stdout: view({
          state: 'OPEN',
          url: 'https://github.com/o/r/pull/4',
          headRefOid: commit,
          mergeable,
        }),
      };
    });

    t.onTestFinished(() => watch.close());
    await until('initial conflict', () => !!watch.snapshot?.conflict);
    assert.equal(reads, 1);
    fail = true;
    vi.advanceTimersByTime(5000);
    await until('failed local read', () => watch.snapshot === undefined);

    if (change === 'head') commit = 'd4e5f6';
    else ahead = 0;

    mergeable = 'MERGEABLE';
    fail = false;
    vi.advanceTimersByTime(5000);

    await until(
      'resolution after recovery',
      () => watch.snapshot?.pullRequest?.mergeable === 'MERGEABLE',
    );

    assert.equal(watch.snapshot?.conflict, undefined);

    assert.equal(
      watch.snapshot?.pullRequest?.commit,
      change === 'head' ? 'd4e5f6' : 'a1b2c3',
    );

    assert.equal(reads, 2);
  });
}
