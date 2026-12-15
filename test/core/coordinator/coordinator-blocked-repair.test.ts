import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import {
  repairContinuation,
  repairInstruction,
} from '../../../src/core/repository/pr-repair.js';
import { callControl } from '../../../src/persistence/control.js';
import { when } from '../../fixtures/coordinator.js';
import { pullRequest as openPullRequest } from '../../fixtures/repository.js';
import { until } from '../../fixtures/within.js';
import {
  blockedPrefix,
  gateOwnership,
  head,
  setup,
} from '../../fixtures/pr-repair.js';

type Session = Awaited<ReturnType<typeof setup>>;

const blockedRepairs = (s: Session, agent = s.x.a) =>
  agent.inputs.filter(({ prompt }) => prompt.startsWith(blockedPrefix));

test('a blocked repair merges the base only for a required result that never ran, and its continuation reviews no conflicts', () => {
  const repair = {
    owner: 'o',
    claim: 'c',
    pullRequest: openPullRequest(),
    blocked: true as const,
  };

  const instruction = repairInstruction(repair);

  const gate =
    /gh pr view \S+ --json state,headRefOid,baseRefName,mergeable,mergeStateStatus,isDraft,reviewDecision,statusCheckRollup succeeds and shows the pull request open at head a1b2c3 into main, MERGEABLE, with mergeStateStatus BLOCKED, not a draft, with no awaited review or requested changes, and with a nonempty check rollup whose every entry is a completed check run concluded SUCCESS, NEUTRAL or SKIPPED or a commit status in state SUCCESS/
      .source;

  const recheck = new RegExp(
    `Before each merge of main and immediately before pushing, confirm that ${gate}, that the required result is still missing for a1b2c3 and that the checkout holds only this repair's merges on top of a1b2c3; stop, leaving any merge unpushed, when one of those fails\\. If a merge conflicts, abort it, report the conflict and stop\\. Before reporting the pull request ready, read gh pr view \\S+ --json mergeStateStatus and require a successful CLEAN or HAS_HOOKS result\\.`,
  );

  for (const expected of [
    new RegExp(
      `First confirm that ${gate} and that the local branch is at a1b2c3, and stop otherwise\\.`,
    ),
    /Continue only when a required check or code scanning result has no result for a1b2c3; for any other requirement, [^.]*, report it and stop\./,
    /When the branch already contains the fetched main commit, report the missing result and stop\. Before each merge of main, run the control command with --merge-collisions /,
    recheck,
    /Push without force\. Don't merge or edit the pull request/,
  ])
    assert.match(instruction, expected);

  const continuation = repairContinuation(repair);
  assert.match(continuation, /to finish the blocked merge repair on /);
  assert.match(continuation, /--merge-collisions/);
  assert.match(continuation, recheck);
  assert.doesNotMatch(continuation, /conflicts? (the repair )?resol/);
});

test('a retargeted child that is mergeable, blocked and has no failed or pending check gets one repair turn per pull request and base', async (t) => {
  const s = await setup(t);
  const { stop } = s.watch(s.blockedRead());
  t.onTestFinished(stop);
  await until('repair', () => blockedRepairs(s).length === 1);
  await s.idle();
  const [repair] = blockedRepairs(s);
  assert.equal(repair!.author, 'witch');

  assert.match(
    repair!.prompt,
    new RegExp(
      `pull request https://github\\.com/o/r/pull/7: at head ${head(1)}, GitHub blocks the merge into main though the checks it reported pass\\.`,
    ),
  );

  assert.doesNotMatch(repair!.context ?? '', /GitHub blocked the merge/);

  assert.ok(
    s.notices().some((text) => text.startsWith('Merge blocked on')),
    'the notice stays',
  );

  assert.ok(
    s.c.snapshot.items.some(
      ({ text }) => text === 'Repairing the blocked merge on #7 into main.',
    ),
  );

  const receipts = [{ url: s.pullRequest().url, base: 'main' }];
  assert.deepEqual((await s.record()).blockedRepairs, receipts);
  s.observe(s.blockedRead({ commit: head(2) }));
  assert.equal(s.c.repair.ready(), false, 'a new head on the same base');
  await s.c.send('continue');
  await s.idle();
  assert.equal(blockedRepairs(s).length, 1);
  assert.match(s.x.a.inputs.at(-1)!.context!, /GitHub blocked the merge/);
  const reopened = await s.restart();
  s.observe(s.blockedRead({ commit: head(2) }), reopened);
  assert.equal(reopened.coordinator.repair.ready(), false, 'after a restart');
  assert.deepEqual((await s.record(reopened)).blockedRepairs, receipts);
  s.observe(s.blockedRead({ commit: head(2), base: 'release' }), reopened);

  await until(
    'repair on the new base',
    () => blockedRepairs(s, reopened.a).length === 1,
  );

  assert.deepEqual((await s.record(reopened)).blockedRepairs, [
    ...receipts,
    { url: s.pullRequest().url, base: 'release' },
  ]);
});

