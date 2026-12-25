import assert from 'node:assert/strict';
import processes from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promises as files } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import {
  NativeStop,
  NativeStopTimeout,
  stopDeadline,
} from '../../../src/agents/shutdown.js';
import type { AgentSession } from '../../../src/agents/types.js';
import { callControl } from '../../../src/persistence/control.js';
import type { ControlOutcome } from '../../../src/persistence/control.js';
import {
  openReviewFile,
  snapshotTargets,
} from '../../../src/core/review/review-files.js';
import { ReviewLifetime } from '../../../src/core/review/review-lifetime.js';
import { Reviewers } from '../../../src/core/review/reviewers.js';
import type { ReviewerResult } from '../../../src/core/review/reviewers.js';
import { TurnGate } from '../../fixtures/agent.js';
import { when } from '../../fixtures/coordinator.js';
import {
  claudeRoute,
  codexRoute,
  gatedReview,
  gatedReviewers,
  harness,
  settled,
  target,
} from '../../fixtures/review-harness.js';
import { within } from '../../fixtures/within.js';

vi.mock('../../../src/core/review/review-files.js', { spy: true });

const fileReviewReport = [
  'Fixture file review.',
  '```json',
  '{"findings":[{"file":"plan.md","line":4,"blocking":false,"summary":"surviving review evidence","correction":"update line 4"}]}',
  '```',
].join('\n');

async function holdFileReview(t: TestContext) {
  const h = await harness(t);
  const { promise, resolve: releaseReport } = Promise.withResolvers<void>();
  h.state.routes = () => [claudeRoute];
  h.state.hold = promise;
  h.state.outcome = () => ({ report: fileReviewReport });

  return { h, releaseReport };
}

function observeReportInputs(session: AgentSession) {
  const inputs: { prompt: string; reports: readonly string[] }[] = [];
  const send = session.send.bind(session);

  session.send = async (prompt, options) => {
    const pending = options?.familiarReports;
    const reports = typeof pending === 'function' ? await pending() : pending;

    if (reports === false)
      return { status: 'interrupted', text: '', inputUnsent: true };

    if (reports?.length) inputs.push({ prompt, reports });

    return send(prompt, { ...options, familiarReports: reports });
  };

  return inputs;
}

test.for(['before', 'after'] as const)(
  'a report collected %s the switch reaches the destination while its sibling is running',
  async (timing, t) => {
    const { h, reviewing, workers, brief } = await gatedReview(t, [
      claudeRoute,
      codexRoute,
    ]);

    const sibling = workers[0]!;
    const survivor = workers[1]!;

    const finish = async () => {
      await survivor.publish('completed', fileReviewReport);
      await survivor.exit();
      await h.rounds[0]!.collected.received((index) => index === 1, t.signal);
    };

    if (timing === 'before') await finish();

    await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
    assert.equal(await reviewing, false);
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
    assert.equal(h.claude.inputs.length, 0);

    if (timing === 'after') {
      assert.equal(h.codex.inputs.length, 1);
      await finish();
    }

    const reports = () =>
      h.codex.inputs.flatMap(({ familiarReports }) => familiarReports ?? []);

    await when(h.coordinator, () => reports().length > 0);
    assert.throws(() => process.kill(survivor.pid, 0), { code: 'ESRCH' });
    process.kill(sibling.pid, 0);
    await settled(h);

    await assert.rejects(
      h.coordinator.newConversation(),
      /wait for the file reviewers/i,
    );

    assert.match(
      h.codex.inputs.at(-1)!.prompt,
      timing === 'before'
        ? /do not restart the review loop or apply corrections automatically/i
        : /leave corrections and further file review to the user/i,
    );

    assert.ok(brief.includes(`\`\`\`\n${target.join('\n')}\n\`\`\``), brief);
    await sibling.publish('stopped', '');
    process.kill(sibling.pid, 'SIGTERM');
    const failure = `Review stopped: ${sibling.name} ended stopped: killed by SIGTERM · report ${sibling.reportFile}`;
    await when(h.coordinator, () => h.notices().includes(failure));
    await settled(h);
    await h.coordinator.send('Continue after review.');

    assert.deepEqual(reports(), [
      `File review from ${survivor.name}:\n${fileReviewReport}`,
    ]);

    assert.equal(h.rounds.length, 1);

    assert.ok(
      h.codex.inputs.some(({ context }) =>
        context?.includes(
          `round 1 was stopped by a runtime switch before it settled the reports of ${sibling.name}, ${survivor.name} · `,
        ),
      ),
    );
  },
);

