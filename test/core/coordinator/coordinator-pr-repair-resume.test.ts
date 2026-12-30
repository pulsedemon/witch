import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { checkoutHead } from '../../../src/core/repository/repair-checkout.js';
import { TurnGate } from '../../fixtures/agent.js';
import { git } from '../../fixtures/coordination.js';
import { identity } from '../../fixtures/git.js';
import {
  checkPrefix,
  job,
  repairPrefix,
  setup,
} from '../../fixtures/pr-repair.js';
import { within } from '../../fixtures/within.js';

/** a session that claims, and by default opened, #7, whose published head conflicts with a base commit it can merge. */
async function claimed(t: TestContext, openedPr = true) {
  const s = await setup(t);
  const g = (...args: string[]) => git('-C', s.cwd, ...args);
  const head = async () => (await g('rev-parse', 'HEAD')).stdout.trim();

  const commit = (message: string) =>
    g(...identity, 'commit', '--allow-empty', '-m', message);

  await writeFile(join(s.cwd, 'tracked.txt'), 'original');
  await g('add', 'tracked.txt');
  await commit('common');
  await g('branch', 'repair-base');
  await commit('published work');
  const published = await head();
  await g('switch', 'repair-base');
  await commit('base work');
  const base = await head();
  await g('switch', 'feat/x');
  const read = s.read({ commit: published }, undefined, base);
  const pr = read.pullRequest!;

  const claimed = await callControl(await s.x.binding(), {
    kind: 'claim',
    openedPr,
    input: { reference: pr.url, summary: 'opened repair' },
  });

  assert.equal(claimed.kind, 'claimed');

  const live = (client: { coordinator: typeof s.c } = s.x) =>
    client.coordinator.repair.setLive({
      onBase: async (request: PullRequest, second: string) =>
        request.url === pr.url && second === base,
      readPullRequestByUrl: async () => pr,
      refreshPullRequest: () => {},
    });

  live();

  /** the repair's merge and a correction on top of it. */
  const repair = async () => {
    await g(...identity, 'merge', '--no-ff', base);
    await commit('correction');

    return head();
  };

  return { s, g, head, commit, published, base, read, pr, live, repair };
}

const stalled = (local: string, published: string) =>
  `Witch didn't repair the conflict on #7: the checkout is at ${local}, not the pull request head ${published}, after an earlier repair attempt. Ask the agent to reconcile the checkout with that head.`;

test.for([
  ['opened', true],
  ['claimed, not opened,', false],
] as const)(
  'a conflict repair on a pull request the session %s that ends unpushed resumes once and then reports the stall',
  async ([, openedPr], t) => {
    const { s, published, read, repair } = await claimed(t, openedPr);
    let prepared = '';

    s.x.a.onSend = async (prompt) => {
      if (!prompt.startsWith(repairPrefix) || prepared) return;

      prepared = await repair();
      s.observe({ ...read, commit: prepared });
    };

    s.observe(read);

    await s.afterAutomatic(() =>
      s.notices().includes(stalled(prepared, published)),
    );

    assert.equal(s.repairs().length, 2);

    assert.match(
      s.repairs()[1]!.prompt,
      new RegExp(`local branch at ${prepared}`),
    );

    assert.deepEqual((await s.record()).conflictRepairs, [
      {
        url: read.pullRequest!.url,
        commit: published,
        base: 'main',
        resumed: true,
        left: prepared,
      },
    ]);
  },
);

test('a commit made while a repair turn waits on its cleanup is not the commit the turn left', async (t) => {
  const { s, head, commit, published, read, repair } = await claimed(t);
  const coordination = s.x.coordination;
  const endTurn = coordination.endTurn.bind(coordination);
  let prepared = '';
  let child = '';

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(repairPrefix) || prepared) return;

    prepared = await repair();
    s.observe({ ...read, commit: prepared });
  };

  vi.spyOn(coordination, 'endTurn').mockImplementationOnce(async (turn) => {
    await commit('unrelated work');
    child = await head();
    s.observe({ ...read, commit: child });
    await endTurn(turn);
  });

  s.observe(read);
  await s.afterAutomatic(() => s.notices().includes(stalled(child, published)));
  assert.equal(s.repairs().length, 1);
  assert.equal((await s.record()).conflictRepairs?.[0]?.left, prepared);
});

test('a repair whose review ends unpushed resumes from the commit its turn left', async (t) => {
  const { s, g, head, base, read } = await claimed(t);
  const follow = 'Continue the task that requested /review';
  vi.spyOn(s.c, 'review').mockImplementation(async () => true);
  let prepared = '';

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(repairPrefix) || prepared) return;

    await g(...identity, 'merge', '--no-ff', base);
    await s.requestReview();
    prepared = await head();
    s.observe({ ...read, commit: prepared });
  };

  s.observe(read);
  await s.afterAutomatic(() => s.repairs().length === 2);
  assert.ok(s.x.a.inputs.some(({ prompt }) => prompt.startsWith(follow)));

  assert.match(
    s.repairs()[1]!.prompt,
    new RegExp(`local branch at ${prepared}`),
  );
});

/**
 * a repair turn that merges and requests /review, and a continuation that commits a correction. a `queued` prompt sent
 * during the repair turn commits unrelated work before the continuation, and `then` runs in the continuation after it
 * commits.
 */
