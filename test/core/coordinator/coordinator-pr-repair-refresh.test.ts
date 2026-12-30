import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, vi } from 'vitest';
import * as github from '../../../src/core/review/github-reviews.js';
import { watchConflicts } from '../../../src/core/repository/pr-repair.js';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import { statusLines } from '../../../src/ui/status/status-rows.js';
import { TurnGate } from '../../fixtures/agent.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { git, unitCoordinationFixture } from '../../fixtures/coordination.js';
import { onChange, until, within } from '../../fixtures/within.js';
import { record as savedRecord } from '../../fixtures/feedback-reviews.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import { head, repairPrefix, setup } from '../../fixtures/pr-repair.js';
import { identity } from '../../fixtures/git.js';

test('fresh resolution or an uncertain read skips the cached conflict without recording an attempt', async (t) => {
  const s = await setup(t);
  const old = s.read();
  let reads = 0;

  for (const fresh of [
    s.read({ mergeable: 'MERGEABLE' }),
    s.read({ commit: head(2), mergeable: 'MERGEABLE' }),
    s.read({ mergeable: 'UNKNOWN' }, s.pullRequest()),
    { ...old, pullRequest: undefined },
    { ...old, commit: head(2) },
  ]) {
    const before = reads;

    s.c.repair.setRefresh(async () => {
      reads++;
      s.observe(fresh);
    });

    s.observe(old);

    await until(
      'fresh observation',
      () => reads === before + 1 && !s.c.repair.ready(),
    );

    await s.c.send('check status');

    await until(
      'user turn',
      () =>
        s.x.a.inputs.filter(({ prompt }) => prompt === 'check status')
          .length ===
        before + 1,
    );

    await s.idle();
    assert.equal(s.repairs().length, 0);
    assert.equal((await s.record()).conflictRepairs, undefined);
    assert.equal(reads, before + 1, 'no admission retry loop');
  }

  s.c.repair.setRefresh(async () => {});
  s.observe(s.read({ commit: head(2) }));
  await until('recovered conflict', () => s.repairs().length === 1);
  await s.idle();

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url: s.pullRequest().url, commit: head(2), base: 'main' },
  ]);
});

test('fresh conflict admission uses the refreshed base tip and starts once', async (t) => {
  const s = await setup(t);
  let reads = 0;

  s.c.repair.setRefresh(async () => {
    reads++;

    s.observe({
      ...s.read(),
      conflict: { pullRequest: s.pullRequest(), baseTip: 'new-tip' },
    });
  });

  s.observe(s.read());
  await until('repair', () => s.repairs().length === 1);
  await s.idle();
  assert.match(s.repairs()[0]!.prompt, /whose tip was new-tip/);
  s.observe(s.read());
  await s.c.send('continue');
  await s.idle();
  assert.equal(s.repairs().length, 1);
  assert.equal(reads, 1);
});

test('a user turn queued during the freshness read runs before a new admission', async (t) => {
  const s = await setup(t);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  t.onTestFinished(() => released.resolve());
  let reads = 0;

  s.c.repair.setRefresh(async () => {
    reads++;
    entered.resolve();
    await released.promise;
  });

  s.observe(s.read());
  await within(entered.promise, 5000, 'fresh read');
  await s.c.send('queued during read');
  released.resolve();
  await until('repair', () => s.repairs().length === 1);
  await s.idle();
  assert.equal(s.x.a.inputs[0]!.prompt, 'queued during read');
  assert.equal(reads, 2, 'a new admission after the user turn reads again');
});

test('unbinding the conflict watch during its refresh prevents admission', async (t) => {
  const s = await setup(t);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  const repository = {
    snapshot: s.read(),
    subscribe: () => () => {},
    refreshPullRequest: () => {},
    pullRequestReadAt: 0,
    readPullRequest: async () => {
      entered.resolve();
      await released.promise;
    },
  };

  s.x.coordination.updateRepository(repository.snapshot);
  const stop = watchConflicts(repository, s.c);

  t.onTestFinished(() => {
    stop();
    released.resolve();
  });

  await within(entered.promise, 5000, 'fresh read');
  stop();
  released.resolve();
  await s.c.send('after disposal');

  await until('user input', () =>
    s.x.a.inputs.some(({ prompt }) => prompt === 'after disposal'),
  );

  assert.equal(s.c.repair.ready(), false);
  assert.equal(s.repairs().length, 0);
  assert.equal((await s.record()).conflictRepairs, undefined);
});

