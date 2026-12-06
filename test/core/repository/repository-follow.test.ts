import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import { view } from '../../fixtures/repository.js';
import {
  harness,
  none,
  pr,
  settle,
  timedOut,
  unavailable,
} from '../../fixtures/repository-follow.js';

const url7 = 'https://x.test/7';

for (const end of ['unfollowed', 'closed', 'returned'] as const)
  test(`a pull request stays followed after the checkout leaves its branch, is read by URL every 90 seconds, and goes when it closes, the checkout returns or it is unfollowed: ${end}`, async (t) => {
    let read = 'OPEN';

    const { watch, state, published, step, wait, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === url7
          ? pr(read)
          : selector === '' && branch === 'feat/x'
            ? pr('OPEN')
            : none(selector || branch),
    );

    await settle();
    assert.equal(watch.snapshot?.pullRequest?.number, 7);
    state.branch = 'main';
    await step();

    assert.deepEqual(
      published.find(({ branch }) => branch === 'main')?.followed?.[0]?.url,
      url7,
    );

    assert.deepEqual(named(), []);
    await wait(80_000);
    assert.deepEqual(named(), []);
    await step();
    assert.deepEqual(named(), [url7]);
    assert.deepEqual(followed(), ['#7 OPEN']);

    if (end === 'unfollowed') {
      read = 'MERGED';
      await wait(90_000);
      assert.deepEqual(followed(), ['#7 MERGED']);
      await wait(270_000);
      assert.deepEqual(named(), [url7, url7]);
      assert.deepEqual(followed(), ['#7 MERGED']);
      watch.unfollow(url7);
    } else if (end === 'closed') {
      read = 'CLOSED';
      await wait(90_000);
    } else {
      state.branch = 'feat/x';
      await step();
    }

    assert.equal(watch.snapshot?.followed, undefined);

    assert.ok(
      published
        .filter(({ branch }) => branch === 'main')
        .every(({ pullRequest }) => pullRequest === undefined),
    );
  });

test("a branch left after its pull request merged is followed at once, one left after it closed isn't, and each looks for a newer one by name", async (t) => {
  for (const last of ['MERGED', 'CLOSED']) {
    const { state, published, step, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x'
          ? pr('OPEN', { number: 8 })
          : selector === '' && branch === 'feat/x'
            ? pr(last)
            : none(selector || branch),
    );

    await settle();
    state.branch = 'main';
    await step();

    assert.deepEqual(
      published
        .find(({ branch }) => branch === 'main')
        ?.followed?.map(({ number }) => number),
      last === 'MERGED' ? [7] : undefined,
    );

    assert.deepEqual(named(), ['feat/x']);

    assert.deepEqual(
      followed(),
      last === 'MERGED' ? ['#8 OPEN', '#7 MERGED'] : ['#8 OPEN'],
    );
  }
});

test('an entry unfollowed while its read runs stays gone', async (t) => {
  let held: PromiseWithResolvers<string> | undefined;

  const { watch, state, step, wait, named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7
        ? (held = Promise.withResolvers()).promise
        : selector === '' && branch === 'feat/x'
          ? pr('OPEN')
          : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  await wait(85_000);
  assert.ok(held);
  watch.unfollow(url7);
  assert.equal(watch.snapshot?.followed, undefined);
  held.resolve(pr('OPEN'));
  await settle();
  assert.equal(watch.snapshot?.followed, undefined);
  await wait(90_000);
  assert.equal(watch.snapshot?.followed, undefined);
  assert.deepEqual(named(), [url7]);
});

test("a pull request whose branch's last read failed is followed from the read before it", async (t) => {
  let reads = 0;

  const { state, step, wait, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7
        ? pr('MERGED')
        : selector === '' && branch === 'feat/x'
          ? ++reads === 1
            ? pr('OPEN')
            : unavailable()
          : none(selector || branch),
  );

  await settle();
  await wait(90_000);
  assert.equal(reads, 2);
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), [url7]);
  assert.deepEqual(followed(), ['#7 MERGED']);
});

for (const meanwhile of ['nothing', 'another unfollowed'] as const)
  test(`a branch read that finishes after the checkout left is followed${meanwhile === 'nothing' ? '' : ', though another pull request was unfollowed meanwhile'}`, async (t) => {
    const held = Promise.withResolvers<string>();

    const { watch, state, step, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === '' && branch === 'feat/x'
          ? held.promise
          : none(selector || branch),
    );

    await settle();
    state.branch = 'main';
    await step();
    // the read by name finds nothing, so only the held read can follow it
    assert.deepEqual(named(), ['feat/x']);

    if (meanwhile === 'another unfollowed') watch.unfollow('https://x.test/9');

    held.resolve(pr('MERGED'));
    await settle();
    assert.deepEqual(followed(), ['#7 MERGED']);
  });

