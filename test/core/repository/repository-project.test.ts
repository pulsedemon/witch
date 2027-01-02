import assert from 'node:assert/strict';
import { appendFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import {
  RepositoryWatch,
  type Repository,
} from '../../../src/core/repository/repository.js';
import { configFiles } from '../../../src/core/repository/tracking-stamp.js';
import { quote } from '../../../src/shell.js';
import { git } from '../../fixtures/git.js';
import { withGh } from '../../fixtures/merged.js';
import {
  harness,
  none,
  pr,
  settle,
  unavailable,
} from '../../fixtures/repository-follow.js';
import { scratch } from '../../fixtures/scratch.js';

/** whether any snapshot published `#9`, the answer read while the config named another repository. */
const showedOtherRepository = (published: Repository[]) =>
  published.some(
    ({ pullRequest, followed }) =>
      pullRequest?.number === 9 || followed?.some(({ number }) => number === 9),
  );

test.runIf(process.platform === 'linux')(
  'the watch and cleanup detect changes through a non-UTF-8 directory before ..',
  async () => {
    const root = await scratch('witch-project-config-');
    const checkout = join(root, 'répo');
    await git(root, 'init', '-b', 'feat/x', checkout);
    await git(checkout, 'commit', '--allow-empty', '-m', 'start');
    const directory = 'raw-\xff';

    await mkdir(
      Buffer.concat([
        Buffer.from(join(checkout, '.git/')),
        Buffer.from(directory, 'latin1'),
      ]),
    );

    const included = join(checkout, '.git/included.cfg');
    await writeFile(included, '');

    await appendFile(
      join(checkout, '.git/config'),
      Buffer.from(
        `[include]\n path = ${directory}/../included.cfg\n`,
        'latin1',
      ),
    );

    const stamp = await configFiles(gitIn(checkout));
    const before = await stamp();

    const script = `set -e
if test -s .git/included.cfg; then
  echo ${quote(pr('OPEN'))}
else
  git config --file .git/included.cfg branch.feat/x.remote replacement
  echo ${quote(pr('OPEN', { number: 9 }))}
fi`;

    await withGh(root, script, async () => {
      const watch = new RepositoryWatch(checkout, undefined, async () => 'a');
      const published: Repository[] = [];

      watch.subscribe(() => {
        if (watch.snapshot) published.push(watch.snapshot);
      });

      try {
        await watch.readPullRequest();
        assert.ok(!showedOtherRepository(published));
        assert.equal(watch.snapshot?.pullRequest?.number, 7);
      } finally {
        watch.close();
      }
    });

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.remote'),
      'replacement',
    );

    assert.notEqual(await stamp(), before);
  },
);

const rewrites = ['origin', 'an empty symlinked include'] as const;

/**
 * a linked worktree whose origin is `o/a`, including an empty config file, and how to point it at `o/b` and back the way
 * `rewrite` names: by setting origin, or by an `insteadOf` rule in the included file.
 */
