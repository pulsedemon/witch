import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import * as checkoutGit from '../../../src/core/repository/checkout-git.js';
import { watchConflicts } from '../../../src/core/repository/pr-repair.js';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { branchStop } from '../../../src/core/review/review.js';
import { TurnGate } from '../../fixtures/agent.js';
import { pullRequest } from '../../fixtures/repository.js';
import { until, within } from '../../fixtures/within.js';
import {
  blockedPrefix,
  head,
  repairPrefix,
  setup,
} from '../../fixtures/pr-repair.js';

const follow = 'Continue the task that requested /review';

test('a dropped read can end a blocked period but cannot report a new block or clear one from checks alone', async (t) => {
  const s = await setup(t);
  const snapshot = { ...s.blockedRead(), commit: head(2) };
  const blocked = snapshot.pullRequest!;
  const { changed, stop } = s.watch(snapshot);
  t.onTestFinished(stop);

  const publish = (kept?: PullRequest, dropped?: PullRequest) => {
    snapshot.pullRequest = kept;
    snapshot.pullRequestDropped = dropped;
    changed();
  };

  const notices = () =>
    s.notices().filter((text) => text.startsWith('Merge blocked on'));

  for (const dropped of [
    pullRequest({ state: 'CLOSED', commit: head(1) }),
    { ...blocked, number: 8, url: 'https://github.com/o/r/pull/8' },
    { ...blocked, commit: head(3) },
    { ...blocked, base: 'release' },
  ]) {
    publish(blocked);
    publish(undefined, dropped);
    await setImmediate();
    assert.deepEqual(notices(), []);
  }

  publish(undefined, blocked);
  await setImmediate();
  assert.deepEqual(notices(), []);
  publish(blocked);

  publish(undefined, {
    ...blocked,
    checks: 'failing',
    failed: [{ name: 'verify' }],
    blocked: false,
  });

  await setImmediate();
  assert.equal(notices().length, 1);
});

test('a successful dropped or absent read lets the same failure report again', async (t) => {
  const s = await setup(t);
  const snapshot = { ...s.read(), commit: head(2) };
  const dropped = snapshot.pullRequest!;
  const { changed, stop } = s.watch(snapshot);
  t.onTestFinished(stop);

  const failures = () =>
    s.notices().filter((text) => text.endsWith('spawn gh EMFILE')).length;

  await setImmediate();
  assert.ok(s.c.conflict);
  snapshot.pullRequest = undefined;
  snapshot.pullRequestFailure = 'spawn gh EMFILE';
  changed();
  await setImmediate();
  assert.equal(failures(), 1);
  assert.ok(s.c.conflict);
  snapshot.pullRequestDropped = dropped;
  changed();
  await setImmediate();
  assert.equal(failures(), 1, 'a dropped answer with a failed base lookup');
  snapshot.pullRequestFailure = undefined;
  changed();
  snapshot.pullRequestDropped = undefined;
  snapshot.pullRequestFailure = 'spawn gh EMFILE';
  changed();
  await setImmediate();
  assert.equal(failures(), 2, 'a dropped answer between deferred checks');
  snapshot.pullRequestFailure = undefined;
  snapshot.pullRequestAbsent = true;
  snapshot.conflict = undefined;
  changed();
  await setImmediate();
  assert.equal(s.c.conflict, undefined);
  snapshot.pullRequestAbsent = undefined;
  snapshot.pullRequestFailure = 'spawn gh EMFILE';
  changed();
  await setImmediate();
  assert.equal(s.c.conflict, undefined);
  assert.equal(failures(), 3, 'a confirmed absence');
});