for (const later of ['MERGED', 'CLOSED', 'unfollowed'] as const)
  test(`a branch read that began before a later read of its pull request can't undo it: ${later}`, async (t) => {
    let reads = 0;
    const held = Promise.withResolvers<string>();

    const { watch, state, step, wait, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === url7
          ? pr(later === 'CLOSED' ? 'CLOSED' : 'MERGED')
          : selector === '' && branch === 'feat/x'
            ? ++reads === 1
              ? pr('OPEN')
              : held.promise
            : none(selector || branch),
    );

    await settle();
    await wait(90_000);
    assert.equal(reads, 2);
    state.branch = 'main';
    await step();
    assert.deepEqual(named(), [url7]);

    if (later === 'unfollowed') watch.unfollow(url7);

    held.resolve(pr('OPEN'));
    await settle();

    assert.deepEqual(
      followed(),
      later === 'MERGED' ? ['#7 MERGED'] : undefined,
    );
  });

test("a held branch read whose checks adjustment fails after the checkout left reports it as the followed pull request's", async (t) => {
  const url = 'https://github.com/o/r/pull/7';
  const held = Promise.withResolvers<string>();

  const { watch, state, step, wait } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url
        ? view({
            number: 7,
            url,
            state: 'OPEN',
            statusCheckRollup: [
              {
                __typename: 'CheckRun',
                name: 'ci',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
              },
            ],
          })
        : selector === '' && branch === 'feat/x'
          ? held.promise
          : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  held.resolve(view({ number: 7, url, state: 'OPEN', statusCheckRollup: [] }));
  await settle();
  assert.equal(watch.snapshot?.followed?.[0]?.url, url);
  assert.match(watch.snapshot?.followedFailure ?? '', /^#7: /);
  assert.equal(watch.snapshot?.pullRequestFailure, undefined);
  await wait(90_000);
  assert.equal(watch.snapshot?.followed?.[0]?.checks, 'passing');
  assert.equal(watch.snapshot?.followedFailure, undefined);
});

test("a failure handed to the followed pull request doesn't come back as the branch's own when the checkout returns", async (t) => {
  const url = 'https://github.com/o/r/pull/7';
  const held = Promise.withResolvers<string>();
  let reads = 0;

  const { watch, state, step } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === '' && branch === 'feat/x'
        ? ++reads === 1
          ? held.promise
          : new Promise<string>(() => {})
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  held.resolve(view({ number: 7, url, state: 'OPEN', statusCheckRollup: [] }));
  await settle();
  assert.match(watch.snapshot?.followedFailure ?? '', /^#7: /);
  // back before the next read of the branch answers, so only what the held read left can show
  state.branch = 'feat/x';
  await step();
  assert.equal(watch.snapshot?.branch, 'feat/x');
  assert.equal(watch.snapshot?.pullRequestFailure, undefined);
  assert.equal(watch.snapshot?.followedFailure, undefined);
  state.branch = 'main';
  await step();
  assert.equal(watch.snapshot?.followed?.[0]?.url, url);
  assert.equal(watch.snapshot?.followedFailure, undefined);
});

test("a round that ends after a held branch read handed its failure over doesn't drop it", async (t) => {
  const url = 'https://github.com/o/r/pull/7';
  const own = Promise.withResolvers<string>();
  const byName = Promise.withResolvers<string>();

  const { watch, state, step, named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? byName.promise
        : selector === '' && branch === 'feat/x'
          ? own.promise
          : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), ['feat/x']);
  own.resolve(view({ number: 7, url, state: 'OPEN', statusCheckRollup: [] }));
  await settle();
  assert.match(watch.snapshot?.followedFailure ?? '', /^#7: /);
  byName.reject(none('feat/x'));
  await settle();
  assert.match(watch.snapshot?.followedFailure ?? '', /^#7: /);
});

test("a round that reads only another branch's name keeps a followed pull request's failure", async (t) => {
  let answer = pr('OPEN');

  const { watch, state, published, step, wait, named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7 || (selector === '' && branch === 'feat/x')
        ? answer
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  answer = '{}';
  await wait(90_000);
  assert.match(watch.snapshot?.followedFailure ?? '', /^#7: /);
  const failed = published.length;
  state.branch = 'feat/y';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), [url7, 'main', 'feat/y']);

  assert.ok(
    published
      .slice(failed)
      .every(({ followedFailure }) => followedFailure?.startsWith('#7: ')),
  );
});

test('unfollowing a pull request drops the failure of its read', async (t) => {
  let answer = pr('OPEN');

  const { watch, state, step, wait } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7 || (selector === '' && branch === 'feat/x')
        ? answer
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  answer = '{}';
  await wait(90_000);
  assert.match(watch.snapshot?.followedFailure ?? '', /^#7: /);
  watch.unfollow(url7);
  assert.equal(watch.snapshot?.followed, undefined);
  assert.equal(watch.snapshot?.followedFailure, undefined);
});

for (const first of ['branch', 'url'] as const)
  test(`a failed URL read survives an older branch handoff when ${first} finishes first`, async (t) => {
    const own = Promise.withResolvers<string>();
    const byUrl = Promise.withResolvers<string>();
    let reads = 0;

    const { watch, state, step, wait, named } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === url7
          ? byUrl.promise
          : selector === '' && branch === 'feat/x'
            ? ++reads === 1
              ? pr('OPEN')
              : own.promise
            : none(selector || branch),
    );

    await settle();
    await wait(90_000);
    assert.equal(reads, 2);
    state.branch = 'main';
    await step();
    assert.deepEqual(named(), [url7]);
    const fail = () => byUrl.reject(new SyntaxError('invalid URL response'));

    if (first === 'branch') own.resolve(pr('OPEN'));
    else fail();

    await step();

    if (first === 'branch') fail();
    else own.resolve(pr('OPEN'));

    await settle();
    assert.equal(watch.snapshot?.followed?.[0]?.url, url7);
    assert.equal(watch.snapshot?.followedFailure, '#7: invalid URL response');
  });

test('a read by URL that answers with another URL, as after a rename, replaces the entry it read', async (t) => {
  const renamed = 'https://x.test/renamed/7';

  const { watch, state, step, wait, named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7 || selector === renamed
        ? pr('OPEN', { url: renamed })
        : selector === '' && branch === 'feat/x'
          ? pr('OPEN')
          : none(selector || branch),
  );

  const urls = () => watch.snapshot?.followed?.map(({ url }) => url);
  await settle();
  state.branch = 'main';
  await step();
  await wait(90_000);
  assert.deepEqual(named(), [url7]);
  assert.deepEqual(urls(), [renamed]);
  await wait(90_000);
  assert.deepEqual(named(), [url7, renamed]);
  assert.deepEqual(urls(), [renamed]);
});

test("a branch read that began before its pull request's URL changed can't bring the old URL back", async (t) => {
  let reads = 0;
  const renamed = 'https://x.test/renamed/7';
  const held = Promise.withResolvers<string>();

  const { watch, state, step, wait, named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7
        ? pr('OPEN', { url: renamed })
        : selector === '' && branch === 'feat/x'
          ? ++reads === 1
            ? pr('OPEN')
            : held.promise
          : none(selector || branch),
  );

  await settle();
  await wait(90_000);
  assert.equal(reads, 2);
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), [url7]);
  held.resolve(pr('OPEN'));
  await settle();

  assert.deepEqual(
    watch.snapshot?.followed?.map(({ url }) => url),
    [renamed],
  );
});

test('a held branch read that answers closed after the checkout left is not followed', async (t) => {
  const held = Promise.withResolvers<string>();

  const { state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === '' && branch === 'feat/x'
        ? held.promise
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  held.resolve(pr('CLOSED'));
  await settle();
  assert.equal(followed(), undefined);
});

test("a read by URL that began before a visit to the branch can't close what the visit read as merged", async (t) => {
  const held = Promise.withResolvers<string>();
  let reads = 0;

  const { state, step, wait, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7
        ? held.promise
        : selector === '' && branch === 'feat/x'
          ? pr(++reads === 1 ? 'OPEN' : 'MERGED')
          : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  await wait(90_000);
  state.branch = 'feat/x';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 MERGED']);
  // a pull request closed, then reopened and merged
  held.resolve(pr('CLOSED'));
  await settle();
  assert.deepEqual(followed(), ['#7 MERGED']);
});

test('a pull request found late still sorts by when its branch was left', async (t) => {
  const held = Promise.withResolvers<string>();

  const { state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/a'
        ? unavailable()
        : selector === 'feat/b'
          ? pr('OPEN', { number: 2, branch: 'feat/b' })
          : selector === '' && branch === 'feat/a'
            ? held.promise
            : none(selector || branch),
    { branch: 'feat/a' },
  );

  await settle();
  state.branch = 'feat/b';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#2 OPEN']);
  held.resolve(pr('OPEN', { number: 1, branch: 'feat/a' }));
  await settle();
  assert.deepEqual(followed(), ['#2 OPEN', '#1 OPEN']);
});

test('a read by name that a project change overtakes follows nothing', async (t) => {
  const held = Promise.withResolvers<string>();
  let project = 'a';

  const { state, step, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' ? held.promise : none(selector || branch),
    { project: async () => project },
  );

  await settle();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), ['feat/x']);
  project = 'b';
  held.resolve(pr('OPEN'));
  await settle();
  assert.equal(followed(), undefined);
});

test('each branch left keeps its own pull request, newest first', async (t) => {
  const { watch, state, step, wait, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) => {
      const name = selector.startsWith('https://')
        ? selector === 'https://x.test/1'
          ? 'feat/a'
          : 'feat/b'
        : branch;

      return selector === '' && branch === 'main'
        ? none(branch)
        : pr('OPEN', { number: name === 'feat/a' ? 1 : 2, branch: name });
    },
    { branch: 'feat/a' },
  );

  await settle();
  state.branch = 'feat/b';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#2 OPEN', '#1 OPEN']);
  await wait(85_000);
  assert.deepEqual(named(), ['https://x.test/1', 'https://x.test/2']);
  watch.unfollow('https://x.test/1');
  assert.deepEqual(followed(), ['#2 OPEN']);
});

