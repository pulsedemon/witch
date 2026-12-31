import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext, vi } from 'vitest';
import { checkCommittedTexts } from '../../../src/core/review/expanded-review.js';
import * as github from '../../../src/core/review/github-reviews.js';
import * as binding from '../../../src/core/review/request-binding.js';
import { TurnRunner } from '../../../src/core/turn-runner.js';
import { createHash } from 'node:crypto';
import type { ReviewRecovery } from '../../../src/core/review/review-continuation.js';
import { turnFrame } from '../../fixtures/codex-adapter.js';
import { growth } from '../../fixtures/codex-compaction.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import type { SendOptions, TurnResult } from '../../../src/agents/types.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { ConversationStore } from '../../../src/persistence/store.js';
import { holdConnect } from '../../fixtures/agent.js';
import { holdSettlement, when } from '../../fixtures/coordinator.js';
import { git } from '../../fixtures/coordination.js';
import { reading } from '../../fixtures/coordinator-exhaustion.js';
import { blockedWriter } from '../../fixtures/feedback-reviews.js';
import { unlessAborted } from '../../fixtures/within.js';
import { scratch } from '../../fixtures/scratch.js';
import {
  codexWrites,
  feedbackBatch,
  firstDestinationSend,
  setup,
  setupFeedback,
  setupRepair,
} from '../../fixtures/review-exhaustion.js';
import {
  follow,
  followUps,
  reported,
  settled,
} from '../../fixtures/review-harness.js';

/** exercise the adapters' last dispatch check after the asynchronous report read. */
async function prepareReports(input?: SendOptions) {
  const pending = input?.familiarReports;
  assert.ok(typeof pending === 'function');
  const reports = await pending();
  assert.ok(reports);

  return reports;
}

test.for([
  'during setup',
  'after the context check',
  'after report preparation',
] as const)(
  'a failed history write stops Codex review dispatch %s',
  async (stage, t) => {
    const h = await setup(t);
    const { coordinator } = h;
    const { session, writes } = await codexWrites(t);

    const fail = () => {
      vi.spyOn(ConversationStore.prototype, 'append').mockRejectedValueOnce(
        new Error('history write failed'),
      );

      coordinator.notice('Background update');
    };

    firstDestinationSend(h, () => async (prompt, input) => {
      if (stage === 'after the context check')
        return session.send(prompt, {
          ...input,
          canInjectContext: async () => {
            const allowed = await input!.canInjectContext!();

            // queue the rejection before the adapter resumes with the earlier decision.
            if (allowed) fail();

            return allowed;
          },
        });

      if (stage === 'during setup') {
        const sending = session.send(prompt, input);
        fail();
        await when(coordinator, () => coordinator.snapshot.phase === 'error');

        return sending;
      }

      return session.send(prompt, {
        ...input,
        familiarReports: async () => {
          const reports = await prepareReports(input);
          fail();
          await when(coordinator, () => coordinator.snapshot.phase === 'error');

          return reports;
        },
      });
    });

    await coordinator.send('Work');

    assert.match(
      coordinator.snapshot.error!,
      /Restart Witch: history write failed/,
    );

    assert.deepEqual(
      writes,
      stage === 'after report preparation' ? ['thread/inject_items'] : [],
    );
  },
);

