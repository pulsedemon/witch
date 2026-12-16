import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createElement } from 'react';
import { App } from '../../../src/ui/App.js';
import { show, settle } from '../../fixtures/ui.js';
import { test, vi, type TestContext } from 'vitest';
import {
  NativeStop,
  NativeStopTimeout,
  stopOptions,
} from '../../../src/agents/shutdown.js';
import type { AgentSession } from '../../../src/agents/types.js';
import * as checkout from '../../../src/core/repository/checkout-git.js';
import { captureExpandedCheckout } from '../../../src/core/review/expanded-review.js';
import * as github from '../../../src/core/review/github-reviews.js';
import { TurnRunner } from '../../../src/core/turn-runner.js';
import { callControl } from '../../../src/persistence/control.js';
import { holdConnect } from '../../fixtures/agent.js';
import {
  close,
  fixture as codexFixture,
} from '../../fixtures/codex-adapter.js';
import { coordinationFixture, git } from '../../fixtures/coordination.js';
import { when } from '../../fixtures/coordinator.js';
import { models, reading } from '../../fixtures/coordinator-exhaustion.js';
import {
  blockedWriter,
  reviewGit,
  stallHeadRead,
} from '../../fixtures/feedback-reviews.js';
import { reviewSource } from '../../fixtures/github-reviews.js';
import { repositoryRead } from '../../fixtures/repository.js';
import {
  follow,
  followUps,
  harness,
  reported,
  settled,
} from '../../fixtures/review-harness.js';

async function setup(t: TestContext, memory = false) {
  const h = await harness(t, {}, memory ? coordinationFixture : undefined);
  const { coordinator, claude, codex } = h;
  const model = 'claude-fable-5-2';
  claude.catalog.push(...models([model, 'claude-opus-5-5']));
  claude.latest = async () => ({ opus: 'claude-opus-5-5' });
  codex.catalog.push(...models(['gpt-6.1-astra']));
  codex.accountRead = reading(40);
  await coordinator.refreshModels();
  await coordinator.selectModel({ agent: 'claude', id: model });
  claude.exhaust = (prompt) => prompt.startsWith(follow);
  claude.exhaustLimit = { window: '7D', model: 'Fable' };
  const request = () => h.coordination.requestReview!('plan.md');

  claude.onSend = async (prompt) => {
    if (prompt === 'Work') await request();
  };

  return { ...h, request };
}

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

test('Escape while the destination connects cancels the handoff and keeps the report for the next prompt', async (t) => {
  const h = await setup(t);
  const connecting = Promise.withResolvers<void>();

  h.codex.beforeConnect = holdConnect(connecting, undefined, {
    onAbort: 'resolve',
  });

  const work = h.coordinator.send('Work');
  await connecting.promise;
  await h.coordinator.send('Queued');
  await h.coordinator.interrupt();
  await work;
  await settled(h);
  assert.equal(h.coordinator.snapshot.conversation!.agent, 'claude');
  assert.deepEqual(h.coordinator.snapshot.queue, ['Queued']);
  assert.equal(h.coordinator.snapshot.queueOwned, false);
  assert.equal(h.codex.inputs.length, 0);
  await h.coordinator.send('Next');
  await settled(h);
  assert.deepEqual(h.claude.inputs.at(-1)!.familiarReports, [reported(h)]);
  assert.equal(followUps(h).length, 1);
  assert.equal(h.rounds.length, 1);
});

function firstDestinationSend(
  h: Awaited<ReturnType<typeof setup>>,
  wrap: (send: AgentSession['send']) => AgentSession['send'],
) {
  const connect = h.codex.connect.bind(h.codex);

  vi.spyOn(h.codex, 'connect').mockImplementationOnce(async (options) => {
    const session = await connect(options);
    const send = session.send.bind(session);
    vi.spyOn(session, 'send').mockImplementationOnce(wrap(send));

    return session;
  });
}

