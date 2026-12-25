import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import * as github from '../../../src/core/review/github-reviews.js';
import { answerInstruction } from '../../../src/core/coordination/peer-requests.js';
import { conversationRecordSchema } from '../../../src/core/state.js';
import type { Repository } from '../../../src/core/repository/repository.js';
import { parsePullRequest } from '../../../src/core/repository/pull-requests.js';
import {
  repairContinuation,
  repairInstruction,
} from '../../../src/core/repository/pr-repair.js';
import { callControl } from '../../../src/persistence/control.js';
import { TurnGate } from '../../fixtures/agent.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import { turns, unitFixture, when } from '../../fixtures/coordinator.js';
import { git, unitCoordinationFixture } from '../../fixtures/coordination.js';
import { within } from '../../fixtures/within.js';
import {
  pullRequest as openPullRequest,
  repositoryRead,
  view,
} from '../../fixtures/repository.js';
import {
  checkPrefix,
  checkRepairs,
  failing,
  gateOwnership,
  head,
  job,
  repairPrefix,
  setup,
} from '../../fixtures/pr-repair.js';

test("every turn carries the branch's pull request conflict until it clears", async () => {
  const f = await unitFixture();

  try {
    const pullRequest = openPullRequest({ mergeable: 'CONFLICTING' });
    f.coordinator.conflict = { pullRequest, baseTip: 'f00' };
    await f.coordinator.send('First');

    assert.match(
      f.a.inputs.at(-1)!.context!,
      /^Witch confirmed on GitHub that pull request #7 \(https:\/\/github\.com\/o\/r\/pull\/7\) at head a1b2c3 conflicts with its base branch main, whose tip was f00 when observed, and hasn't confirmed a resolution since\. Passing checks do not make it mergeable\./m,
    );

    f.coordinator.conflict = { pullRequest };
    await f.coordinator.send('Second');

    assert.match(
      f.a.inputs.at(-1)!.context!,
      /^Witch confirmed on GitHub that pull request #7 \S+ at head a1b2c3 conflicts with its base branch main and hasn't confirmed/m,
    );

    f.coordinator.conflict = undefined;
    await f.coordinator.send('Third');
    assert.doesNotMatch(f.a.inputs.at(-1)!.context ?? '', /pull request #7/);
  } finally {
    await f.coordinator.close();
  }
});

test('a turn names the blocked pull request the checkout left', async (t) => {
  const s = await setup(t);
  const { pullRequest, pullRequestProject } = s.blockedRead();

  s.x.coordination.updateRepository(
    repositoryRead({
      branch: 'main',
      pullRequestAbsent: true,
      followed: [pullRequest!],
      followedProject: pullRequestProject,
    }),
  );

  await s.c.send('check the previous pull request');

  assert.match(
    s.x.a.inputs.at(-1)!.context!,
    /https:\/\/github\.com\/o\/r\/pull\/7, GitHub blocked the merge/,
  );

  s.observe(s.blockedRead({ mergeStateStatus: 'CLEAN' }));
  await s.c.send('check the current pull request');

  assert.doesNotMatch(
    s.x.a.inputs.at(-1)!.context ?? '',
    /GitHub blocked the merge/,
  );
});

test('conflict and check repairs require foreground checks and review in the same turn', () => {
  const binding = { owner: 'o', claim: 'c', pullRequest: openPullRequest() };
  const failed = { ...binding, failed: [{ name: 'verify' }] };

  for (const prompt of [repairInstruction, repairContinuation]) {
    assert.doesNotMatch(
      prompt({ ...binding, blocked: true }),
      /in the foreground/,
    );

    for (const repair of [binding, failed])
      assert.match(
        prompt(repair),
        /Finish the repair's checks in the foreground and request any required \/review before this turn ends\. Don't leave either step to a later run/,
      );
  }
});

test('only a conflict or check repair says what follows a blocker stop that leaves the review loop open', () => {
  const binding = { owner: 'o', claim: 'c', pullRequest: openPullRequest() };

  const again =
    " When the review stopped on blockers and Witch's instruction above doesn't end the review loop, that outcome authorizes no push: fix or decline each outstanding blocker, commit any fixes and apply the push review rule to the resulting change. End this turn once Witch admits a /review that rule calls for, and where the rule sends the change to a spell review of the exact outgoing change, push only after that review. ";

  for (const repair of [binding, { ...binding, failed: [{ name: 'verify' }] }])
    assert.ok(repairContinuation(repair).includes(again));

  assert.ok(!repairContinuation({ ...binding, blocked: true }).includes(again));
});

test('a conflict on the claimed pull request starts one repair turn per head and base, with its own instruction', async (t) => {
  const s = await setup(t);
  s.observe(s.read());
  await s.afterAutomatic(() => s.repairs().length === 1);
  const [repair] = s.repairs();
  assert.equal(repair!.author, 'witch');

  assert.match(
    repair!.prompt,
    new RegExp(
      `pull request https://github\\.com/o/r/pull/7: head ${head(1)} conflicts with main, whose tip was f00\\.`,
    ),
  );

  assert.match(
    repair!.prompt,
    new RegExp(
      `gh pr view https://github\\.com/o/r/pull/7 --json state,headRefOid,baseRefName,mergeable\\. Stop on any failed read, a pull request no longer open at head ${head(1)} into main, or MERGEABLE\\. For UNKNOWN, recheck in the foreground every 10 seconds for up to one minute\\. Proceed only on CONFLICTING with the local branch at ${head(1)}\\. Otherwise report the blocker and stop without merging\\.`,
    ),
  );

  assert.match(repair!.prompt, /Don't merge or edit the pull request/);
  assert.match(repair!.prompt, /pull request, except to remove the Closes/);
  assert.doesNotMatch(repair!.context ?? '', /Witch confirmed on GitHub/);

  assert.ok(
    s.c.snapshot.items.some(
      ({ text }) => text === 'Repairing the conflict on #7 with main.',
    ),
  );

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url: s.pullRequest().url, commit: head(1), base: 'main' },
  ]);

  s.observe(s.read());
  assert.equal(s.c.repair.ready(), false, 'the same head and base');
  await s.c.send('continue');
  await s.idle();
  assert.equal(s.repairs().length, 1);
  s.observe(s.read({ commit: head(2) }));
  await s.afterAutomatic(() => s.repairs().length === 2);
});

