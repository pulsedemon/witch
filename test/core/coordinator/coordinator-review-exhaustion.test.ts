import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createElement } from 'react';
import { App } from '../../../src/ui/App.js';
import { show, settle } from '../../fixtures/ui.js';
import { beforeEach, test, vi } from 'vitest';
import {
  NativeStop,
  NativeStopTimeout,
  stopOptions,
} from '../../../src/agents/shutdown.js';
import * as checkout from '../../../src/core/repository/checkout-git.js';
import { captureExpandedCheckout } from '../../../src/core/review/expanded-review.js';
import * as github from '../../../src/core/review/github-reviews.js';
import * as reviewFiles from '../../../src/core/review/review-files.js';
import type { PromptDelivery } from '../../../src/core/prompt-delivery.js';
import { TurnRunner } from '../../../src/core/turn-runner.js';
import { callControl } from '../../../src/persistence/control.js';
import { serveControlRequests } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { reading } from '../../fixtures/coordinator-exhaustion.js';
import {
  blockedWriter,
  reviewGit,
  stallHeadRead,
} from '../../fixtures/feedback-reviews.js';
import {
  codexWrites,
  firstDestinationSend,
  setup,
  setupFeedback,
} from '../../fixtures/review-exhaustion.js';
import {
  follow,
  followUps,
  reported,
  resolved,
  settled,
  queueBehindReview,
} from '../../fixtures/review-harness.js';

beforeEach(() => serveControlRequests());

test('a model refusal after partial edits continues the stopped review once with its original blocker report', async (t) => {
  const h = await setup(t);
  let seen: string | undefined;

  h.state.outcome = (_, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 5, blocking: true }] } : {};

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await h.request();

    if (prompt.startsWith(follow)) await h.setLines({ 5: 'partly fixed' });
  };

  h.codex.onSend = async () => {
    seen = (await h.lines())[4];
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(seen, 'partly fixed');
  assert.equal(h.rounds.length, 1);
  assert.equal(h.correctionInputs().length, 1);
  assert.equal(followUps(h).length, 1);
  assert.match(reported(h), /the blockers were not applied/);

  assert.deepEqual(
    h.codex.inputs.map((input) => input.purpose),
    ['review-continuation'],
  );

  const [retry] = h.codex.inputs;
  assert.deepEqual(retry!.familiarReports, [reported(h)]);
  assert.match(retry!.context!, /User: Work/);
  assert.match(retry!.prompt, /Check the working files/);

  assert.doesNotMatch(
    retry!.prompt,
    /blockers were not applied|push without another review/,
  );

  assert.equal(
    (await h.f.store.records()).records[0]!.lastTurn?.status,
    'completed',
  );

  assert.ok(
    h.notices().some((line) => /Fable.*Continuing on codex/.test(line)),
  );
});

test.for([
  'changed during setup',
  'changed during context insertion',
  'unchanged',
] as const)('Codex review retry with the branch %s', async (moment, t) => {
  const h = await setup(t);

  const change = () =>
    execFileSync('git', [
      '-C',
      h.cwd,
      'symbolic-ref',
      'HEAD',
      'refs/heads/other',
    ]);

  const { session, cwd, writes } = await codexWrites(
    t,
    moment === 'changed during context insertion' ? change : undefined,
  );

  firstDestinationSend(h, () => (prompt, input) => {
    const sending = session.send(prompt, input);

    if (moment === 'changed during setup') change();

    return sending;
  });

  await h.coordinator.send('Work');
  await settled(h);

  if (moment !== 'unchanged') {
    assert.deepEqual(
      writes,
      moment === 'changed during setup' ? [] : ['thread/inject_items'],
    );

    assert.match(
      h.notices().join('\n'),
      /the branch that requested the review/,
    );

    assert.deepEqual(
      h.codex.inputs.flatMap((input) => input.familiarReports ?? []),
      [reported(h)],
    );

    return;
  }

  assert.deepEqual(writes, ['thread/inject_items', 'turn/start']);
  const context = JSON.parse(await readFile(join(cwd, 'context.json'), 'utf8'));

  const { params } = JSON.parse(
    await readFile(join(cwd, 'prompt.json'), 'utf8'),
  );

  assert.match(context.items[0].content[0].text, /User: Work/);
  assert.match(params.input[0].text, /Check the working files/);

  const parts = Object.values<{ kind: string; value: string }>(
    params.additionalContext,
  );

  assert.ok(parts.every((part) => part.kind === 'untrusted'));
  assert.equal(parts.map((part) => part.value).join(''), reported(h));
});