test('a pull request taken back by a visit to its branch is followed again on leaving, by its URL', async (t) => {
  let reads = 0;
  const held = Promise.withResolvers<string>();

  const { watch, state, published, step, wait, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7
        ? pr('MERGED')
        : selector === '' && branch === 'feat/x'
          ? pr('OPEN')
          : selector === '' && branch === 'main' && ++reads === 1
            ? held.promise
            : none(selector || branch),
  );

  try {
    await settle();
    state.branch = 'main';
    await step();
    state.branch = 'feat/x';
    await step();
    assert.equal(watch.snapshot?.followed, undefined);
    state.branch = 'main';
    await step();
    assert.deepEqual(published.at(-1)?.branch, 'main');
    assert.deepEqual(followed(), ['#7 OPEN']);
    await wait(75_000);
    // main was left while its own read was held, so only main is read by name
    assert.deepEqual(named(), ['main', url7]);
    assert.deepEqual(followed(), ['#7 MERGED']);
  } finally {
    held.reject(none('main'));
  }
});

test('a branch left with no pull request read, and the branch checked out before startup, each get one read by name', async (t) => {
  for (const before of ['none', 'failed', 'other', 'status'] as const) {
    const { state, step, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x'
          ? pr('OPEN')
          : selector === '' && branch === 'feat/x'
            ? before === 'failed'
              ? '{}'
              : before === 'other'
                ? pr('OPEN', { number: 9, branch: 'feat/other' })
                : none(branch)
            : none(selector || branch),
    );

    await settle();

    if (before === 'status') {
      state.status = false;
      await step();
      state.status = true;
    }

    state.branch = 'main';
    await step();
    assert.deepEqual(named(), ['feat/x'], before);
    assert.deepEqual(followed(), ['#7 OPEN'], before);
  }

  const { watch, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' ? pr('OPEN') : none(selector || branch),
    {
      branch: 'main',
      previous: 'refs/heads/feat/x',
      project: async () => 'project',
    },
  );

  await settle();
  assert.deepEqual(named(), ['feat/x']);
  assert.deepEqual(followed(), ['#7 OPEN']);
  assert.equal(watch.snapshot?.followedProject, 'project');
});