test.for(['queued', 'arriving', 'skill', 'removed', 'branch changed'] as const)(
  'a command at the final retry dispatch gate (%s)',
  async (state, t) => {
    const h = await setup(t);
    const { coordinator, codex } = h;
    codex.skills = [{ name: 'status', description: 'Read status' }];
    const command = state === 'skill' ? '/status' : '!git status';
    let refused = false;

    firstDestinationSend(h, (send) => async (prompt, input) => {
      const reports = await prepareReports(input);
      const sending = coordinator.send(command);

      if (state !== 'arriving' && state !== 'skill') await sending;

      refused = input!.canDispatch!() === false;
      await sending;

      if (!refused) return send(prompt, { ...input, familiarReports: reports });

      if (state === 'removed')
        coordinator.unqueue(coordinator.snapshot.conversation!.id, command);

      return {
        status: 'interrupted',
        text: '',
        inputUnsent: true,
        familiarReportDelivery: 'unread',
      };
    });

    codex.onSend = async (prompt) => {
      if (prompt === command && state === 'branch changed')
        await git('-C', h.cwd, 'symbolic-ref', 'HEAD', 'refs/heads/other');
    };

    await coordinator.send('Work');
    await settled(h);
    assert.ok(refused);
    const removed = state === 'removed';

    assert.deepEqual(
      codex.shells,
      removed || state === 'skill' ? [] : ['git status'],
    );

    if (!removed) assert.equal(codex.inputs[0]?.prompt, command);

    assert.equal(codex.inputs.length, removed ? 1 : 2);
    const last = codex.inputs.at(-1)!;

    assert.deepEqual(
      codex.inputs.flatMap(({ familiarReports }) => familiarReports ?? []),
      [reported(h)],
    );

    assert.deepEqual(last.familiarReports, [reported(h)]);

    if (state === 'branch changed') {
      assert.match(last.prompt, /^Present any completed file review findings/);

      assert.ok(
        h.notices().some((line) => line.includes('branch that requested')),
      );
    } else {
      assert.equal(last.purpose, 'review-continuation');
      assert.ok(last.prompt.startsWith(follow));
      assert.doesNotMatch(last.prompt, /Another review is already pending/);
    }
  },
);

test('an arriving ordinary steer leaves the review retry eligible', async (t) => {
  const h = await setup(t);
  let eligible: boolean | undefined;

  firstDestinationSend(h, (send) => async (prompt, input) => {
    const reports = await prepareReports(input);
    const steering = h.coordinator.send('Additional context');
    eligible = input!.canDispatch!();
    const result = await send(prompt, { ...input, familiarReports: reports });
    await steering;

    return result;
  });

  await h.coordinator.send('Work');
  await settled(h);
  assert.equal(eligible, true);
  assert.equal(h.codex.inputs[0]?.purpose, 'review-continuation');
  assert.deepEqual(h.codex.inputs[0]?.familiarReports, [reported(h)]);
});

test.for(['exhaustion', 'interruption'] as const)(
  'Escape as a review follow-up settles after %s',
  async (outcome, t) => {
    const h = await setup(t);
    const { claude, codex, coordinator } = h;
    const { session, options } = claude.sessions.at(-1)!;
    const gate = holdSettlement(session);
    t.onTestFinished(gate.restore);
    claude.interruptNext = outcome === 'interruption';
    options.onEvent({ type: 'running', running: true });
    await h.request();
    options.onEvent({ type: 'running', running: false, run: 'completed' });
    await gate.entered;
    assert.equal(followUps(h).length, 1);
    await coordinator.send('Queued');
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
    await coordinator.interrupt();
    gate.release();
    await settled(h);
    assert.equal(codex.inputs.length, 0);

    if (outcome === 'exhaustion') {
      assert.equal(claude.inputs.length, 1);
      assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
      assert.equal(coordinator.snapshot.queueOwned, false);
      await coordinator.send('Resume');
      await settled(h);
      assert.equal(claude.inputs[1]?.prompt, 'Queued\nResume');
    } else assert.equal(claude.inputs[1]?.prompt, 'Queued');

    assert.deepEqual(coordinator.snapshot.queue, []);
  },
);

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