test.for(['ready', 'interrupted', 'command pending'] as const)(
  'a review is capturing its branch when the follow-up runs out (%s)',
  async (state, t) => {
    const h = await setup(t);
    const release = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<void>();
    const run = TurnRunner.prototype.continueReview;

    vi.spyOn(TurnRunner.prototype, 'continueReview').mockImplementation(
      async function (this: TurnRunner, ...args) {
        const result = await run.call(this, ...args);

        if (result.exhausted) refused.resolve();

        return result;
      },
    );

    let admission: Promise<boolean> | undefined;

    h.claude.onSend = async (prompt) => {
      if (prompt === 'Work') await h.request();

      if (!prompt.startsWith(follow)) return;

      const gitIn = checkout.gitIn;

      vi.spyOn(checkout, 'gitIn').mockImplementationOnce(
        reviewGit(async (cwd, signal, ...args) => {
          await release.promise;

          return gitIn(cwd, signal, 'C')(...args);
        }),
      );

      admission = Promise.resolve(h.request()).then(
        () => true,
        () => false,
      );
    };

    const work = h.coordinator.send('Work');
    await refused.promise;
    await setImmediate();

    const command =
      state === 'command pending'
        ? h.coordinator.holdPromptDelivery()
        : undefined;

    const stopping =
      state === 'interrupted' ? h.coordinator.interrupt() : undefined;

    release.resolve();

    try {
      await stopping;
      await work;
      assert.equal(await admission, state !== 'interrupted');

      if (state === 'ready') {
        await settled(h);
        assert.equal(h.coordinator.snapshot.conversation!.agent, 'codex');
        assert.equal(h.rounds.length, 2);

        assert.match(
          h.codex.inputs[0]!.prompt,
          /Another review is already pending/,
        );
      } else {
        assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
        assert.equal(h.codex.inputs.length, 0);
        assert.equal(h.rounds.length, 1);

        assert.equal(
          h.notices().some((line) => line.includes('commands are pending')),
          !!command,
        );
      }
    } finally {
      command?.();
    }
  },
);

test.for([
  'source',
  'queued prompt',
  'during setup',
  'before compaction',
  'no successor',
] as const)(
  'loop-ending review checks for a pending request at dispatch (%s)',
  async (moment, t) => {
    const h = await setup(t);

    h.claude.exhaust = (prompt) =>
      prompt.startsWith(follow) && followUps(h).length === 3;

    const requests = moment === 'source' ? 3 : 2;

    if (moment === 'during setup')
      firstDestinationSend(h, (send) => async (prompt, input) => {
        await h.request();

        return send(prompt, input);
      });

    h.claude.onSend = async (prompt) => {
      if (
        prompt === 'Work' ||
        (prompt.startsWith(follow) && followUps(h).length <= requests)
      )
        await h.request();

      if (prompt === 'Queued') {
        h.claude.turnUsage = { context: 98 };
        h.claude.exhaustCompaction = true;
        await h.request();
      }
    };

    if (moment === 'queued prompt') {
      h.codex.beforeConnect = async () => {
        await h.coordinator.send('Queued');
      };

      h.codex.onSend = async (prompt) => {
        if (prompt === 'Queued') await h.request();
      };
    }

    let count = 0;

    vi.spyOn(h.coordinator, 'review').mockImplementation(async (_, request) => {
      request!.blockerStop!(1, { source: 'checkout', digests: {} }, false);
      request!.retain(`Review ${++count}`);

      if (moment === 'before compaction' && count === 3)
        await h.coordinator.send('Queued');

      return false;
    });

    await h.coordinator.send('Work');
    await settled(h);

    if (moment === 'before compaction') {
      assert.equal(h.claude.compactions.length, 1);
      assert.equal(followUps(h).length, 2);
    } else
      assert.match(followUps(h).at(-1)!.prompt, /Witch ends the review loop/);

    const inputs = h.codex.inputs.filter(
      ({ purpose }) => purpose === 'review-continuation',
    );

    const retry = inputs[0]!;
    assert.match(retry.familiarReports!.join('\n'), /Review 3/);

    if (moment === 'no successor') {
      assert.equal(inputs.length, 1);
      assert.match(retry.prompt, /push without another review/);

      return;
    }

    assert.equal(inputs.length, 2);
    assert.match(inputs[1]!.familiarReports!.join('\n'), /Review 4/);
    assert.match(retry.prompt, /Another review is already pending/);

    assert.doesNotMatch(
      retry.prompt,
      /ends the review loop|push without another review/,
    );
  },
);

test('a queued second review keeps its own outcome after the interrupted follow-up resumes', async (t) => {
  const h = await setup(t);

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work' || prompt.startsWith(follow)) await h.request();
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.rounds.length, 2);
  assert.equal(h.codex.inputs.length, 2);
  assert.match(h.codex.inputs[0]!.prompt, /Another review is already pending/);
  assert.deepEqual(h.codex.inputs[0]!.familiarReports, [reported(h)]);
  assert.doesNotMatch(h.codex.inputs[1]!.prompt, /already pending/);
  assert.notDeepEqual(h.codex.inputs[1]!.familiarReports, [reported(h)]);

  // the second review ran on Codex, but Claude asked for it
  const titles = h.coordinator.snapshot.items
    .filter((item) => item.text === '/review plan.md')
    .map((item) => item.title);

  assert.deepEqual(titles, ['claude', 'claude']);
});

test('a request from a native run hands off its available context without a user row', async (t) => {
  const h = await setup(t);
  const { onEvent } = h.claude.sessions.at(-1)!.options;
  onEvent({ type: 'running', running: true });

  onEvent({
    type: 'text',
    id: 'progress',
    text: 'Finished editing the parser.',
  });

  let userRows: number | undefined;

  h.claude.onSend = async () => {
    userRows = h.coordinator.snapshot.items.filter(
      (item) => item.kind === 'user',
    ).length;
  };

  await h.coordination.requestReview!('missing.md');
  onEvent({ type: 'running', running: false, run: 'completed' });
  await when(h.coordinator, () => followUps(h).length > 0);
  await settled(h);
  assert.equal(userRows, 0);
  assert.match(reported(h), /Review refused: missing.md/);
  assert.equal(h.codex.inputs.length, 1);
  assert.match(h.codex.inputs[0]!.context!, /Finished editing the parser/);
  assert.deepEqual(h.codex.inputs[0]!.familiarReports, [reported(h)]);
});