test('a name whose read fails is read again 90 seconds later, and one gh answered is not', async (t) => {
  for (const first of ['unexpected', 'timeout', 'none'] as const) {
    let reads = 0;

    const { state, step, wait, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x'
          ? ++reads > 1
            ? pr('OPEN')
            : first === 'unexpected'
              ? '{}'
              : first === 'timeout'
                ? timedOut()
                : none(selector)
          : none(selector || branch),
    );

    await settle();
    state.branch = 'main';
    await step();
    await wait(85_000);
    assert.deepEqual(named(), ['feat/x'], first);
    await step();

    assert.deepEqual(
      named(),
      first === 'none' ? ['feat/x'] : ['feat/x', 'feat/x'],
      first,
    );

    assert.deepEqual(
      followed(),
      first === 'none' ? undefined : ['#7 OPEN'],
      first,
    );
  }
});

test('a queued name keeps its failure across unrelated rounds and drops it on return', async (t) => {
  const { watch, state, published, step, named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? new SyntaxError('invalid name response')
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  const failure = 'feat/x: invalid name response';
  assert.equal(watch.snapshot?.followedFailure, failure);
  const failed = published.length;
  state.branch = 'feat/y';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), ['feat/x', 'main', 'feat/y']);
  assert.ok(published.length > failed);

  assert.ok(
    published.slice(failed).every((read) => read.followedFailure === failure),
  );

  state.branch = 'feat/x';
  await step();
  assert.equal(watch.snapshot?.followedFailure, undefined);
});

