import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Repository } from '../../../src/core/repository/repository.js';
import {
  harness,
  none,
  pr,
  scoped,
  settle,
} from '../../fixtures/repository-follow.js';

/** whether any snapshot published `#9`, the pull request in repository `o/b`, as the branch's or a followed one. */
const showedOtherRepository = (published: Repository[]) =>
  published.some(
    ({ pullRequest, followed }) =>
      pullRequest?.number === 9 || followed?.some(({ number }) => number === 9),
  );

for (const leave of ['after the read', 'during the read'] as const)
  test(`the checked-out branch's pull request from another repository is discarded and never followed, though both project reads agree: checkout leaves ${leave}`, async (t) => {
    let repository = 'a';
    let held: PromiseWithResolvers<void> | undefined;

    const { watch, state, published, step, wait, followed } = harness(
      t.onTestFinished,
      (selector, branch) => {
        if (selector === 'https://github.com/o/a/pull/7')
          return pr('OPEN', { repository: 'a' });

        if (selector !== '' || branch !== 'feat/x')
          return none(selector || branch);

        if (repository === 'a') return pr('OPEN', { repository: 'a' });

        const answer = pr('OPEN', { repository: 'b', number: 9 });

        if (leave === 'after the read') return answer;

        held = Promise.withResolvers();

        return held.promise.then(() => answer);
      },
      { project: async () => scoped('a') },
    );

    await settle();
    assert.equal(watch.snapshot?.pullRequest?.number, 7);
    assert.equal(watch.snapshot?.pullRequestProject, scoped('a'));
    // origin names another repository while gh runs, and names this one again for both project reads
    repository = 'b';

    if (leave === 'after the read') {
      await wait(90_000);
      assert.equal(watch.snapshot?.pullRequest, undefined);
      assert.equal(watch.snapshot?.pullRequestProject, undefined);

      assert.match(
        watch.snapshot?.pullRequestFailure ?? '',
        /^#9 is in https:\/\/github\.com\/o\/b, /,
      );

      // a status read that reuses the discarded answer restores no project
      await step();
      assert.equal(watch.snapshot?.pullRequestProject, undefined);
    } else {
      await wait(90_000);
      assert.ok(held);
    }

    state.branch = 'main';
    await step();
    held?.resolve();
    await settle();
    await wait(90_000);
    // only the bound read of #7 is kept for the departure
    assert.deepEqual(followed(), ['#7 OPEN']);
    assert.ok(!showedOtherRepository(published));
  });

test('a read by name that answers with a pull request from another repository follows nothing and is not read again', async (t) => {
  const { published, wait, named, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'feat/x'
        ? pr('OPEN', { repository: 'b', number: 9 })
        : none(selector || branch),
    {
      branch: 'main',
      previous: 'refs/heads/feat/x',
      project: async () => scoped('a'),
    },
  );

  await settle();
  assert.deepEqual(named(), ['feat/x']);
  await wait(90_000);
  assert.deepEqual(named(), ['feat/x']);
  assert.equal(followed(), undefined);
  assert.ok(!showedOtherRepository(published));
});

test("a branch's pull request is not kept for its departure when a round's project read lands between the read's last project read and its result", async (t) => {
  const reads: PromiseWithResolvers<string>[] = [];
  let gated = true;

  const { state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === '' && branch === 'feat/x'
        ? pr('OPEN', { repository: 'a' })
        : none(selector || branch),
    {
      previous: 'refs/heads/feat/old',
      project: () => {
        if (!gated) return Promise.resolve(scoped('b'));

        const read = Promise.withResolvers<string>();
        reads.push(read);

        return read.promise;
      },
    },
  );

  await settle();
  // the branch's read asked first, then the round for feat/old
  assert.equal(reads.length, 2);
  reads[0]!.resolve(scoped('a'));
  await settle();
  // the branch's read asks again once gh has answered
  assert.equal(reads.length, 3);
  reads[2]!.resolve(scoped('a'));
  reads[1]!.resolve(scoped('b'));
  gated = false;
  await settle();
  state.branch = 'main';
  await step();
  await settle();
  assert.equal(followed(), undefined);
});