test('a repair is flagged automatic from its admission read until it settles', async (t) => {
  const s = await setup(t);
  const refreshed = Promise.withResolvers<void>();
  s.c.repair.setRefresh(() => refreshed.promise);
  const published: [string, boolean][] = [];

  s.c.subscribe(() =>
    published.push([s.c.snapshot.phase, !!s.c.snapshot.automatic]),
  );

  s.observe(s.read());

  try {
    await when(s.c, () => !!s.c.snapshot.automatic);
    assert.equal(s.c.snapshot.phase, 'idle');
    assert.equal(s.repairs().length, 0);
  } finally {
    // a refresh left pending would hang the session's close
    refreshed.resolve();
  }

  await when(s.c, () => s.repairs().length === 1 && !s.c.snapshot.automatic);
  assert.equal(s.c.snapshot.phase, 'idle');
  const running = published.filter(([phase]) => phase === 'running');
  assert.ok(running.length > 0);

  assert.deepEqual(
    running,
    running.map(() => ['running', true]),
  );
});

test('a conflict kept through an uncomputed read, or on an unclaimed pull request, starts no repair', async (t) => {
  const s = await setup(t);
  const conflicting = s.pullRequest();
  s.observe(s.read({ mergeable: 'UNKNOWN', commit: head(2) }, conflicting));
  assert.equal(s.c.repair.ready(), false, 'a pushed head');
  s.observe(s.read({ mergeable: 'UNKNOWN', base: 'release' }, conflicting));
  assert.equal(s.c.repair.ready(), false, 'a new base');
  await s.c.send('work');
  await s.idle();
  assert.equal(s.repairs().length, 0);

  const result = await callControl(await s.x.binding(), {
    kind: 'release',
    claim: s.x.coordination.snapshot.ownClaim!.id,
  });

  assert.equal(result.kind, 'released');
  await s.x.claim('task:other', 'other work');
  s.observe(s.read());
  await s.c.send('more work');
  await s.idle();
  assert.equal(s.repairs().length, 0);

  assert.ok(
    !s.notices().some((text) => text.startsWith("Witch didn't repair")),
  );

  await callControl(await s.x.binding(), {
    kind: 'release',
    claim: s.x.coordination.snapshot.ownClaim!.id,
  });

  await s.x.claim(s.pullRequest().url, 'repair task');
  await s.afterAutomatic(() => s.repairs().length === 1);
});

test('a repair waits for the running and queued user turns, and a prompt sent during it steers into it', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  const first = s.c.send('long user turn');
  await within(gate.entered, 5000, 'user turn');
  // a refused steer leaves the prompt queued for a turn of its own
  s.x.a.refuseSteer = true;
  await s.c.send('queued user turn');
  s.observe(s.read());
  gate.open();
  s.x.a.gate = undefined;
  await first;
  s.x.a.refuseSteer = false;
  await s.afterAutomatic(() => s.repairs().length === 1);

  const prompts = s.x.a.inputs.map(({ prompt }) =>
    prompt.startsWith(repairPrefix) ? 'repair' : prompt,
  );

  assert.deepEqual(prompts, ['long user turn', 'queued user turn', 'repair']);
  const second = new TurnGate();
  s.x.a.gate = second;
  s.observe(s.read({ commit: head(2) }));
  await within(second.entered, 5000, 'second repair');
  await s.c.send('sent during the repair');
  assert.deepEqual(s.c.snapshot.queue, []);
  assert.deepEqual(s.x.a.steers, ['sent during the repair']);
  second.open();
  s.x.a.gate = undefined;
  await s.idle();

  assert.ok(
    !s.x.a.inputs.some(({ prompt }) => prompt === 'sent during the repair'),
  );
});

test('a stopped repair holds automatic turns until the next prompt and is never repeated', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(s.read());
  await within(gate.entered, 5000, 'repair');
  await s.c.interrupt();
  await s.idle();
  s.x.a.gate = undefined;
  s.observe(s.read({ commit: head(2) }));
  await s.quiet();
  assert.equal(s.repairs().length, 1, 'held after the stop');
  await s.c.send('next prompt');
  await s.afterAutomatic(() => s.repairs().length === 2);
  assert.match(s.repairs()[1]!.prompt, new RegExp(`head ${head(2)}`));
  s.observe(s.read());
  await s.c.send('another prompt');
  await s.idle();
  assert.equal(s.repairs().length, 2, 'the stopped head');
});

test('a failed repair keeps the queue for the composer and its head attempted', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.x.a.failNext = true;
  s.observe(s.read());
  await within(gate.entered, 5000, 'repair');
  s.x.a.refuseSteer = true;
  await s.c.send('queued behind the repair');
  gate.open();
  s.x.a.gate = undefined;
  await s.idle();
  assert.deepEqual(s.c.snapshot.queue, ['queued behind the repair']);

  assert.equal(
    s.x.a.inputs.filter(({ prompt }) => prompt === 'queued behind the repair')
      .length,
    0,
  );

  assert.equal((await s.record()).conflictRepairs?.length, 1);
  assert.equal(s.c.repair.ready(), false);
});

test('restarting a conflict repair keeps its head and base attempted while a new head or base still repairs', async (t) => {
  const s = await setup(t);
  const { read } = s;
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(read());
  await gate.entered;
  const reopened = await s.restart();
  const { coordinator: c, a } = reopened;
  s.observe(read(), reopened);
  assert.equal(c.repair.ready(), false);
  await c.send('after restart');

  assert.deepEqual(
    a.inputs.map(({ prompt }) => prompt),
    ['after restart'],
  );

  s.observe(read({ commit: head(2) }), reopened);
  await s.afterAutomatic(() => a.inputs.length === 2, c);
  s.observe(read({ commit: head(2), base: 'release' }), reopened);
  await s.afterAutomatic(() => a.inputs.length === 3, c);
  const { url } = s.pullRequest();

  assert.deepEqual((await s.record(reopened)).conflictRepairs, [
    { url, commit: head(1), base: 'main' },
    { url, commit: head(2), base: 'main' },
    { url, commit: head(2), base: 'release' },
  ]);
});

