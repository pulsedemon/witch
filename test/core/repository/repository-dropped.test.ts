import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import { view } from '../../fixtures/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { until } from '../../fixtures/within.js';

type Answer = PromiseWithResolvers<{ stdout: string }>;

const open = (fields: object = {}) => ({
  stdout: view({ state: 'OPEN', statusCheckRollup: [], ...fields }),
});

const rejection = (message: string) =>
  Object.assign(new Error(message), { code: 1 });

const none = rejection('no pull requests found for branch "feat/x"');

/**
 * a polling watch on `feat/x` whose `gh pr view` calls wait in `views` for their answers. `checkout` is what the next
 * status read finds, and `tick` runs that read.
 */
async function watching(
  onTestFinished: (cleanup: () => void) => void,
  project: () => Promise<string> = async () => 'projects/p',
) {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  const checkout = { branch: 'feat/x', commit: 'c1' };
  const views: Answer[] = [];

  // a missing directory, so the watch polls on every platform
  const watch = new RepositoryWatch(
    join(await scratch('witch-dropped-'), 'missing'),
    (command, args) => {
      if (command === 'gh') {
        const answer = Promise.withResolvers<{ stdout: string }>();
        views.push(answer);

        return answer.promise;
      }

      return Promise.resolve({
        stdout: args.includes('status')
          ? `# branch.oid ${checkout.commit}\n# branch.head ${checkout.branch}\n`
          : '',
      });
    },
    project,
  );

  onTestFinished(() => watch.close());

  const pending = (count: number) =>
    until(`pull request read ${count}`, () => views.length === count);

  return {
    watch,
    checkout,
    views,
    pending,
    /** the status read that finds `checkout`, published. */
    async tick() {
      await vi.advanceTimersByTimeAsync(5000);

      await until(
        'the status read',
        () =>
          watch.snapshot?.commit === checkout.commit &&
          watch.snapshot.branch === checkout.branch,
      );
    },
    /** answers read `index` and waits for the watch to record it. */
    async answer(index: number, settle: (answer: Answer) => void) {
      const before = watch.pullRequestReadAt;
      vi.setSystemTime(Date.now() + 1);
      settle(views[index]!);

      await until(
        'the recorded read',
        () => watch.pullRequestReadAt !== before,
      );
    },
  };
}

type Watching = Awaited<ReturnType<typeof watching>>;

/** the first read answers an open pull request after the watch saw the commit move. */
async function dropFirst(w: Watching) {
  await w.pending(1);
  w.checkout.commit = 'c2';
  await w.tick();
  await w.answer(0, ({ resolve }) => resolve(open()));
}

test.for([
  [
    'a kept answer',
    ({ resolve }) => resolve(open()),
    { pullRequest: 'https://x.test/4' },
  ],
  ['a confirmed absence', ({ reject }) => reject(none), { absent: true }],
  ['a failure', ({ reject }) => reject(rejection('HTTP 502')), {}],
] as [
  string,
  (answer: Answer) => void,
  { pullRequest?: string; absent?: true },
][])(
  'a read a moved commit dropped keeps its answer on every publication until %s replaces it',
  async ([, next, after], { onTestFinished }) => {
    const w = await watching(onTestFinished);
    const seen = () => w.watch.snapshot;
    await dropFirst(w);
    assert.equal(seen()?.pullRequest, undefined);
    assert.equal(seen()?.pullRequestDropped?.url, 'https://x.test/4');
    assert.equal(seen()?.pullRequestDropped?.state, 'OPEN');
    assert.equal(seen()?.pullRequestProject, 'projects/p');
    assert.equal(seen()?.pullRequestAbsent, undefined);
    // the status read's own publication, while the read that replaces the answer is pending
    w.checkout.commit = 'c3';
    await w.tick();
    await w.pending(2);
    assert.equal(seen()?.commit, 'c3');
    assert.equal(seen()?.pullRequestDropped?.url, 'https://x.test/4');
    assert.equal(seen()?.pullRequestProject, 'projects/p');
    // dropped the same way, the second read's answer replaces the first's
    w.checkout.commit = 'c4';
    await w.tick();

    await w.answer(1, ({ resolve }) =>
      resolve(open({ url: 'https://x.test/5' })),
    );

    assert.equal(seen()?.pullRequest, undefined);
    assert.equal(seen()?.pullRequestDropped?.url, 'https://x.test/5');
    await w.tick();
    await w.pending(3);
    await w.answer(2, next);
    assert.equal(seen()?.pullRequestDropped, undefined);
    assert.equal(seen()?.pullRequest?.url, after.pullRequest);
    assert.equal(seen()?.pullRequestAbsent, after.absent);
  },
);