test('a branch change before native setup withholds the retry', async (t) => {
  const h = await setup(t);
  const resume = TurnRunner.prototype.continueReview;
  let started = false;

  firstDestinationSend(h, (send) => async (prompt, input) => {
    started = prompt.startsWith(follow);

    return send(prompt, input);
  });

  vi.spyOn(TurnRunner.prototype, 'continueReview').mockImplementation(
    async function (this: TurnRunner, continuation, owner) {
      if (continuation.handoff?.kind === 'retry')
        await git('-C', h.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other');

      return resume.call(this, continuation, owner);
    },
  );

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(started, false);

  assert.ok(
    h
      .notices()
      .some((line) => line.includes('the branch that requested the review')),
  );

  assert.deepEqual(
    h.codex.inputs.flatMap((input) => input.familiarReports ?? []),
    [reported(h)],
  );
});

test.for([
  'changed during setup',
  'changed during context insertion',
  'unchanged',
] as const)('Codex review retry with the branch %s', async (moment, t) => {
  const h = await setup(t);
  const writes: string[] = [];

  const change = () =>
    execFileSync('git', [
      '-C',
      h.cwd,
      'symbolic-ref',
      'HEAD',
      'refs/heads/other',
    ]);

  const { session, cwd } = await codexFixture(
    (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
    {
      onClient({ method }) {
        if (method === 'thread/inject_items' || method === 'turn/start')
          writes.push(method);

        if (
          method === 'thread/inject_items' &&
          moment === 'changed during context insertion'
        )
          change();
      },
    },
  );

  try {
    await writeFile(join(cwd, 'release'), 'yes');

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

      assert.ok(
        h
          .notices()
          .some((line) =>
            line.includes('the branch that requested the review'),
          ),
      );

      assert.deepEqual(
        h.codex.inputs.flatMap((input) => input.familiarReports ?? []),
        [reported(h)],
      );

      return;
    }

    assert.deepEqual(writes, ['thread/inject_items', 'turn/start']);

    const context = JSON.parse(
      await readFile(join(cwd, 'context.json'), 'utf8'),
    );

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
  } finally {
    await close(session, cwd);
  }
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
      request!.blockerStop!();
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

test('a queued prompt runs first without the report when compaction prevented the source follow-up', async (t) => {
  const h = await setup(t);
  h.claude.turnUsage = { context: 98 };
  h.claude.exhaustCompaction = true;

  h.codex.beforeConnect = async () => {
    await h.coordinator.send('Queued');
  };

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(followUps(h).length, 0);

  assert.deepEqual(
    h.codex.inputs.map((input) => input.purpose ?? input.prompt),
    ['Queued', 'review-continuation'],
  );

  assert.equal(h.codex.inputs[0]!.familiarReports, undefined);

  assert.match(
    h.codex.inputs[1]!.familiarReports!.join('\n'),
    /^Outcome of \/review plan.md:/,
  );
});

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
    h.notices().some((line) => line.includes('no other runtime can continue')),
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
  'after writing a receipt without a successor',
  'with a queued prompt',
  'with a queued prompt and no destination',
  'after requesting verification and compaction',
  'after requesting a replacement and writing a receipt',
  'before the published base changes at dispatch',
  'before the checked tip is published at dispatch',
  'before the checked tip is unpublished at dispatch',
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
  const h = await setup(t);
  const { coordinator, coordination, cwd, claude, codex } = h;
  const source = reviewSource();
  const pr = source.pullRequest;

  const at = async (...args: string[]) =>
    (
      await git(
        '-C',
        cwd,
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      )
    ).stdout.trim();

  const commit = async (message: string) => {
    await at('add', '-A');
    await at('commit', '-qm', message);

    return at('rev-parse', 'HEAD');
  };

  await at('symbolic-ref', 'HEAD', 'refs/heads/' + pr.branch);
  pr.commit = await commit('published');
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

  const repository = repositoryRead({
    branch: pr.branch,
    pullRequest: pr,
    pullRequestProject: (await h.f.memory.scopePaths(cwd)).project,
  });

  coordination.updateRepository(repository);
  coordinator.feedback.updateRepository(repository);

  const claim = await callControl(await h.binding(), {
    kind: 'claim',
    input: { reference: pr.url, summary: 'Handle feedback' },
  });

  assert.equal(claim.kind, 'claimed');
  const file = join(cwd, 'plan.md');
  const prepared = 'prepared\n';
  const directory = moment === 'after replacing the target with a directory';
  const drift = moment === 'before the target changes during destination setup';

  const received =
    moment === 'after requesting a replacement and writing a receipt';

  const completed = moment === 'after writing a receipt without a successor';

  const stalled =
    moment === 'before Escape during checkout capture'
      ? {
          read: Promise.withResolvers<AbortSignal>(),
          cleanup: Promise.withResolvers<never>(),
        }
      : undefined;

  const replacement =
    received || moment === 'after requesting a replacement review';

  const compact = moment === 'after requesting verification and compaction';
  const unavailable = moment === 'with a queued prompt and no destination';
  const queued = unavailable || moment === 'with a queued prompt';
  const baseMoved = moment === 'before the published base changes at dispatch';
  const publish = moment === 'before the checked tip is published at dispatch';

  const unpublish =
    moment === 'before the checked tip is unpublished at dispatch';

  const uncommitted =
    moment === 'after publishing without the checked correction';

  const partial = moment === 'after publishing a partial correction';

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

  const saved = async () =>
    (await h.f.store.records()).records[0]!.copilotReviews![0]!;

  const writeBlocked = blockedWriter(saved);

  if (queued) {
    claude.refuseSteer = true;

    if (unavailable) codex.accountRead = reading(100);

    t.onTestFinished(
      coordinator.subscribe(() => {
        const { phase, queue, queueOwned } = coordinator.snapshot;

        if (phase === 'idle' && queue.length) ownership.push(!!queueOwned);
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

  const reviews = vi
    .spyOn(coordinator, 'review')
    .mockImplementation(async (_, request) => {
      const feedback = request!.feedback!;
      reviewed.push(coordinator.snapshot.conversation!.agent);

      if (verificationTip) {
        request!.retain('Replacement settled.');

        return true;
      }

      if (!feedback.expansion) {
        request!.retain('A fix needs expanded targets.');
        const texts = { 'plan.md': prepared };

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
      feedback.verifiedBase(baseCommit);

      if (!expand) {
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

  const successor = () =>
    coordination.requestReview!(twoTargets ? 'plan.md guide.md' : target);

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

      if (uncommitted) {
        published = tip;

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
        await coordinator.send('Queued');
        stallHeadRead(stalled.read, stalled.cleanup.promise);
      }

      if (queued) await coordinator.send('Queued');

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

  if (drift)
    firstDestinationSend(h, (send) => async (prompt, input) => {
      await writeFile(file, 'edited during setup\n');

      return send(prompt, input);
    });

  if (moment === 'after the claim is lost')
    codex.beforeCheck = async () => {
      const release = await callControl(await h.binding(), {
        kind: 'release',
        claim: claim.claim.id,
      });

      assert.equal(release.kind, 'released');
    };

  codex.onSend = async (prompt) => {
    if (prompt.includes(expansion)) await successor();

    if (queued && prompt.startsWith(follow))
      await writeBlocked('destination receipt');
  };

  assert.equal(await coordinator.feedback.observe(source), true);

  if (stalled) return escapeDuringCapture(h, stalled.read, stalled.cleanup);

  await settled(h);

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
      );

      assert.match(
        codex.inputs[1]!.familiarReports!.join('\n'),
        /Verification settled/,
      );
    }

    return;
  }

  if (received || completed) {
    assert.deepEqual(reviewed, ['claude', 'claude']);
    assert.equal(codex.inputs.length, 0);
    const state = await saved();

    assert.ok(
      state.items.some((item) =>
        item.receipts.some(
          (r) => r.disposition === 'blocked' && r.reason === 'source receipt',
        ),
      ),
    );

    if (completed) {
      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      await coordinator.send('Next');
      await settled(h);
      const next = claude.inputs.find((input) => input.prompt === 'Next');
      assert.match(next!.familiarReports!.join('\n'), /Verification settled/);

      assert.equal(
        claude.inputs.filter((input) => input.prompt.startsWith(follow)).length,
        2,
      );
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

  if (baseMoved || publish || unpublish) {
    assert.equal(codex.inputs.length, 1);

    assert.match(
      codex.inputs[0]!.prompt,
      /^Present any completed file review findings/,
    );

    assert.match(
      codex.inputs[0]!.familiarReports!.join('\n'),
      /Verification settled/,
    );

    const why = baseMoved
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

  if (moved || drift || moment === 'after the claim is lost') {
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
      : drift
        ? 'expansion targets changed'
        : 'no active claim';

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

    if (partial || uncommitted) {
      assert.ok(last.prompt.includes(tip));
      assert.match(last.prompt, /Finish the remaining checked corrections/);
      assert.ok(last.prompt.includes('Request a fresh /review'));
      assert.ok(!last.prompt.includes(digest));
      assert.match(last.prompt, /This outcome does not authorize another push/);

      assert.doesNotMatch(
        last.prompt,
        /Before pushing without another review|complete only the outstanding|--force-with-lease/,
      );

      return;
    }

    assert.ok(last.prompt.includes(digest));

    if (published === tip) {
      assert.match(last.prompt, /Do not push/);
      assert.ok(last.prompt.includes(tip));
      assert.doesNotMatch(last.prompt, /--force-with-lease/);
    } else assert.match(last.prompt, /--force-with-lease/);
  }
});