test('an interrupted round names its reviewer, whose later report still arrives', async (t) => {
  const { h, reviewing, workers } = await gatedReview(t, [claudeRoute]);
  const worker = workers[0]!;
  await h.coordinator.interrupt();
  assert.equal(await reviewing, false);
  await worker.publish('completed', fileReviewReport);
  await worker.exit();

  await when(h.coordinator, () =>
    h.notices().includes(`File review received from ${worker.name}`),
  );

  await h.coordinator.send('Read the held report.');
  const [input] = h.claude.inputs;

  assert.match(
    input!.context!,
    new RegExp(
      `Witch ran /review plan\\.md: round 1 was stopped by an interruption before it settled the reports of ${worker.name} · 0 rounds`,
    ),
  );

  assert.deepEqual(input!.familiarReports, [
    `File review from ${worker.name}:\n${fileReviewReport}`,
  ]);
});

test('a stop while Witch rechecks the targets names the round, reviewer and reports directory', async (t) => {
  const { h, reviewing, workers } = await gatedReview(t, [claudeRoute]);
  const worker = workers[0]!;

  vi.mocked(snapshotTargets).mockImplementationOnce(
    async (_cwd, _files, _roots, signal) => {
      assert.ok(signal);
      const stopped = once(signal, 'abort');
      void h.coordinator.interrupt();
      await stopped;
      signal.throwIfAborted();

      throw new Error('the stop did not abort the read');
    },
  );

  await worker.publish('completed', fileReviewReport);
  await worker.exit();
  assert.equal(await reviewing, false);
  await settled(h);
  await h.coordinator.send('Continue.');
  const lines = h.claude.inputs[0]!.context!.split('\n');

  assert.ok(
    lines.includes(
      `Witch could not complete /review plan.md: round 1 was stopped by an interruption before it settled the reports of ${worker.name} · reports in ${dirname(worker.reportFile)}`,
    ),
  );
});

test('Escape after the last terminal update keeps the report through wrapper exit', async (t) => {
  const { h, reviewing, workers } = await gatedReview(t, [claudeRoute]);
  const worker = workers[0]!;
  await worker.publish('completed', fileReviewReport);
  await h.coordinator.interrupt();
  assert.equal(await reviewing, false);
  process.kill(worker.pid, 0);
  await worker.exit();

  await when(h.coordinator, () =>
    h.notices().includes(`File review received from ${worker.name}`),
  );

  assert.equal(h.claude.inputs.length, 0);
  await h.coordinator.send('Read the held report.');
  await h.coordinator.send('Continue.');

  assert.deepEqual(
    h.claude.inputs.map(({ familiarReports }) => familiarReports),
    [[`File review from ${worker.name}:\n${fileReviewReport}`], undefined],
  );
});

test('a stop deadline releases Witch’s handles for a wrapper that has not exited', async () => {
  const kill = process.kill.bind(process);
  const spawned = vi.spyOn(processes, 'spawn');
  syncBuiltinESMExports();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const controller = new AbortController();

  const running = new Reviewers(() => {}).run({
    cwd: '/',
    reviewers: [
      { name: 'reviewer', command: 'exec sleep 60', reportFile: '/dev/null' },
    ],
    signal: controller.signal,
  });

  const child = spawned.mock.results[0]!.value as ChildProcess;
  const exited = once(child, 'exit');

  const processHandles = () =>
    process.getActiveResourcesInfo().filter((type) => type === 'ProcessWrap')
      .length;

  const before = processHandles();

  const signals = vi
    .spyOn(process, 'kill')
    .mockImplementation(
      (pid, signal) => pid === -child.pid! || kill(pid, signal),
    );

  try {
    const missed = assert.rejects(running, NativeStopTimeout);
    controller.abort(new NativeStop({ deadline: performance.now() + 1 }));
    await vi.advanceTimersByTimeAsync(2);
    await missed;
    assert.equal(kill(child.pid!, 0), true);
    assert.equal(child.stderr!.destroyed, true);
    assert.equal(processHandles(), before - 1);
  } finally {
    signals.mockRestore();
    spawned.mockRestore();
    syncBuiltinESMExports();
    vi.useRealTimers();
    kill(-child.pid!, 'SIGKILL');
    await exited;
  }
});

