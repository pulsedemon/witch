import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { callControl } from '../../../src/persistence/control.js';
import { record, reply, setup } from '../../fixtures/feedback-reviews.js';
import { git } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { until } from '../../fixtures/within.js';

const feedbackTurn = 'Witch started this turn to handle review feedback';
const followUp = 'Continue the task that requested /review plan.md';
const uncertain = 'The previous review outcome is uncertain';

interface Script {
  feedback(): Promise<void>;

  /** `count` numbers the continuation turns from 1. */
  continuation(count: number): Promise<void>;

  /** `retain` takes the outcome the continuation reads. */
  review(count: number, retain?: (text: string) => void): Promise<void>;

  other(prompt: string): Promise<void>;
}

/** a feedback batch whose turn requests its pre-push /review; the review itself is scripted, and each native prompt runs its handler. */
async function requesting(t: TestContext) {
  const x = await setup(t);
  const reviewed: string[] = [];
  const prompts: string[] = [];
  const requestReview = () => x.a.coordination.requestReview!('plan.md');

  const script: Script = {
    feedback: async () => requestReview(),
    continuation: async () => reply(x.f, x.a, x.source),
    review: async () => {},
    other: async () => {},
  };

  vi.spyOn(x.c, 'review').mockImplementation(async (argument, retain) => {
    reviewed.push(argument);
    await script.review(reviewed.length, retain);

    return true;
  });

  const followUps = () =>
    prompts.filter((prompt) => prompt.startsWith(followUp)).length;

  x.a.a.onSend = async (prompt) => {
    prompts.push(prompt);

    if (prompt.startsWith(feedbackTurn)) await script.feedback();
    else if (prompt.startsWith(followUp))
      await script.continuation(followUps());
    else await script.other(prompt);
  };

  const saved = async () => (await record(x.f, x.a)).copilotReviews![0]!;

  const settled = (status: 'handled' | 'blocked') =>
    until(
      `${status} findings`,
      async () =>
        x.c.snapshot.phase === 'idle' &&
        !x.c.snapshot.automatic &&
        !x.c.snapshot.reviewing &&
        (await saved()).items.every((item) => item.status === status),
    );

  const noticed = (text: string) =>
    x.c.snapshot.items.some((item) => item.text.includes(text));

  /** releases through the agent's control command, which a running turn doesn't refuse as it does the person's release. */
  const releaseClaim = async () => {
    const released = await callControl(await x.a.binding(), {
      kind: 'release',
      claim: (await saved()).claim!,
    });

    assert.equal(released.kind, 'released');
  };

  return {
    x,
    script,
    reviewed,
    prompts,
    followUps,
    saved,
    settled,
    noticed,
    requestReview,
    releaseClaim,
  };
}

test('a feedback turn that requests /review reconciles from its continuation turn, after a queued prompt', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;
  let whileQueued: string[] | undefined;

  r.script.feedback = async () => {
    r.requestReview();
    void r.x.c.send('queued');
  };

  r.script.other = async () => {
    whileQueued = (await r.saved()).items.map(({ status }) => status);
  };

  await r.x.observe();
  await r.settled('handled');

  assert.deepEqual(
    r.prompts.map((prompt) => prompt.slice(0, 20)),
    [feedbackTurn, 'queued', followUp].map((prompt) => prompt.slice(0, 20)),
  );

  assert.deepEqual(whileQueued, ['attempted', 'attempted']);
  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal((await r.saved()).batch, undefined);
});

test('a batch that wrote its result settles at once and leaves its review, which a lost claim does not stop', async (t) => {
  const r = await requesting(t);
  let atReview: string[] | undefined;

  r.script.feedback = async () => {
    await reply(r.x.f, r.x.a, r.x.source);
    r.requestReview();
  };

  r.script.review = async () => {
    atReview = (await r.saved()).items.map(({ status }) => status);
    await r.releaseClaim();
    await setImmediate();
  };

  r.script.continuation = async () => {};
  await r.x.observe();
  await until('continuation turn', () => r.followUps() === 1);
  await until('idle', () => r.x.c.snapshot.phase === 'idle');
  assert.deepEqual(atReview, ['handled', 'handled']);
  assert.equal(r.noticed('ownership changed'), false);
});

test('a continuation that requests another review keeps its batch awaiting until the next one', async (t) => {
  const r = await requesting(t);
  const atReviews: string[][] = [];

  r.script.review = async () => {
    atReviews.push((await r.saved()).items.map(({ status }) => status));
  };

  r.script.continuation = async (count) => {
    if (count === 1) r.requestReview();
    else await reply(r.x.f, r.x.a, r.x.source);
  };

  await r.x.observe();
  await r.settled('handled');
  assert.deepEqual(r.reviewed, ['plan.md', 'plan.md']);

  assert.deepEqual(atReviews, [
    Array(2).fill('attempted'),
    Array(2).fill('attempted'),
  ]);

  assert.equal(r.followUps(), 2);
});