function reviewedRepair(
  { s, g, head, commit, base, read }: Awaited<ReturnType<typeof claimed>>,
  queued?: string,
  then?: () => Promise<unknown>,
) {
  const follow = 'Continue the task that requested /review';
  vi.spyOn(s.c, 'review').mockImplementation(async () => true);
  const commits = { merged: '', unrelated: '', corrected: '' };

  const made = async (key: keyof typeof commits, message?: string) => {
    if (message) await commit(message);

    commits[key] = await head();
    s.observe({ ...read, commit: commits[key] });
  };

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(repairPrefix) && !commits.merged) {
      await g(...identity, 'merge', '--no-ff', base);
      await s.requestReview();
      await made('merged');

      if (queued) void s.c.send(queued);
    } else if (prompt === queued) await made('unrelated', 'unrelated work');
    else if (prompt.startsWith(follow) && !commits.corrected) {
      await made('corrected', 'correction');
      await then?.();
    }
  };

  return commits;
}

test('a repair whose review continuation commits a correction and ends unpushed resumes from that correction', async (t) => {
  const session = await claimed(t);
  const { s, read } = session;
  const commits = reviewedRepair(session);
  s.observe(read);
  await s.afterAutomatic(() => s.repairs().length === 2);
  assert.ok(commits.corrected);

  assert.match(
    s.repairs()[1]!.prompt,
    new RegExp(`local branch at ${commits.corrected}`),
  );
});

test("a commit a queued prompt makes before a repair's review continuation is not saved as the repair's", async (t) => {
  const session = await claimed(t);
  const { s, published, read } = session;
  const commits = reviewedRepair(session, 'commit unrelated work');
  s.observe(read);

  await s.afterAutomatic(() =>
    s.notices().includes(stalled(commits.corrected, published)),
  );

  assert.ok(commits.unrelated);
  assert.equal(s.repairs().length, 1);
  assert.equal((await s.record()).conflictRepairs?.[0]?.left, commits.merged);
});

test('a review continuation that ends off the pull request branch keeps the saved repair commit', async (t) => {
  const session = await claimed(t);
  const { s, g, read } = session;

  const commits = reviewedRepair(session, undefined, () =>
    g('switch', '-c', 'elsewhere'),
  );

  s.observe(read);
  await s.afterAutomatic(() => !!commits.corrected);
  await s.idle();
  assert.equal(s.repairs().length, 1);
  assert.equal((await s.record()).conflictRepairs?.[0]?.left, commits.merged);
});

test('a repair turn that ends on another branch saves no commit', async (t) => {
  const { s, g, base, read } = await claimed(t);

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(repairPrefix)) return;

    await g(...identity, 'merge', '--no-ff', base);
    await g('switch', 'repair-base');
  };

  s.observe(read);
  await s.afterAutomatic(() => s.repairs().length === 1);
  await s.idle();
  assert.equal((await s.record()).conflictRepairs?.[0]?.left, undefined);
});

for (const [left, args] of [
  ['detaches', ['--detach']],
  ['switches branch', ['-c', 'elsewhere']],
] as const)
  test(`a repair's review continuation whose checkout ${left} after its binding checks sends no input`, async (t) => {
    const session = await claimed(t);
    const { s, g, read } = session;
    const commits = reviewedRepair(session);
    const continuing = s.c.repair.continuing.bind(s.c.repair);

    // after the live binding read, with the watched branch unchanged
    vi.spyOn(s.c.repair, 'continuing').mockImplementation((repair) => {
      const options = continuing(repair)!;

      return {
        ...options,
        checkRepairCheckout: async () => {
          await g('switch', ...args);

          return options.checkRepairCheckout!();
        },
      };
    });

    s.observe(read);

    await s.afterAutomatic(() =>
      s.notices().some((text) => text.endsWith('the checkout left feat/x.')),
    );

    assert.equal(commits.corrected, '');
    assert.equal((await s.record()).conflictRepairs?.[0]?.left, commits.merged);
  });

test('the checkout read keeps a branch name with a line separator, and a branch named (detached) with its commit', async (t) => {
  const { s, g, head } = await claimed(t);
  const read = () => checkoutHead(s.cwd, AbortSignal.timeout(5000));

  for (const branch of ['feat/review\u2028fix', '(detached)']) {
    await g('switch', '-c', branch);
    assert.deepEqual(await read(), { branch, commit: await head() });
  }
});

test('a conflict repair a restart stops after its merge and a correction resumes on reopening', async (t) => {
  const { s, read, repair, live } = await claimed(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(read);
  await within(gate.entered, 5000, 'repair');
  const prepared = await repair();
  const reopened = await s.restart();
  live(reopened);
  s.observe({ ...read, commit: prepared }, reopened);

  await s.afterAutomatic(
    () => s.repairs(reopened.a).length > 0,
    reopened.coordinator,
  );

  assert.match(
    s.repairs(reopened.a)[0]!.prompt,
    new RegExp(`local branch at ${prepared}`),
  );
});

test("a check repair leaves a conflict repair's saved commit alone", async (t) => {
  const { s, commit, published, read } = await claimed(t);
  s.observe(read);
  await s.afterAutomatic(() => s.repairs().length === 1);
  assert.equal((await s.record()).conflictRepairs?.[0]?.left, published);

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(checkPrefix)) await commit('check fix');
  };

  s.observe(
    s.read({
      commit: published,
      mergeable: 'MERGEABLE',
      checks: 'failing',
      failed: [{ name: 'verify', url: job(1) }],
    }),
  );

  await s.afterAutomatic(() =>
    s.x.a.inputs.some(({ prompt }) => prompt.startsWith(checkPrefix)),
  );

  assert.equal((await s.record()).conflictRepairs?.[0]?.left, published);
});