test.for([
  'earlier cleanup',
  'registered cleanup',
  'running retirement',
] as const)(
  'a timeout during %s is reported while the sibling still runs',
  async (scenario) => {
    const registered = scenario === 'registered cleanup';
    const staysAlive = scenario === 'running retirement';
    const origin = { conversation: 'fixture', activation: 'fixture' };
    const groups: number[] = [];
    const cleaning = Promise.withResolvers<void>();
    const controller = new AbortController();
    let result: ReviewerResult | undefined;
    let status: string | undefined;
    let error: unknown;

    const reviewers = new Reviewers(
      ({ subagent }) => {
        if (subagent.name === 'subject') status = subagent.status;
      },
      (group) => groups.push(group),
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const kill = process.kill.bind(process);

    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid !== -groups[0]!) return kill(pid, signal);

      if (signal === 'SIGKILL') cleaning.resolve();

      return true;
    });

    const running = reviewers.run({
      cwd: '/',
      reviewers: ['subject', 'sibling'].map((name) => ({
        name,
        command: name === 'sibling' || staysAlive ? 'exec sleep 60' : 'true',
        reportFile: '/dev/null',
      })),
      signal: controller.signal,
      settled: (index, outcome) => {
        if (index === 0) result = outcome;
      },
    });

    const completion = running.then(
      () => undefined,
      (error: unknown) => error,
    );

    const register = (name: string) => {
      reviewers.report(
        { kind: 'familiar-register', name, runtime: 'claude', run: name },
        origin,
      );

      reviewers.report(
        {
          kind: 'familiar-update',
          run: name,
          sequence: 1,
          progress: { status: 'running', model: 'fixture-model' },
        },
        origin,
      );
    };

    try {
      if (registered) register('subject');

      if (registered || staysAlive) register('sibling');

      if (staysAlive) {
        assert.ok(reviewers.retain(origin.conversation, performance.now() + 1));
        await vi.advanceTimersByTimeAsync(2);
        assert.ok(kill(groups[0]!, 0));
      } else {
        await cleaning.promise;

        if (registered) assert.ok(reviewers.retain(origin.conversation));

        await vi.advanceTimersByTimeAsync(stopDeadline() - performance.now());

        if (!registered)
          assert.equal(reviewers.retain(origin.conversation), false);
      }

      assert.ok(kill(groups[1]!, 0));

      assert.match(
        result?.diagnostics ?? '',
        /Native agent shutdown timed out/,
      );

      if (registered) {
        assert.equal(result?.status, 'failed');
        assert.equal(result?.model, 'fixture-model');
        assert.equal(status, 'failed');
      }
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
      controller.abort(new NativeStop({ deadline: performance.now() + 1000 }));
      error = await completion;
    }

    if (staysAlive) assert.equal(error, undefined);
    else assert.ok(error instanceof NativeStopTimeout);
  },
);

