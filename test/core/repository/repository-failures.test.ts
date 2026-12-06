import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import { githubProject, view } from '../../fixtures/repository.js';

/** a watch on branch `main` whose every `gh` call gets what `gh` returns now. */
function watching(gh: (args: string[]) => string) {
  let reads = 0;

  const watch = new RepositoryWatch('/work', async (command, args) => {
    if (command !== 'gh') return { stdout: '# branch.head main\n' };

    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '--json') reads++;

    return { stdout: gh(args) };
  });

  return { watch, reads: () => reads };
}

const rejection = (message: string, code?: number | string) =>
  Object.assign(new Error(message), code === undefined ? {} : { code });

test('a pull request answer the watch cannot parse says why on the snapshot, keeps polling quietly and clears once a read works', async () => {
  let answer = '{}';
  const { watch, reads } = watching(() => answer);
  // read through a call, since an assertion on the property would narrow it for the rest of the test
  const pullRequest = () => watch.snapshot?.pullRequest;

  try {
    await watch.readPullRequest();

    assert.match(
      watch.snapshot?.pullRequestFailure ?? '',
      /^number: .*; url: /,
    );

    assert.equal(pullRequest(), undefined);
    let published = 0;
    watch.subscribe(() => published++);
    const before = reads();
    await watch.readPullRequest();
    assert.equal(reads(), before + 1);
    assert.equal(published, 0);
    answer = view({ state: 'OPEN', statusCheckRollup: [] });
    await watch.readPullRequest();
    assert.equal(pullRequest()?.number, 4);
    assert.equal('pullRequestFailure' in watch.snapshot!, false);
  } finally {
    watch.close();
  }
});

test('a gh that says no, runs out of time or is not installed leaves no failure on the snapshot', async () => {
  let failure: Error = rejection('no pull requests found', 1);

  const { watch, reads } = watching(() => {
    throw failure;
  });

  try {
    // the read the constructor starts
    await watch.readPullRequest();

    for (const next of [
      failure,
      rejection('timed out'),
      rejection('spawn gh ENOENT', 'ENOENT'),
    ]) {
      failure = next;
      const before = reads();
      await watch.readPullRequest();
      assert.equal(reads(), before + 1, next.message);
      assert.equal(watch.snapshot?.branch, 'main');
      assert.equal('pullRequestFailure' in watch.snapshot!, false);
    }
  } finally {
    watch.close();
  }
});

test('only a read that found no pull request marks the branch as having none', async () => {
  let answer: () => string = () => {
    throw rejection('no pull requests found', 1);
  };

  const { watch } = watching(() => answer());
  const absent = () => watch.snapshot?.pullRequestAbsent;

  try {
    await watch.readPullRequest();
    assert.equal(absent(), true);

    for (const failure of [
      rejection('Command failed: gh pr view\nHTTP 502', 1),
      rejection('timed out'),
      rejection('spawn gh ENOENT', 'ENOENT'),
      rejection('spawn gh EMFILE', 'EMFILE'),
    ]) {
      answer = () => {
        throw failure;
      };

      await watch.readPullRequest();
      assert.equal(absent(), undefined, failure.message);
    }

    answer = () => '{}';
    await watch.readPullRequest();
    assert.equal(absent(), undefined);
    answer = () => view({ state: 'OPEN', statusCheckRollup: [] });
    await watch.readPullRequest();
    assert.equal(absent(), undefined);
  } finally {
    watch.close();
  }
});

