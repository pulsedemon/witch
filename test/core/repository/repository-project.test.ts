import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'vitest';
import type { Repository } from '../../../src/core/repository/repository.js';
import {
  harness,
  none,
  pr,
  scoped,
  settle,
} from '../../fixtures/repository-follow.js';
import { scratch } from '../../fixtures/scratch.js';
import { until } from '../../fixtures/within.js';

const execute = promisify(execFile);

/** whether any snapshot published `#9`, the answer read while the config named another repository. */
const showedOtherRepository = (published: Repository[]) =>
  published.some(
    ({ pullRequest, followed }) =>
      pullRequest?.number === 9 || followed?.some(({ number }) => number === 9),
  );

const rewrites = ['origin', 'an empty include'] as const;

/**
 * a linked worktree whose origin is `o/a`, including an empty config file, and how to point it at `o/b` and back the way
 * `rewrite` names: by setting origin, or by an `insteadOf` rule in the included file.
 */
async function checkout(rewrite: (typeof rewrites)[number]) {
  const root = await scratch('witch-project-config-');
  const main = join(root, 'main');
  const worktree = join(root, 'worktree');
  const included = join(root, 'included.cfg');
  const git = (cwd: string, ...args: string[]) => execute('git', args, { cwd });
  await writeFile(included, '');
  await execute('git', ['init', '-q', main]);
  await git(main, 'commit', '-q', '--allow-empty', '-m', 'start');
  await git(main, 'remote', 'add', 'origin', 'https://github.com/o/a.git');
  await git(main, 'config', 'include.path', included);
  await git(main, 'worktree', 'add', '-q', '-b', 'feat/x', worktree);

  const flip = async () => {
    if (rewrite === 'origin') {
      await git(
        worktree,
        'remote',
        'set-url',
        'origin',
        'https://github.com/o/b.git',
      );

      await git(
        worktree,
        'remote',
        'set-url',
        'origin',
        'https://github.com/o/a.git',
      );
    } else {
      await writeFile(
        included,
        '[url "https://github.com/o/b"]\n\tinsteadOf = https://github.com/o/a\n',
      );

      await writeFile(included, '');
    }
  };

  return { worktree, flip };
}

// a checkout that leaves during the read drops an answer of none anyway, so only another pull request tests that case
const branchReads = [
  ['another pull request', 'after the read'],
  ['another pull request', 'during the read'],
  ['no pull request', 'after the read'],
] as const;

for (const rewrite of rewrites)
  for (const [answer, leave] of branchReads)
    test(`a branch's read that gets ${answer} while ${rewrite} names another repository and changes back is discarded and read again: checkout leaves ${leave}`, async (t) => {
      const { worktree, flip } = await checkout(rewrite);
      let flipping = false;
      let held: PromiseWithResolvers<void> | undefined;

      const { watch, state, published, step, wait, followed } = harness(
        t.onTestFinished,
        (selector, branch) => {
          if (selector === 'https://x.test/7') return pr('OPEN');

          if (selector !== '' || branch !== 'feat/x')
            return none(selector || branch);

          if (!flipping) return pr('OPEN');

          flipping = false;

          if (leave === 'during the read') held = Promise.withResolvers();

          return flip()
            .then(() => held?.promise)
            .then(() => {
              if (answer === 'no pull request') throw none(branch);

              return pr('OPEN', { number: 9 });
            });
        },
        { project: async () => 'a', config: worktree },
      );

      await until(
        'the first read',
        () => watch.snapshot?.pullRequest?.number === 7,
      );

      assert.equal(watch.snapshot?.pullRequestProject, 'a');
      const before = published.length;
      const first = watch.pullRequestReadAt;
      flipping = true;
      watch.refreshPullRequest();
      await step();

      if (leave === 'during the read') {
        await until('the read to reach gh', () => held !== undefined);
        state.branch = 'main';
        await step();
        held!.resolve();

        await until(
          'the discarded read',
          () => watch.pullRequestReadAt !== first,
        );
      } else {
        await until(
          'the discarded read',
          () => watch.pullRequestReadAt !== first,
        );

        assert.equal(published.at(-1)?.pullRequest, undefined);
        const discarded = watch.pullRequestReadAt;
        // asked again on the next tick, while the branch is still checked out
        await step();

        await until(
          'the read again',
          () => watch.pullRequestReadAt !== discarded,
        );

        assert.equal(watch.snapshot?.pullRequest?.number, 7);
        assert.equal(watch.snapshot?.pullRequestProject, 'a');
        state.branch = 'main';
        await step();
      }

      await wait(90_000);
      assert.deepEqual(followed(), ['#7 OPEN']);
      assert.ok(!showedOtherRepository(published));

      // nothing shows the discarded read: no absence, failure, or project without a pull request
      for (const snapshot of published.slice(before))
        if (snapshot.branch === 'feat/x' && !snapshot.pullRequest) {
          assert.equal(snapshot.pullRequestAbsent, undefined);
          assert.equal(snapshot.pullRequestFailure, undefined);
          assert.equal(snapshot.pullRequestProject, undefined);
        }
    });