test('a checkout on another branch declines the repair with one notice until the next prompt', async (t) => {
  const s = await setup(t);
  await git('-C', s.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  s.observe(s.read());

  await s.afterAutomatic(() =>
    s
      .notices()
      .includes(
        "Witch didn't repair the conflict on #7: this session's checkout or claim no longer matches it.",
      ),
  );

  assert.equal(s.c.repair.ready(), false, 'declined until the next prompt');
  s.observe(s.read());
  await s.quiet();
  assert.equal(s.repairs().length, 0);

  assert.equal(
    s.notices().filter((text) => text.startsWith("Witch didn't repair")).length,
    1,
  );

  await git('-C', s.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x');
  await s.c.send('back on the branch');
  await s.afterAutomatic(() => s.repairs().length === 1);
});

test('a refused ownership check before native input declines the conflict repair until the next prompt', async (t) => {
  const s = await setup(t);
  const repository = s.read();
  await s.c.send('connect');
  s.losePullRequestBeforeInput(repository);
  s.observe(repository);

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith("Witch didn't repair")),
  );

  const declined = `Witch didn't repair the conflict on #7: this session's checkout or claim no longer matches it.`;
  assert.ok(s.notices().includes(declined));
  assert.equal(s.x.a.inputs.length, 1);
  assert.equal(s.c.snapshot.error, undefined);
  assert.deepEqual((await s.record()).conflictRepairs ?? [], []);
  s.observe(repository);
  assert.equal(s.c.repair.ready(), false);
  await s.c.send('next prompt');
  await s.afterAutomatic(() => s.x.a.inputs.length === 3);
  assert.equal(s.x.a.inputs.at(-1)!.author, 'witch');
});

test('losing the claim or the base during a repair stops it once', async (t) => {
  for (const kind of ['claim', 'base'] as const) {
    const s = await setup(t, kind === 'claim' ? 'A' : 'B');
    const gate = new TurnGate();
    s.x.a.gate = gate;
    s.observe(s.read());
    await within(gate.entered, 5000, 'repair');

    if (kind === 'claim') {
      const result = await callControl(await s.x.binding(), {
        kind: 'release',
        claim: s.x.coordination.snapshot.ownClaim!.id,
      });

      assert.equal(result.kind, 'released');
    } else {
      const replacement = Promise.withResolvers<void>();
      s.x.a.onSend = async () => replacement.resolve();
      s.observe(s.read({ base: 'release' }));
      s.observe(s.read({ base: 'release' }));
      await replacement.promise;
      assert.equal(s.repairs().length, 2);
    }

    assert.equal(
      (await within(gate.result, 5000, `${kind} repair stopped`)).status,
      'interrupted',
    );

    gate.open();
    await s.idle();
    s.observe(s.read());

    assert.equal(
      s.notices().filter((text) => text.startsWith('Conflict repair stopped'))
        .length,
      1,
      kind,
    );

    assert.equal(
      s.x.a.stops.filter(({ operation }) => operation === 'interrupt').length,
      1,
      kind,
    );
  }
});

test('an admission overtaken by a prompt or a stop records nothing and repairs once they clear', async (t) => {
  for (const kind of ['prompt', 'stop'] as const) {
    const s = await setup(t, kind === 'prompt' ? 'A' : 'B');
    const gate = gateOwnership(s);
    s.observe(s.read());
    await within(gate.entered, 5000, 'ownership check');
    const sent = kind === 'prompt' ? s.c.send('user prompt') : s.c.interrupt();
    gate.release();
    await sent;
    await s.idle();

    if (kind === 'stop') {
      await s.quiet();
      assert.equal(s.repairs().length, 0, kind);
      assert.deepEqual((await s.record()).conflictRepairs ?? [], [], kind);
      await s.c.send('user prompt');
    }

    await s.afterAutomatic(() => s.repairs().length === 1);

    assert.deepEqual(
      s.x.a.inputs.map(({ prompt }) =>
        prompt.startsWith(repairPrefix) ? 'repair' : prompt,
      ),
      ['user prompt', 'repair'],
      kind,
    );
  }
});

test('a native run that starts during a repair admission holds the repair until it ends', async (t) => {
  const s = await setup(t, 'A');
  const gate = gateOwnership(s);
  s.observe(s.read());
  await within(gate.entered, 5000, 'ownership check');
  const emit = s.x.a.sessions.at(-1)!.options.onEvent;
  emit({ type: 'running', running: true });
  gate.release();
  await s.quiet();
  assert.equal(s.repairs().length, 0);
  emit({ type: 'running', running: false });
  await s.afterAutomatic(() => s.repairs().length === 1);
});

test('an error reported while a repair admission unwinds keeps a prompt the run held from dispatching', async (t) => {
  const s = await setup(t, 'A');
  const gate = gateOwnership(s);
  s.observe(s.read());
  await within(gate.entered, 5000, 'ownership check');
  const emit = s.x.a.sessions.at(-1)!.options.onEvent;
  emit({ type: 'running', running: true });
  await s.c.send('held prompt');
  s.c.report(new Error('Reported while held'));
  emit({ type: 'running', running: false });
  gate.release();
  await s.quiet();
  assert.ok(!s.x.a.inputs.some(({ prompt }) => prompt === 'held prompt'));
  assert.equal(s.c.snapshot.error, 'Reported while held');
  assert.deepEqual(s.c.snapshot.queue, ['held prompt']);
});

test('a prompt submitted after an error while a repair admission unwinds still runs', async (t) => {
  const s = await setup(t, 'A');
  const gate = gateOwnership(s);
  s.observe(s.read());
  await within(gate.entered, 5000, 'ownership check');
  s.c.report(new Error('Reported during the admission'));
  await s.c.send('after the error');

  try {
    // the composer leaves the queue alone while the submission waits on the older drain
    assert.equal(s.c.snapshot.queueOwned, true);
  } finally {
    gate.release();
  }

  await when(s.c, () =>
    s.x.a.inputs.some(({ prompt }) => prompt === 'after the error'),
  );
});

function trackRepairDrain(s: Awaited<ReturnType<typeof setup>>) {
  const delivery = s.c['delivery'];
  const drain = delivery.drained;
  let same = false;

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(repairPrefix))
      same = !!drain && delivery.drained === drain;
  };

  return () => same;
}