test('a name retry keeps its failure until the checks lookup finishes', async (t) => {
  const checks = Promise.withResolvers<string>();
  let reads = 0;
  let lookups = 0;

  const failure = () =>
    Object.assign(new Error('spawn gh EMFILE'), { code: 'EMFILE' });

  const { watch, state, published, step, wait } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? ++reads === 1
          ? failure()
          : pr('OPEN', { url: 'https://github.com/o/r/pull/7' })
        : none(selector || branch),
    {
      checks: () => {
        lookups++;

        return checks.promise;
      },
    },
  );

  await settle();
  state.branch = 'main';
  await step();
  assert.equal(watch.snapshot?.followedFailure, 'feat/x: spawn gh EMFILE');
  const failed = published.length;
  await wait(90_000);
  assert.equal(lookups, 1);
  state.branch = 'feat/y';
  await step();
  assert.equal(watch.snapshot?.followedFailure, 'feat/x: spawn gh EMFILE');
  checks.reject(failure());
  await settle();
  assert.equal(watch.snapshot?.followed?.[0]?.number, 7);
  assert.ok(published.length > failed);

  assert.ok(
    published
      .slice(failed)
      .every((read) => read.followedFailure === 'feat/x: spawn gh EMFILE'),
  );
});

test('a name read discarded on return does not publish its late checks failure', async (t) => {
  const checks = Promise.withResolvers<string>();
  let lookups = 0;

  const { watch, state, published, step } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? pr('OPEN', { url: 'https://github.com/o/r/pull/7' })
        : none(selector || branch),
    {
      checks: () => {
        lookups++;

        return checks.promise;
      },
    },
  );

  await settle();
  state.branch = 'main';
  await step();
  assert.equal(lookups, 1);
  state.branch = 'feat/x';
  await step();
  const returned = published.length - 1;
  assert.equal(watch.snapshot?.branch, 'feat/x');
  checks.reject(new SyntaxError('invalid checks response'));
  await settle();
  assert.equal(watch.snapshot?.followed, undefined);
  assert.equal(watch.snapshot?.followedFailure, undefined);

  assert.ok(
    published
      .slice(returned)
      .every((read) => read.followedFailure === undefined),
  );
});

test('a read by name follows an open pull request of that branch, or one merged since the branch was first seen checked out, and reads nothing by name with no branch checked out before startup', async (t) => {
  for (const [answer, expected] of [
    [pr('OPEN', { branch: 'feat/other' }), undefined],
    [pr('MERGED', { mergedAt: '1969-12-31T23:59:59Z' }), undefined],
    [pr('MERGED'), ['#7 MERGED']],
  ] as const) {
    const { state, step, wait, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x' ? answer : none(selector || branch),
    );

    await settle();
    state.branch = 'main';
    await step();
    // a merged one followed is never read again by URL
    await wait(90_000);
    assert.deepEqual(named(), ['feat/x']);
    assert.deepEqual(followed(), expected);
  }

  const { named } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' ? pr('OPEN') : none(selector || branch),
    { branch: 'main' },
  );

  await settle();
  assert.deepEqual(named(), []);
});

test('a merge reported in the whole second the branch was first seen in is followed', async (t) => {
  const { state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? pr('MERGED', { mergedAt: '1970-01-01T00:00:00Z' })
        : none(selector || branch),
  );

  vi.setSystemTime(500);
  await settle();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 MERGED']);
});

test('a merge between leaving a branch, returning and leaving again is followed', async (t) => {
  let merged = false;

  const { state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' && merged
        ? pr('MERGED', { mergedAt: '1970-01-01T00:00:07Z' })
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  merged = true;
  state.branch = 'feat/x';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 MERGED']);
});

test("a merged pull request of the branch checked out before startup isn't followed", async (t) => {
  const { named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' ? pr('MERGED') : none(selector || branch),
    { branch: 'main', previous: 'refs/heads/feat/x' },
  );

  await settle();
  assert.deepEqual(named(), ['feat/x']);
  assert.equal(followed(), undefined);
});

test('a project change restarts when the checked-out branch counts as first seen', async (t) => {
  for (const [mergedAt, expected] of [
    ['1970-01-01T00:00:30Z', undefined],
    ['1970-01-01T00:02:00Z', ['#7 MERGED']],
  ] as const) {
    let project = 'a';

    const { state, step, wait, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x'
          ? pr('MERGED', { mergedAt })
          : none(selector || branch),
      { project: async () => project },
    );

    await settle();
    project = 'b';
    // the branch's own read every 90 seconds sees the change
    await wait(90_000);
    state.branch = 'main';
    await step();
    assert.deepEqual(followed(), expected, mergedAt);
  }
});

test('a branch seen under another project counts as first seen on its next visit', async (t) => {
  let project = 'a';

  const { state, step, wait, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' && project === 'b'
        ? pr('MERGED', { mergedAt: '1970-01-01T00:00:30Z' })
        : none(selector || branch),
    { project: async () => project },
  );

  await settle();
  state.branch = 'main';
  await step();
  project = 'b';
  await wait(90_000);
  state.branch = 'feat/x';
  await step();
  state.branch = 'main';
  await step();
  assert.equal(followed(), undefined);
});

test("a late answer for the branch checked out before startup doesn't discard a running read of its departure", async (t) => {
  const byName = Promise.withResolvers<string>();
  let asked = 0;

  const { state, step, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x' ? byName.promise : none(selector || branch),
    {
      previous: () => {
        if (++asked <= 2)
          throw Object.assign(new Error('spawn git EMFILE'), {
            code: 'EMFILE',
          });

        return 'refs/heads/feat/x';
      },
    },
  );

  await settle();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), ['feat/x']);
  await step();
  assert.equal(asked, 3);
  byName.resolve(pr('MERGED'));
  await settle();
  assert.deepEqual(followed(), ['#7 MERGED']);
});