for (const mergeable of ['MERGEABLE', 'CONFLICTING'] as const) {
  test(`the wired watch reads the pushed head before admission: ${mergeable}`, async (t) => {
    const register = orderedCleanup(t.onTestFinished);

    const f = await unitCoordinationFixture(register, async (references) => ({
      assigned: references,
    }));

    const x = await f.start();
    const c = x.coordinator;
    const cwd = c.snapshot.conversation!.cwd;
    const project = (await f.memory.scopePaths(cwd)).project;
    await git('-C', cwd, 'checkout', '-b', 'feat/x');

    const commit = async (message: string) => {
      await git(
        '-C',
        cwd,
        ...identity,
        'commit',
        '--allow-empty',
        '-m',
        message,
      );

      return (await git('-C', cwd, 'rev-parse', 'HEAD')).stdout.trim();
    };

    const a = await commit('A');
    const url = 'https://github.com/o/r/pull/7';
    await x.claim(url, 'repair test');
    const release = c.holdPromptDelivery();
    register(release);
    let current = a;

    const watch = new RepositoryWatch(
      cwd,
      async (command, args, options) => {
        if (command !== 'gh') return git('-C', options.cwd, ...args);

        if (args[0] === 'api') return { stdout: `${a}\n` };

        return {
          stdout: JSON.stringify({
            number: 7,
            url,
            state: 'OPEN',
            headRefName: 'feat/x',
            headRefOid: current,
            baseRefName: 'main',
            mergeable: current === a ? 'CONFLICTING' : mergeable,
            statusCheckRollup: [],
          }),
        };
      },
      async () => project,
    );

    register(() => watch.close());

    register(
      watch.subscribe(() => x.coordination.updateRepository(watch.snapshot)),
    );

    register(watchConflicts(watch, c));

    // watchConflicts schedules its initial check and every update with setImmediate.
    const conflict = (expected: boolean, what: string) =>
      onChange(
        watch.subscribe,
        async () => {
          await nextTurn();

          return Boolean(c.conflict) === expected;
        },
        what,
      );

    await conflict(true, 'cached conflict');

    assert.match(
      statusLines(
        { cwd, usage: {}, repository: watch.snapshot },
        Date.now(),
      ).join(' '),
      /CONFLICT/,
    );

    current = await commit('B');
    release();

    const repairs = () =>
      x.a.inputs.filter(({ prompt }) => prompt.startsWith(repairPrefix));

    if (mergeable === 'CONFLICTING') {
      await onChange(c.subscribe, () => repairs().length === 1, 'fresh repair');
      await onChange(c.subscribe, () => c.snapshot.phase === 'idle', 'idle');

      assert.match(
        repairs()[0]!.prompt,
        new RegExp(`head ${current} conflicts`),
      );

      assert.deepEqual((await savedRecord(f, x)).conflictRepairs, [
        { url, commit: current, base: 'main', left: current },
      ]);
    } else {
      await conflict(false, 'resolution');
      await c.send('continue');

      await onChange(
        c.subscribe,
        () =>
          x.a.inputs.some(({ prompt }) => prompt === 'continue') &&
          c.snapshot.phase === 'idle',
        'user input completed',
      );

      assert.equal(repairs().length, 0);
      assert.equal((await savedRecord(f, x)).conflictRepairs, undefined);

      assert.doesNotMatch(
        x.a.inputs.at(-1)!.context ?? '',
        /Witch confirmed on GitHub/,
      );

      assert.doesNotMatch(
        statusLines(
          { cwd, usage: {}, repository: watch.snapshot },
          Date.now(),
        ).join(' '),
        /CONFLICT/,
      );
    }
  });
}