test("a repair's review and its continuation run on the real watcher's view of a read a commit moved under, with no new query", async (t) => {
  const s = await setup(t);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  let commit = head(1);
  let queries = 0;
  let held: PromiseWithResolvers<void> | undefined;
  const asked: number[] = [];

  // a missing directory, so the watch polls on every platform
  const watch = new RepositoryWatch(
    join(s.cwd, 'missing'),
    async (command, args) => {
      if (command !== 'gh')
        return {
          stdout: args.includes('status')
            ? `# branch.head feat/x\n# branch.oid ${commit}\n`
            : '',
        };

      if (args[0] === 'api') return { stdout: 'f00\n' };

      queries++;
      await held?.promise;

      return {
        stdout: JSON.stringify({
          number: 7,
          url: s.pullRequest().url,
          state: 'OPEN',
          headRefName: 'feat/x',
          headRefOid: head(1),
          baseRefName: 'main',
          mergeable: 'CONFLICTING',
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'ci',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
            },
          ],
        }),
      };
    },
    async () => s.read().pullRequestProject!,
  );

  t.onTestFinished(() => watch.close());

  t.onTestFinished(
    watch.subscribe(() => s.x.coordination.updateRepository(watch.snapshot)),
  );

  t.onTestFinished(watchConflicts(watch, s.c));
  const views: (Repository | undefined)[] = [];

  vi.spyOn(s.x.coordinator, 'review').mockImplementation(async () => {
    views.push(watch.snapshot);

    return true;
  });

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(follow)) {
      views.push(watch.snapshot);
      asked.push(queries);
    }

    if (!prompt.startsWith(repairPrefix)) return;

    // a read is in flight when the repair commits, and the watcher sees the commit before the read answers
    held = Promise.withResolvers();
    const before = queries;
    watch.refreshPullRequest();
    await vi.advanceTimersByTimeAsync(5000);
    await until('the read in flight', () => queries === before + 1);
    commit = head(2);
    await vi.advanceTimersByTimeAsync(5000);
    await until('the commit', () => watch.snapshot?.commit === head(2));
    const answered = held;
    held = Promise.withResolvers();
    answered.resolve();
    await until('the dropped read', () => !!watch.snapshot?.pullRequestDropped);
    asked.push(queries);
    await s.requestReview();
  };

  await until('the repair', () => s.repairs().length === 1);

  await s.afterAutomatic(() =>
    s.x.a.inputs.some(({ prompt }) => prompt.startsWith(follow)),
  );

  held?.resolve();
  // the review, then its continuation at native input
  assert.equal(views.length, 2, s.notices().join('\n'));

  for (const view of views) {
    assert.equal(view?.pullRequest, undefined);
    assert.equal(view?.pullRequestDropped?.url, s.pullRequest().url);
    assert.equal(view?.commit, head(2));
  }

  // neither the recheck nor the continuation's check started a query
  assert.equal(asked.length, 2);
  assert.equal(asked[1], asked[0]);
  assert.equal(s.repairs().length, 1);
});

/** a repair turn that requests its review on `view`, which the status holds from then on. */
async function reviewOn(
  s: Awaited<ReturnType<typeof setup>>,
  prefix: string,
  view: () => Repository,
) {
  const review = vi.spyOn(s.x.coordinator, 'review').mockResolvedValue(true);
  let requested = false;

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(prefix) || requested) return;

    requested = true;
    s.x.coordination.updateRepository(view());
    await s.requestReview(prefix === repairPrefix);
  };

  return review;
}

const continued = (s: Awaited<ReturnType<typeof setup>>) =>
  s.x.a.inputs.filter(({ prompt }) => prompt.startsWith(follow)).length;

test.for([
  ['the same head', head(1), 1],
  ['another head', head(3), 0],
] as const)(
  "a blocked-merge repair's continuation on a dropped read that answered %s is checked against that head",
  async ([, answered, expected], t) => {
    const s = await setup(t);
    const blocked = s.blockedRead();

    const review = await reviewOn(s, blockedPrefix, () => ({
      ...blocked,
      commit: head(2),
      pullRequest: undefined,
      pullRequestDropped: { ...blocked.pullRequest!, commit: answered },
    }));

    s.observe(blocked);
    await s.afterAutomatic(() => review.mock.calls.length === 1);
    assert.equal(continued(s), expected, s.notices().join('\n'));

    assert.deepEqual(
      s.notices().filter((text) => text.startsWith('Witch stopped /review')),
      expected
        ? []
        : [
            "Witch stopped /review plan.md before its continuation: its pull request's head changed",
          ],
    );
  },
);

test('a repair turn first dispatched on a dropped read is refused as before', async (t) => {
  const s = await setup(t);
  const read = s.read();

  s.losePullRequestBeforeInput({
    ...read,
    pullRequestDropped: read.pullRequest,
  });

  s.observe(read);
  await s.afterAutomatic();
  assert.equal(s.repairs().length, 0);
});

const stopped = 'Conflict repair stopped';

test('a repair turn told to stay on its branch is stopped off it, and the next prompt hears Witch stopped it', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(s.read());
  await within(gate.entered, 5000, 'repair');
  assert.ok(s.repairs()[0]!.prompt.includes(branchStop));
  s.observe({ ...s.read(), branch: 'baseline', pullRequest: undefined });

  assert.equal(
    (await within(gate.result, 5000, 'repair stopped')).status,
    'interrupted',
  );

  gate.open();
  await s.idle();
  await s.c.send('what happened?');
  await until('the next prompt', () => s.x.a.inputs.length === 2);

  assert.match(
    s.x.a.inputs.at(-1)!.context ?? '',
    /Witch, not the user, ended an automatic run for pull request https:\/\/github\.com\/o\/r\/pull\/7: Conflict repair stopped because /,
  );
});

/** a conflict repair whose turn sees a dropped read answering its pull request changed by `answer`, after requesting its review when `request` says so. */
async function dropping(
  s: Awaited<ReturnType<typeof setup>>,
  answer: Partial<PullRequest>,
  request: boolean,
) {
  const read = s.read();
  vi.spyOn(s.x.coordinator, 'review').mockResolvedValue(true);

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(repairPrefix)) return;

    if (request) await s.requestReview();

    s.observe({
      ...read,
      commit: head(2),
      pullRequest: undefined,
      pullRequestDropped: pullRequest({ commit: head(1), ...answer }),
    });
  };

  s.observe(read);
  await until('the repair', () => s.repairs().length === 1);
  await s.afterAutomatic();

  return s.notices().filter((text) => text.startsWith(stopped)).length;
}