test('a followed read that fails unexpectedly says which pull request, and the next good read clears it', async (t) => {
  let answer = view({ state: 'OPEN', statusCheckRollup: [] });
  let failing = false;

  const { watch, state, step, wait, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'https://x.test/4' ||
      (selector === '' && branch === 'feat/x')
        ? answer
        : none(selector || branch),
    {
      project: async () => {
        if (failing) throw new Error('project read failed');

        return 'project';
      },
    },
  );

  await settle();
  state.branch = 'main';
  await step();
  answer = '{}';
  await wait(90_000);
  assert.match(watch.snapshot?.followedFailure ?? '', /^#4: /);
  assert.deepEqual(followed(), ['#4 OPEN']);
  answer = view({ state: 'OPEN', statusCheckRollup: [] });
  await wait(90_000);
  assert.equal(watch.snapshot?.followedFailure, undefined);
  failing = true;
  await wait(90_000);
  assert.equal(watch.snapshot?.followedFailure, 'project read failed');
});

test('followed pull requests go when the project changes', async (t) => {
  for (const when of ['between rounds', 'during a round'] as const) {
    let project = 'a';
    let held: PromiseWithResolvers<string> | undefined;

    const { watch, state, published, step, wait, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === url7
          ? when === 'during a round'
            ? (held = Promise.withResolvers()).promise
            : pr('OPEN')
          : selector === '' && branch === 'feat/x'
            ? pr('OPEN')
            : none(selector || branch),
      { project: async () => project },
    );

    await settle();
    state.branch = 'main';
    await step();
    assert.deepEqual(followed(), ['#7 OPEN']);
    assert.equal(watch.snapshot?.followedProject, 'a');

    if (when === 'between rounds') project = 'b';

    await wait(85_000);

    if (held) {
      project = 'b';
      held.resolve(pr('MERGED'));
      await settle();
      // the round's reads disagree, so it accepts nothing and the next read adopts the change
      assert.deepEqual(followed(), ['#7 OPEN']);
      await wait(90_000);
    }

    assert.equal(watch.snapshot?.followed, undefined, when);

    assert.ok(
      published.every(
        ({ followed, followedProject }) => !followed || followedProject === 'a',
      ),
      when,
    );
  }

  {
    let project = 'a';

    const { state, step, wait, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x' ? pr('OPEN') : none(selector || branch),
      { project: async () => project },
    );

    await settle();
    project = 'b';
    state.branch = 'main';
    await step();
    await wait(180_000);
    // the round that adopts the change still asks for the old name, accepts nothing and doesn't keep it queued
    assert.deepEqual(named(), ['feat/x']);
    assert.equal(followed(), undefined);
  }

  {
    let project = 'a';

    const { state, step, wait, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === '' && branch === 'feat/x'
          ? pr('MERGED')
          : none(selector || branch),
      { project: async () => project },
    );

    await settle();
    state.branch = 'main';
    await step();
    assert.deepEqual(followed(), ['#7 MERGED']);
    project = 'b';
    await wait(90_000);
    assert.equal(followed(), undefined);
  }

  {
    let project = 'a';

    const { state, step, wait, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === '' && branch === 'feat/x' && project === 'a'
          ? pr('OPEN')
          : none(selector || branch),
      { project: async () => project },
    );

    await settle();
    project = 'b';
    await wait(90_000);
    state.branch = 'main';
    await step();
    assert.deepEqual(named(), ['feat/x']);
    assert.equal(followed(), undefined);
  }
});

test("an older read by name can't answer for the branch's next departure", async (t) => {
  const first = Promise.withResolvers<string>();
  let reads = 0;

  const { state, step, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? ++reads === 1
          ? first.promise
          : pr('OPEN')
        : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  state.branch = 'feat/x';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), ['feat/x']);
  // the pull request was opened after the first read began
  first.reject(none('feat/x'));
  await settle();
  await step();
  assert.deepEqual(named(), ['feat/x', 'feat/x']);
  assert.deepEqual(followed(), ['#7 OPEN']);
});