test('a status failure during the fresh GitHub read cannot restore cached conflict admission', async (t) => {
  const s = await setup(t);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  let reads = 0,
    failStatus = false;

  const watch = new RepositoryWatch(
    '/work',
    async (command, args) => {
      if (command !== 'gh') {
        if (args.includes('status') && failStatus)
          throw Object.assign(new Error('status unavailable'), { code: 128 });

        return { stdout: `# branch.head feat/x\n# branch.oid ${head(1)}\n` };
      }

      if (args[0] === 'api') return { stdout: 'f00\n' };

      if (++reads === 2) {
        entered.resolve();
        await released.promise;
      }

      return {
        stdout: JSON.stringify({
          number: 7,
          url: s.pullRequest().url,
          state: 'OPEN',
          headRefName: 'feat/x',
          headRefOid: head(1),
          baseRefName: 'main',
          mergeable: reads === 1 ? 'CONFLICTING' : 'MERGEABLE',
          statusCheckRollup: [],
        }),
      };
    },
    async () => s.read().pullRequestProject!,
  );

  const stopRepository = watch.subscribe(() =>
    s.x.coordination.updateRepository(watch.snapshot),
  );

  const stopConflicts = watchConflicts(watch, s.c);

  try {
    await within(entered.promise, 5000, 'fresh read');
    failStatus = true;
    vi.advanceTimersByTime(5000);
    await until('status loss', () => watch.snapshot === undefined);
    failStatus = false;
    released.resolve();

    await until(
      'recovered local status',
      () => watch.snapshot?.commit === head(1),
    );

    await s.c.send('after status recovery');

    await until(
      'user input completed',
      () =>
        s.x.a.inputs.some(({ prompt }) => prompt === 'after status recovery') &&
        s.c.snapshot.phase === 'idle',
    );

    assert.equal(s.repairs().length, 0);
    assert.equal((await s.record()).conflictRepairs, undefined);
    vi.advanceTimersByTime(5000);

    await until(
      'automatic confirmed resolution',
      () => s.c.conflict === undefined,
    );

    assert.equal(watch.snapshot?.pullRequest?.mergeable, 'MERGEABLE');

    assert.equal(
      reads,
      3,
      'one automatic recovery read, with no admission retry loop',
    );

    assert.equal(s.repairs().length, 0);
  } finally {
    released.resolve();
    stopConflicts();
    stopRepository();
    watch.close();
  }
});

test('a stopped conflict repair runs again at each base tip not yet attempted until one completes', async (t) => {
  const s = await setup(t);
  const { url } = s.pullRequest();

  /** a repair admitted at `tip` and stopped, with the stop's hold cleared by a prompt. */
  const stopAt = async (tip: string) => {
    const gate = new TurnGate();
    s.x.a.gate = gate;
    s.observe(s.read({}, undefined, tip));
    await within(gate.entered, 5000, 'repair');
    await s.c.interrupt();
    await s.idle();
    s.x.a.gate = undefined;
    await s.c.send('next prompt');
    await s.idle();
  };

  await stopAt('f00');
  assert.equal(s.repairs().length, 1, 'the same base tip');
  s.observe({ ...s.read(), conflict: { pullRequest: s.pullRequest() } });
  await s.quiet();
  assert.equal(s.repairs().length, 1, 'a read without a base tip');
  await stopAt('f01');
  assert.equal(s.repairs().length, 2);
  s.observe(s.read());
  await s.quiet();
  assert.equal(s.repairs().length, 2, 'back at the first tip');

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url, commit: head(1), base: 'main', baseTip: 'f00' },
    { url, commit: head(1), base: 'main', baseTip: 'f01' },
  ]);

  s.observe(s.read({}, undefined, 'f02'));
  await s.afterAutomatic(() => s.repairs().length === 3);

  assert.match(
    s.repairs()[2]!.prompt,
    /conflicts with main, whose tip was f02\./,
  );

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url, commit: head(1), base: 'main' },
  ]);

  s.observe(s.read({}, undefined, 'f03'));
  await s.c.send('another prompt');
  await s.idle();
  assert.equal(s.repairs().length, 3, 'completed at an earlier tip');
});

test('a retry refused before native input gives back only its own attempt', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(s.read());
  await within(gate.entered, 5000, 'repair');
  await s.c.interrupt();
  await s.idle();
  s.x.a.gate = undefined;
  await s.c.send('next prompt');
  await s.idle();
  const moved = s.read({}, undefined, 'f01');
  s.losePullRequestBeforeInput(moved);
  s.observe(moved);

  await s.afterAutomatic(() =>
    s.notices().some((text) => text.startsWith("Witch didn't repair")),
  );

  assert.equal(s.repairs().length, 1);

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url: s.pullRequest().url, commit: head(1), base: 'main', baseTip: 'f00' },
  ]);
});

test('a conflict repair that completes before its coordination cleanup fails is recorded as done', async (t) => {
  const s = await setup(t);
  const coordination = s.x.coordination;
  const endTurn = coordination.endTurn.bind(coordination);

  vi.spyOn(coordination, 'endTurn').mockImplementationOnce(async (turn) => {
    await endTurn(turn);

    throw new Error('cleanup failed');
  });

  s.observe(s.read());
  await s.afterAutomatic(() => s.c.snapshot.error === 'cleanup failed');

  assert.deepEqual((await s.record()).conflictRepairs, [
    { url: s.pullRequest().url, commit: head(1), base: 'main' },
  ]);
});

