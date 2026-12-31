import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { png } from '../../fixtures/png.js';
import { test, vi } from 'vitest';
import { until } from '../../fixtures/within.js';
import { settled } from '../../fixtures/review-harness.js';
import { callControl } from '../../../src/persistence/control.js';
import { setup, request } from './phase-fixture.js';

const longAnswer = 'x'.repeat(120_000);

for (const pinned of [false, true])
  test(`a familiar report turn ${pinned ? 'honors a model pin' : 'can yield to execute'}`, async (t) => {
    const { h, c, claude, planner, executor } = await setup(t, false, false, {
      on: 'planner',
    });

    if (pinned) await c.selectModel({ agent: claude.id, id: planner });

    const before = claude.inputs.length;
    let decision: string | undefined;

    claude.onSend = async () => {
      const input = claude.inputs.at(-1)!;

      if (!input.familiarReports?.length) return;

      const turn = input.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

      if (!turn) return;

      const reply = await callControl(
        await h.binding(),
        { kind: 'phase', turn, phase: 'execute' },
        undefined,
        undefined,
        true,
      );

      if (reply.kind === 'phase') decision = reply.decision;
    };

    await c['delivery'].familiarReport(
      c.snapshot.conversation!,
      'investigator',
      'The plan is ready',
      new AbortController().signal,
    );

    await settled(h);
    const [report, ...continuations] = claude.inputs.slice(before);

    assert.deepEqual(report?.familiarReports, [
      'Familiar report from investigator:\nThe plan is ready',
    ]);

    if (pinned) {
      assert.doesNotMatch(report?.context ?? '', /--phase-turn/);
      assert.equal(continuations.length, 0);
      assert.equal(c.snapshot.native?.model, planner);
    } else {
      assert.equal(decision, 'yield');
      assert.equal(continuations.length, 1);
      assert.match(continuations[0]!.prompt, /execute phase/);
      assert.equal(continuations[0]!.familiarReports, undefined);
      assert.equal(c.snapshot.native?.model, executor);
    }
  });

test('a report without a saved user turn does not offer a phase', async (t) => {
  const { h, c, claude } = await setup(t);
  await c.clear();

  await c['delivery'].familiarReport(
    c.snapshot.conversation!,
    'investigator',
    'Report without a task',
    new AbortController().signal,
  );

  await settled(h);
  const input = claude.inputs.at(-1)!;

  assert.deepEqual(input.familiarReports, [
    'Familiar report from investigator:\nReport without a task',
  ]);

  assert.doesNotMatch(input.context ?? '', /--phase-turn/);
});