test.for(['checkout', 'adapter'] as const)(
  'Escape during destination %s setup leaves queued input for the composer',
  async (stage, t) => {
    const h = await setup(t);
    const { coordinator, codex } = h;

    const stop = async () => {
      await coordinator.send('!git status');
      await coordinator.interrupt();
    };

    if (stage === 'adapter') {
      firstDestinationSend(h, (send) => async (prompt, input) => {
        await stop();

        return send(prompt, input);
      });
    } else {
      const resume = TurnRunner.prototype.continueReview;

      vi.spyOn(TurnRunner.prototype, 'continueReview').mockImplementation(
        function (this: TurnRunner, continuation, owner) {
          if (!continuation.handoff)
            return resume.call(this, continuation, owner);

          return resume.call(this, continuation, {
            ...owner,
            checkTip: async () => {
              const checked = owner.checkTip!();
              await stop();

              return checked;
            },
          });
        },
      );
    }

    await coordinator.send('Work');
    await settled(h);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(codex.inputs.length, 0);
    assert.deepEqual(codex.shells, []);
    assert.deepEqual(coordinator.snapshot.queue, ['!git status']);
    assert.equal(coordinator.snapshot.queueOwned, false);
    await coordinator.send('Resume');
    await settled(h);
    assert.deepEqual(codex.shells, ['git status']);

    assert.deepEqual(
      codex.inputs.flatMap((input) => input.familiarReports ?? []),
      [reported(h)],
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

test.for(['queued', 'takeback during admission'] as const)(
  'Escape at the idle destination checkout holds input (%s)',
  async (stage, t) => {
    const h = await setup(t);
    const { coordinator, codex } = h;
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    t.onTestFinished(() => release.resolve());
    const check = binding.reviewCheckoutLost;

    vi.spyOn(binding, 'reviewCheckoutLost').mockImplementation(
      async (...args) => {
        if (!args[2].handoff) return check(...args);

        entered.resolve(args[1]);
        await release.promise;

        return 'the requesting branch check was stopped';
      },
    );

    const work = coordinator.send('Work');
    const signal = await entered.promise;
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    await coordinator.send('Queued');
    assert.equal(coordinator.snapshot.queueOwned, true);
    const takeback = stage === 'takeback during admission';
    const admitting = takeback ? coordinator.send('Arriving') : undefined;
    const stopping = coordinator.interrupt();

    if (takeback)
      assert.deepEqual(
        coordinator.unqueue(coordinator.snapshot.conversation!.id, 'Queued'),
        ['Queued'],
      );

    release.resolve();
    await Promise.all([admitting, stopping, work]);
    await settled(h);
    assert.ok(signal.aborted);
    const held = takeback ? 'Arriving' : 'Queued';
    assert.equal(codex.inputs.length, 0);
    assert.deepEqual(coordinator.snapshot.queue, [held]);
    assert.equal(coordinator.snapshot.queueOwned, false);
    await coordinator.send('Resume');
    await settled(h);

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [held + '\nResume'],
    );

    assert.deepEqual(codex.inputs[0]!.familiarReports, [reported(h)]);
  },
);

test('ordinary review reconciliation does not enable the handoff Escape shortcut', async (t) => {
  const h = await setup(t);
  const { coordinator } = h;
  h.claude.exhaust = () => false;
  const end = coordinator.feedback.reviewEnded.bind(coordinator.feedback);
  let active: boolean | undefined;

  vi.spyOn(coordinator.feedback, 'reviewEnded').mockImplementationOnce(
    async (...args) => {
      active = coordinator.reviewFollowUpActive;
      await end(...args);
    },
  );

  await coordinator.send('Work');
  await settled(h);
  assert.equal(active, false);
});

async function feedbackRetry(
  t: TestContext,
  successor: boolean,
  memory = false,
) {
  const h = await setupFeedback(t, memory);

  vi.spyOn(github, 'readGitHubReviews').mockImplementation(async () =>
    structuredClone(h.source),
  );

  const reviews = vi
    .spyOn(h.coordinator, 'review')
    .mockImplementation(async (_, request) => {
      request!.retain('Prior outcome.');

      return true;
    });

  h.claude.onSend = async (prompt) => {
    if (
      prompt.startsWith('Witch started this turn to handle review feedback') ||
      (successor && prompt.startsWith(follow))
    )
      await h.request();
  };

  return { ...h, reviews };
}

test.for([
  'parked capacity refresh',
  'parked activation save',
  'activation save',
  'capacity refresh',
  'destination setup',
  'memory recovery',
  'setup after recovery',
] as const)(
  'closing the pr cancels the review switch during %s',
  async (stage, t) => {
    const recovery = stage.endsWith('recovery');
    const h = await feedbackRetry(t, !stage.startsWith('parked'), recovery);
    const { coordinator, codex, claude, source } = h;
    let closed: Promise<boolean> | undefined;

    const close = async () => {
      const read = structuredClone(source);
      read.pullRequest.state = 'CLOSED';
      vi.mocked(github.readGitHubReviews).mockResolvedValue(read);
      closed = coordinator.feedback.observe(read);
      await closed;
    };

    if (recovery) {
      const { session, options } = claude.sessions.at(-1)!;
      const disconnect = session.close.bind(session);

      vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
        await writeFile(
          join(options.memoryDirectories[1]!, 'late.md'),
          'late note',
        );

        await disconnect(stop);
      });

      if (stage === 'memory recovery') {
        const status = Workspace.prototype.status;

        vi.spyOn(Workspace.prototype, 'status').mockImplementation(
          async function (this: Workspace) {
            const result = await status.call(this);

            if (result.dirty && !closed) await close();

            return result;
          },
        );
      } else {
        const prepare = Workspace.prototype.prepare;

        vi.spyOn(Workspace.prototype, 'prepare').mockImplementation(
          async function (this: Workspace, scope) {
            await prepare.call(this, scope);

            if (
              !closed &&
              coordinator.snapshot.items.some(({ text }) =>
                text.includes('Using accepted memory.'),
              )
            )
              await close();
          },
        );
      }
    } else if (stage.endsWith('activation save')) {
      const save = ConversationStore.prototype.save;

      vi.spyOn(ConversationStore.prototype, 'save').mockImplementation(
        async function (this: ConversationStore, record) {
          const saving = save.call(this, record);

          if (!closed && record.agent === 'codex' && record.handoff?.activated)
            await close();

          await saving;
        },
      );
    } else if (stage.endsWith('capacity refresh'))
      codex.accountRead = async () => {
        if (coordinator.snapshot.phase === 'switching') await close();

        return reading(40)();
      };
    else codex.beforeCheck = close;

    assert.equal(await coordinator.feedback.observe(source), true);
    await settled(h);
    assert.equal(await closed, false);
    assert.equal((await h.f.store.records()).records[0]!.agent, 'claude');
    assert.equal(h.reviews.mock.calls.length, 1);
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.inputs.length, 0);
    assert.equal(coordinator.reviewFollowUpActive, false);
    await coordinator.send('Next');
    await settled(h);
    assert.deepEqual(claude.inputs.at(-1)!.familiarReports, [reported(h)]);
  },
);