test("a head observed during another head's admission repairs in the same drain", async (t) => {
  const s = await setup(t);
  const gate = gateOwnership(s);
  s.observe(s.read());
  await within(gate.entered, 5000, 'ownership check');
  const sameDrain = trackRepairDrain(s);
  s.observe(s.read({ commit: head(2) }));
  gate.release();
  await s.afterAutomatic(() => s.repairs().length === 1);
  assert.ok(sameDrain());
  assert.match(s.repairs()[0]!.prompt, new RegExp(`head ${head(2)}`));

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url: s.pullRequest().url, commit: head(2), base: 'main' },
  ]);
});

test('switching conversations during an admission admits nothing', async (t) => {
  const s = await setup(t);
  const original = s.c.snapshot.conversation!.id;
  const gate = gateOwnership(s);
  s.observe(s.read());
  await within(gate.entered, 5000, 'ownership check');
  const switched = s.c.newConversation('a');
  gate.release();
  await switched;
  await s.idle();
  assert.equal(s.repairs().length, 0);

  const saved = conversationRecordSchema.parse(
    JSON.parse(
      await readFile(
        join(s.f.store.root, 'conversations', original, 'state.json'),
        'utf8',
      ),
    ),
  );

  assert.equal(saved.conflictRepairs, undefined);
});

test('a waiting peer answer runs before the repair, and one arriving during its admission runs after it', async (t) => {
  const s = await setup(t);
  const b = await s.f.start('B');
  await b.claim('task:asker');

  const ask = async (message: string) => {
    const asked = await callControl(await b.binding(), {
      kind: 'ask',
      claim: s.x.coordination.snapshot.ownClaim!.id,
      message,
    });

    assert.equal(asked.kind, 'peer-request');
    await s.x.coordination.context();
  };

  const release = s.c.holdPromptDelivery();
  s.observe(s.read());
  await ask('What did this task find?');
  release();
  await s.afterAutomatic(() => s.repairs().length === 1);
  const gate = gateOwnership(s);
  s.observe(s.read({ commit: head(2) }));
  await within(gate.entered, 5000, 'ownership check');
  await ask('And now?');
  gate.release();

  await s.afterAutomatic(
    () =>
      s.x.a.inputs.filter(({ prompt }) => prompt === answerInstruction)
        .length === 2,
  );

  assert.deepEqual(
    s.x.a.inputs.map(({ prompt }) =>
      prompt === answerInstruction
        ? 'peer'
        : prompt.startsWith(repairPrefix)
          ? 'repair'
          : prompt,
    ),
    ['peer', 'repair', 'repair', 'peer'],
  );
});

test('an ownership check that throws declines with its error, reported once per blocker and conversation', async (t) => {
  const s = await setup(t);
  const owns = vi.spyOn(s.x.coordination.reviews, 'owns');
  owns.mockRejectedValue(new Error('Ledger unavailable.'));
  s.observe(s.read());
  const blocker = "Witch didn't repair the conflict on #7: Ledger unavailable.";
  const count = () => s.notices().filter((text) => text === blocker).length;
  await s.afterAutomatic(() => count() === 1);
  assert.equal(s.c.snapshot.error, undefined);
  assert.equal(s.repairs().length, 0);
  await s.c.send('retry');
  await s.idle();
  s.observe(s.read());
  await s.quiet();
  assert.equal(count(), 1);
  await s.c.newConversation('a');
  assert.equal(count(), 0);
  const claim = await s.x.claim(s.pullRequest().url, 'repair task');
  assert.equal(claim.kind, 'claimed');
  s.observe(s.read());
  await s.quiet();
  assert.equal(count(), 1);
  owns.mockRejectedValue(new Error('Git unavailable.'));
  await s.c.send('retry again');
  const changed = "Witch didn't repair the conflict on #7: Git unavailable.";
  await s.afterAutomatic(() => s.notices().includes(changed));
});

test('a restart while the final ownership check runs keeps the head attempted', async (t) => {
  const s = await setup(t);
  const reviews = s.x.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let calls = 0;

  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (++calls === 2) {
      entered.resolve();
      await released.promise;
    }

    return owns(...args);
  });

  s.observe(s.read());
  await within(entered.promise, 5000, 'final ownership check');
  const id = s.c.snapshot.conversation!.id;
  const closing = s.c.close({ restart: true });
  released.resolve();
  await closing;
  const reopened = await s.f.start('A', { conversation: id });
  assert.equal((await s.record(reopened)).conflictRepairs?.length, 1);
  s.observe(s.read(), reopened);
  await reopened.coordinator.send('after restart');
  await s.idle(reopened.coordinator);
  assert.equal(s.repairs().length + s.repairs(reopened.a).length, 0);
});

test('a conflict observed while a review-feedback admission reads GitHub repairs in the same drain', async (t) => {
  const s = await setup(t);
  const source = reviewSource();
  source.pullRequest = { ...s.pullRequest(), mergeable: undefined };
  source.closingIssues = [];
  const kept = s.pullRequest();
  let sameDrain: (() => boolean) | undefined;

  vi.spyOn(github, 'readGitHubReviews').mockImplementation(async () => {
    sameDrain ??= trackRepairDrain(s);
    // the head's readiness lapses through an uncomputed read and returns
    s.observe(s.read({ mergeable: 'UNKNOWN' }, kept));
    s.observe(s.read());

    return structuredClone(source);
  });

  const mergeable = s.read({ mergeable: 'MERGEABLE' });
  s.x.coordination.updateRepository(mergeable);
  s.c.feedback.updateRepository(mergeable);
  s.c.repair.observe(mergeable);
  await s.c.feedback.observe(structuredClone(source));
  await s.afterAutomatic(() => s.repairs().length === 1);
  assert.ok(sameDrain?.());
  assert.ok(s.x.a.inputs[0]!.prompt.startsWith(repairPrefix));
});

test('the watch reports a conflict after switching conversations and closes for restart with delivery held', async (t) => {
  const s = await setup(t);
  const release = s.c.holdPromptDelivery();
  const status = s.read();
  const { changed, stop } = s.watch(status);

  try {
    await when(s.c, () => s.c.repair.ready());
    await s.c.newConversation('a');
    Object.assign(status, s.read({ base: 'release' }));
    changed();

    await when(s.c, () =>
      s.notices().some((text) => text.includes('conflicts with release')),
    );

    await s.c.close({ restart: true });
    changed();
    await setImmediate();
  } finally {
    release();
    stop();
  }

  assert.equal(s.repairs().length, 0);
});