test('a read discarded for a project that changed during it keeps no answer, moved commit or not', async ({
  onTestFinished,
}) => {
  const projects = ['projects/p', 'projects/q'];

  const w = await watching(
    onTestFinished,
    async () => projects.shift() ?? 'projects/q',
  );

  await dropFirst(w);
  assert.equal(w.watch.snapshot?.pullRequest, undefined);
  assert.equal(w.watch.snapshot?.pullRequestDropped, undefined);
});

test('a read that ends after the checkout left its branch keeps no answer for either branch', async ({
  onTestFinished,
}) => {
  const w = await watching(onTestFinished);
  await w.pending(1);
  Object.assign(w.checkout, { branch: 'other', commit: 'c2' });
  await w.tick();
  await w.answer(0, ({ resolve }) => resolve(open()));
  assert.equal(w.watch.snapshot?.branch, 'other');
  assert.equal(w.watch.snapshot.pullRequestDropped, undefined);
  w.checkout.branch = 'feat/x';
  await w.tick();
  assert.equal(w.watch.snapshot.pullRequestDropped, undefined);
});

test.for([
  ['an open pull request', ({ resolve }) => resolve(open())],
  ['no pull request', ({ reject }) => reject(none)],
] as [string, (answer: Answer) => void][])(
  'an admission read whose own status read starts a query answering %s runs no second one',
  async ([, first], { onTestFinished }) => {
    const w = await watching(onTestFinished);
    const read = w.watch.readPullRequest();
    await w.pending(1);
    first(w.views[0]!);
    await read;
    assert.equal(w.views.length, 1);
  },
);

test('an admission read that reuses its query still ends on a status read begun after the answer', async ({
  onTestFinished,
}) => {
  const w = await watching(onTestFinished);
  const read = w.watch.readPullRequest();
  await w.pending(1);
  // the watcher has not seen this commit when the query answers
  w.checkout.commit = 'c2';
  w.views[0]!.resolve(open());
  await read;
  assert.equal(w.watch.snapshot?.commit, 'c2');
});

test('an admission read whose own query was asked to run again waits for the replacement', async ({
  onTestFinished,
}) => {
  const w = await watching(onTestFinished);
  const read = w.watch.readPullRequest();
  await w.pending(1);
  // as when the watcher sees the base move during the query
  w.watch.refreshPullRequest();
  w.views[0]!.resolve(open({ url: 'https://x.test/5' }));
  await w.pending(2);
  w.views[1]!.resolve(open());
  await read;
  assert.equal(w.watch.snapshot?.pullRequest?.url, 'https://x.test/4');
});

test('an admission read waits out a query already running and runs one more', async ({
  onTestFinished,
}) => {
  const w = await watching(onTestFinished);
  await w.pending(1);
  const read = w.watch.readPullRequest();
  w.views[0]!.resolve(open({ url: 'https://x.test/5' }));
  await w.pending(2);
  w.views[1]!.resolve(open());
  await read;
  assert.equal(w.views.length, 2);
  assert.equal(w.watch.snapshot?.pullRequest?.url, 'https://x.test/4');
});

test.for([
  [
    'is dropped for a moved commit',
    async (w) => {
      w.checkout.commit = 'c2';
      await w.tick();
      w.views[0]!.resolve(open({ url: 'https://x.test/5' }));
    },
    () => 'projects/p',
  ],
  [
    'fails without confirming an absence',
    (w) => w.views[0]!.reject(rejection('HTTP 502')),
    () => 'projects/p',
  ],
  [
    'is discarded for a project that changed during it',
    (w) => w.views[0]!.resolve(open({ url: 'https://x.test/5' })),
    (call) => (call === 1 ? 'projects/q' : 'projects/p'),
  ],
  [
    'answers no pull request beside a project lookup that fails',
    (w) => w.views[0]!.reject(none),
    (call) => {
      if (call === 1) throw new Error('project lookup failed');

      return 'projects/p';
    },
  ],
] as [
  string,
  (w: Watching) => void | Promise<void>,
  (call: number) => string,
][])(
  'an admission read whose own query %s runs a replacement and ends on its pull request',
  async ([, first, project], { onTestFinished }) => {
    let calls = 0;
    const w = await watching(onTestFinished, async () => project(calls++));
    const read = w.watch.readPullRequest();
    await w.pending(1);
    await first(w);
    await w.pending(2);
    w.views[1]!.resolve(open());
    await read;
    assert.equal(w.views.length, 2);
    assert.equal(w.watch.snapshot?.pullRequest?.url, 'https://x.test/4');
  },
);