test("a read by name that began before its pull request was unfollowed can't bring it back", async (t) => {
  const own = Promise.withResolvers<string>();
  const byName = Promise.withResolvers<string>();

  const { watch, state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? byName.promise
        : selector === '' && branch === 'feat/x'
          ? own.promise
          : none(selector || branch),
  );

  await settle();
  state.branch = 'main';
  await step();
  own.resolve(pr('MERGED'));
  await settle();
  assert.deepEqual(followed(), ['#7 MERGED']);
  watch.unfollow(url7);
  byName.resolve(pr('OPEN'));
  await settle();
  assert.equal(followed(), undefined);
});

for (const code of ['EMFILE', 128] as const)
  test(`a failed read of the branch checked out before startup is reported and asked again: ${code}`, async (t) => {
    let asked = 0;

    const { watch, step, named, followed } = harness(
      t.onTestFinished,
      (selector, branch) =>
        selector === 'feat/x' ? pr('OPEN') : none(selector || branch),
      {
        branch: 'main',
        previous: () => {
          if (++asked === 1)
            throw Object.assign(new Error('spawn git EMFILE'), {
              code,
            });

          return 'refs/heads/feat/x';
        },
      },
    );

    await settle();

    assert.equal(
      watch.snapshot?.followedFailure,
      'previous branch: spawn git EMFILE',
    );

    assert.deepEqual(named(), []);
    await step();
    assert.deepEqual(followed(), ['#7 OPEN']);
    assert.equal(watch.snapshot?.followedFailure, undefined);
    await step();
    assert.equal(asked, 2);
  });

test('a branch named like an option is not read by name', async (t) => {
  const { state, step, wait, named } = harness(
    t.onTestFinished,
    (selector, branch) => none(selector || branch),
    { branch: '-x' },
  );

  await settle();
  state.branch = 'main';
  await step();
  await wait(90_000);
  assert.deepEqual(named(), []);
});

test('while gh has no answer, the branches left cost one read by name per interval', async (t) => {
  const { state, step, wait, named } = harness(
    t.onTestFinished,
    () => unavailable(),
    { branch: 'feat/a' },
  );

  await settle();
  state.branch = 'feat/b';
  await step();
  state.branch = 'main';
  await step();
  assert.deepEqual(named(), ['feat/a', 'feat/b']);
  await wait(90_000);
  assert.deepEqual(named(), ['feat/a', 'feat/b', 'feat/a']);
});

test('leaving a detached head reads nothing by name', async (t) => {
  const { state, step, wait, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === url7 || (selector === '' && branch === 'feat/x')
        ? pr('OPEN')
        : none(selector || branch),
  );

  await settle();
  state.branch = 'HEAD';
  await step();
  state.branch = 'main';
  await step();
  await wait(90_000);
  assert.deepEqual(named(), [url7]);
  assert.deepEqual(followed(), ['#7 OPEN']);
});

test("an older read of the branch can't replace a newer reading taken back on a return to it", async (t) => {
  const held = Promise.withResolvers<string>();
  let reads = 0;

  const { state, step, wait, followed } = harness(
    t.onTestFinished,
    (selector, branch) => {
      if (selector === url7) return pr('MERGED');

      if (selector !== '' || branch !== 'feat/x')
        return none(selector || branch);

      reads += 1;

      return reads === 1
        ? pr('OPEN')
        : reads === 2
          ? held.promise
          : new Promise<string>(() => {});
    },
  );

  await settle();
  await wait(90_000);
  assert.equal(reads, 2);
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 MERGED']);
  state.branch = 'feat/x';
  await step();
  held.resolve(pr('OPEN'));
  await settle();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 MERGED']);
});

test('while gh has no answer, the pull requests followed cost one read by URL per interval', async (t) => {
  let down = false;

  const { state, step, wait, named } = harness(
    t.onTestFinished,
    (selector, branch) => {
      if (down) return unavailable();

      const name = selector.startsWith('https://') ? undefined : branch;

      return name === 'main'
        ? none(name)
        : pr('OPEN', {
            number: selector.endsWith('/1') || name === 'feat/a' ? 1 : 2,
            branch:
              selector.endsWith('/1') || name === 'feat/a'
                ? 'feat/a'
                : 'feat/b',
          });
    },
    { branch: 'feat/a' },
  );

  await settle();
  state.branch = 'feat/b';
  await step();
  state.branch = 'main';
  await step();
  down = true;
  await wait(180_000);

  assert.deepEqual(
    named().filter((selector) => selector.startsWith('https://')).length,
    2,
  );
});