test('a new conflict does not steer prompts a replied turn refused', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.x.a.replied = true;
  s.x.a.refuseSteer = true;
  void s.c.send('long turn');
  await within(gate.entered, 5000, 'user turn');
  await s.c.send('queued prompt');
  assert.deepEqual(s.c.snapshot.queue, ['queued prompt']);
  s.x.a.refuseSteer = false;
  s.observe(s.read());
  await setImmediate();
  assert.deepEqual(s.x.a.steers, []);
  gate.open();
  s.x.a.gate = undefined;
  s.x.a.replied = false;
});

test.for(['IN_PROGRESS', 'COMPLETED'])(
  'a timestamp alone leaves the repair available for a later %s failure on the same head',
  async (status, t) => {
    const s = await setup(t);
    const pr = s.pullRequest();

    const observe = (conclusion: string, status = 'IN_PROGRESS') =>
      s.observe(
        s.read(
          parsePullRequest(
            view({
              state: 'OPEN',
              number: pr.number,
              url: pr.url,
              headRefOid: pr.commit,
              statusCheckRollup: [
                {
                  __typename: 'CheckRun',
                  name: 'verify',
                  detailsUrl: job(1),
                  status,
                  completedAt: '2026-12-03T20:43:15Z',
                  conclusion,
                },
              ],
            }),
          ),
        ),
      );

    observe('');
    assert.equal(s.c.repair.ready(), false);
    await s.c.send('check the run');
    assert.deepEqual((await s.record()).checkRepairs ?? [], []);
    observe('', status);
    assert.equal(s.c.repair.ready(), false);
    await s.c.send('check the completed run');
    assert.deepEqual((await s.record()).checkRepairs ?? [], []);
    observe('FAILURE', status);
    await s.afterAutomatic(() => checkRepairs(s).length === 1);
    assert.ok(checkRepairs(s)[0]!.prompt.includes(`verify (${job(1)})`));
  },
);

test('ordinary turns warn about the visible stale check only for its observed project', async (t) => {
  const f = await unitCoordinationFixture(t.onTestFinished);
  const x = await f.start('A');

  const project = (
    await f.memory.scopePaths(x.coordinator.snapshot.conversation!.cwd)
  ).project;

  const own = openPullRequest({ staleChecks: ['verify'] });

  const followed = openPullRequest({
    url: 'https://github.com/o/r/pull/8',
    number: 8,
    branch: 'feat/y',
    staleChecks: ['build'],
  });

  const read = async (fields: Partial<Repository>) => {
    x.coordination.updateRepository(repositoryRead(fields));
    await x.coordinator.send('check status');

    return x.a.inputs
      .at(-1)!
      .context?.split('\n')
      .find((line) => line.includes('gh pr checks --watch'));
  };

  const left = { followed: [followed], followedProject: project };

  const current = await read({
    ...left,
    pullRequest: own,
    pullRequestProject: project,
  });

  assert.ok(current);
  assert.ok(current.includes(own.url) && current.includes('"verify"'));
  assert.match(current, /Inspect individual checks/);

  assert.equal(
    await read({
      ...left,
      pullRequest: openPullRequest(),
      pullRequestProject: project,
    }),
    undefined,
  );

  assert.equal(
    await read({ ...left, pullRequest: own, pullRequestProject: 'previous' }),
    undefined,
  );

  const withoutOwn = {
    ...left,
    pullRequestAbsent: true as const,
    branch: 'main',
  };

  const advisory = await read(withoutOwn);
  assert.ok(advisory);
  assert.ok(advisory.includes(followed.url) && advisory.includes('"build"'));
  assert.match(advisory, /Avoid waiting on gh pr checks --watch/);

  assert.equal(
    await read({ ...withoutOwn, followedProject: 'previous' }),
    undefined,
  );

  const session = x.a.sessions.at(-1)!.session;
  let restore: (() => Promise<string | undefined>) | undefined;

  session.restoreCompactionContext = (reader) => {
    restore = reader;

    return () => {
      restore = undefined;
    };
  };

  const gate = new TurnGate();
  x.a.gate = gate;
  const sending = x.coordinator.send('continue');

  try {
    await within(gate.entered, 5000, 'active turn');
    x.coordination.updateRepository(repositoryRead(withoutOwn));
    assert.ok(restore);
    const restored = await restore();
    assert.ok(restored?.includes(followed.url) && restored.includes('"build"'));
    x.coordination.updateRepository(undefined);

    assert.doesNotMatch(
      (await restore()) ?? '',
      /Avoid waiting on gh pr checks --watch/,
    );
  } finally {
    gate.open();
    await sending;
  }
});

test('a rerun during admission sends the latest job URL for the same failed check', async (t) => {
  const s = await setup(t);
  const gate = gateOwnership(s);
  s.observe(failing(s));
  await gate.entered;
  s.observe(failing(s, { failed: [{ name: 'verify', url: job(2) }] }));
  gate.release();
  await s.afterAutomatic(() => checkRepairs(s).length === 1);
  const { prompt } = checkRepairs(s)[0]!;
  assert.ok(prompt.includes(`verify (${job(2)})`));
  assert.ok(!prompt.includes(job(1)));
});