test('late memory during disconnect holds the review until recovery completes', async (t) => {
  const h = await setup(t, true);
  const { session, options } = h.claude.sessions.at(-1)!;
  const close = session.close.bind(session);

  vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
    await writeFile(
      join(options.memoryDirectories[1]!, 'late.md'),
      'late note',
    );

    await close(stop);
  });

  await h.coordinator.send('Work');
  assert.equal(h.coordinator.snapshot.phase, 'recovery');
  assert.equal(h.codex.inputs.length, 0);
  await h.coordinator.recoverMemory('accept');
  await settled(h);
  assert.equal(h.codex.inputs.length, 1);
  assert.equal(h.codex.inputs[0]!.purpose, 'review-continuation');
  assert.deepEqual(h.codex.inputs[0]!.familiarReports, [reported(h)]);
  assert.equal(h.rounds.length, 1);
});

test('no eligible destination leaves the outcome on the source without retrying the follow-up', async (t) => {
  const h = await setup(t);
  h.codex.accountRead = reading(100);
  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.codex.inputs.length, 0);

  assert.ok(
    h.notices().some((line) => line.includes('no other model can continue')),
  );

  await h.coordinator.send('Next');
  await settled(h);
  assert.deepEqual(h.claude.inputs.at(-1)!.familiarReports, [reported(h)]);
  assert.equal(followUps(h).length, 1);
});

test('a second refusal ends the follow-up on the destination', async (t) => {
  const h = await setup(t);
  h.codex.exhaust = () => true;
  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'codex');
  assert.equal(h.codex.inputs.length, 1);
  assert.equal(followUps(h).length, 1);

  assert.ok(
    h.notices().some((line) => line.includes('codex is also out of usage')),
  );
});

test('checkout capture bounds Git cleanup and reports a failure to a concurrent stop', async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const cleanup = Promise.withResolvers<never>();
  const stop = new AbortController();
  stallHeadRead(started, cleanup.promise);
  vi.useFakeTimers();

  try {
    const capturing = captureExpandedCheckout(
      {
        argument: 'plan.md',
        outcome: [],
        handoff: { kind: 'retry' },
        expansion: {
          root: process.cwd(),
          tip: 'a'.repeat(40),
          corrected: {},
          discovery: { texts: {}, blockers: [], declined: [] },
        },
      },
      process.cwd(),
      undefined,
      stop.signal,
    );

    const gitSignal = await started.promise;
    vi.advanceTimersByTime(30_000);
    const deadline = stopOptions(gitSignal)?.deadline;
    stop.abort(new NativeStop({ deadline: performance.now() }));
    cleanup.reject(new NativeStopTimeout());
    await assert.rejects(capturing, NativeStopTimeout);

    assert.ok(
      deadline !== undefined &&
        Number.isFinite(deadline) &&
        deadline > performance.now(),
    );
  } finally {
    vi.useRealTimers();
  }
});

async function escapeDuringCapture(
  h: Awaited<ReturnType<typeof setup>>,
  read: PromiseWithResolvers<AbortSignal>,
  cleanup: PromiseWithResolvers<never>,
) {
  const { coordinator, codex } = h;
  const signal = await read.promise;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const ui = show(createElement(App, { coordinator, onExit: () => {} }));

  try {
    await settle();
    assert.ok(ui.text().includes('❯ Queued'), ui.text());
    ui.stdin.write('\u001b');
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    const aborted = signal.aborted;

    cleanup.reject(
      signal.reason ?? new Error('Escape missed the checkout read'),
    );

    await settled(h);
    await vi.advanceTimersByTimeAsync(40);
    await settle();
    assert.ok(aborted, 'Escape did not abort checkout capture');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.inputs.length, 0);
    assert.deepEqual(coordinator.snapshot.queue, []);
    assert.ok(ui.text().includes('┃ Queued'), ui.text());
  } finally {
    cleanup.reject(new Error('end of test'));
    ui.unmount();
    vi.useRealTimers();
  }
}