test("a read by name that fails doesn't discard the one answered before it in the same round", async (t) => {
  let answers = false;

  const { state, step, wait, followed } = harness(
    t.onTestFinished,
    (selector) => {
      if (!answers || selector !== 'feat/a') return unavailable();

      // the next read begins later, as a real one does
      vi.setSystemTime(Date.now() + 1);

      return pr('OPEN', { number: 1, branch: 'feat/a' });
    },
    { branch: 'feat/a' },
  );

  await settle();
  state.branch = 'feat/b';
  await step();
  state.branch = 'main';
  await step();
  // both names now wait out the same interval, so one round reads feat/a and then fails on feat/b
  answers = true;
  await wait(90_000);
  assert.deepEqual(followed(), ['#1 OPEN']);
});

const fork = 'git@github.com:Fork-Owner/witch.git';

/**
 * the checkout's own branch pushes as `push`, to its fork's `feat/x` or `fix/x` as #8, and upstream's own `feat/x` is
 * open as #9. gh names the fork and an old, recased URL of upstream by their current names.
 */
const forked = (
  register: RegisterCleanup,
  push?: { url: string; pushurl?: string; branch?: string },
) =>
  harness(
    register,
    (selector) =>
      selector === 'fork-owner:feat/x'
        ? pr('OPEN', { number: 8 })
        : selector === 'fork-owner:fix/x'
          ? pr('OPEN', { number: 8, branch: 'fix/x' })
          : selector === 'feat/x'
            ? pr('OPEN', { number: 9 })
            : none(selector || 'feat/x'),
    {
      ...(push && { push }),
      repositories: {
        '': 'upstream-owner/witch',
        [fork]: 'fork-owner/witch',
        'https://github.com/Upstream-Owner/old-witch.git':
          'upstream-owner/witch',
      },
    },
  );

/** leaves `feat/x` for main and reads it. */
const leave = async ({ state, step }: ReturnType<typeof forked>) => {
  await settle();
  state.branch = 'main';
  await step();
};

test("a branch left that pushes to a fork is read as its owner's login, so upstream's branch of the same name isn't followed", async (t) => {
  const watch = forked(t.onTestFinished, { url: fork });
  await leave(watch);
  assert.deepEqual(watch.named(), ['fork-owner:feat/x']);
  assert.deepEqual(watch.followed(), ['#8 OPEN']);
});

test('a branch left that pushes to the base repository under an old, recased URL is read by its bare name', async (t) => {
  const watch = forked(t.onTestFinished, {
    url: 'https://github.com/Upstream-Owner/old-witch.git',
  });

  await leave(watch);
  assert.deepEqual(watch.named(), ['feat/x']);
  assert.deepEqual(watch.followed(), ['#9 OPEN']);
});

test("a branch left whose remote fetches from the base and pushes to a fork is read as the fork owner's", async (t) => {
  const watch = forked(t.onTestFinished, {
    url: 'https://github.com/Upstream-Owner/old-witch.git',
    pushurl: fork,
  });

  await leave(watch);
  assert.deepEqual(watch.named(), ['fork-owner:feat/x']);
  assert.deepEqual(watch.followed(), ['#8 OPEN']);
});

test('a branch left that pushes under another name is read and found as that name', async (t) => {
  const watch = forked(t.onTestFinished, { url: fork, branch: 'fix/x' });
  await leave(watch);
  assert.deepEqual(watch.named(), ['fork-owner:fix/x']);
  assert.deepEqual(watch.followed(), ['#8 OPEN']);
});

test('a branch left that pushes to a local path is read by its bare name without asking gh to name it', async (t) => {
  const watch = forked(t.onTestFinished, { url: '/Users/me/work/witch' });
  await leave(watch);
  assert.deepEqual(watch.named(), ['feat/x']);
  assert.deepEqual(watch.followed(), ['#9 OPEN']);
  assert.deepEqual(watch.repositoryReads(), []);
});

test("a branch left with no push remote is read by its bare name without reading gh's base", async (t) => {
  const watch = forked(t.onTestFinished);
  await leave(watch);
  assert.deepEqual(watch.named(), ['feat/x']);
  assert.deepEqual(watch.followed(), ['#9 OPEN']);
  assert.deepEqual(watch.repositoryReads(), []);
});