test('failed checks on the claimed pull request start one repair turn per head and check, and pending or passing checks start none', async (t) => {
  const s = await setup(t);
  s.observe(s.read({ mergeable: 'MERGEABLE', checks: 'pending' }));
  assert.equal(s.c.repair.ready(), false, 'pending');
  s.observe(s.read({ mergeable: 'MERGEABLE', checks: 'passing' }));
  assert.equal(s.c.repair.ready(), false, 'passing');
  s.observe(failing(s));
  await s.afterAutomatic(() => checkRepairs(s).length === 1);
  const [repair] = checkRepairs(s);
  assert.equal(repair!.author, 'witch');

  assert.match(
    repair!.prompt,
    new RegExp(
      `pull request https://github\\.com/o/r/pull/7 at head ${head(1)}: verify \\(${job(1).replaceAll('/', '\\/')}\\)\\.`,
    ),
  );

  assert.match(repair!.prompt, /gh run view --job/);

  assert.match(
    repair!.prompt,
    /transient external-service failure, .*, rerun that check's failed jobs without filing an issue\./,
  );

  assert.match(
    repair!.prompt,
    /When another cause is outside the change, fix it here or match it to an existing open or closed issue by the files and symbols it involves as well as its wording, reopening a closed match whose defect recurs, filing one .* when none matches, and only once that's settled rerun that check's failed jobs\./,
  );

  assert.match(
    repair!.prompt,
    /Unmatched outside causes found together that one change would fix share one issue\./,
  );

  assert.ok(s.notices().includes('Repairing failed checks on #7: verify.'));

  assert.deepEqual((await s.record()).checkRepairs, [
    {
      url: s.pullRequest().url,
      commit: head(1),
      check: 'verify',
      source: 'check',
    },
  ]);

  assert.equal((await s.record()).conflictRepairs, undefined);
  s.observe(failing(s));
  assert.equal(s.c.repair.ready(), false, 'a repeated poll');
  s.observe(failing(s, { failed: [{ name: 'verify', url: job(2) }] }));
  assert.equal(s.c.repair.ready(), false, 'a rerun that failed the same way');
  await s.c.send('continue');
  assert.equal(checkRepairs(s).length, 1);

  s.observe(
    failing(s, {
      failed: [
        { name: 'verify', url: job(2) },
        { name: 'lint', url: job(3) },
      ],
    }),
  );

  await s.afterAutomatic(() => checkRepairs(s).length === 2);
  const next = checkRepairs(s)[1]!.prompt;
  assert.ok(next.includes(`at head ${head(1)}: lint (${job(3)}).`));
  s.observe(failing(s, { commit: head(2) }));
  await s.afterAutomatic(() => checkRepairs(s).length === 3);
  assert.match(checkRepairs(s)[2]!.prompt, new RegExp(`at head ${head(2)}:`));
});

test('a failed status and a same-named check run on one head each get a repair, and repeats get none', async (t) => {
  const s = await setup(t);
  const status = { name: 'verify', url: job(1), status: true as const };
  const run = { name: 'verify', url: job(2) };
  s.observe(failing(s, { failed: [status] }));
  await s.afterAutomatic(() => checkRepairs(s).length === 1);

  assert.ok(
    checkRepairs(s)[0]!.prompt.includes(`verify (commit status, ${job(1)})`),
  );

  assert.ok(
    s
      .notices()
      .includes('Repairing failed checks on #7: verify (commit status).'),
  );

  s.observe(failing(s, { failed: [status] }));
  assert.equal(s.c.repair.ready(), false, 'a repeated status failure');
  s.observe(failing(s, { failed: [status, run] }));
  await s.afterAutomatic(() => checkRepairs(s).length === 2);
  assert.ok(checkRepairs(s)[1]!.prompt.includes(`verify (${job(2)})`));
  assert.ok(!checkRepairs(s)[1]!.prompt.includes(job(1)));
  s.observe(failing(s, { failed: [status, run] }));
  assert.equal(s.c.repair.ready(), false, 'both failing again');
  const { url } = s.pullRequest();

  assert.deepEqual((await s.record()).checkRepairs, [
    { url, commit: head(1), check: 'verify', source: 'status' },
    { url, commit: head(1), check: 'verify', source: 'check' },
  ]);
});

test('failed check runs of one name in different workflows on one head each get a repair, and repeats get none', async (t) => {
  const s = await setup(t);
  const ci = { name: 'build', url: job(1), workflow: 'CI' };
  const release = { name: 'build', url: job(2), workflow: 'Release' };
  const app = { name: 'build', url: job(3), workflow: '' };
  s.observe(failing(s, { failed: [ci] }));
  await s.afterAutomatic(() => checkRepairs(s).length === 1);
  s.observe(failing(s, { failed: [ci, release] }));
  await s.afterAutomatic(() => checkRepairs(s).length === 2);

  assert.ok(
    checkRepairs(s)[1]!.prompt.includes(`: Release / build (${job(2)}).`),
  );

  assert.ok(!checkRepairs(s)[1]!.prompt.includes(job(1)));

  assert.ok(
    s.notices().includes('Repairing failed checks on #7: Release / build.'),
  );

  s.observe(failing(s, { failed: [ci, release, app] }));
  await s.afterAutomatic(() => checkRepairs(s).length === 3);
  s.observe(failing(s, { failed: [ci, release, app] }));
  assert.equal(s.c.repair.ready(), false, 'all three failing again');
  const { url } = s.pullRequest();
  const receipt = { url, commit: head(1), check: 'build', source: 'check' };

  assert.deepEqual((await s.record()).checkRepairs, [
    { ...receipt, workflow: 'CI' },
    { ...receipt, workflow: 'Release' },
    { ...receipt, workflow: '' },
  ]);
});

test('a check run repair receipt saved without a workflow covers check runs of its name in every workflow on its head', async (t) => {
  const s = await setup(t);
  await s.c.send('connect');
  await s.idle();
  const { url } = s.pullRequest();

  const saved = {
    url,
    commit: head(1),
    check: 'build',
    source: 'check',
  } as const;

  const reopened = await s.restart({ checkRepairs: [saved] });
  const c = reopened.coordinator;
  const ci = { name: 'build', url: job(1), workflow: 'CI' };
  const release = { name: 'build', url: job(2), workflow: 'Release' };
  s.observe(failing(s, { failed: [ci, release] }), reopened);
  assert.equal(c.repair.ready(), false, 'check runs in both workflows');

  s.observe(
    failing(s, {
      failed: [ci, release, { name: 'build', url: job(3), status: true }],
    }),
    reopened,
  );

  await s.afterAutomatic(
    () =>
      reopened.a.inputs.filter(({ prompt }) => prompt.startsWith(checkPrefix))
        .length === 1,
    c,
  );

  assert.deepEqual((await s.record(reopened)).checkRepairs, [
    saved,
    { url, commit: head(1), check: 'build', source: 'status' },
  ]);
});