test('a conflict repair cut off by a restart before its base tip could be read runs again once a read names one', async (t) => {
  const s = await setup(t);
  const unread = { ...s.read(), conflict: { pullRequest: s.pullRequest() } };
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(unread);
  await within(gate.entered, 5000, 'repair');
  const reopened = await s.restart();
  const { coordinator: c, a } = reopened;
  s.observe(unread, reopened);
  await s.quiet(c);
  assert.equal(a.inputs.length, 0, 'another read without a base tip');
  s.observe(s.read(), reopened);
  await s.afterAutomatic(() => a.inputs.length === 1, c);
  assert.match(a.inputs[0]!.prompt, /conflicts with main, whose tip was f00\./);

  assert.deepEqual((await s.record(reopened)).conflictRepairs, [
    { url: s.pullRequest().url, commit: head(1), base: 'main' },
  ]);
});

const stalled = (local: string) =>
  `Witch didn't repair the conflict on #7: the checkout is at ${local}, not the pull request head ${head(1)}, after an earlier repair attempt. Ask the agent to reconcile the checkout with that head.`;

test('a conflict repair stopped after its merge commit is reported once per checkout commit without an ownership check, and still retries at the head', async (t) => {
  const s = await setup(t);
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(s.read());
  await within(gate.entered, 5000, 'repair');

  const owns = vi
    .spyOn(s.x.coordination.reviews, 'owns')
    .mockRejectedValue(new Error('git timed out'));

  s.observe({ ...s.read(), commit: head(9) });
  await s.c.interrupt();
  await s.idle();
  s.x.a.gate = undefined;

  s.observe({
    ...s.read({}, undefined, 'f01'),
    commit: head(9),
    pullRequestProject: 'projects/other',
  });

  await s.c.send('next prompt');
  await s.quiet();

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith("Witch didn't repair")),
    [],
    'a read under another project',
  );

  s.observe({ ...s.read({}, undefined, 'f01'), commit: head(9) });
  await s.afterAutomatic(() => s.notices().includes(stalled(head(9))));
  s.observe({ ...s.read({}, undefined, 'f02'), commit: head(8) });
  await s.afterAutomatic(() => s.notices().includes(stalled(head(8))));
  owns.mockRestore();
  s.observe(s.read({}, undefined, 'f03'));
  await s.afterAutomatic(() => s.repairs().length === 2);
  s.observe({ ...s.read({}, undefined, 'f04'), commit: head(9) });
  await s.c.send('another prompt');
  await s.quiet();
  assert.equal(s.repairs().length, 2);

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith("Witch didn't repair")),
    [stalled(head(9)), stalled(head(8))],
  );
});

test("a repair's review and a read from before its push are not reported as a stalled repair", async (t) => {
  const s = await setup(t);
  const reviewing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const follow = 'Continue the task that requested /review';

  vi.spyOn(s.c, 'review').mockImplementation(async () => {
    reviewing.resolve();
    await finish.promise;

    return true;
  });

  s.x.a.onSend = async (prompt) => {
    if (prompt.startsWith(repairPrefix)) {
      await s.requestReview();
      s.observe({ ...s.read(), commit: head(9) });
    }
  };

  s.observe(s.read());
  await reviewing.promise;
  let reads = 0;

  try {
    assert.equal(s.c.repair.ready(), false, 'while its review runs');

    s.c.repair.setRefresh(async () => {
      reads++;
      s.observe(s.read({ commit: head(9), mergeable: 'MERGEABLE' }));
    });
  } finally {
    finish.resolve();
  }

  await s.afterAutomatic(() =>
    s.x.a.inputs.some(({ prompt }) => prompt.startsWith(follow)),
  );

  await s.quiet();
  assert.equal(reads, 1, 'the read from before the push');

  assert.ok(
    !s.notices().some((text) => text.startsWith("Witch didn't repair")),
  );

  assert.equal(s.repairs().length, 1);
});