test('Escape retains a verifier report without settling the review', async (t) => {
  const { h, reviewing, workers, registerRound } = await gatedReview(t, [
    claudeRoute,
  ]);

  const discoverer = workers[0]!;
  h.corrections.push(() => h.setLines({ 4: 'corrected value' }));

  const discovery = [
    '```json',
    '{"findings":[{"file":"plan.md","line":4,"blocking":true,"summary":"wrong value","correction":"replace line 4"},{"file":"plan.md","line":7,"blocking":true,"summary":"missing check","correction":"add the check"}]}',
    '```',
  ].join('\n');

  h.claude.reply = (prompt) =>
    prompt.includes('Witch review')
      ? '```json\n{"declined":[{"blocker":2,"reason":"line 7 already checks the value"}]}\n```'
      : undefined;

  await discoverer.publish('completed', discovery);
  await discoverer.exit();

  const {
    workers: [verifier],
  } = await registerRound(2);

  assert.equal(verifier!.registration.verificationBlockers, 2);
  assert.equal(verifier!.registration.reviewModel, claudeRoute.model);

  const report = [
    '```json',
    JSON.stringify({
      findings: [],
      verdicts: [
        {
          blocker: 1,
          verdict: 'resolved',
          evidence: 'line 4 is the corrected value',
        },
        {
          blocker: 2,
          verdict: 'declined',
          evidence: 'line 7 already checks the value',
        },
      ],
    }),
    '```',
  ].join('\n');

  await verifier!.publish('completed', report);
  await h.coordinator.interrupt();
  assert.equal(await reviewing, false);
  await verifier!.exit();

  await when(h.coordinator, () =>
    h.notices().includes(`File review received from ${verifier!.name}`),
  );

  assert.equal(h.notice('Review finished'), undefined);
  assert.equal(h.correctionReports().length, 1);
  await h.coordinator.send('Read the held verification.');

  await when(h.coordinator, () =>
    h.claude.inputs.some(
      ({ prompt }) => prompt === 'Read the held verification.',
    ),
  );

  assert.deepEqual(h.claude.inputs.at(-1)!.familiarReports, [
    [
      `File review from ${verifier!.name}:`,
      'Discovery blockers (citations refer to the pre-correction snapshot):',
      '1. plan.md:4: wrong value',
      '  Correction: replace line 4',
      '2. plan.md:7: missing check',
      '  Correction: add the check',
      '  Declined: line 7 already checks the value',
      '',
      'Verification report:',
      report,
    ].join('\n'),
  ]);
});

test.for([
  'automatic turn',
  'held report',
  'live steer',
  'replaced target',
] as const)(
  'changed targets leave a historical artifact at dispatch (%s)',
  async (delivery, t) => {
    const { h, releaseReport } = await holdFileReview(t);
    const gate = new TurnGate();

    if (delivery === 'live steer') h.codex.gate = gate;

    const replace = delivery === 'replaced target';

    if (replace) await writeFile(join(h.cwd, 'second.md'), 'Second target.\n');

    const reviewing = h.coordinator.review(
      replace ? 'plan.md second.md' : 'plan.md',
    );

    let switching: Promise<void> | undefined;

    try {
      await h.waitForRound(1);

      switching = h.coordinator.selectModel({
        agent: 'codex',
        id: 'codex-model',
      });

      if (delivery === 'live steer')
        await within(gate.entered, 5000, 'destination turn');
      else await switching;

      const session = h.codex.sessions.at(-1)!.session;
      const steered: string[] = [];

      session.steerReport = async (text) => {
        steered.push(text);

        return 'consumed';
      };

      const { name, reportFile } = h.rounds[0]!.reviewers[0]!;
      await writeFile(reportFile, fileReviewReport);
      const held = delivery === 'held report' || delivery === 'replaced target';

      if (held) {
        await h.coordinator.interrupt();
        releaseReport();

        await when(h.coordinator, () =>
          h.notices().includes(`File review received from ${name}`),
        );
      }

      if (replace) {
        const plan = join(h.cwd, 'plan.md');
        const replacement = join(h.cwd, 'plan.next');

        await writeFile(
          replacement,
          (await readFile(plan, 'utf8')).replace('line 4', 'LINE 4'),
        );

        const { openReviewFile: open } = await vi.importActual<{
          openReviewFile: typeof openReviewFile;
        }>('../../../src/core/review/review-files.js');

        vi.mocked(openReviewFile)
          .mockImplementationOnce(open)
          .mockImplementationOnce(async (...args) => {
            assert.equal(args[0], join(h.cwd, 'second.md'));
            const opened = await open(...args);
            await rename(replacement, plan);

            return opened;
          });
      } else await h.setLines({ 4: 'LINE 4' });

      releaseReport();
      const prompt = 'Continue after the edit.';

      if (held) await h.coordinator.send(prompt);

      const historical = `Review stopped: ${name} has a report from before the targets changed · report ${reportFile}`;
      await when(h.coordinator, () => h.notices().includes(historical));
      gate.open();
      await switching;
      await settled(h);

      if (!held) await h.coordinator.send(prompt);

      assert.equal(await readFile(reportFile, 'utf8'), fileReviewReport);
      assert.deepEqual(steered, []);
      assert.equal(h.codex.inputs.length, 2);
      assert.equal(h.codex.inputs.at(-1)?.prompt, prompt);

      assert.ok(
        h.codex.inputs.every(
          ({ context, familiarReports }) =>
            !context?.includes(fileReviewReport) && !familiarReports,
        ),
      );

      assert.equal(h.notices().filter((text) => text === historical).length, 1);
    } finally {
      gate.open();
      releaseReport();
      await Promise.allSettled([reviewing, switching]);
    }
  },
);