test('a review request dropped before it runs settles the awaiting batch at once', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  r.script.feedback = async () => {
    r.requestReview();
    void r.x.c.send('queued');
  };

  r.script.other = async () => {
    entered.resolve();
    await release.promise;
  };

  await r.x.observe();
  await entered.promise;

  assert.ok(
    (await r.saved()).items.every(({ status }) => status === 'attempted'),
  );

  assert.equal(r.x.c.feedback.ready(), false);
  const stopping = r.x.c.interrupt();
  release.resolve();
  await stopping;
  await r.settled('blocked');
  assert.match((await r.saved()).batch!.reason!, new RegExp(uncertain));
  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
});

test('escape during the awaited review settles its batch without a continuation', async (t) => {
  const r = await requesting(t);

  r.script.review = async () => {
    void r.x.c.interrupt();
    await setImmediate();
  };

  await r.x.observe();
  await r.settled('blocked');
  assert.match((await r.saved()).batch!.reason!, new RegExp(uncertain));
  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal(r.followUps(), 0);
});

test('escape during a continuation that requested another review waits for its receipt', async (t) => {
  const r = await requesting(t);

  r.script.continuation = async () => {
    r.requestReview();
    void r.x.c.interrupt();
    // the receipt lands after the drop, as one still being written does
    await setImmediate();
    await setImmediate();
    await reply(r.x.f, r.x.a, r.x.source);
  };

  await r.x.observe();
  await r.settled('handled');
  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal(r.followUps(), 1);
});

test('losing the claim during the awaited review stops it before any continuation', async (t) => {
  const r = await requesting(t);

  r.script.review = async () => {
    await r.releaseClaim();
    await when(r.x.c, () => r.noticed('ownership changed'));
  };

  await r.x.observe();
  await r.settled('blocked');
  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal(r.followUps(), 0);
});

test('losing the claim before the awaited review starts drops only that request', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  r.script.feedback = async () => {
    r.requestReview();
    void r.x.c.send('queued');
  };

  r.script.other = async () => {
    entered.resolve();
    await release.promise;
  };

  await r.x.observe();
  await entered.promise;
  await r.releaseClaim();
  await when(r.x.c, () => r.noticed('Witch did not run /review plan.md'));
  release.resolve();
  await r.settled('blocked');
  assert.equal(r.noticed('ownership changed'), false);
  assert.equal(r.x.c.snapshot.error, undefined);
  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
});

test('revoking the feedback turn after its request drops the review', async (t) => {
  const r = await requesting(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  r.script.feedback = async () => {
    r.requestReview();
    entered.resolve();
    await release.promise;
  };

  await r.x.observe();
  await entered.promise;
  await r.releaseClaim();
  await when(r.x.c, () => r.noticed('ownership changed'));
  release.resolve();
  await r.settled('blocked');
  assert.ok(r.noticed('Witch did not run /review plan.md'));
  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
});

test('a successor review drops when the pull request closes during its continuation', async (t) => {
  const r = await requesting(t);

  r.script.continuation = async () => {
    await reply(r.x.f, r.x.a, r.x.source);
    r.requestReview();
    r.x.source.pullRequest.state = 'CLOSED';
    void r.x.c.feedback.observe(structuredClone(r.x.source));
    await when(r.x.c, () => r.noticed('its pull request is no longer open'));
  };

  await r.x.observe();

  await until(
    'settled batch',
    async () =>
      r.x.c.snapshot.phase === 'idle' &&
      !r.x.c.snapshot.automatic &&
      (await r.saved()).items.every(({ status }) => status !== 'attempted'),
  );

  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal(r.followUps(), 1);
});

test('an awaiting batch survives a close during its review and recovers after reopening', async (t) => {
  const r = await requesting(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  r.script.review = async () => {
    started.resolve();
    await release.promise;
  };

  await r.x.observe();
  await started.promise;
  const before = await r.saved();
  const id = r.x.c.snapshot.conversation!.id;
  const closing = r.x.c.close({ restart: true });
  release.resolve();
  await closing;
  assert.deepEqual(await r.saved(), before);
  const reopened = await r.x.f.start('A', { conversation: id });
  reopened.coordination.updateRepository(r.x.repository);
  reopened.coordinator.feedback.updateRepository(r.x.repository);
  await reply(r.x.f, reopened, r.x.source);
  await reopened.coordinator.feedback.observe(structuredClone(r.x.source));

  assert.ok(
    (await record(r.x.f, reopened)).copilotReviews![0]!.items.every(
      ({ status }) => status === 'handled',
    ),
  );

  assert.equal(r.followUps(), 0);
});

test('a branch switched before the awaited review stops it and its continuation', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;

  r.script.feedback = async () => {
    r.requestReview();
    void r.x.c.send('queued');
  };

  // no repository read follows the switch, so only the review's own recheck can see it
  r.script.other = () =>
    git('-C', r.x.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other').then(
      () => {},
    );

  await r.x.observe();
  await r.settled('blocked');

  assert.ok(
    r.noticed(
      "Witch did not run /review plan.md: its pull request no longer holds this checkout's branch or task",
    ),
  );

  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
});

/** holds the ownership reads made after the feedback turn requested its review, which `answer` settles. */
function heldOwnership(r: Awaited<ReturnType<typeof requesting>>) {
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<() => Promise<boolean>>();
  let requested = false;

  r.script.feedback = async () => {
    r.requestReview();
    requested = true;
  };

  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (!requested) return owns(...args);

    entered.resolve();

    return (await answer.promise)();
  });

  return { entered: entered.promise, answer: answer.resolve };
}