test('a stall observed while a review-feedback admission reads GitHub neither holds that admission back nor reads again', async (t) => {
  const s = await setup(t);
  s.observe(s.read());
  await s.afterAutomatic(() => s.repairs().length === 1);

  // the admission stops at its ownership check, which is all this needs
  const owns = vi
    .spyOn(s.x.coordination.reviews, 'owns')
    .mockResolvedValue(false);

  const source = reviewSource();
  source.pullRequest = { ...s.pullRequest(), mergeable: undefined };
  source.closingIssues = [];

  const reads = vi
    .spyOn(github, 'readGitHubReviews')
    .mockImplementation(async () => {
      s.observe({ ...s.read(), commit: head(9) });

      return structuredClone(source);
    });

  s.c.feedback.updateRepository(s.read());
  await s.c.feedback.observe(structuredClone(source));
  await s.afterAutomatic(() => s.notices().includes(stalled(head(9))));
  await s.quiet();
  assert.equal(owns.mock.calls.length, 1);
  assert.equal(reads.mock.calls.length, 1);
});

/** a conflict repair stopped at its first base tip, with the hold its stop left cleared. */
async function stoppedRepair(s: Awaited<ReturnType<typeof setup>>) {
  const gate = new TurnGate();
  s.x.a.gate = gate;
  s.observe(s.read());
  await within(gate.entered, 5000, 'repair');
  await s.c.interrupt();
  await s.idle();
  s.x.a.gate = undefined;
  await s.c.send('next prompt');
  await s.idle();
}

test('a repair admission whose fresh read finds a stall leaves it to a notice without reading ownership', async (t) => {
  const s = await setup(t);
  await stoppedRepair(s);
  const owns = vi.spyOn(s.x.coordination.reviews, 'owns');
  const moved = { ...s.read({}, undefined, 'f01'), commit: head(9) };
  s.c.repair.setRefresh(async () => s.observe(moved));
  s.observe(s.read({}, undefined, 'f01'));
  await s.afterAutomatic(() => s.notices().includes(stalled(head(9))));
  assert.equal(owns.mock.calls.length, 0);
  assert.equal(s.repairs().length, 1);
});

test("a prompt queued during a stall's fresh read runs first and keeps the notice for the next pass", async (t) => {
  const s = await setup(t);
  await stoppedRepair(s);
  let reads = 0;

  s.c.repair.setRefresh(async () => {
    if (reads++ === 0) void s.c.send('queued prompt');
  });

  s.observe({ ...s.read({}, undefined, 'f01'), commit: head(9) });
  await s.afterAutomatic(() => s.notices().includes(stalled(head(9))));
  assert.equal(reads, 2);
  assert.ok(s.x.a.inputs.some(({ prompt }) => prompt === 'queued prompt'));
});

test('a checkout commit that moves during the stall read waits for a read of its own, which can find it published', async (t) => {
  const s = await setup(t);
  await stoppedRepair(s);
  let reads = 0;

  s.c.repair.setRefresh(async () => {
    reads++;

    s.observe(
      reads === 1
        ? { ...s.read({}, undefined, 'f01'), commit: head(8) }
        : s.read({ commit: head(8), mergeable: 'MERGEABLE' }),
    );
  });

  s.observe({ ...s.read({}, undefined, 'f01'), commit: head(9) });
  await s.quiet();
  assert.equal(reads, 2);

  assert.ok(
    !s.notices().some((text) => text.startsWith("Witch didn't repair")),
  );
});

test('a stall read that fails declines only a stall still current when it ends', async (t) => {
  const s = await setup(t);
  await stoppedRepair(s);
  let reads = 0;

  s.c.repair.setRefresh(async () => {
    if (reads++ === 0)
      s.observe({ ...s.read({}, undefined, 'f01'), commit: head(8) });

    throw new Error('GitHub unavailable.');
  });

  s.observe({ ...s.read({}, undefined, 'f01'), commit: head(9) });
  await s.quiet();
  assert.equal(reads, 2);

  assert.deepEqual(
    s.notices().filter((text) => text.startsWith("Witch didn't repair")),
    ["Witch didn't repair the conflict on #7: GitHub unavailable."],
  );
});

test('closing releases a stall read still waiting on GitHub', async (t) => {
  const s = await setup(t);
  await stoppedRepair(s);
  const reading = Promise.withResolvers<void>();

  s.c.repair.setRefresh(async () => {
    reading.resolve();
    await new Promise<never>(() => {});
  });

  s.observe({ ...s.read({}, undefined, 'f01'), commit: head(9) });
  await within(reading.promise, 5000, 'stall read');
  const drained = s.c['delivery'].drained;
  assert.ok(drained);
  const closing = s.c.close();
  await within(drained, 5000, 'drain');
  await closing;
});