test('a model switch during routing stops the review before a batch starts', async (t) => {
  const h = await harness(t);
  const routing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const route = h.coordination.router!;

  h.coordination.router = async (...args) => {
    routing.resolve();
    await release.promise;

    return route(...args);
  };

  const reviewing = h.coordinator.review('plan.md');

  try {
    await within(routing.promise, 5000, 'review routing');

    await within(
      h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' }),
      5000,
      'switch during routing',
    );

    assert.equal(await reviewing, false);
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
    assert.deepEqual(h.rounds, []);
  } finally {
    release.resolve();
    await reviewing;
  }
});

test('a model switch during brief staging stops the review cleanly before launching reviewers', async (t) => {
  const h = await harness(t);
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const tracked = vi.spyOn(ReviewLifetime.prototype, 'track');
  const write = files.writeFile;

  const stub = vi
    .spyOn(files, 'writeFile')
    .mockImplementation(async (...args) => {
      if (basename(String(args[0])) !== 'round-1-brief.md')
        return write(...args);

      writing.resolve();
      await release.promise;

      return write(...args).finally(written.resolve);
    });

  syncBuiltinESMExports();
  const reviewing = h.coordinator.review('plan.md');

  try {
    await within(writing.promise, 5000, 'the brief write');

    await within(
      h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' }),
      5000,
      'the switch during staging',
    );

    assert.equal(await reviewing, false);
    assert.equal(h.coordinator.snapshot.error, undefined);
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
    release.resolve();
    await written.promise;
    await assert.rejects(tracked.mock.calls[0]![0], NativeStop);
    assert.deepEqual(h.rounds, []);
  } finally {
    release.resolve();
    await reviewing;
    tracked.mockRestore();
    stub.mockRestore();
    syncBuiltinESMExports();
  }
});

test('a retained reviewer that never finishes releases the conversation after five minutes', async (t) => {
  const { h, reviewing, workers } = await gatedReview(t, [codexRoute]);
  const { name, pid, reportFile } = workers[0]!;
  const { signal } = h.rounds[0]!;
  const preserve = vi.spyOn(ReviewLifetime.prototype, 'preserve');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    await h.coordinator.interrupt();
    assert.equal(await reviewing, false);
    vi.advanceTimersByTime(5 * 60_000 - 1);
    assert.equal(signal.aborted, false);
    process.kill(pid, 0);
    vi.advanceTimersByTime(1);
    assert.ok(signal.aborted);
    await preserve.mock.results[0]!.value;
  } finally {
    vi.useRealTimers();
    preserve.mockRestore();
  }

  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const failure = `Review stopped: ${name} ended stopped: Witch's 5-minute review retention limit expired · killed by SIGTERM · report ${reportFile}`;
  assert.ok(h.notices().includes(failure));
  const previous = h.coordinator.snapshot.conversation!.id;
  await h.coordinator.newConversation();
  assert.notEqual(h.coordinator.snapshot.conversation!.id, previous);
});

test('a retained reviewer cannot preserve an unregistered wrapper from a later review', async (t) => {
  const { h, reviewing, workers } = await gatedReview(t, [claudeRoute]);
  const retained = workers[0]!;
  await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
  assert.equal(await reviewing, false);
  await retained.publish('completed', fileReviewReport);
  const next = h.coordinator.review('plan.md');
  await h.waitForRound(2);
  const { signal } = h.rounds[1]!;
  await h.coordinator.interrupt();
  assert.equal(await next, false);
  assert.ok(signal.aborted);
  process.kill(retained.pid, 0);
  await retained.exit();

  await when(h.coordinator, () =>
    h.notices().includes(`File review received from ${retained.name}`),
  );
});