for (const route of ['balancing', 'fallback', 'native run'])
  test(`a familiar report follows execute through ${route}`, async (t) => {
    const fallback = route === 'fallback';

    const { h, c, claude, codex, planner } = await setup(t, false, false, {
      on: fallback ? 'planner' : 'executor',
    });

    claude.reply = (prompt) =>
      prompt === 'Explain the cache'
        ? longAnswer
        : prompt.includes('Plan and implement the logger')
          ? 'Use the existing logger?'
          : undefined;

    await c.send('Explain the cache');

    await c['delivery'].familiarReport(
      c.snapshot.conversation!,
      'cache reader',
      'Unrelated report',
      new AbortController().signal,
    );

    await settled(h);

    claude.onSend = async (prompt) => {
      if (prompt !== 'yes') return;

      if (fallback) {
        assert.doesNotMatch(
          claude.inputs.at(-1)?.context ?? '',
          /--phase-turn/,
        );

        c['output'].userRow('Keep it behind a feature flag.');
      } else assert.equal(await request(h, claude, 'plan'), 'yield');
    };

    const image = join(h.cwd, 'diagram.png');
    await writeFile(image, png(2, 2));
    await c.send('Plan and implement the logger ' + c.paste(image, '')!);
    const openingImages = claude.inputs.at(-1)!.images;
    assert.equal(openingImages?.length, 1);

    if (fallback) await c.selectModel({ agent: claude.id, id: planner });

    const reports = c['turns'].reports;
    reports.retain(c.snapshot.conversation!.id, { text: 'Planning report' });
    await c.send('yes');
    const conversation = c.snapshot.conversation!;

    if (fallback) {
      assert.equal(
        c['current']().lastTurn?.row,
        c.snapshot.items.find(
          ({ kind, text }) => kind === 'user' && text === 'yes',
        )?.id,
      );

      c['turns'].lastPrompt = undefined;
    }

    await c['delivery'].familiarReport(
      conversation,
      'logger reader',
      'Initial report',
      new AbortController().signal,
    );

    await settled(h);
    const session = claude.sessions.at(-1)!.session;
    const send = session.send.bind(session);
    let targetsChanged = false;
    const steered = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<'consumed'>();
    const sourceFinished = Promise.withResolvers<void>();

    session.steerReport = () => {
      steered.resolve();

      return acknowledge.promise;
    };

    if (fallback) {
      const select = session.selectModel.bind(session);

      vi.spyOn(session, 'selectModel').mockImplementation(async (...args) => {
        await select(...args);

        await c['delivery'].familiarReport(
          conversation,
          'late file reader',
          'Review completed during phase placement',
          new AbortController().signal,
          { reportFile: 'late.md', checkTargets: async () => undefined },
        );
      });

      vi.spyOn(session, 'send').mockImplementation(async (prompt, options) => {
        const result = await send(prompt, options);

        if (result.exhausted) sourceFinished.resolve();

        return result.exhausted
          ? { ...result, familiarReportDelivery: 'consumed' }
          : result;
      });
    }

    claude.exhaust = (prompt) => fallback && prompt.includes('execute phase');

    const execute = async () => {
      assert.equal(await request(h, claude, 'execute'), 'yield');

      if (!fallback)
        c.accountUsage.report('claude', {
          limits: [{ window: '7D', percent: 100, observedAt: Date.now() }],
        });
    };

    claude.onSend = async (prompt) => {
      if (fallback && prompt.includes('execute phase')) {
        targetsChanged = true;

        void c['delivery'].familiarReport(
          conversation,
          'live investigator',
          'Steered report',
          new AbortController().signal,
        );

        await steered.promise;
      }

      if (
        route !== 'native run' &&
        prompt.startsWith('Present any completed file review')
      )
        await execute();
    };

    reports.retain(conversation.id, { text: 'Reviewed plan', deferred: true });

    await c['delivery'].familiarReport(
      conversation,
      'file reader',
      'File review result',
      new AbortController().signal,
      {
        reportFile: 'review.md',
        checkTargets: async () =>
          targetsChanged ? 'has a changed target' : undefined,
      },
    );

    if (fallback) {
      await sourceFinished.promise;

      assert.ok(
        !codex.inputs.some(({ prompt }) => prompt.includes('execute phase')),
      );

      acknowledge.resolve('consumed');
    }

    await settled(h);

    if (route === 'native run') {
      const { options } = claude.sessions.at(-1)!;
      options.onEvent({ type: 'running', running: true });
      await until('the native run', () => c.snapshot.nativeRunning === true);
      await execute();
      options.onEvent({ type: 'running', running: false, run: 'completed' });

      await until('the execute continuation', () =>
        codex.inputs.some(({ prompt }) => prompt.includes('execute phase')),
      );

      await settled(h);
    }

    const execution = codex.inputs.find(({ prompt }) =>
      prompt.includes('execute phase'),
    );

    assert.ok(execution);

    assert.match(
      execution.context ?? '',
      /User(?: \(saved images: .*\))?: Plan and implement the logger/,
    );

    assert.match(execution.context ?? '', /User: yes/);
    assert.ok(!execution.context?.includes(longAnswer));
    assert.deepEqual(execution.images, openingImages);

    if (fallback) {
      assert.match(
        execution.context ?? '',
        /User: Keep it behind a feature flag/,
      );

      const sourcePhase = claude.inputs.find(({ prompt }) =>
        prompt.includes('execute phase'),
      );

      assert.ok(sourcePhase);

      assert.ok(
        sourcePhase?.familiarReports?.some((report) =>
          report.includes('Review completed during phase placement'),
        ),
      );

      assert.match(
        sourcePhase.context ?? '',
        /Leave corrections and further file review to the user/,
      );
    }

    assert.match(
      execution.context ?? '',
      /Leave corrections and further file review to the user/,
    );

    assert.equal(
      execution.familiarReports?.slice(0, 2).join(' | '),
      'Planning report | Familiar report from logger reader:\nInitial report',
    );

    const tag = execution.familiarReports?.[2]?.match(
      /^<(deferred-review-[^>]+)>\nReviewed plan\n<\/\1>$/,
    )?.[1];

    assert.ok(tag);
    assert.ok(execution.context?.includes(`<${tag}>`));

    assert.deepEqual(
      execution.familiarReports?.slice(3),
      fallback
        ? [
            'File review from file reader:\nFile review result',
            'File review from late file reader:\nReview completed during phase placement',
            'Familiar report from live investigator:\nSteered report',
          ]
        : ['File review from file reader:\nFile review result'],
    );
  });