test('a branch whose first pull request read has not answered is not marked as having none, and a detached HEAD is', async () => {
  let head = 'main';
  let answer!: (error: Error) => void;

  const watch = new RepositoryWatch('/work', (command) =>
    command === 'gh'
      ? new Promise((_, reject) => (answer = reject))
      : Promise.resolve({ stdout: `# branch.head ${head}\n` }),
  );

  try {
    await vi.waitFor(() => assert.ok(watch.snapshot && answer));
    assert.equal(watch.snapshot?.pullRequestAbsent, undefined);
    answer(rejection('no pull requests found', 1));

    await vi.waitFor(() =>
      assert.equal(watch.snapshot?.pullRequestAbsent, true),
    );

    head = '(detached)';
    await watch.readPullRequest();
    assert.equal(watch.snapshot?.branch, 'HEAD');
    assert.equal(watch.snapshot?.pullRequestAbsent, true);
  } finally {
    watch.close();
  }
});

test('a gh that could not be started for another reason says why on the snapshot', async () => {
  const { watch } = watching(() => {
    throw rejection('spawn gh EMFILE', 'EMFILE');
  });

  try {
    await watch.readPullRequest();
    assert.equal(watch.snapshot?.pullRequestFailure, 'spawn gh EMFILE');
  } finally {
    watch.close();
  }
});

test('a project lookup that fails says why on the snapshot and clears once it works', async () => {
  let project = (): Promise<string> =>
    Promise.reject(new Error('directories.json: unreadable'));

  const watch = new RepositoryWatch(
    '/work',
    async (command) => ({
      stdout:
        command === 'gh'
          ? view({
              state: 'OPEN',
              url: 'https://github.com/o/r/pull/4',
              // a GitHub pull request with no checks would ask GitHub whether any are coming
              statusCheckRollup: [
                {
                  __typename: 'CheckRun',
                  name: 'verify',
                  status: 'COMPLETED',
                  conclusion: 'SUCCESS',
                },
              ],
            })
          : '# branch.head main\n',
    }),
    () => project(),
  );

  const read = async () => {
    await watch.readPullRequest();
    const { pullRequest, pullRequestFailure } = watch.snapshot!;

    return { number: pullRequest?.number, failure: pullRequestFailure };
  };

  try {
    assert.deepEqual(await read(), {
      number: undefined,
      failure: 'directories.json: unreadable',
    });

    project = async () => githubProject('o/r');
    assert.deepEqual(await read(), { number: 4, failure: undefined });
  } finally {
    watch.close();
  }
});

test('a checks or base tip read that fails unexpectedly keeps its fallback and says why, and one gh refuses stays quiet', async () => {
  const refused = (): string => {
    throw rejection('HTTP 404', 1);
  };

  let checks = refused;
  let tip = refused;

  const conflicting = view({
    state: 'OPEN',
    url: 'https://github.example/owner/repo/pull/4',
    statusCheckRollup: [],
    mergeable: 'CONFLICTING',
  });

  const { watch } = watching((args) =>
    args[0] === 'pr'
      ? conflicting
      : args.some((arg) => arg.includes('/commits/'))
        ? tip()
        : checks(),
  );

  const read = async () => {
    await watch.readPullRequest();
    const { pullRequest, pullRequestFailure, conflict } = watch.snapshot!;

    return {
      checks: pullRequest?.checks,
      conflicting: conflict !== undefined,
      tip: conflict?.baseTip,
      failure: pullRequestFailure,
    };
  };

  const fallback = { checks: 'pending', conflicting: true, tip: undefined };

  try {
    assert.deepEqual(await read(), { ...fallback, failure: undefined });
    checks = () => '{"data":{}}';
    const { failure, ...rest } = await read();
    assert.match(failure ?? '', /^data\.repository: /);
    assert.deepEqual(rest, fallback);
    checks = refused;

    tip = () => {
      throw rejection('spawn gh EMFILE', 'EMFILE');
    };

    assert.deepEqual(await read(), { ...fallback, failure: 'spawn gh EMFILE' });
    checks = () => '{';
    assert.match((await read()).failure ?? '', / in JSON .*; spawn gh EMFILE$/);
    checks = refused;
    tip = () => 'f00\n';

    assert.deepEqual(await read(), {
      ...fallback,
      tip: 'f00',
      failure: undefined,
    });
  } finally {
    watch.close();
  }
});