test('a failed ownership check stops the awaited review and names the failure', async (t) => {
  const r = await requesting(t);
  const held = heldOwnership(r);
  await r.x.observe();
  await held.entered;
  held.answer(() => Promise.reject(new Error('ledger timed out')));
  await r.settled('blocked');

  assert.ok(
    r.noticed(
      'Witch did not run /review plan.md: its ownership check failed: ledger timed out',
    ),
  );

  assert.deepEqual(r.reviewed, []);
});

test('escape during the ownership check still finds the request to drop', async (t) => {
  const r = await requesting(t);
  const held = heldOwnership(r);
  await r.x.observe();
  await held.entered;
  await r.x.c.interrupt();
  held.answer(() => Promise.resolve(true));
  await r.settled('blocked');

  assert.ok(
    r.noticed('Witch did not run /review plan.md: the work was stopped'),
  );

  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
});

test('a compaction requested during the awaited review holds its continuation until it finishes', async (t) => {
  const r = await requesting(t);
  let compacting: Promise<boolean> | undefined;
  let compactedFirst: number | undefined;

  r.script.review = async () => {
    compacting = r.x.c.compact();
  };

  r.script.continuation = async () => {
    compactedFirst = r.x.a.a.compactions.length;
    await reply(r.x.f, r.x.a, r.x.source);
  };

  await r.x.observe();
  await r.settled('handled');
  assert.equal(await compacting, true);
  assert.equal(compactedFirst, 1);
  assert.equal(r.followUps(), 1);
});

test('clearing the context during the read before a continuation stops it', async (t) => {
  const r = await requesting(t);
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  let reviewed = false;

  r.script.review = async () => {
    reviewed = true;
  };

  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (!reviewed) return owns(...args);

    entered.resolve();
    await answer.promise;
    const owned = await owns(...args);
    read.resolve();

    return owned;
  });

  await r.x.observe();
  await entered.promise;
  await r.x.c.clear();
  answer.resolve();
  await read.promise;
  await setImmediate();
  await when(r.x.c, () => r.x.c.snapshot.phase === 'idle');
  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal(r.followUps(), 0);
});

test('a prompt queued while a compaction holds the continuation leaves the review outcome to it', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;
  const outcome = 'File review of plan.md settled with no findings.';

  r.script.review = async (_count, retain) => {
    retain?.(outcome);
    void r.x.c.compact();
    void r.x.c.send('queued');
  };

  await r.x.observe();
  await r.settled('handled');

  const sent = (start: string) => {
    const input = r.x.a.a.inputs.find(({ prompt }) => prompt.startsWith(start));

    return `${input?.prompt}${input?.context}`;
  };

  assert.equal(r.x.a.a.compactions.length, 1);
  assert.ok(!sent('queued').includes(outcome));
  assert.ok(sent(followUp).includes(outcome));
});

test('losing the claim while the continuation is parked stops only the continuation', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;
  let queuedRan = false;

  r.script.review = async () => {
    void r.x.c.compact();
    void r.x.c.send('queued');
  };

  r.script.other = async (prompt) => {
    if (prompt !== 'queued') return;

    await r.releaseClaim();
    queuedRan = true;
  };

  await r.x.observe();
  await r.settled('blocked');
  assert.ok(queuedRan);
  assert.equal(r.followUps(), 0);
  assert.ok(!r.noticed('Review handling stopped'));

  assert.ok(
    r.noticed(
      'Witch stopped /review plan.md before its continuation: its pull request no longer holds',
    ),
  );
});

test("a continuation runs as its batch's Witch turn, whose own ownership read before input can still stop it", async (t) => {
  const r = await requesting(t);
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  let reviewed = false;
  let reads = 0;

  r.script.review = async () => {
    reviewed = true;
  };

  // the first read after the review is delivery's recheck, the second TurnRunner's before native input
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) =>
    reviewed && ++reads === 2 ? false : owns(...args),
  );

  await r.x.observe();
  await r.settled('blocked');
  assert.equal(reads, 2);
  assert.equal(r.followUps(), 0);

  assert.ok(
    r.noticed(
      "Witch stopped /review plan.md before its continuation: its pull request no longer holds this checkout's branch or task",
    ),
  );
});

test('losing the claim as the feedback turn hands its batch to the review drops the request', async (t) => {
  const r = await requesting(t);

  const controller = r.x.c.feedback as unknown as {
    awaitReview(batch: unknown): Promise<boolean>;
  };

  const awaitReview = controller.awaitReview.bind(controller);

  vi.spyOn(controller, 'awaitReview').mockImplementation(async (batch) => {
    await r.releaseClaim();

    return awaitReview(batch);
  });

  await r.x.observe();
  await r.settled('blocked');
  assert.ok(r.noticed('Witch did not run /review plan.md'));
  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
});