async function checkout(rewrite: (typeof rewrites)[number]) {
  const root = await scratch('witch-project-config-');
  const main = join(root, 'main');
  const worktree = join(root, 'worktree');
  const included = join(root, 'actual/included.cfg');
  await mkdir(join(root, 'actual/nested'), { recursive: true });
  await symlink('actual/nested', join(root, 'link'));
  await writeFile(included, '');
  await git(root, 'init', '-q', main);
  await git(main, 'commit', '-q', '--allow-empty', '-m', 'start');
  await git(main, 'remote', 'add', 'origin', 'https://github.com/o/a.git');
  await git(main, 'config', 'include.path', `${root}/link/../included.cfg`);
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
      const started = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();

      const { watch, state, published, step, wait, followed } = harness(
        t.onTestFinished,
        (selector, branch) => {
          if (selector === 'https://x.test/7') return pr('OPEN');

          if (selector !== '' || branch !== 'feat/x')
            return none(selector || branch);

          if (!flipping) return pr('OPEN');

          flipping = false;
          started.resolve();

          return flip().then(async () => {
            if (leave === 'during the read') await held.promise;

            if (answer === 'no pull request') throw none(branch);

            return pr('OPEN', { number: 9 });
          });
        },
        { project: async () => 'a', config: worktree },
      );

      await watch['refreshing'];
      await watch['fetching'];
      assert.equal(watch.snapshot?.pullRequest?.number, 7);
      assert.equal(watch.snapshot?.pullRequestProject, 'a');
      const before = published.length;
      const first = watch.pullRequestReadAt;
      flipping = true;
      watch.refreshPullRequest();
      await step();

      if (leave === 'during the read') {
        await started.promise;
        state.branch = 'main';
        await step();
        held.resolve();
      }

      await watch['fetching'];
      assert.notEqual(watch.pullRequestReadAt, first);

      if (leave === 'after the read') {
        assert.equal(published.at(-1)?.pullRequest, undefined);
        const discarded = watch.pullRequestReadAt;
        await step();
        await watch['fetching'];
        assert.notEqual(watch.pullRequestReadAt, discarded);
        assert.equal(watch.snapshot?.pullRequest?.number, 7);
        assert.equal(watch.snapshot?.pullRequestProject, 'a');
        state.branch = 'main';
        await step();
      }

      await wait(90_000);
      await watch['following'];
      await watch['fetching'];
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

      const { watch, wait, named, followed } = harness(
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

      await watch['refreshing'];
      await watch['following'];
      assert.deepEqual(named(), ['feat/x']);
      await wait(90_000);
      await watch['following'];
      await watch['fetching'];
      assert.deepEqual(named(), ['feat/x', 'feat/x']);
      assert.equal(followedThen, undefined);

      if (answer === 'a pull request')
        assert.deepEqual(followed(), ['#7 OPEN']);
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
        ? pr('OPEN')
        : none(selector || branch),
    {
      previous: 'refs/heads/feat/old',
      project: () => {
        if (!gated) return Promise.resolve('b');

        const read = Promise.withResolvers<string>();
        reads.push(read);

        return read.promise;
      },
    },
  );

  await settle();
  // the branch's read asked first, then the round for feat/old
  assert.equal(reads.length, 2);
  reads[0]!.resolve('a');
  await settle();
  // the branch's read asks again once gh has answered
  assert.equal(reads.length, 3);
  reads[2]!.resolve('a');
  reads[1]!.resolve('b');
  gated = false;
  await settle();
  state.branch = 'main';
  await step();
  await settle();
  assert.equal(followed(), undefined);
});

test("a lone answer for another project between two of the original's keeps what's followed and queued", async (t) => {
  const held = Promise.withResolvers<string>();
  let flipped = false;
  let answers: string[] = [];

  const { watch, state, step, wait, followed } = harness(
    t.onTestFinished,
    (selector, branch) => {
      if (selector === 'feat/old')
        return flipped
          ? pr('OPEN', { number: 8, branch: 'feat/old' })
          : unavailable();

      if (selector === '' && branch === 'feat/x') return pr('OPEN');

      return selector === '' && flipped
        ? held.promise
        : none(selector || branch);
    },
    {
      previous: 'refs/heads/feat/old',
      project: async () => answers.shift() ?? 'a',
    },
  );

  await settle();
  state.branch = 'main';
  await step();
  assert.deepEqual(followed(), ['#7 OPEN']);
  // the branch's read takes the lone answer and waits on gh while a round reads both of its own
  flipped = true;
  answers = ['b'];
  watch.refreshPullRequest();
  await wait(90_000);
  held.resolve(pr('OPEN', { number: 9, branch: 'main' }));
  await settle();
  assert.deepEqual(followed(), ['#7 OPEN', '#8 OPEN']);
  assert.equal(watch.snapshot?.followedProject, 'a');
});

test("a branch's answer of no pull request is discarded when the project reads around it differ", async (t) => {
  const answers = ['b'];

  const { watch, step } = harness(
    t.onTestFinished,
    (selector, branch) => none(selector || branch),
    { branch: 'main', project: async () => answers.shift() ?? 'a' },
  );

  await settle();
  assert.equal(watch.snapshot?.pullRequestAbsent, undefined);
  await step();
  assert.equal(watch.snapshot?.pullRequestAbsent, true);
  assert.equal(watch.snapshot?.pullRequestProject, 'a');
});