test('a check repair receipt saved without a source covers both sources on its head, and a refused repair keeps it', async (t) => {
  const s = await setup(t);
  await s.c.send('connect');
  await s.idle();
  const { url } = s.pullRequest();
  const legacy = { url, commit: head(1), check: 'verify' };
  const reopened = await s.restart({ checkRepairs: [legacy] });
  const c = reopened.coordinator;
  const status = { name: 'verify', url: job(1), status: true as const };
  const run = { name: 'verify', url: job(2) };
  s.observe(failing(s, { failed: [status] }), reopened);
  assert.equal(c.repair.ready(), false, 'the status on the saved head');
  s.observe(failing(s, { failed: [status, run] }), reopened);
  assert.equal(c.repair.ready(), false, 'the check run on the saved head');
  const next = failing(s, { commit: head(2), failed: [status, run] });
  await c.send('connect');
  await s.idle(c);
  s.losePullRequestBeforeInput(next, reopened);
  s.observe(next, reopened);

  await s.afterAutomatic(
    () => s.notices(c).some((text) => text.startsWith("Witch didn't repair")),
    c,
  );

  assert.deepEqual((await s.record(reopened)).checkRepairs, [legacy]);
  s.observe(next, reopened);
  await c.send('next prompt');

  await s.afterAutomatic(
    () =>
      reopened.a.inputs.filter(({ prompt }) => prompt.startsWith(checkPrefix))
        .length === 1,
    c,
  );

  assert.deepEqual((await s.record(reopened)).checkRepairs, [
    legacy,
    { url, commit: head(2), check: 'verify', source: 'status' },
    { url, commit: head(2), check: 'verify', source: 'check' },
  ]);
});

test('a check repair waits for the running and queued user turns', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  const first = s.c.send('long user turn');
  await within(gate.entered, 5000, 'user turn');
  s.x.a.refuseSteer = true;
  await s.c.send('queued user turn');
  s.observe(failing(s));
  assert.equal(checkRepairs(s).length, 0);
  gate.open();
  s.x.a.gate = undefined;
  await first;
  s.x.a.refuseSteer = false;
  await s.afterAutomatic(() => checkRepairs(s).length === 1);

  assert.deepEqual(
    s.x.a.inputs.map(({ prompt }) =>
      prompt.startsWith(checkPrefix) ? 'repair' : prompt,
    ),
    ['long user turn', 'queued user turn', 'repair'],
  );
});

test('a prompt sent during a check repair steers into it, and only a steered repair announces its completion', async (t) => {
  const s = await setup(t);
  await s.c.send('user turn');
  await s.idle();
  const earlier = s.c.snapshot.completedTurn;
  assert.ok(earlier);
  s.observe(failing(s));
  await s.afterAutomatic(() => checkRepairs(s).length === 1);
  assert.equal(s.c.snapshot.completedTurn, earlier);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(failing(s, { commit: head(2) }));
  await within(gate.entered, 5000, 'check repair');
  await s.c.send('steered into the repair');
  assert.deepEqual(s.x.a.steers, ['steered into the repair']);
  assert.deepEqual(s.c.snapshot.queue, []);
  assert.equal(s.c.snapshot.completedTurn, undefined);
  gate.open();
  s.x.a.gate = undefined;
  await s.idle();
  const completed = s.c.snapshot.completedTurn;
  assert.ok(completed && completed !== earlier);
  assert.equal((await s.record()).lastTurn?.id, earlier);

  assert.ok(
    !s.x.a.inputs.some(({ prompt }) => prompt === 'steered into the repair'),
  );
});

test('a steer the agent takes after the check repair completes still announces it', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(failing(s));
  await within(gate.entered, 5000, 'check repair');
  const { session } = s.x.a.sessions.at(-1)!;
  const steer = session.steer.bind(session);
  const sent = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();

  // a Codex turn/steer reply can arrive after the turn-completed notification
  vi.spyOn(session, 'steer').mockImplementation(async (...args) => {
    const taken = await steer(...args);
    sent.resolve();
    await accepted.promise;

    return taken;
  });

  const sending = s.c.send('accepted late');
  await sent.promise;
  gate.open();
  // the turn's result reaches the coordinator before the steer's reply does
  await gate.result;
  s.x.a.gate = undefined;
  await setImmediate();
  accepted.resolve();
  await sending;
  await s.quiet();
  assert.ok(s.x.a.steers.includes('accepted late'));
  assert.equal(s.x.a.inputs.length, 1);
  assert.equal(checkRepairs(s).length, 1);
  assert.ok(s.c.snapshot.completedTurn);
});

test('a stop after a steer into a check repair leaves no earlier completion to announce', async (t) => {
  const s = await setup(t);
  await s.c.send('user turn');
  await s.idle();
  assert.ok(s.c.snapshot.completedTurn);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(failing(s));
  await within(gate.entered, 5000, 'check repair');
  await s.c.send('steered into the repair');
  await s.c.interrupt();
  await s.idle();
  s.x.a.gate = undefined;
  assert.equal(s.c.snapshot.completedTurn, undefined);
});

test('a steer a stopped check repair never read runs next', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.x.a.unreadOnInterrupt = true;
  s.observe(failing(s));
  await within(gate.entered, 5000, 'check repair');
  await s.c.send('unread steer');
  await s.c.interrupt();
  s.x.a.gate = undefined;

  await when(s.c, () =>
    s.x.a.inputs.some(({ prompt }) => prompt === 'unread steer'),
  );
});

test('during a check repair, spells, `!` commands and the prompts behind them wait for the turn after it', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(failing(s));
  await within(gate.entered, 5000, 'check repair');
  s.x.a.replied = true;
  await s.c.send('/review now');
  await s.c.send('behind the spell');
  await s.c.send('!echo hi');

  assert.deepEqual(s.c.snapshot.queue, [
    '/review now',
    'behind the spell',
    '!echo hi',
  ]);

  assert.deepEqual(s.x.a.steers, []);
  assert.deepEqual(s.x.a.shells, []);
  s.x.a.replied = false;
  gate.open();
  s.x.a.gate = undefined;
  await s.quiet();
  assert.equal(s.c.snapshot.phase, 'idle');
  assert.deepEqual(s.c.snapshot.queue, []);

  assert.deepEqual(turns(s.x.a).slice(1), [
    ['/review now', { name: 'review', args: 'now' }],
    ['behind the spell', undefined],
    ['!echo hi', undefined],
  ]);

  assert.deepEqual(s.x.a.shells, ['echo hi']);
});

test('a peer joining during a check repair reaches it as a policy steer', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(failing(s));
  await within(gate.entered, 5000, 'check repair');
  await s.f.start('B');
  await s.x.query();
  assert.equal(s.x.a.contextSteers.length, 1);
  assert.match(s.x.a.contextSteers[0]!, /--claim/);
  assert.match(s.x.a.contextSteers[0]!, /Claim coordination is required\./);
  gate.open();
  s.x.a.gate = undefined;
  await s.idle();
});

