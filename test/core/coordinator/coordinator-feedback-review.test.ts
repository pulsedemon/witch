import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { onTestFinished, test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import {
  NativeStop,
  NativeStopTimeout,
  stopOptions,
} from '../../../src/agents/shutdown.js';
import * as checkoutGit from '../../../src/core/repository/checkout-git.js';
import * as repositoryCommand from '../../../src/core/repository/command.js';
import { expandedTargets } from '../../../src/core/review/expanded-review.js';
import {
  admit,
  observeReviews,
  reconcileReviews,
} from '../../../src/core/review/feedback-receipts.js';
import { callControl } from '../../../src/persistence/control.js';
import {
  record,
  reply,
  reviewGit,
  setup,
} from '../../fixtures/feedback-reviews.js';
import { git, pauseDiscovery } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { renderReply, reviewSource } from '../../fixtures/github-reviews.js';
import { onChange, unlessAborted } from '../../fixtures/within.js';
import type { TurnRunner } from '../../../src/core/turn-runner.js';
import type { PromptDelivery } from '../../../src/core/prompt-delivery.js';

const feedbackTurn = 'Witch started this turn to handle review feedback';
const followUp = 'Continue the task that requested /review,';
const uncertain = 'The previous review outcome is uncertain';

interface Script {
  feedback(): Promise<void>;

  /** `count` numbers the continuation turns from 1. */
  continuation(count: number): Promise<void>;

  /** `retain` takes the outcome the continuation reads. */
  review(count: number, retain?: (text: string) => void): Promise<void>;

  other(prompt: string): Promise<void>;
}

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

  vi.spyOn(x.c, 'review').mockImplementation(async (argument, request) => {
    reviewed.push(argument);
    await script.review(reviewed.length, request?.retain);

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

  const settled = (status: 'handled' | 'blocked' | 'closed') =>
    onChange(
      x.c.subscribe,
      async () =>
        x.c.snapshot.phase === 'idle' &&
        !x.c.snapshot.automatic &&
        !x.c.snapshot.reviewing &&
        (await saved()).items.every((item) =>
          status === 'closed'
            ? item.status !== 'attempted'
            : item.status === status,
        ),
      t.signal,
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
    await r.requestReview();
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

test('a batch that writes its result before verification drops its waiting review', async (t) => {
  const r = await requesting(t);

  r.script.feedback = async () => {
    await reply(r.x.f, r.x.a, r.x.source);
    await r.requestReview();
  };

  await r.x.observe();
  await when(r.x.c, () => r.noticed('2 handled, 0 pending, 0 blocked'));
  assert.deepEqual(r.reviewed, []);
  assert.equal(r.followUps(), 0);
  assert.ok(r.noticed('its feedback turn wrote a result before verification'));
});

test('a continuation that requests another review keeps its batch awaiting until the next one', async (t) => {
  const r = await requesting(t);
  const atReviews: string[][] = [];

  r.script.review = async () => {
    atReviews.push((await r.saved()).items.map(({ status }) => status));
  };

  r.script.continuation = async (count) => {
    if (count === 1) await r.requestReview();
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
    await r.requestReview();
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
    await r.requestReview();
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
    await r.requestReview();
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
    await r.requestReview();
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
    await r.requestReview();
    r.x.source.pullRequest.state = 'CLOSED';
    void r.x.c.feedback.observe(structuredClone(r.x.source));
    await when(r.x.c, () => r.noticed('its pull request is no longer open'));
  };

  await r.x.observe();
  await r.settled('closed');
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
    await r.requestReview();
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
      "Witch did not run /review plan.md: the checkout is on another branch than its pull request's",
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
    await r.requestReview();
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

test('a request admitted again while a dropped one awaits its ownership check is not judged by that check', async (t) => {
  const r = await requesting(t);
  const held = heldOwnership(r);
  const replacement = Promise.withResolvers<void>();
  r.script.review = async () => replacement.resolve();
  r.script.continuation = async () => {};
  await files.writeFile(join(r.x.cwd, 'plan.md'), 'ready');
  await r.x.observe();
  await held.entered;
  await r.releaseClaim();
  await when(r.x.c, () => r.noticed('Witch did not run /review plan.md'));
  const enter = r.x.a.a.sessions.at(-1)!.options.onEvent;
  enter({ type: 'running', running: true });
  await r.requestReview();
  enter({ type: 'running', running: false, run: 'completed' });
  held.answer(() => Promise.resolve(false));
  await unlessAborted(replacement.promise, t.signal);
  assert.deepEqual(r.reviewed, ['plan.md']);
  await when(r.x.c, () => r.x.c.snapshot.phase === 'idle');
});

test('escape during the ownership refresh releases delivery and shutdown before the ledger read returns', async (t) => {
  pauseDiscovery(vi.spyOn);
  const r = await requesting(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const read = files.readFile;
  const preflight = new AsyncLocalStorage<boolean>();
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  let requested = false;
  r.script.other = async () => sent.resolve();

  vi.spyOn(reviews, 'owns').mockImplementation((...args) => {
    if (!requested) return owns(...args);

    requested = false;

    return preflight.run(true, () => owns(...args));
  });

  const feedback = r.script.feedback;

  r.script.feedback = async () => {
    r.script.feedback = feedback;
    await feedback();
    requested = true;

    const reading = vi
      .spyOn(files, 'readFile')
      .mockImplementation(async (...args) => {
        if (
          preflight.getStore() &&
          String(args[0]).endsWith('/coordination/claims.json')
        ) {
          reading.mockRestore();
          syncBuiltinESMExports();
          entered.resolve();
          await release.promise;
        }

        return read(...args);
      });

    syncBuiltinESMExports();
  };

  try {
    await r.x.observe();
    await unlessAborted(entered.promise, t.signal);
    await unlessAborted(r.x.c.interrupt(), t.signal);
    await r.settled('blocked');

    assert.ok(
      r.noticed('Witch did not run /review plan.md: the work was stopped'),
    );

    assert.deepEqual(r.reviewed, []);
    assert.equal(r.followUps(), 0);
    await r.x.c.send('continue after the ownership check was cancelled');
    await unlessAborted(sent.promise, t.signal);
    await r.settled('handled');
    await unlessAborted(r.x.c.close(), t.signal);
  } finally {
    release.resolve();
  }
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

    try {
      return await owns(...args);
    } finally {
      read.resolve();
    }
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

test('a /clear begun during the read before a continuation leaves its outcome to the fresh session', async (t) => {
  const r = await requesting(t);
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const outcome = 'File review of plan.md settled with no findings.';
  let reviewed = false;

  r.script.review = async (_count, retain) => {
    retain?.(outcome);
    reviewed = true;
  };

  // the read refuses once the clear has begun, as coordination can while the session disconnects
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (!reviewed) return owns(...args);

    reviewed = false;
    entered.resolve();
    await answer.promise;

    return false;
  });

  await r.x.observe();
  await entered.promise;
  const clearing = r.x.c.clear();
  answer.resolve();
  await clearing;

  await when(
    r.x.c,
    () =>
      r.x.a.a.inputs.some(({ familiarReports }) =>
        familiarReports?.join('\n').includes(outcome),
      ) && r.x.c.snapshot.phase === 'idle',
  );

  assert.equal(r.followUps(), 0);

  assert.ok(
    r.noticed(
      'Witch did not continue after /review plan.md: the context was cleared',
    ),
  );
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

    return `${input?.prompt}${input?.context}${input?.familiarReports?.join('\n')}`;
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
      "Witch stopped /review plan.md before its continuation: this conversation has no active claim in this checkout's project",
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

test('a continuation whose own ownership read fails stops with the failure instead of halting delivery', async (t) => {
  const r = await requesting(t);
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  let reviewed = false;
  let reads = 0;

  r.script.review = async () => {
    reviewed = true;
  };

  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) =>
    reviewed && ++reads === 2
      ? Promise.reject(new Error('ledger timed out'))
      : owns(...args),
  );

  await r.x.observe();
  await r.settled('blocked');
  assert.equal(r.followUps(), 0);
  assert.equal(r.x.c.snapshot.error, undefined);

  assert.ok(
    r.noticed(
      'Witch stopped /review plan.md before its continuation: ledger timed out',
    ),
  );
});

test("a feedback continuation repeats its batch's instruction beside the outcome", async (t) => {
  const r = await requesting(t);
  await r.x.observe();
  await r.settled('handled');

  const instruction = r.prompts.find((prompt) =>
    prompt.startsWith(feedbackTurn),
  );

  const continuation = r.prompts.find((prompt) => prompt.startsWith(followUp));
  assert.ok(instruction);
  assert.ok(continuation?.endsWith(`\n${instruction}`));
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

/** holds the first ownership read after the scripted review until `answer` settles it. */
function heldAfterReview(r: Awaited<ReturnType<typeof requesting>>) {
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let reviewed = false;
  let held = false;

  r.script.review = async () => {
    reviewed = true;
  };

  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (reviewed && !held) {
      held = true;
      entered.resolve();
      await (args[3] ? unlessAborted(answer.promise, args[3]) : answer.promise);
    }

    return owns(...args);
  });

  return { entered: entered.promise, answer: () => answer.resolve() };
}

test('a prompt queued during the read before a continuation runs first', async (t) => {
  const r = await requesting(t);
  r.x.a.a.refuseSteer = true;
  const held = heldAfterReview(r);
  await r.x.observe();
  await held.entered;
  await r.x.c.send('queued');
  held.answer();
  await r.settled('handled');

  assert.deepEqual(
    r.prompts.map((prompt) => prompt.slice(0, 20)),
    [feedbackTurn, 'queued', followUp].map((prompt) => prompt.slice(0, 20)),
  );
});

test('a pull request closed while the continuation is parked stops it without an interrupt', async (t) => {
  const r = await requesting(t);
  const held = heldAfterReview(r);
  await r.x.observe();
  await held.entered;
  r.x.source.pullRequest.state = 'CLOSED';
  await r.x.c.feedback.observe(structuredClone(r.x.source));
  held.answer();
  await r.settled('closed');
  assert.equal(r.followUps(), 0);
  assert.ok(!r.noticed('the work was stopped'));

  assert.ok(
    r.noticed(
      'Witch stopped /review plan.md before its continuation: its review handling was revoked',
    ),
  );
});

/** holds reads of review result files while holding, until released; `reached(n)` settles at the nth held read. */
function holdResultReads() {
  const read = files.readFile;
  const released = Promise.withResolvers<void>();
  const reads: PromiseWithResolvers<void>[] = [];
  let holding = false;
  let held = 0;

  const at = (count: number) =>
    (reads[count - 1] ??= Promise.withResolvers<void>());

  const reading = vi
    .spyOn(files, 'readFile')
    .mockImplementation(async (...args) => {
      if (holding && String(args[0]).endsWith('-result.json')) {
        at(++held).resolve();
        await released.promise;
      }

      return read(...args);
    });

  syncBuiltinESMExports();

  onTestFinished(() => {
    reading.mockRestore();
    syncBuiltinESMExports();
  });

  return {
    hold: () => (holding = true),
    reached: (count: number) => at(count).promise,
    held: () => held,
    release: () => {
      holding = false;
      released.resolve();
    },
  };
}

test('a poll while the feedback turn hands its batch to the review leaves the batch to it', async (t) => {
  const r = await requesting(t);
  const results = holdResultReads();

  const controller = r.x.c.feedback as unknown as {
    awaitReview(batch: unknown): Promise<boolean>;
  };

  const awaitReview = controller.awaitReview.bind(controller);

  // the handoff's own read of the result file, and a poll's recovery read of it, wait until the poll settles
  vi.spyOn(controller, 'awaitReview').mockImplementation(async (batch) => {
    results.hold();
    const awaiting = awaitReview(batch);
    const observing = r.x.observe();
    await Promise.race([observing, results.reached(2)]);
    results.release();
    await observing;

    return awaiting;
  });

  await r.x.observe();
  await r.settled('handled');
  assert.equal(results.held(), 1);
  assert.ok(!r.noticed(uncertain));
  assert.deepEqual(r.reviewed, ['plan.md']);
  assert.equal(r.followUps(), 1);
});

test("a user's retry waits for a batch reconciling after its continuation", async (t) => {
  const r = await requesting(t);
  const results = holdResultReads();

  r.script.continuation = async () => {
    await reply(r.x.f, r.x.a, r.x.source);
    results.hold();
  };

  await r.x.observe();
  await results.reached(1);
  r.x.c.feedback.resume();
  const ready = r.x.c.feedback.ready();
  results.release();
  await r.settled('handled');
  assert.equal(ready, false);
});

test('a pull request observed closing stops a parked continuation before its save finishes', async (t) => {
  const r = await requesting(t);
  const held = heldAfterReview(r);

  const { host } = r.x.c.feedback as unknown as {
    host: { save(): Promise<void> };
  };

  const save = host.save.bind(host);
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await r.x.observe();
  await held.entered;

  vi.spyOn(host, 'save').mockImplementationOnce(async () => {
    saving.resolve();
    await release.promise;

    return save();
  });

  r.x.source.pullRequest.state = 'CLOSED';
  const observing = r.x.c.feedback.observe(structuredClone(r.x.source));
  await saving.promise;
  held.answer();

  await when(
    r.x.c,
    () =>
      r.noticed('Witch stopped /review plan.md before its continuation') ||
      r.followUps() > 0,
  );

  release.resolve();
  await observing;
  assert.equal(r.followUps(), 0);
});

test('an interrupt that fails as the pull request closes rejects the observation once its save settles', async (t) => {
  const r = await requesting(t);

  const { host } = r.x.c.feedback as unknown as {
    host: Record<'save' | 'interrupt', () => Promise<void>>;
  };

  const { interrupt } = host;
  const save = host.save.bind(host);
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  const started = Promise.withResolvers<void>();
  let observing: Promise<boolean> | undefined;
  let interrupts = 0;
  let pendingWhileSaving = false;
  process.on('unhandledRejection', listener);
  t.onTestFinished(() => void process.off('unhandledRejection', listener));

  r.script.continuation = async () => {
    const saving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    // a plain function, since a spy attaches its own handler to the rejection
    host.interrupt = () => {
      interrupts++;
      host.interrupt = interrupt;

      return Promise.reject(new Error('stop failed'));
    };

    vi.spyOn(host, 'save').mockImplementationOnce(async () => {
      saving.resolve();
      await release.promise;

      return save();
    });

    r.x.source.pullRequest.state = 'CLOSED';
    observing = r.x.c.feedback.observe(structuredClone(r.x.source));
    let done = false;
    void observing.catch(() => {}).finally(() => (done = true));
    await saving.promise;
    await setImmediate();
    pendingWhileSaving = !done;
    release.resolve();
    started.resolve();
  };

  await r.x.observe();
  await unlessAborted(started.promise, t.signal);
  await assert.rejects(observing!, /stop failed/);
  assert.ok(pendingWhileSaving);
  assert.equal(interrupts, 1);
  assert.deepEqual(unhandled, []);
  await when(r.x.c, () => r.x.c.snapshot.phase === 'idle');
});

test("a user's prompt while an escaped batch reconciles retries it once it settles", async (t) => {
  const r = await requesting(t);
  const held = heldAfterReview(r);
  const results = holdResultReads();
  let feedbackTurns = 0;

  r.script.feedback = async () => {
    if (++feedbackTurns === 1) await r.requestReview();
    else await reply(r.x.f, r.x.a, r.x.source);
  };

  await r.x.observe();
  await held.entered;
  results.hold();
  await r.x.c.interrupt();
  held.answer();
  await results.reached(1);
  await r.x.c.send('ordinary');

  await when(
    r.x.c,
    () => r.prompts.includes('ordinary') && r.x.c.snapshot.phase === 'idle',
  );

  assert.equal(feedbackTurns, 1);
  results.release();
  await r.settled('handled');
  assert.equal(feedbackTurns, 2);
});

test('a pull request observed closing during the final ownership read sends no continuation input', async (t) => {
  const r = await requesting(t);
  const reviews = r.x.a.coordination.reviews;
  const owns = reviews.owns.bind(reviews);
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let reviewed = false;
  let reads = 0;

  r.script.review = async () => {
    reviewed = true;
  };

  // the second read after the review is TurnRunner's, just before native input
  vi.spyOn(reviews, 'owns').mockImplementation(async (...args) => {
    if (reviewed && ++reads === 2) {
      entered.resolve();
      await answer.promise;
    }

    return owns(...args);
  });

  const { host } = r.x.c.feedback as unknown as {
    host: { save(): Promise<void> };
  };

  const { turns } = r.x.c as unknown as { turns: TurnRunner };
  const continuing = vi.spyOn(turns, 'continueReview');
  const save = host.save.bind(host);
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await r.x.observe();
  await entered.promise;

  vi.spyOn(host, 'save').mockImplementationOnce(async () => {
    saving.resolve();
    await release.promise;

    return save();
  });

  r.x.source.pullRequest.state = 'CLOSED';
  const observing = r.x.c.feedback.observe(structuredClone(r.x.source));
  await saving.promise;
  answer.resolve();
  await continuing.mock.results[0]!.value;
  release.resolve();
  await observing;
  assert.equal(r.followUps(), 0);
});

test('a continuation that read its outcome and then failed leaves no copy to send again', async (t) => {
  const r = await requesting(t);

  const { turns } = r.x.c as unknown as {
    turns: Pick<TurnRunner, 'continueReview' | 'reports'> & {
      finishActivity(): Promise<void>;
    };
  };

  const continuing = vi.spyOn(turns, 'continueReview');

  r.script.continuation = async () => {
    await reply(r.x.f, r.x.a, r.x.source);

    vi.spyOn(turns, 'finishActivity').mockRejectedValueOnce(
      new Error('memory publication failed'),
    );
  };

  await r.x.observe();
  await when(r.x.c, () => continuing.mock.results.length > 0);
  await continuing.mock.results[0]!.value;
  assert.ok(r.x.c.snapshot.error);

  assert.ok(
    !turns.reports.pending.some(({ text }) =>
      text.startsWith('Outcome of /review plan.md:'),
    ),
  );
});

test('expanded preflight waits for sibling Git cleanup when another binding read aborts', async (t) => {
  const { cwd, source } = await setup(t);
  const stop = new AbortController();
  const pending = Promise.withResolvers<never>();
  const run = repositoryCommand.runCommand;

  vi.spyOn(repositoryCommand, 'runCommand').mockImplementation((...args) =>
    args[1][1] === 'merge-base' ? pending.promise : run(...args),
  );

  const stopped = assert.rejects(
    expandedTargets(
      cwd,
      source.pullRequest,
      { tip: 'b'.repeat(40), base: source.pullRequest.commit },
      'c'.repeat(40),
      [],
      stop.signal,
    ),
    NativeStopTimeout,
  );

  stop.abort(new NativeStop({}));
  await setImmediate();
  pending.reject(new NativeStopTimeout());
  await stopped;
});

test('Escape surfaces Git cleanup failure from the ownership branch read', async (t) => {
  const r = await requesting(t);
  const started = Promise.withResolvers<AbortSignal>();
  const stoppingGit = Promise.withResolvers<never>();
  const run = repositoryCommand.runCommand;

  vi.spyOn(repositoryCommand, 'runCommand').mockImplementation((...args) => {
    if (args[0] !== 'git' || args[1][0] !== 'symbolic-ref' || !args[2].signal)
      return run(...args);

    started.resolve(args[2].signal);

    return stoppingGit.promise;
  });

  await r.x.observe();
  const signal = await started.promise;
  const deadline = performance.now();

  const stopped = assert.rejects(
    r.x.c.interrupt({ deadline }),
    NativeStopTimeout,
  );

  try {
    assert.equal(stopOptions(signal)?.deadline, deadline);
  } finally {
    stoppingGit.reject(new NativeStopTimeout());
  }

  await stopped;
  assert.deepEqual(r.reviewed, []);
});

test.for(['source', 'commit', 'html', 'html-comment', undefined])(
  'feedback receipts check rendered links in %s',
  async (hidden) => {
    const source = reviewSource();
    const state = observeReviews(undefined, source);
    const original = state.items.find(({ kind }) => kind === 'review')!;
    const commit = 'b'.repeat(40);
    const commitUrl = `https://github.com/team/project/commit/${commit}`;
    const replyUrl = `${source.pullRequest.url}#issuecomment-2`;
    const check = vi.fn(async () => true);

    const batch = {
      id: randomUUID(),
      claim: randomUUID(),
      owner: randomUUID(),
      pullRequest: source.pullRequest,
      items: admit(state, [original], source),
      packet: 'packet.json',
      result: 'result.json',
    };

    const commitLink =
      hidden === 'html' || hidden === 'html-comment'
        ? `<A title='href="wrong"' HREF="${commitUrl.replace('/commit/', '/comm&#105;t/')}">the commit</A>`
        : `[the commit](${commitUrl})`;

    const sourceLink =
      hidden === 'html'
        ? `<a href='${original.url}'>the finding</a>`
        : `[the finding](${original.url})`;

    source.comments.push({
      ...source.threads[0]!.comments[0]!,
      id: 'reply-2',
      url: replyUrl,
      author: { __typename: 'User', login: source.viewer },
      body: `fixed ${hidden === 'source' ? `\`${original.url}\`` : sourceLink} in ${hidden === 'commit' ? `\`${commitUrl}\`` : hidden === 'html-comment' ? `<!-- ${commitLink} -->` : commitLink}`,
    });

    const reconciled = await reconcileReviews(
      state,
      batch,
      {
        batch: batch.id,
        items: [
          {
            id: original.id,
            version: original.version,
            disposition: 'fixed',
            reply: replyUrl,
            commit,
          },
        ],
      },
      source,
      check,
      renderReply,
    );

    const expected =
      hidden === 'source'
        ? 'The reply was not found on the finding under the signed-in user.'
        : hidden === 'commit' || hidden === 'html-comment'
          ? 'The fix reply does not link the reported commit.'
          : undefined;

    const item = reconciled.items.find(({ id }) => id === original.id)!;
    assert.equal(item.reason, expected);
    assert.equal(item.status, expected ? 'blocked' : 'handled');
    assert.deepEqual(check.mock.calls, expected ? [] : [[commit]]);
  },
);

test('an initial HEAD capture timeout reports late cleanup failure and reaches the missing-commit continuation', async (t) => {
  const r = await requesting(t);
  const { turns } = r.x.c as unknown as { turns: TurnRunner };
  const notices = vi.spyOn(turns.reports, 'notice');
  const owner = r.x.c.snapshot.conversation!.id;
  const deadline = new AbortController();
  const cleanup = Promise.withResolvers<never>();

  r.script.feedback = async () => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);

    vi.spyOn(checkoutGit, 'gitIn').mockImplementationOnce(
      reviewGit(() => cleanup.promise),
    );

    const admission = r.requestReview();
    deadline.abort(new DOMException('HEAD deadline', 'TimeoutError'));
    await admission;
  };

  r.script.continuation = async () => {};
  await r.x.observe();
  await r.settled('blocked');
  const sent = r.x.a.a.inputs.find((i) => i.prompt.startsWith(followUp));
  await r.x.c.newConversation('a');
  const stopping = r.x.c.interrupt();
  cleanup.reject(new NativeStopTimeout());
  await stopping;

  assert.match(
    sent?.familiarReports?.join('\n') ?? '',
    /could not capture the prepared commit/,
  );

  assert.ok(
    !r.x.c.snapshot.items.some(({ text }) =>
      text.includes('Review HEAD cleanup failed'),
    ),
  );

  await r.x.c.selectConversation(owner);

  assert.ok(
    r.x.c.snapshot.items.some(({ text }) =>
      text.includes(
        'Review HEAD cleanup failed: Native agent shutdown timed out',
      ),
    ),
  );

  assert.ok(
    notices.mock.calls.some(
      ([inbox, text]) =>
        inbox.conversation === owner &&
        text.startsWith('Review HEAD cleanup failed:'),
    ),
  );

  assert.equal(r.followUps(), 1);
  assert.deepEqual(r.reviewed, []);
});

test('feedback owns a checked-out branch with a same-named tag', async (t) => {
  const r = await requesting(t);
  await git('-C', r.x.cwd, 'tag', r.x.source.pullRequest.branch);
  await r.x.observe();
  await r.settled('handled');
  assert.deepEqual(r.reviewed, ['plan.md']);
});

test.for(['escape', 'peer pause'] as const)(
  '%s awaits HEAD cleanup after canceling review admission',
  async (how, t) => {
    const r = await requesting(t);
    const entered = Promise.withResolvers<AbortSignal>();
    const cleanup = Promise.withResolvers<never>();

    r.script.feedback = async () => {
      vi.spyOn(checkoutGit, 'gitIn').mockImplementationOnce(
        reviewGit(async (_cwd, signal) => {
          assert.ok(signal);
          entered.resolve(signal);

          return cleanup.promise;
        }),
      );

      await assert.rejects(async () => r.requestReview(), NativeStop);
    };

    await r.x.observe();
    const signal = await entered.promise;
    const { delivery } = r.x.c as unknown as { delivery: PromptDelivery };

    const stopped = assert.rejects(
      how === 'escape'
        ? r.x.c.interrupt()
        : delivery.pauseStop(async ({ deadline }) => {
            assert.equal(stopOptions(signal)?.deadline, deadline);
          }),
      NativeStopTimeout,
    );

    try {
      assert.ok(stopOptions(signal)?.deadline);
    } finally {
      cleanup.reject(new NativeStopTimeout());
    }

    await stopped;
    assert.deepEqual(r.reviewed, []);
    assert.equal(r.followUps(), 0);
  },
);

test.for(['unrelated root', 'grafted tip', 'shallow side'] as const)(
  'expanded coverage checks history (%s)',
  async (history, t) => {
    const { cwd, source } = await setup(t);

    const at = async (...args: string[]) =>
      (await git('-C', cwd, ...args)).stdout.trim();

    const published = await at('rev-parse', 'HEAD');
    source.pullRequest.commit = source.baseCommit = published;
    await at('config', 'log.showRoot', 'false');
    await files.writeFile(join(cwd, 'review.md'), 'reviewed\n');
    await at('add', 'review.md');
    await at('commit', '-m', 'prepare');
    const original = await at('rev-parse', 'HEAD');
    const tree = await at('write-tree');
    await at('read-tree', '--empty');
    await files.writeFile(join(cwd, 'root-only.md'), 'discarded\n');
    await at('add', 'root-only.md');

    const root = await at(
      'commit-tree',
      await at('write-tree'),
      '-m',
      'unrelated root',
    );

    const side =
      history === 'shallow side'
        ? await at('commit-tree', tree, '-p', root, '-m', 'discard on the side')
        : root;

    const tip = await at(
      'commit-tree',
      tree,
      '-p',
      original,
      '-p',
      side,
      '-m',
      'discard the root file',
    );

    await at('update-ref', 'HEAD', tip);

    if (history === 'grafted tip') {
      const grafts = await at(
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'info/grafts',
      );

      await files.writeFile(grafts, `${tip}\n`);
    } else if (history === 'shallow side') {
      const shallow = await at(
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'shallow',
      );

      await files.writeFile(shallow, `${side}\n`);
    }

    const coverage = expandedTargets(
      cwd,
      source.pullRequest,
      { tip: original, base: published },
      tip,
      ['review.md'],
      new AbortController().signal,
    );

    if (history === 'shallow side')
      await assert.rejects(coverage, /requires complete Git history/);
    else assert.deepEqual((await coverage).deleted, ['root-only.md']);
  },
);

test('a late context removal failure reaches its original conversation', async (t) => {
  const { c } = await setup(t);
  const { turns } = c as unknown as { turns: TurnRunner };
  const owner = c.snapshot.conversation!.id;
  const remove = Promise.withResolvers<void>();
  const directory = join(c.snapshot.conversation!.cwd, 'checkout-1');
  const cleanup = turns.reports.contextCleanup(owner);
  const finished = cleanup(remove.promise, directory);
  await c.newConversation('a');
  remove.reject(new Error('context removal fixture'));
  await finished;

  const reported = () =>
    c.snapshot.items.some(
      ({ text }) =>
        text ===
        `Could not remove the staged review directory ${directory}: context removal fixture`,
    );

  assert.equal(reported(), false);
  await c.selectConversation(owner);
  assert.equal(reported(), true);
});