test.for([
  'before requesting verification',
  'after replacing the target with a directory',
  'before the target changes during destination setup',
  'before Escape during checkout capture',
  'before changing conversations during checkout capture',
  'with input queued during the successor review',
  'before expanding a fresh review after partial publication',
  'after writing a receipt without a successor',
  'with a queued prompt',
  'during compaction before publication',
  'during compaction with a pending correction',
  'during compaction with an edited correction',
  'before queued work publishes the checked tip',
  'with a queued prompt and no destination',
  'after requesting verification and compaction',
  'after requesting a replacement and writing a receipt',
  'before the published base changes at dispatch',
  'before the checked tip is published at dispatch',
  'before the checked tip is unpublished at dispatch',
  'before a commit during the correction read',
  'before a peer pause during the correction read',
  'before a save during the published ref check',
  'before the base moves during the correction read',
  'before a queued prompt edits an uncommitted correction',
  'before an outstanding correction changes during setup',
  'after publishing without the checked correction',
  'after publishing a partial correction',
  'after publishing with an unchanged target',
  'before a second refusal after publication',
  'after requesting a replacement review',
  'after requesting verification',
  'before a branch change during successor setup',
  'during failed successor admission',
  'after a merge correction',
  'after an intermediate change',
  'after an intermediate target edit',
  'after a mode change',
  'after committing the checked correction',
  'after publishing the correction',
  'after the claim is lost',
] as const)('a feedback follow-up runs out %s', async (moment, t) => {
  const h = await setupFeedback(t);

  const { coordinator, coordination, cwd, claude, codex, source, at, commit } =
    h;

  const pr = source.pullRequest;
  let baseCommit = pr.commit;
  let published = pr.commit;
  const corrected = 'fixed\n';
  const digest = createHash('sha256').update(corrected).digest('hex');

  vi.spyOn(github, 'readGitHubReviews').mockImplementation(async () =>
    structuredClone(source),
  );

  vi.spyOn(github, 'readPublishedRefs').mockImplementation(async () => ({
    pullRequest: { ...pr, commit: published },
    baseCommit,
  }));

  const file = join(cwd, 'plan.md');
  const prepared = 'prepared\n';
  const directory = moment === 'after replacing the target with a directory';
  const drift = moment === 'before the target changes during destination setup';

  const received =
    moment === 'after requesting a replacement and writing a receipt';

  const completed = moment === 'after writing a receipt without a successor';
  const lostClaim = moment === 'after the claim is lost';

  const leave =
    moment === 'before changing conversations during checkout capture';

  const queuedSuccessor =
    moment === 'with input queued during the successor review';

  const reexpand =
    moment === 'before expanding a fresh review after partial publication';

  const stalled =
    leave || moment === 'before Escape during checkout capture'
      ? {
          read: Promise.withResolvers<AbortSignal>(),
          cleanup: Promise.withResolvers<never>(),
        }
      : undefined;

  const replacement =
    received || moment === 'after requesting a replacement review';

  const compact = moment === 'after requesting verification and compaction';
  const unavailable = moment === 'with a queued prompt and no destination';
  const advance = moment === 'before a commit during the correction read';
  const pause = moment === 'before a peer pause during the correction read';
  const save = moment === 'before a save during the published ref check';
  const newBase = moment === 'before the base moves during the correction read';
  const duringRead = advance || pause || newBase;
  const preTurn = moment.startsWith('during compaction');
  const pending = moment === 'during compaction with a pending correction';
  const noCorrection = moment === 'during compaction before publication';

  const queuedEdit =
    moment === 'during compaction with an edited correction' ||
    moment === 'before a queued prompt edits an uncommitted correction';

  const queuedPublish =
    moment === 'before queued work publishes the checked tip';

  const queued =
    preTurn ||
    unavailable ||
    queuedEdit ||
    queuedPublish ||
    moment === 'with a queued prompt';

  const baseMoved = moment === 'before the published base changes at dispatch';
  const publish = moment === 'before the checked tip is published at dispatch';

  const unpublish =
    moment === 'before the checked tip is unpublished at dispatch';

  const uncommitted =
    moment === 'after publishing without the checked correction';

  const partialEdit =
    moment === 'before an outstanding correction changes during setup';

  const partial =
    partialEdit ||
    reexpand ||
    moment === 'after publishing a partial correction';

  const twoTargets =
    partial || moment === 'after publishing with an unchanged target';

  const twice = moment === 'before a second refusal after publication';
  const guideFile = join(cwd, 'guide.md');
  const guide = 'original guide\n';
  const finalGuide = partial ? 'changed guide\n' : guide;

  const continued = twice
    ? vi.spyOn(TurnRunner.prototype, 'continueReview')
    : undefined;

  let compacting: Promise<boolean> | undefined;
  const ownership: boolean[] = [];
  let receiptOwned: boolean | undefined;
  let finalOwned: boolean | undefined;

  const saved = async () =>
    (await h.f.store.records()).records[0]!.copilotReviews![0]!;

  const writeBlocked = blockedWriter(saved);

  if (queued || queuedSuccessor) {
    claude.refuseSteer = true;

    if (unavailable) codex.accountRead = reading(100);

    t.onTestFinished(
      coordinator.subscribe(() => {
        const { phase, queue, queueOwned } = coordinator.snapshot;

        if (phase !== 'idle' || !queue.length) return;

        ownership.push(!!queueOwned);

        if (!coordinator.snapshot.automatic && queue[0] === 'During follow-up')
          finalOwned = queueOwned;
      }),
    );
  }

  if (compact || twice) {
    claude.accountRead = reading(10);
    codex.exhaust = (prompt) => prompt.startsWith(follow);
  }

  const moved = moment === 'before a branch change during successor setup';
  const failedAdmission = moment === 'during failed successor admission';

  const admitted =
    failedAdmission ||
    queuedSuccessor ||
    moved ||
    compact ||
    moment === 'after requesting verification';

  const intermediate = moment === 'after an intermediate change';
  const edited = moment === 'after an intermediate target edit';
  const mode = moment === 'after a mode change';
  const invalidCorrection = intermediate || edited || mode;

  const expand =
    directory ||
    drift ||
    admitted ||
    moment === 'before requesting verification';

  const reviewed: string[] = [];
  let verificationTip: string | undefined;
  const runReview = coordinator.review.bind(coordinator);

  const reviews = vi
    .spyOn(coordinator, 'review')
    .mockImplementation(async (argument, request) => {
      const feedback = request!.feedback!;
      reviewed.push(coordinator.snapshot.conversation!.agent);

      if (
        feedback.expansion &&
        (queuedSuccessor || (reexpand && verificationTip))
      ) {
        h.state.outcome = () => resolved('The obsolete text is gone.');

        if (queuedSuccessor)
          h.state.during = queueBehindReview({ coordinator }, 'Queued');

        return runReview(argument, request);
      }

      if (verificationTip && !reexpand) {
        request!.retain('Replacement settled.');

        return true;
      }

      if (!feedback.expansion) {
        request!.retain('A fix needs expanded targets.');
        const texts = { 'plan.md': verificationTip ? corrected : prepared };

        feedback.handOff({
          root: cwd,
          tip: feedback.tip,
          corrected: texts,
          discovery: {
            texts,
            blockers: [
              {
                file: 'plan.md',
                line: 1,
                blocking: true,
                summary: 'obsolete',
                correction: 'remove it',
              },
            ],
            declined: [],
          },
        });

        return false;
      }

      verificationTip = feedback.tip;
      request!.retain('Verification settled.');

      if (!expand && !noCorrection) {
        await writeFile(file, corrected);

        if (partial) await writeFile(guideFile, finalGuide);

        request!.finalCorrection({
          'plan.md': digest,
          ...(twoTargets && {
            'guide.md': createHash('sha256').update(finalGuide).digest('hex'),
          }),
        });
      }

      return true;
    });

  const verification = 'Witch settled expanded verification';
  const expansion = 'Witch requires expanded verification';
  const deleted = expand && !drift;
  const target = directory ? 'plan.md/guide.md' : deleted ? '' : 'plan.md';
  const paths = twoTargets ? 'plan.md guide.md' : target;

  const successor = () =>
    coordination.requestReview!(paths, undefined, { expandedBase: baseCommit });

  let tip = '';
  let refused: Promise<void> | undefined;

  claude.exhaust = (prompt) =>
    prompt.includes(expand ? expansion : verification);

  claude.onSend = async (prompt) => {
    if (
      prompt.startsWith('Witch started this turn to handle review feedback')
    ) {
      if (tip) return;

      await writeFile(file, prepared);
      await commit('prepare');
      await h.request();
    } else if (prompt.includes(expansion)) {
      if (deleted) await unlink(file);
      else await writeFile(file, mode ? corrected : 'expanded\n');

      if (directory) {
        await mkdir(file);
        await writeFile(join(file, 'guide.md'), 'moved\n');
      }

      if (twoTargets) await writeFile(guideFile, guide);

      tip = await commit('expand');

      if (preTurn) {
        claude.turnUsage = { context: 98 };
        claude.exhaustCompaction = true;
      }

      if (failedAdmission) {
        const read = Promise.withResolvers<AbortSignal>();
        const capture = Promise.withResolvers<never>();

        const ended = coordinator.feedback.reviewEnded.bind(
          coordinator.feedback,
        );

        vi.spyOn(coordinator.feedback, 'reviewEnded').mockImplementationOnce(
          async (...args) => {
            await ended(...args);
            capture.reject(new Error('HEAD unavailable'));
          },
        );

        stallHeadRead(read, capture.promise);

        refused = assert.rejects(
          Promise.resolve(successor()),
          /HEAD unavailable/,
        );

        await read.promise;
        await coordinator.send('Queued');
      } else if (!expand || admitted) await successor();

      if (compact) compacting = coordinator.compact();
    } else if (prompt.includes(verification)) {
      if (replacement) {
        await writeFile(join(cwd, 'other.md'), 'also changed\n');
        tip = await commit('replace');
        await coordination.requestReview!('plan.md other.md');

        if (received) await writeBlocked('source receipt');

        return;
      }

      if (duringRead || save) return;

      if (uncommitted || queuedEdit) {
        if (queuedEdit) await coordinator.send('Queued');
        else published = tip;

        return;
      }

      if (intermediate) {
        const other = join(cwd, 'transient.md');
        await writeFile(other, 'unreviewed');
        await commit('intermediate');
        await unlink(other);
      }

      if (edited) {
        await writeFile(file, 'unreviewed');
        await commit('intermediate');
        await writeFile(file, corrected);
      }

      if (mode) {
        await at('add', 'plan.md');
        await at('update-index', '--chmod=+x', 'plan.md');
        await at('commit', '-qm', 'mode change');
        tip = await at('rev-parse', 'HEAD');
      } else if (moment === 'after a merge correction') {
        const side = await at(
          'commit-tree',
          'HEAD^{tree}',
          '-p',
          'HEAD',
          '-m',
          'side',
        );

        await at('commit', '--allow-empty', '-qm', 'first parent');
        await at('add', 'plan.md');

        tip = await at(
          'commit-tree',
          await at('write-tree'),
          '-p',
          'HEAD',
          '-p',
          side,
          '-m',
          'checked correction',
        );

        await at('update-ref', 'HEAD', tip);
      } else if (partial) {
        await at('commit', '-qm', 'first correction', '--', 'plan.md');
        tip = await at('rev-parse', 'HEAD');
      } else tip = await commit('checked correction');

      if (completed) await writeBlocked('source receipt');

      if (stalled) {
        claude.refuseSteer = true;

        if (!leave) await coordinator.send('Queued');

        stallHeadRead(stalled.read, stalled.cleanup.promise);
      }

      if (queued && !queuedPublish) await coordinator.send('Queued');

      if (
        invalidCorrection ||
        unpublish ||
        twoTargets ||
        twice ||
        moment === 'after publishing the correction'
      )
        published = tip;
    }
  };

  let pausedRead = false;

  if (preTurn)
    codex.beforeConnect = async () => {
      await coordinator.send('Queued');
    };

  if (queuedPublish)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      await coordinator.send('Queued');

      return send(prompt, input);
    });

  if (duringRead)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      const snapshot = reviewFiles.snapshotTargets;

      vi.spyOn(reviewFiles, 'snapshotTargets').mockImplementationOnce(
        async (...args) => {
          const current = await snapshot(...args);

          if (advance) {
            await at('commit', '--allow-empty', '-qm', 'advance');
            tip = await at('rev-parse', 'HEAD');
          } else if (newBase) baseCommit = 'b'.repeat(40);
          else {
            const { delivery } = coordinator as unknown as {
              delivery: PromptDelivery;
            };

            const stopping = delivery.pauseStop(async () => {});
            pausedRead = !!args[3]?.aborted;
            await stopping;
          }

          return current;
        },
      );

      return send(prompt, input);
    });

  if (save)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      vi.mocked(github.readPublishedRefs).mockImplementationOnce(async () => {
        await writeFile(file, 'saved during GitHub check\n');

        return { pullRequest: { ...pr, commit: published }, baseCommit };
      });

      return send(prompt, input);
    });

  if (baseMoved || publish || unpublish)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      if (baseMoved) baseCommit = 'b'.repeat(40);
      else published = publish ? tip : pr.commit;

      return send(prompt, input);
    });

  if (moved)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      await at('branch', 'other');
      await at('symbolic-ref', 'HEAD', 'refs/heads/other');

      return send(prompt, input);
    });

  if (drift || partialEdit)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      await writeFile(partialEdit ? guideFile : file, 'edited during setup\n');

      return send(prompt, input);
    });

  if (lostClaim)
    codex.beforeCheck = async () => {
      const release = await callControl(await h.binding(), {
        kind: 'release',
        claim: h.claim.id,
      });

      assert.equal(release.kind, 'released');
    };

  codex.onSend = async (prompt) => {
    if (
      reexpand &&
      prompt.includes('Finish the remaining checked corrections')
    ) {
      tip = await commit('remaining correction');
      await coordination.requestReview!(paths);
    }

    if (prompt.includes(expansion)) {
      if (reexpand) {
        await writeFile(file, 'expanded correction\n');
        tip = await commit('expanded fix');
      }

      await successor();
    }

    if ((preTurn || queuedPublish) && prompt === 'Queued') published = tip;

    if (queuedEdit && prompt === 'Queued')
      await writeFile(file, 'queued edit\n');

    if (reexpand && prompt.includes(verification))
      await writeBlocked('fresh receipt');

    if (queuedSuccessor && prompt.startsWith(follow)) {
      codex.refuseSteer = true;
      await coordinator.send('During follow-up');

      vi.mocked(github.readGitHubReviews).mockImplementationOnce(async () => {
        coordinator.notice('Background update');
        receiptOwned = coordinator.snapshot.queueOwned;

        return structuredClone(source);
      });
    }

    if ((queued || queuedSuccessor) && prompt.startsWith(follow))
      await writeBlocked(
        pending ? 'verification unavailable' : 'destination receipt',
      );
  };

  assert.equal(await coordinator.feedback.observe(source), true);

  if (stalled) {
    if (!leave) return escapeDuringCapture(h, stalled.read, stalled.cleanup);

    const signal = await stalled.read.promise;
    const first = coordinator.snapshot.conversation!.id;
    await coordinator.newConversation();
    const failure = new NativeStopTimeout();
    stalled.cleanup.reject(failure);
    await settled(h);
    assert.ok(signal.aborted);
    assert.notEqual(coordinator.snapshot.conversation!.id, first);
    assert.equal(coordinator.snapshot.error, undefined);
    await coordinator.send('New conversation');
    await settled(h);
    assert.equal(claude.inputs.at(-1)?.prompt, 'New conversation');
    assert.ok(!claude.inputs.at(-1)!.context?.includes(failure.message));
    const next = claude.inputs.length;
    await coordinator.selectConversation(first);
    await settled(h);
    assert.ok(claude.inputs[next]?.context?.includes(failure.message));

    return;
  }

  await settled(h);

  if (queuedSuccessor) {
    assert.deepEqual(
      { receiptOwned, finalOwned },
      { receiptOwned: true, finalOwned: true },
    );

    assert.ok(ownership.length, h.notices().join('\n'));
    assert.ok(ownership.every(Boolean), JSON.stringify(ownership));

    assert.deepEqual(
      codex.inputs.map(({ purpose, prompt }) => purpose ?? prompt),
      ['Queued', 'pr-review', 'During follow-up'],
    );

    assert.match(
      codex.inputs[1]!.prompt,
      /Witch settled expanded verification/,
    );

    assert.equal(coordinator.reviewFollowUpActive, false);

    return;
  }

  if (reexpand) {
    assert.deepEqual(reviewed, ['claude', 'claude', 'codex', 'codex']);

    const batches = reviews.mock.calls.map(
      ([, request]) => request!.feedback!.batch,
    );

    assert.equal(batches[0]!.pullRequest.commit, pr.commit);
    assert.equal(batches[2]!.pullRequest.commit, published);
    assert.equal(batches[3]!.pullRequest.commit, published);
    const verified = codex.inputs.at(-1)!.prompt;

    assert.ok(
      verified.includes(
        `against published head ${published} and published base ${baseCommit}`,
      ),
      h.notices().join('\n'),
    );

    assert.ok(verified.includes(batches[0]!.result));

    assert.ok(
      (await saved()).items.some((item) =>
        item.receipts.some(
          (r) => r.disposition === 'blocked' && r.reason === 'fresh receipt',
        ),
      ),
    );

    return;
  }

  if (compact) {
    assert.equal(await compacting, true);
    await settled(h);
    assert.equal(codex.compactions.length, 1);
    assert.deepEqual(reviewed, ['claude', 'codex']);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(codex.inputs.length, 1);

    assert.ok(
      h.notices().some((line) => line.includes('codex is also out of usage')),
      h.notices().join('\n'),
    );

    return;
  }

  assert.equal(await at('rev-parse', 'HEAD'), tip);

  function expectPendingCorrection(prompt: string) {
    assert.ok(prompt.includes(tip));
    assert.match(prompt, /Finish the remaining checked corrections/);
    assert.ok(prompt.includes('Request a fresh /review'));
    assert.ok(!prompt.includes(digest));
    assert.match(prompt, /This outcome does not authorize another push/);

    assert.doesNotMatch(
      prompt,
      /Before pushing without another review|complete only the outstanding|--force-with-lease/,
    );
  }

  if (preTurn) {
    assert.equal(claude.compactions.length, 1, h.notices().join('\n'));

    assert.ok(
      !claude.inputs.some(({ prompt }) => prompt.includes(verification)),
    );

    assert.equal(verificationTip, tip);
    assert.equal(published, tip);
  }

  if (queuedEdit || partialEdit || save) {
    if (queuedEdit) assert.equal(codex.inputs[0]?.prompt, 'Queued');

    assert.ok(!codex.inputs.some(({ prompt }) => prompt.startsWith(follow)));
    const retained = codex.inputs[queuedEdit ? 1 : 0]!;

    assert.match(
      retained.prompt,
      /^Present any completed file review findings/,
    );

    assert.match(retained.familiarReports!.join('\n'), /Verification settled/);

    assert.ok(
      h.notices().some((line) => line.includes('fresh /review')),
      h.notices().join('\n'),
    );

    return;
  }

  if (queued) {
    assert.ok(ownership.length);

    if (unavailable) {
      assert.equal(ownership[0], true);
      assert.equal(coordinator.snapshot.queueOwned, false);
      assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
      assert.equal(codex.inputs.length, 0);
    } else {
      assert.ok(ownership.every(Boolean), JSON.stringify(ownership));

      assert.deepEqual(
        codex.inputs.map((input) => input.purpose ?? input.prompt),
        ['Queued', 'pr-review'],
        h.notices().join('\n'),
      );

      assert.match(
        codex.inputs[1]!.familiarReports!.join('\n'),
        /Verification settled/,
      );

      if (queuedPublish || preTurn) {
        const resumed = codex.inputs[1]!.prompt;
        assert.equal(codex.inputs[0]!.familiarReports, undefined);
        assert.equal(codex.inputs[1]!.familiarReports!.length, 1);

        if (pending) return expectPendingCorrection(resumed);

        assert.match(
          resumed,
          /complete only the outstanding feedback replies and receipt/,
        );

        assert.ok(resumed.includes(`already publishes ${tip}`));
        assert.match(resumed, /Do not push/);
        assert.doesNotMatch(resumed, /--force-with-lease/);

        assert.ok(
          (await saved()).items.some((item) =>
            item.receipts.some(
              (r) =>
                r.disposition === 'blocked' &&
                r.reason === 'destination receipt',
            ),
          ),
        );
      }
    }

    return;
  }

  if (received || completed || lostClaim) {
    assert.deepEqual(reviewed, ['claude', 'claude']);
    assert.equal(codex.inputs.length, 0);

    if (lostClaim) {
      assert.equal(coordinator.reviewFollowUpActive, false);
      assert.match(h.notices().join('\n'), /its review handling was revoked/);
    } else
      assert.ok(
        (await saved()).items.some((item) =>
          item.receipts.some(
            (r) => r.disposition === 'blocked' && r.reason === 'source receipt',
          ),
        ),
      );

    if (!received) {
      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      await coordinator.send('Next');
      await settled(h);
      const next = claude.inputs.find((input) => input.prompt === 'Next');
      assert.match(next!.familiarReports!.join('\n'), /Verification settled/);
      assert.equal(followUps(h).length, 2);
    }

    return;
  }

  if (twice) {
    assert.equal(codex.inputs.length, 1);
    const handoff = continued!.mock.calls.at(-1)![0].handoff;
    assert.equal(handoff?.kind, 'retry');
    assert.equal(handoff.checkout?.tip, tip);
    assert.equal(handoff.checkout?.published, true);

    assert.ok(
      h.notices().some((line) => line.includes('codex is also out of usage')),
    );

    return;
  }

  if (pause) assert.ok(pausedRead);

  if (duringRead || baseMoved || publish || unpublish) {
    assert.equal(codex.inputs.length, 1);

    assert.match(
      codex.inputs[0]!.prompt,
      /^Present any completed file review findings/,
    );

    assert.match(
      codex.inputs[0]!.familiarReports!.join('\n'),
      /Verification settled/,
    );

    const why = advance
      ? 'prepared review commit changed'
      : pause
        ? 'expanded review binding could not be checked'
        : baseMoved || newBase
          ? 'published base changed'
          : 'published pull request head changed';

    assert.ok(
      h.notices().some((line) => line.includes(why)),
      h.notices().join('\n'),
    );

    return;
  }

  if (invalidCorrection || failedAdmission) {
    await refused;
    assert.equal(codex.inputs.length, 0);

    const reason = failedAdmission
      ? 'HEAD unavailable'
      : 'outside the checked final correction';

    assert.ok(h.notices().some((line) => line.includes(reason)));

    assert.deepEqual(
      coordinator.snapshot.queue,
      failedAdmission ? ['Queued'] : [],
    );

    const last = claude.inputs.at(-1)!;
    assert.ok(last.prompt.includes(failedAdmission ? expansion : verification));

    assert.match(
      last.familiarReports!.join('\n'),
      failedAdmission ? /A fix needs expanded targets/ : /Verification settled/,
    );

    if (failedAdmission || intermediate) {
      await coordinator.send('Next');
      await settled(h);
      const prompt = failedAdmission ? 'Queued\nNext' : 'Next';
      const next = claude.inputs.find((input) => input.prompt === prompt);
      assert.ok(next);
      assert.deepEqual(next.familiarReports, last.familiarReports);
    }

    return;
  }

  if (replacement) {
    assert.deepEqual(reviewed, ['claude', 'claude', 'codex']);
    const fresh = reviews.mock.calls[2]![1]!.feedback!;
    assert.equal(fresh.tip, tip);
    assert.equal(fresh.batch, reviews.mock.calls[1]![1]!.feedback!.batch);
    assert.equal(fresh.expansion, undefined);
    assert.equal(codex.inputs.length, 1);
    const [current] = codex.inputs;
    assert.equal(current!.purpose, 'pr-review');

    assert.match(
      current!.familiarReports!.join('\n'),
      /Verification settled\.[\s\S]*Replacement settled\./,
    );

    assert.doesNotMatch(
      current!.prompt,
      /Witch settled expanded verification|--force-with-lease/,
    );

    return;
  }

  if (moved || drift) {
    if (moved) assert.deepEqual(reviewed, ['claude', 'codex']);

    assert.equal(codex.inputs.length, 1);

    assert.match(
      codex.inputs[0]!.prompt,
      /^Present any completed file review findings/,
    );

    assert.match(
      codex.inputs[0]!.familiarReports!.join('\n'),
      drift ? /A fix needs expanded targets/ : /Verification settled/,
    );

    const why = moved
      ? 'branch that requested the review'
      : 'expansion targets changed';

    assert.ok(h.notices().some((text) => text.includes(why)));

    return;
  }

  assert.deepEqual(reviewed, ['claude', expand ? 'codex' : 'claude']);
  const last = codex.inputs.at(-1);
  assert.ok(last, h.notices().join('\n'));
  assert.equal(last.purpose, 'pr-review');
  assert.match(last.familiarReports!.join('\n'), /Verification settled/);

  if (expand) {
    assert.equal(verificationTip, tip);
    const resumed = !admitted;
    assert.equal(codex.inputs.length, resumed ? 2 : 1);

    assert.match(
      codex.inputs[0]!.familiarReports!.join('\n'),
      /A fix needs expanded targets/,
    );

    assert.equal(codex.inputs[0]!.prompt.includes(expansion), resumed);
    assert.match(last.prompt, /Witch settled expanded verification/);

    if (admitted) {
      assert.match(last.context!, /Pending task context from claude/);
      await coordinator.send('Next');
      await settled(h);
      const next = codex.inputs.find((input) => input.prompt === 'Next');
      assert.ok(next);

      assert.doesNotMatch(
        next.context ?? '',
        /Pending task context from claude/,
      );
    }
  } else {
    assert.ok(verificationTip && last.prompt.includes(verificationTip));
    assert.equal(codex.inputs.length, 1);

    if (partial || uncommitted) return expectPendingCorrection(last.prompt);

    assert.ok(last.prompt.includes(digest));

    if (published === tip) {
      assert.match(last.prompt, /Do not push/);
      assert.ok(last.prompt.includes(tip));
      assert.doesNotMatch(last.prompt, /--force-with-lease/);
    } else assert.match(last.prompt, /--force-with-lease/);
  }
});