test.for(['context', 'prompt'] as const)(
  'a branch change during receipt lookup stops the retry before %s',
  async (stage, t) => {
    const h = await feedbackRetry(t, false);
    const { coordinator } = h;
    const { session, writes } = await codexWrites(t);
    let moved = false;

    firstDestinationSend(h, () => async (prompt, input) => {
      const probe = coordinator.feedback.hasResult.bind(coordinator.feedback);
      const lookup = vi.spyOn(coordinator.feedback, 'hasResult');

      if (stage === 'prompt') lookup.mockImplementationOnce(probe);

      lookup.mockImplementationOnce(async (...args) => {
        await h.at('symbolic-ref', 'HEAD', 'refs/heads/other');
        moved = true;

        return probe(...args);
      });

      return session.send(prompt, input);
    });

    await coordinator.feedback.observe(h.source);
    await settled(h);
    assert.ok(moved);

    assert.deepEqual(
      writes,
      stage === 'context' ? [] : ['thread/inject_items'],
    );

    assert.ok(
      h
        .notices()
        .some((line) => line.includes('the branch that requested the review')),
    );
  },
);

test.for(['Escape', 'shutdown', 'deadline'] as const)(
  '%s releases a feedback retry stalled on its receipt',
  async (stop, t) => {
    const h = await feedbackRetry(t, false);
    const { coordinator, codex } = h;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deadline = new AbortController();
    const read = files.readFile;
    let armed = false;

    const hold = () => {
      armed = true;

      if (stop === 'deadline')
        vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    };

    if (stop === 'Escape') codex.beforeCheck = async () => hold();
    else
      firstDestinationSend(h, (send) => async (prompt, input) => {
        hold();

        return send(prompt, input);
      });

    const spy = vi
      .spyOn(files, 'readFile')
      .mockImplementation(async (...args) => {
        if (armed && String(args[0]).endsWith('-result.json')) {
          armed = false;
          entered.resolve();
          await release.promise;
        }

        return read(...args);
      });

    syncBuiltinESMExports();

    try {
      await coordinator.feedback.observe(h.source);
      await unlessAborted(entered.promise, t.signal);

      if (stop === 'shutdown')
        await unlessAborted(coordinator.close(), t.signal);
      else {
        if (stop === 'Escape') await coordinator.interrupt();
        else deadline.abort();

        await unlessAborted(settled(h), t.signal);
      }

      assert.ok(!codex.inputs.some(({ purpose }) => purpose === 'pr-review'));

      if (stop !== 'shutdown') {
        await coordinator.send('Next');
        await settled(h);

        assert.deepEqual(
          codex.inputs.flatMap((input) => input.familiarReports ?? []),
          [reported(h)],
        );
      }
    } finally {
      release.resolve();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

test.for(['queued input', 'destination setup'] as const)(
  'a receipt written during %s settles the parked feedback retry',
  async (stage, t) => {
    const h = await feedbackRetry(t, false);
    const { coordinator, codex, source } = h;

    const saved = async () =>
      (await h.f.store.records()).records[0]!.copilotReviews![0]!;

    const write = blockedWriter(saved);
    const queued = stage === 'queued input';

    if (queued) {
      codex.beforeConnect = async () => {
        await coordinator.send('Queued');
      };

      codex.onSend = async (prompt) => {
        if (prompt === 'Queued') await write('late receipt');
      };
    } else
      firstDestinationSend(h, (send) => async (prompt, input) => {
        await write('late receipt');

        return send(prompt, input);
      });

    assert.equal(await coordinator.feedback.observe(source), true);
    await settled(h);
    assert.equal(followUps(h).length, 1);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');

    if (queued) assert.equal(codex.inputs[0]?.prompt, 'Queued');

    assert.ok(!codex.inputs.some(({ purpose }) => purpose === 'pr-review'));
    assert.equal(coordinator.reviewFollowUpActive, false);
    const { items } = await saved();
    assert.ok(items.length);

    assert.ok(
      items.every(({ receipts }) =>
        receipts.some(
          (r) => r.disposition === 'blocked' && r.reason === 'late receipt',
        ),
      ),
    );

    await coordinator.send('Next');
    await settled(h);

    assert.deepEqual(
      codex.inputs.flatMap((input) => input.familiarReports ?? []),
      [reported(h)],
    );
  },
);

test('the committed review check bounds each Git record including its last fragment', async () => {
  const cwd = await scratch('witch-review-record-');
  await git('-C', cwd, 'init', '-q');

  const object = (args: string[], input: string) =>
    execFileSync('git', args, { cwd, input, encoding: 'utf8' }).trim();

  const oid = object(['hash-object', '-w', '--stdin'], 'reviewed');
  const prefix = `100644 blob ${oid}\t`;

  const check = (size: number) => {
    const path = 'x'.repeat(size - prefix.length);
    const tree = object(['mktree', '-z'], prefix + path + '\0');

    return checkCommittedTexts(
      cwd,
      tree,
      { [path]: 'reviewed' },
      new AbortController().signal,
    );
  };

  const limit = 64 * 1024;
  assert.deepEqual(Object.values(await check(limit)), ['reviewed']);
  await assert.rejects(check(limit + 1), /A Git tree record exceeded 64 KiB/);
});

test.for(['the initial request', 'expansion', 'checkout validation'] as const)(
  'a stalled feedback turn yields to its own waiting review at %s',
  async (stage, t) => {
    const h = await feedbackRetry(t, false);
    const { coordinator: c, codex, source, coordination, cwd, commit } = h;
    await c.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    await c.send('seed');
    const { session } = codex.sessions.at(-1)!;
    const send = session.send.bind(session);
    const initial = stage === 'the initial request';
    const base = source.pullRequest.commit;
    const file = join(cwd, 'plan.md');

    const saved = async () =>
      (await h.f.store.records()).records[0]!.copilotReviews![0]!;

    const write = blockedWriter(saved);

    const next = () =>
      initial
        ? h.request()
        : coordination.requestReview!('plan.md', undefined, {
            expandedBase: base,
          });

    if (!initial)
      h.reviews.mockImplementationOnce(async (_, request) => {
        const feedback = request!.feedback!;
        const texts = { 'plan.md': 'prepare' };
        request!.retain('Expand this review.');

        feedback.handOff({
          root: cwd,
          tip: feedback.tip,
          corrected: texts,
          discovery: { texts, blockers: [], declined: [] },
        });

        return false;
      });

    vi.spyOn(github, 'readPublishedRefs').mockResolvedValue({
      pullRequest: source.pullRequest,
      baseCommit: base,
    });

    if (stage === 'checkout validation') {
      const dispatch = binding.dispatchCheck;

      vi.spyOn(binding, 'dispatchCheck').mockImplementation((...args) => {
        const check = dispatch(...args);

        return (
          check &&
          (async (signal, recovery) => {
            const lost = await check(signal, recovery);

            if (recovery) await next();

            return lost;
          })
        );
      });
    }

    const f = await growth({ hold: true });
    t.onTestFinished(() => f.shutdown());
    let receipt: TurnResult | undefined;

    vi.spyOn(session, 'send').mockImplementation(async (prompt, input) => {
      if (!initial && !prompt.startsWith(follow)) {
        await writeFile(file, 'prepare');
        await commit('prepare');
        await h.request();

        return send(prompt, input);
      }

      if (receipt) {
        await write('successor handled');

        return send(prompt, input);
      }

      if (!initial) {
        await writeFile(file, 'expanded');
        await commit('expanded');
      }

      const running = f.session.send(prompt, input);
      await f.repeatCompaction(prompt);

      if (stage !== 'checkout validation') await next();

      await writeMarker(f.cwd, 'allow-interrupt');
      await Promise.race([running, f.written('turn-2.json', t.signal)]);

      if (f.starts().length > 1) await f.emit(turnFrame('turn-2'));

      receipt = await running;

      return receipt;
    });

    await c.feedback.observe(source);
    await settled(h);
    assert.equal(receipt?.status, 'interrupted', h.notices().join('\n'));
    assert.equal(receipt.text, 'first answer');
    assert.match(receipt.error ?? '', /pending \/review/);
    assert.equal(receipt.inputUnsent, undefined);

    if (!initial) assert.equal(receipt.familiarReportDelivery, 'consumed');

    assert.equal(f.reloads().length, stage === 'checkout validation' ? 1 : 0);
    assert.equal(f.starts().length, 1);
    assert.equal(h.reviews.mock.calls.length, initial ? 1 : 2);

    assert.ok(
      (await saved()).items.some((item) =>
        item.receipts.some(
          (r) =>
            r.disposition === 'blocked' && r.reason === 'successor handled',
        ),
      ),
    );
  },
);

test.for(['verified tip', 'checked correction'] as const)(
  'compaction after publishing the %s resumes only replies and receipt',
  async (stage, t) => {
    const {
      coordinator: c,
      codex,
      cwd,
      source,
      claim,
      commit,
    } = await setupFeedback(t);

    await c.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    await c.send('seed');
    const { session } = codex.sessions.at(-1)!;
    const { pullRequest } = source;
    const base = pullRequest.commit;
    const file = join(cwd, 'plan.md');
    await writeFile(file, 'verified');
    const tip = await commit('verified');

    const batch = {
      ...feedbackBatch(),
      owner: c.snapshot.conversation!.id,
      claim: claim.id,
      pullRequest,
      result: join(cwd, 'result.json'),
    };

    const checked = stage === 'checked correction';
    const digest = createHash('sha256').update('corrected').digest('hex');

    if (checked) await writeFile(file, 'corrected');

    const continuation = {
      argument: 'plan.md',
      outcome: ['unique verification report'],
      binding: { cwd, head: 'refs/heads/' + pullRequest.branch },
      verification: { tip, base, batch },
      ...(checked && { correctionDigests: { 'plan.md': digest } }),
    };

    let published = base;

    vi.spyOn(github, 'readPublishedRefs').mockImplementation(async () => ({
      pullRequest: { ...pullRequest, commit: published },
      baseCommit: base,
    }));

    vi.spyOn(c.feedback, 'reviewBinding').mockReturnValue(batch);
    const send = session.send.bind(session);
    let restored: string | undefined;

    vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, input) => {
      const result = await send(prompt, input);
      published = checked ? await commit('final correction') : tip;
      const context = await input!.recoverCompaction!().build();
      restored = context?.text;
      context?.written();

      return result;
    });

    const delivery = c['delivery'];
    delivery.parkReview(continuation);
    await delivery['continueReview'](continuation);
    assert.ok(restored);
    assert.ok(restored.includes('already publishes ' + published));

    assert.match(
      restored,
      /Do not push.*complete only the outstanding feedback replies and receipt/,
    );

    assert.ok(restored.includes(batch.result));
    assert.ok(restored.includes(batch.packet));
    assert.equal(restored.includes(digest), checked);

    assert.doesNotMatch(
      restored,
      /unique verification report|ran out of usage/,
    );

    assert.ok(!('handoff' in continuation));
  },
);

test('recovery preserves published partial corrections', async (t) => {
  const { cwd, source, commit } = await setupFeedback(t);
  const { pullRequest } = source;
  const base = pullRequest.commit;
  const batch = { ...feedbackBatch(), pullRequest };

  const write = (path: string, text: string) =>
    writeFile(join(cwd, path), text);

  await write('a.ts', 'a');
  await write('b.ts', 'b');
  const tip = await commit('verified');
  await write('a.ts', 'A');
  const partial = await commit('first fix');
  const checkout = { tip: partial, published: true, pendingCorrection: true };

  const continuation = {
    argument: 'a.ts b.ts',
    outcome: ['verified'],
    binding: { cwd, head: 'refs/heads/' + pullRequest.branch },
    handoff: { kind: 'retry' as const, checkout },
    verification: { tip, base, batch },
    correctionDigests: {
      'a.ts': createHash('sha256').update('A').digest('hex'),
      'b.ts': createHash('sha256').update('B').digest('hex'),
    },
  };

  const refs = vi.spyOn(github, 'readPublishedRefs').mockResolvedValue({
    pullRequest: { ...pullRequest, commit: partial },
    baseCommit: base,
  });

  const check = binding.dispatchCheck(continuation, cwd)!;
  await write('b.ts', 'B');
  assert.equal(await check(t.signal), undefined);

  const fresh = binding.dispatchCheck(
    { ...continuation, handoff: undefined },
    cwd,
  )!;

  assert.match(
    (await fresh(t.signal, {}))!,
    /published pull request head changed/,
  );

  for (const state of ['partial', 'complete']) {
    if (state === 'complete') await commit('second fix');

    const recovery: ReviewRecovery = {};
    assert.equal(await check(t.signal, recovery), undefined);

    assert.match(
      recovery.instruction!,
      /Finish the remaining checked corrections.*Request a fresh/,
    );

    assert.doesNotMatch(
      recovery.instruction!,
      /complete only the outstanding|SHA-256/,
    );
  }

  assert.deepEqual(continuation.handoff.checkout, {
    tip: partial,
    published: true,
    pendingCorrection: true,
  });

  assert.equal(continuation.verification.batch.pullRequest.commit, base);
  refs.mockResolvedValueOnce({ pullRequest, baseCommit: base });

  assert.match(
    (await check(t.signal, {}))!,
    /published pull request head changed/,
  );
});

test.for(['ordinary', 'repair'] as const)(
  'a stalled %s turn yields to its admitted review',
  async (kind, t) => {
    const h = await setupRepair(t);
    const { coordinator: c, codex } = h;
    await c.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    await c.send('seed');
    const { session } = codex.sessions.at(-1)!;
    const f = await growth({ hold: true });
    t.onTestFinished(() => f.shutdown());
    let result: TurnResult | undefined;

    vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, input) => {
      const running = f.session.send(prompt, input);
      await f.repeatCompaction(prompt);
      await h.request();
      await writeMarker(f.cwd, 'allow-interrupt');
      await Promise.race([running, f.written('turn-2.json', t.signal)]);

      if (f.starts().length > 1) await f.emit(turnFrame('turn-2'));

      result = await running;

      return result;
    });

    if (kind === 'repair') h.observe();
    else await c.send('work');

    await settled(h);
    assert.equal(result?.status, 'interrupted', h.notices().join('\n'));
    assert.equal(result.inputUnsent, undefined);
    assert.equal(f.starts().length, 1);
    assert.equal(f.reloads().length, 0);
    assert.equal(h.rounds.length, 1);
  },
);