test("a request after Escape stopped a review is admitted while its Codex reviewer still runs, and that reviewer's report still arrives", async (t) => {
  const { h, registerRound } = await gatedReviewers(t, [codexRoute]);
  const binding = await h.binding();
  const replies: ControlOutcome[] = [];

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work' || prompt === 'Again')
      replies.push(
        await callControl(binding, { kind: 'review', files: 'plan.md' }),
      );
  };

  const working = h.coordinator.send('Work');
  const { workers } = await registerRound(1);
  const worker = workers[0]!;
  await h.coordinator.interrupt();
  await working;
  const gate = new TurnGate();
  h.claude.gate = gate;
  const again = h.coordinator.send('Again');
  await gate.entered;

  assert.match(
    h.claude.inputs.at(-1)!.familiarReports!.join('\n'),
    /^Outcome of \/review plan\.md:\nWitch ran \/review plan\.md: round 1 was stopped by an interruption/,
  );

  assert.equal(replies[1]?.kind === 'review' && replies[1].admitted, true);
  process.kill(worker.pid, 0);
  await h.coordinator.interrupt();
  gate.open();
  await again;

  assert.ok(
    h
      .notices()
      .includes('Witch did not run /review plan.md: the work was stopped'),
  );

  await worker.publish('completed', 'Clean.\n```json\n{"findings":[]}\n```');
  await worker.exit();

  await when(h.coordinator, () =>
    h.notices().includes(`File review received from ${worker.name}`),
  );

  h.claude.gate = undefined;
  await h.coordinator.send('Read the held report.');

  assert.ok(
    h.claude.inputs
      .at(-1)!
      .familiarReports?.some((report) =>
        report.startsWith(`File review from ${worker.name}:`),
      ),
  );
});

test('a second switch from idle waits for the retained report before sending another turn', async (t) => {
  const { h, releaseReport } = await holdFileReview(t);
  const reviewing = h.coordinator.review('plan.md');

  try {
    await h.waitForRound(1);
    await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
    assert.equal(await reviewing, false);
    assert.equal(h.coordinator.snapshot.phase, 'idle');
    await h.coordinator.selectModel({ agent: 'claude', id: 'claude-model' });
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'claude');
    assert.equal(h.claude.inputs.length, 0);
    releaseReport();
    await when(h.coordinator, () => h.claude.inputs.length > 0);
    const { name } = h.rounds[0]!.reviewers[0]!;

    assert.deepEqual(h.claude.inputs[0]!.familiarReports, [
      `File review from ${name}:\n${fileReviewReport}`,
    ]);
  } finally {
    releaseReport();
    await reviewing;
  }
});

test('Escape during source settlement keeps the committed model choice and holds its report', async (t) => {
  const { h, reviewing, workers } = await gatedReview(t, [claudeRoute]);
  const worker = workers[0]!;
  const source = h.claude.sessions.at(-1)!.session;
  const interrupt = source.interrupt.bind(source);
  const retain = vi.spyOn(h.coordinator.reviewers, 'retain');
  const entered = Promise.withResolvers<number | undefined>();
  const release = Promise.withResolvers<void>();

  source.interrupt = async (options) => {
    entered.resolve(options?.deadline);
    await release.promise;

    return interrupt(options);
  };

  const choice = { agent: 'codex', id: 'codex-model' };
  const switching = h.coordinator.selectModel(choice);

  try {
    const deadline = await within(entered.promise, 5000, 'source interruption');
    assert.equal(retain.mock.calls.length, 1);
    assert.ok(deadline);
    assert.equal(retain.mock.calls[0]![1], deadline);
    assert.deepEqual(h.coordinator.snapshot.pendingModel, choice);

    await within(
      h.coordinator.interrupt(),
      5000,
      'Escape during the pending choice',
    );
  } finally {
    release.resolve();
    retain.mockRestore();
    await switching;
  }

  assert.equal(await reviewing, false);
  assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
  assert.ok(source.closed);
  await worker.publish('completed', fileReviewReport);
  await worker.exit();

  await when(h.coordinator, () =>
    h.notices().includes(`File review received from ${worker.name}`),
  );

  assert.equal(h.codex.inputs.length, 0);
  await h.coordinator.send('Read the report now.');

  assert.deepEqual(h.codex.inputs[0]!.familiarReports, [
    `File review from ${worker.name}:\n${fileReviewReport}`,
  ]);
});

