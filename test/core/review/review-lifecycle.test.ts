import assert from 'node:assert/strict';
import { promises as files } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import type { AgentSession } from '../../../src/agents/types.js';
import { TurnGate } from '../../fixtures/agent.js';
import { claudeRoute, harness, target } from '../../fixtures/review-harness.js';
import { exists, until, within } from '../../fixtures/within.js';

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

  session.send = (prompt, options) => {
    if (options?.familiarReports?.length)
      inputs.push({ prompt, reports: options.familiarReports });

    return send(prompt, options);
  };

  return inputs;
}

test('switching during file review delivers a completed reviewer before its stopped sibling exits', async (t) => {
  const h = await harness(t);
  const survivor = Promise.withResolvers<void>();
  const sibling = Promise.withResolvers<void>();
  h.state.hold = survivor.promise;
  const run = h.coordinator.reviewers.run.bind(h.coordinator.reviewers);

  h.coordinator.reviewers.run = async (input) => {
    const results = await run(input);
    input.settled?.(1, results[1]!);
    await sibling.promise;
    input.settled?.(0, results[0]!);

    return results;
  };

  h.state.outcome = (_round, reviewer) =>
    reviewer.runtime === 'claude'
      ? { code: null, status: 'stopped', diagnostics: 'killed by SIGTERM' }
      : { report: fileReviewReport };

  const reviewing = h.coordinator.review('plan.md');

  try {
    await until('admitted reviewers', () => h.rounds.length === 1);

    await within(
      h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' }),
      5000,
      'switch before the reviewers exit',
    );

    assert.equal(await reviewing, false);
    assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
    assert.equal(h.codex.inputs.length, 1);
    assert.equal(h.claude.inputs.length, 0);
    const inputs = observeReportInputs(h.codex.sessions.at(-1)!.session);
    survivor.resolve();
    await until('destination receives report', () => inputs.length > 0);
    const { brief, reviewers } = h.rounds[0]!;

    const snapshots = JSON.parse(
      /^Target snapshots: (.+)$/m.exec(brief)![1]!,
    ) as Record<string, string>;

    const staged = snapshots['plan.md']!;
    assert.equal(await readFile(staged, 'utf8'), `${target.join('\n')}\n`);
    const stopped = reviewers[0]!;
    const failure = `Review stopped: ${stopped.name} ended stopped: killed by SIGTERM · report ${stopped.reportFile}`;
    sibling.resolve();
    await until('stopped sibling notice', () => h.notices().includes(failure));
    await until('staged target cleanup', async () => !(await exists(staged)));

    await until(
      'report turn settles',
      () => h.coordinator.snapshot.phase === 'idle',
    );

    await h.coordinator.send('Continue after review.');

    assert.deepEqual(
      inputs.flatMap(({ reports }) => reports),
      [`File review from ${reviewers[1]!.name}:\n${fileReviewReport}`],
    );

    assert.equal(h.rounds.length, 1);
  } finally {
    survivor.resolve();
    sibling.resolve();
    await reviewing;
  }
});

test('changed targets leave a retained review report available as a historical artifact', async (t) => {
  const { h, releaseReport } = await holdFileReview(t);
  const reviewing = h.coordinator.review('plan.md');

  try {
    await until('review dispatched', () => h.rounds.length === 1);
    await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
    const inputs = observeReportInputs(h.codex.sessions.at(-1)!.session);
    const { name, reportFile } = h.rounds[0]!.reviewers[0]!;
    await h.setLines({ 4: 'edited after switching' });
    await writeFile(reportFile, fileReviewReport);
    releaseReport();

    await until('the historical report notice', () =>
      h
        .notices()
        .includes(
          `Review stopped: ${name} has a report from before the targets changed · report ${reportFile}`,
        ),
    );

    assert.equal(await readFile(reportFile, 'utf8'), fileReviewReport);
    await h.coordinator.send('Continue after the edit.');
    assert.deepEqual(inputs, []);

    assert.ok(
      h.codex.inputs.every(
        ({ context }) => !context?.includes(fileReviewReport),
      ),
    );
  } finally {
    releaseReport();
    await reviewing;
  }
});

test('a model switch during brief staging stops the review cleanly before launching reviewers', async (t) => {
  const h = await harness(t);
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = files.writeFile;

  const stub = vi
    .spyOn(files, 'writeFile')
    .mockImplementation(async (...args) => {
      if (basename(String(args[0])) === 'round-1-brief.md') {
        writing.resolve();
        await release.promise;
      }

      return write(...args);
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
    assert.deepEqual(h.rounds, []);
  } finally {
    release.resolve();
    await reviewing;
    stub.mockRestore();
    syncBuiltinESMExports();
  }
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
      await until('review dispatched', () => h.rounds.length === 1);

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

      await until('report receipt notice', () => h.notices().includes(notice));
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
    await until('review dispatched', () => h.rounds.length === 1);
    await h.coordinator.selectModel({ agent: 'codex', id: 'codex-model' });
    const session = h.codex.sessions.at(-1)!.session;
    const inputs = observeReportInputs(session);
    const send = session.send.bind(session);
    let failed = false;

    session.send = async (prompt, options) => {
      if (failed || !options?.familiarReports?.length)
        return send(prompt, options);

      failed = true;
      refused.resolve(options.familiarReports);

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

    await until(
      'unsent turn settles',
      () => h.coordinator.snapshot.phase === 'idle',
    );

    const prompt = 'Read the report now.';
    await h.coordinator.send(prompt);
    await h.coordinator.send('Continue again.');
    assert.deepEqual(inputs, [{ prompt, reports: expected }]);
  } finally {
    releaseReport();
    await reviewing;
  }
});