test('a prompt queued during a check repair stays queued when a compaction ends after the repair replied', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(failing(s));
  await within(gate.entered, 5000, 'check repair');
  s.x.a.refuseSteer = true;
  await s.c.send('refused while preparing');
  s.x.a.refuseSteer = false;
  s.x.a.replied = true;
  const native = s.x.a.sessions.at(-1)!;

  native.session.compactDuringTurn = async () => ({
    status: 'completed',
    text: '',
  });

  // a finished compaction wakes delivery, which steers queued prompts into a replied user turn
  const compact = s.c.compact();
  native.options.onEvent({ type: 'compacted' });
  assert.equal(await within(compact, 5000, 'busy compact'), true);
  await setImmediate();
  assert.deepEqual(s.x.a.steers, []);
  assert.deepEqual(s.c.snapshot.queue, ['refused while preparing']);
  s.x.a.replied = false;
  gate.open();
  s.x.a.gate = undefined;

  await when(s.c, () =>
    s.x.a.inputs.some(({ prompt }) => prompt === 'refused while preparing'),
  );
});

test("losing the claim during a repair's pre-push review stops it before its continuation", async (t) => {
  const s = await setup(t);
  const reviewed = Promise.withResolvers<void>();
  let followUps = 0;

  vi.spyOn(s.x.coordinator, 'review').mockImplementation(async () => {
    await s.x.coordination.releaseTask();

    await when(s.x.coordinator, () =>
      s.notices().some((text) => text.startsWith('Conflict repair stopped')),
    );

    reviewed.resolve();

    return true;
  });

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(repairPrefix)) await s.requestReview();
    else if (prompt.startsWith('Continue the task that requested /review'))
      followUps++;
  };

  s.observe(s.read());
  await reviewed.promise;
  await s.afterAutomatic();
  assert.equal(followUps, 0);

  assert.equal(
    s.notices().filter((text) => text.startsWith('Conflict repair stopped'))
      .length,
    1,
  );
});

const follow = 'Continue the task that requested /review';

test.for([
  [
    'conflict',
    "Follow the push review rule's scope and exemptions, reviewing the files whose conflicts the repair resolved and every other file the repair edited.",
  ],
  [
    'check',
    `Before settling a failed check the change does not fix, confirm its latest run on ${head(1)} still fails,`,
  ],
] as const)(
  "a %s repair's continuation rechecks the pull request and pushes only the reviewed repair, without the initial head guard",
  async ([kind, rule], t) => {
    const s = await setup(t);
    const prompts: string[] = [];
    vi.spyOn(s.x.coordinator, 'review').mockResolvedValue(true);

    s.x.a.onSend = async (prompt) => {
      prompts.push(prompt);

      if (prompt.startsWith(kind === 'check' ? checkPrefix : repairPrefix))
        await s.requestReview(kind === 'conflict');
    };

    s.observe(kind === 'check' ? failing(s) : s.read());

    await s.afterAutomatic(() =>
      prompts.some((prompt) => prompt.startsWith(follow)),
    );

    const continuation = prompts.find((prompt) => prompt.startsWith(follow))!;

    for (const expected of [
      `${kind} repair on your existing task's pull request https://github.com/o/r/pull/7`,
      `stop if the pull request is no longer open, its head commit is no longer ${head(1)} or its base branch is no longer main.`,
      "Push only the repair: when an outgoing commit isn't part of it, such as one a queued prompt added, stop and leave the branch unpushed.",
      "When the outcome is a refused review, or one left incomplete by anything but its blockers or a correction turn's usage refusal that Witch's instruction above continues, report it and leave the repair unpushed, unless Witch's instruction above offers an exact-change spell review under the push review rule's staging exception.",
      kind === 'check'
        ? 'push without force'
        : 'merge only when main has advanced again',
      rule,
      ...(kind === 'check'
        ? [
            'match it to an open or closed issue by the files and symbols it involves as well as its wording, reopening a closed match whose defect recurs and filing one issue for the unmatched causes one change would fix, before rerunning',
          ]
        : []),
    ])
      assert.ok(continuation.includes(expected), expected);

    const guard = /the local branch (?:isn't )?at /;
    assert.match(prompts[0]!, guard);
    assert.doesNotMatch(continuation, guard);
  },
);

test("a failed-check repair's review refused for a view with no pull request read says so while its branch and claim match", async (t) => {
  const s = await setup(t);
  const review = vi.spyOn(s.x.coordinator, 'review').mockResolvedValue(true);

  s.x.a.onSend = async (prompt) => {
    if (!prompt.startsWith(checkPrefix)) return;

    // a view with no answer at all, as after the read that follows a dropped one fails
    s.x.coordination.updateRepository(repositoryRead({ commit: head(2) }));
    await s.x.coordination.requestReview!('plan.md');
  };

  s.observe(failing(s));
  const refusal = 'Witch did not run /review plan.md';

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith(refusal)),
  );

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith(refusal)),
    [
      `${refusal}: the repository status has no confirmed pull request for its branch`,
    ],
  );

  assert.equal(review.mock.calls.length, 0);
});

test("a base change while a repair's continuation is parked stops only that continuation", async (t) => {
  const s = await setup(t);
  const reviewed = Promise.withResolvers<ReturnType<typeof gateOwnership>>();

  vi.spyOn(s.c, 'review').mockImplementation(async () => {
    reviewed.resolve(gateOwnership(s));

    return true;
  });

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(repairPrefix) && s.repairs().length === 1)
      await s.requestReview();
  };

  s.observe(s.read());
  const gate = await reviewed.promise;
  await gate.entered;
  s.observe(s.read({ base: 'release' }));
  gate.release();
  await s.quiet();
  assert.equal(s.repairs().length, 2);
  assert.match(s.repairs()[1]!.prompt, /conflicts with release,/);
  assert.ok(!s.x.a.inputs.some(({ prompt }) => prompt.startsWith(follow)));

  const stopped =
    "Witch stopped /review plan.md before its continuation: its pull request's base changed";

  assert.ok(s.notices().some((text) => text.startsWith(stopped)));

  assert.ok(
    !s.notices().some((text) => text.startsWith('Conflict repair stopped')),
  );
});