for (const [outcome, name] of [
  [
    'unread',
    'Escape holds a confirmed unread file report until the next prompt',
  ],
  ['unconfirmed', 'an unconfirmed file report after Escape is surfaced once'],
] as const)
  test(name, async (t) => {
    const { h, releaseReport } = await holdFileReview(t);
    const pending = Promise.withResolvers<string>();
    const receipt = Promise.withResolvers<typeof outcome>();
    const gate = new TurnGate();
    h.codex.gate = gate;
    const reviewing = h.coordinator.review('plan.md');
    let switching: Promise<void> | undefined;

    try {
      await h.waitForRound(1);

      switching = h.coordinator.selectModel({
        agent: 'codex',
        id: 'codex-model',
      });

      await within(gate.entered, 5000, 'destination continuing');
      const session = h.codex.sessions.at(-1)!.session;
      const inputs = observeReportInputs(session);

      session.steerReport = (text) => {
        pending.resolve(text);

        return receipt.promise;
      };

      const reviewer = h.rounds[0]!.reviewers[0]!.name;
      const expected = `File review from ${reviewer}:\n${fileReviewReport}`;
      releaseReport();

      assert.equal(
        await within(pending.promise, 5000, 'live report steer'),
        expected,
      );

      await h.coordinator.interrupt();
      await switching;
      receipt.resolve(outcome);

      const notice =
        outcome === 'unread'
          ? `File review received from ${reviewer}`
          : `Could not confirm delivery of the file review from ${reviewer}.\n${fileReviewReport}`;

      await when(h.coordinator, () => h.notices().includes(notice));
      assert.equal(h.codex.inputs.length, 1);
      gate.open();
      const prompt = 'Continue after Escape.';
      await h.coordinator.send(prompt);
      await h.coordinator.send('Continue again.');

      assert.deepEqual(
        inputs,
        outcome === 'unread' ? [{ prompt, reports: [expected] }] : [],
      );

      assert.equal(h.notices().filter((text) => text === notice).length, 1);
    } finally {
      gate.open();
      releaseReport();
      receipt.resolve(outcome);
      await Promise.allSettled([reviewing, switching]);
    }
  });

test('a file report from an unsent turn reaches the next native input once', async (t) => {
  const { h, releaseReport } = await holdFileReview(t);
  const refused = Promise.withResolvers<readonly string[]>();
  const reviewing = h.coordinator.review('plan.md');

  try {
    await h.waitForRound(1);
    await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
    const session = h.codex.sessions.at(-1)!.session;
    const inputs = observeReportInputs(session);
    const send = session.send.bind(session);
    let failed = false;

    session.send = async (prompt, options) => {
      if (failed || !options?.familiarReports) return send(prompt, options);

      failed = true;
      const pending = options.familiarReports;
      const reports = typeof pending === 'function' ? await pending() : pending;
      assert.ok(reports);
      refused.resolve(reports);

      return {
        status: 'failed',
        text: '',
        error: 'Input delivery failed',
        inputUnsent: true,
      };
    };

    const { name } = h.rounds[0]!.reviewers[0]!;
    const expected = [`File review from ${name}:\n${fileReviewReport}`];
    releaseReport();

    assert.deepEqual(
      await within(refused.promise, 5000, 'unsent report turn'),
      expected,
    );

    await settled(h);
    const prompt = 'Read the report now.';
    await h.coordinator.send(prompt);
    await h.coordinator.send('Continue again.');
    assert.deepEqual(inputs, [{ prompt, reports: expected }]);
  } finally {
    releaseReport();
    await reviewing;
  }
});