test.for([
  [
    'another pull request',
    { number: 99, url: 'https://github.com/o/r/pull/99' },
  ],
  ['a closed pull request', { state: 'CLOSED' }],
  ['a merged pull request', { state: 'MERGED' }],
  ['another base', { base: 'release' }],
] as [string, Partial<PullRequest>][])(
  'a dropped read that answered %s revokes a repair whose review waits',
  async ([, answer], t) => {
    const s = await setup(t);
    assert.equal(await dropping(s, answer, true), 1);

    if (answer.state) {
      const notices = s.notices().join('\n');

      assert.match(
        notices,
        /Conflict repair stopped because the pull request is no longer open/,
      );

      assert.match(
        notices,
        /Witch did not run \/review plan\.md: the pull request is no longer open/,
      );
    }
  },
);

test('a dropped read that answered another base leaves a repair turn that requested no review running', async (t) => {
  assert.equal(await dropping(await setup(t), { base: 'release' }, false), 0);
});

test('a repair continuation refused at its own ownership check for a changed base says so', async (t) => {
  const s = await setup(t);
  const reviews = s.x.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const review = await reviewOn(s, repairPrefix, () => s.read());
  let checks = 0;

  // after the review, delivery's recheck comes first and the continuation turn's own check second
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (review.mock.calls.length && ++checks === 2)
      s.x.coordination.updateRepository(s.read({ base: 'release' }));

    return owns(...args);
  });

  s.observe(s.read());

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith('Witch stopped /review')),
  );

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith('Witch stopped /review')),
    [
      "Witch stopped /review plan.md before its continuation: its pull request's base changed",
    ],
  );

  assert.equal(continued(s), 0);
});

test("a blocked-merge repair's continuation stops when a read changes the head during its final checkout check", async (t) => {
  const s = await setup(t);
  const blocked = s.blockedRead();
  const reviews = s.x.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const gitIn = checkoutGit.gitIn;
  const review = await reviewOn(s, blockedPrefix, () => blocked);
  let checks = 0;
  let guarded = false;

  // after the review, delivery's recheck comes first and the continuation turn's own check, with its head guard, second
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    const owned = await owns(...args);

    if (review.mock.calls.length && ++checks === 2) guarded = true;

    return owned;
  });

  vi.spyOn(checkoutGit, 'gitIn').mockImplementation((...args) => {
    if (guarded) {
      guarded = false;

      s.x.coordination.updateRepository({
        ...blocked,
        pullRequest: { ...blocked.pullRequest!, commit: head(3) },
      });
    }

    return gitIn(...args);
  });

  s.observe(blocked);

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith('Witch stopped /review')),
  );

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith('Witch stopped /review')),
    [
      "Witch stopped /review plan.md before its continuation: its pull request's head changed",
    ],
  );

  assert.equal(continued(s), 0);
});

test("a conflict repair's continuation stops when a failed read replaces its pull request during its final checkout check", async (t) => {
  const s = await setup(t);
  const reviews = s.x.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const gitIn = checkoutGit.gitIn;
  const review = await reviewOn(s, repairPrefix, () => s.read());
  let checks = 0;
  let guarded = false;

  // after the review, delivery's recheck comes first and the continuation turn's own check second
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    const owned = await owns(...args);

    if (review.mock.calls.length && ++checks === 2) guarded = true;

    return owned;
  });

  vi.spyOn(checkoutGit, 'gitIn').mockImplementation((...args) => {
    if (guarded) {
      guarded = false;

      s.x.coordination.updateRepository({
        ...s.read(),
        pullRequest: undefined,
        pullRequestFailure: 'HTTP 502',
      });
    }

    return gitIn(...args);
  });

  s.observe(s.read());

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith('Witch stopped /review')),
  );

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith('Witch stopped /review')),
    [
      'Witch stopped /review plan.md before its continuation: this checkout has no confirmed pull request and its last refresh reported an error',
    ],
  );

  assert.equal(continued(s), 0);
});

test("a conflict repair's continuation stays unsent when a failed read replaces its pull request during the native runtime's setup", async (t) => {
  const s = await setup(t);
  await reviewOn(s, repairPrefix, () => s.read());
  const { session } = s.x.a.sessions.at(-1)!;
  const send = session.send.bind(session);

  vi.spyOn(session, 'send').mockImplementation(async (prompt, options) => {
    if (!prompt.startsWith(follow)) return send(prompt, options);

    s.x.coordination.updateRepository({
      ...s.read(),
      pullRequest: undefined,
      pullRequestFailure: 'HTTP 502',
    });

    // as the adapters do once their setup ends
    if (options?.canDispatch?.() === false)
      return { status: 'interrupted', text: '', inputUnsent: true };

    return send(prompt, options);
  });

  s.observe(s.read());

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith('Witch stopped /review')),
  );

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith('Witch stopped /review')),
    [
      'Witch stopped /review plan.md before its continuation: this checkout has no confirmed pull request and its last refresh reported an error',
    ],
  );

  assert.equal(continued(s), 0);
});