test('a head that moves before a blocked repair reaches the agent spends no attempt and is repaired', async (t) => {
  const s = await setup(t);
  await s.c.send('connect');

  vi.spyOn(
    s.x.a.sessions.at(-1)!.session,
    'contextUsage',
  ).mockImplementationOnce(async () => {
    s.observe(s.blockedRead({ commit: head(2) }));

    return undefined;
  });

  s.observe(s.blockedRead());
  await until('repair', () => blockedRepairs(s).length === 1);
  await s.idle();
  assert.match(blockedRepairs(s)[0]!.prompt, new RegExp(`at head ${head(2)},`));

  assert.ok(
    !s.notices().some((text) => text.startsWith("Witch didn't repair")),
  );

  assert.deepEqual((await s.record()).blockedRepairs, [
    { url: s.pullRequest().url, base: 'main' },
  ]);
});

test('a blocked merge starts no repair off the pull request head or on an unclaimed pull request', async (t) => {
  const s = await setup(t);
  s.observe({ ...s.blockedRead(), commit: head(9) });
  assert.equal(s.c.repair.ready(), false, 'a local head GitHub has not seen');

  const result = await callControl(await s.x.binding(), {
    kind: 'release',
    claim: s.x.coordination.snapshot.ownClaim!.id,
  });

  assert.equal(result.kind, 'released');
  await s.x.claim('task:other', 'other work');
  s.observe(s.blockedRead());
  await s.c.send('work');
  await s.idle();
  assert.equal(blockedRepairs(s).length, 0);
  assert.deepEqual((await s.record()).blockedRepairs ?? [], []);
});

test('a fresh read that is no longer blocked admits no repair and spends no attempt', async (t) => {
  const s = await setup(t);
  let reads = 0;

  s.c.repair.setRefresh(async () => {
    if (!reads++) s.observe(s.blockedRead({ mergeStateStatus: 'CLEAN' }));
  });

  s.observe(s.blockedRead());
  await until('the fresh read', () => reads === 1);
  await s.quiet();
  assert.equal(blockedRepairs(s).length, 0);
  assert.deepEqual((await s.record()).blockedRepairs ?? [], []);
  s.observe(s.blockedRead());

  await until(
    'repair once blocked again',
    () => blockedRepairs(s).length === 1,
  );
});

test('a head that moves during a blocked repair admission is repaired at the new head', async (t) => {
  const s = await setup(t);
  const gate = gateOwnership(s);
  s.observe(s.blockedRead());
  await gate.entered;
  s.observe(s.blockedRead({ commit: head(2) }));
  gate.release();
  await until('repair', () => blockedRepairs(s).length === 1);
  await s.idle();
  assert.match(blockedRepairs(s)[0]!.prompt, new RegExp(`at head ${head(2)},`));
  assert.equal(blockedRepairs(s).length, 1);
});

test('a refused ownership check declines the blocked repair and spends no attempt', async (t) => {
  const s = await setup(t);
  const repository = s.blockedRead();
  await s.c.send('connect');
  s.losePullRequestBeforeInput(repository);
  s.observe(repository);

  const declined =
    "Witch didn't repair the blocked merge on #7: this session's checkout or claim no longer matches it.";

  await when(s.c, () => s.notices().includes(declined));
  await s.afterAutomatic();
  assert.equal(s.x.a.inputs.length, 1);
  assert.deepEqual((await s.record()).blockedRepairs ?? [], []);
  s.observe(repository);
  assert.equal(s.c.repair.ready(), false, 'declined until the next prompt');
  await s.c.send('next prompt');
  await until('repair', () => blockedRepairs(s).length === 1);
});