test("a branch's pull request whose URL keys to another project than the checkout's is bound, stamped and followed", async (t) => {
  // `https://x.test/7` names no project, so only a check against the URL would turn it away
  const { watch, state, step, followed } = harness(
    t.onTestFinished,
    (selector, branch) =>
      selector === 'https://x.test/7' ||
      (selector === '' && branch === 'feat/x')
        ? pr('OPEN')
        : none(selector || branch),
    { project: async () => 'project' },
  );

  await settle();
  assert.equal(watch.snapshot?.pullRequest?.number, 7);
  assert.equal(watch.snapshot?.pullRequestProject, 'project');
  assert.equal(watch.snapshot?.pullRequestFailure, undefined);
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 OPEN']);
  assert.equal(watch.snapshot?.followedProject, 'project');
});

for (const rewrite of rewrites)
  for (const answer of ['a pull request', 'no pull request'] as const)
    test(`a read by name that gets ${answer} while ${rewrite} names another repository and changes back leaves the name queued for the next round`, async (t) => {
      const { worktree, flip } = await checkout(rewrite);
      let flipping = true;
      /** what was followed when the next round read the name again. */
      let followedThen: string[] | undefined = ['unread'];

      const { step, wait, named, followed } = harness(
        t.onTestFinished,
        (selector, branch) => {
          if (selector === 'https://x.test/7') return pr('OPEN');

          if (selector !== 'feat/x') return none(selector || branch);

          const result =
            answer === 'a pull request' ? pr('OPEN') : none(selector);

          if (!flipping) {
            followedThen = followed();

            return result;
          }

          flipping = false;

          return flip().then(() => {
            if (result instanceof Error) throw result;

            return result;
          });
        },
        {
          branch: 'main',
          previous: 'refs/heads/feat/x',
          project: async () => 'a',
          config: worktree,
        },
      );

      await until('the first read by name', () => named().length === 1);
      await wait(90_000);

      await until('the name read again', async () => {
        await step();

        return named().length === 2;
      });

      assert.equal(followedThen, undefined);

      if (answer === 'a pull request')
        await until(
          'the pull request followed',
          () => followed()?.[0] === '#7 OPEN',
        );
    });

test("a config stamp whose Git commands fail discards nothing and rereads the branch's pull request only once the interval passes", async (t) => {
  let reads = 0;

  const { watch, wait } = harness(
    t.onTestFinished,
    (selector, branch) => {
      if (selector === '' && branch === 'feat/x') {
        reads++;

        return pr('OPEN');
      }

      return none(selector || branch);
    },
    { project: async () => 'a' },
  );

  await settle();
  assert.equal(watch.snapshot?.pullRequest?.number, 7);
  assert.equal(reads, 1);
  await wait(85_000);
  assert.equal(reads, 1);
  await wait(5000);
  assert.equal(reads, 2);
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
