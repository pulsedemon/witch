import assert from 'node:assert/strict';
import { link, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import { PromptDelivery } from '../../../src/core/prompt-delivery.js';
import {
  harness,
  names,
  resolved,
  target,
} from '../../fixtures/review-harness.js';

test('unapplied blockers stop the review', async (t) => {
  const h = await harness(t);

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 5, blocking: true }] } : {};

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.ok(h.notice('Review stopped: the blockers were not applied'));
});

test('the hard-link refusal reports the actual input restriction', async (t) => {
  const h = await harness(t);
  await link(join(h.cwd, 'plan.md'), join(h.cwd, 'alias.md'));
  assert.equal(await h.coordinator.review('plan.md'), false);

  assert.match(
    h.notice('Review refused: plan.md')!,
    /Review refused: plan\.md\. Review input has another hard link/,
  );
});

test('verification checks a recorded decline against unchanged targets', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : round === 2
        ? {
            verdicts: [
              {
                blocker: 1,
                verdict: 'declined',
                evidence: 'line 5 already meets the requirement',
              },
            ],
          }
        : {};

  h.claude.reply = (prompt) =>
    prompt.includes('Witch review')
      ? `Changed nothing.\n\n\`\`\`json\n${JSON.stringify({
          declined: [{ blocker: 1, reason: 'line 5 is already right' }],
        })}\n\`\`\``
      : undefined;

  assert.equal(await h.coordinator.review('plan.md'), true);

  assert.deepEqual(h.rounds.map(names), [
    ['claude', 'codex'],
    ['claude', 'codex'],
  ]);

  assert.match(h.rounds[1]!.brief, /The targets are unchanged/);

  assert.match(
    h.rounds[1]!.brief,
    /^Discovery blockers \(citations refer to the pre-correction snapshot\):\n1\. plan\.md:5: issue on line 5\n {2}Correction: fix line 5\n {2}Declined: line 5 is already right$/m,
  );

  assert.match(
    h.notice('Review finished')!,
    /^Review finished: settled: round 2 found no blockers in a verification pass · 1 blocker declined · /,
  );
});

test.for([
  ['deleted', /ENOENT: .*plan\.md/],
  ['invalid UTF-8', /Review target must use UTF-8: plan\.md/],
] as const)(
  'a manual verification with a failed reviewer reports a %s target',
  async ([damage, reason], t) => {
    const h = await harness(t);
    const plan = join(h.cwd, 'plan.md');
    h.corrections.push(() => h.setLines({ 4: 'corrected value' }));

    h.state.outcome = (round, { runtime }) => {
      if (round === 1)
        return runtime === 'claude'
          ? { findings: [{ line: 4, blocking: true }] }
          : {};

      return runtime === 'claude'
        ? { status: 'failed' }
        : resolved('line 4 contains the corrected value');
    };

    h.state.during = async () => {
      if (h.rounds.length !== 2) return;

      if (damage === 'deleted') await unlink(plan);
      else await writeFile(plan, Buffer.from([0xff]));
    };

    await assert.rejects(h.coordinator.review('plan.md'), reason);
    assert.match(h.coordinator.snapshot.error!, reason);
    assert.equal(h.rounds.length, 2);
    assert.equal(h.correctionPrompts().length, 1);
  },
);

test('a blocker cited past the end of its target reaches the correction at line 0 with its citation, and a line 0 blocker unchanged', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? {
          findings: [
            { line: 31, blocking: true },
            { line: 0, blocking: true },
          ],
        }
      : {};

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.ok(h.notice('Review stopped: the blockers were not applied'));

  assert.match(
    h.correctionReports()[0]!,
    /Blocking:\n1\. plan\.md: plan\.md:31: issue on line 31\n(?:.*\n)*2\. plan\.md: issue on line 0$/m,
  );
});

test('the outcome describes an external edit during a no-op correction', async (t) => {
  const h = await harness(t);
  const entered = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const reports: string[] = [];

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 4, blocking: false }] } : {};

  h.corrections.push(() => {
    entered.resolve();

    return saved.promise;
  });

  const reviewing = h.coordinator.review('plan.md', {
    retain: (report) => reports.push(report),
    finalCorrection: () => {},
  });

  try {
    await entered.promise;
    await h.setLines({ 4: 'saved from the editor' });
  } finally {
    saved.resolve();
  }

  assert.equal(await reviewing, true);
  const timing = /final targets differ from the snapshot reviewers checked/;
  assert.match(h.notice('Review finished')!, timing);
  assert.match(reports.join('\n'), timing);

  assert.doesNotMatch(
    reports.join('\n'),
    /changes from its non-blocking correction/,
  );
});

test('shutdown still owns an in-flight report after its retained batch fails', async (t) => {
  const h = await harness(t);
  const started = Promise.withResolvers<void>();
  const send = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  const hold = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const failure = new Error('fixture reviewer cleanup failed');

  const delivery = vi
    .spyOn(PromptDelivery.prototype, 'familiarReport')
    .mockImplementation(async (_record, _name, _report, signal) => {
      entered.resolve(signal);
      await hold.promise;
    });

  const retire = vi
    .spyOn(h.coordinator.reviewers, 'retain')
    .mockReturnValue(true);

  const run = vi
    .spyOn(h.coordinator.reviewers, 'run')
    .mockImplementation(async ({ reviewers, settled }) => {
      started.resolve();
      await send.promise;

      settled?.(0, {
        code: 0,
        status: 'completed',
        model: reviewers[0]!.route!.model,
        report: '```json\n{"findings":[]}\n```',
      });

      await entered.promise;
      failed.resolve();

      throw failure;
    });

  const reviewing = h.coordinator.review('plan.md');

  try {
    await started.promise;
    await h.coordinator.interrupt();
    assert.equal(await reviewing, false);
    send.resolve();
    const signal = await entered.promise;
    await failed.promise;
    await setImmediate();
    assert.equal(h.coordinator.snapshot.error, failure.message);

    await assert.rejects(
      h.coordinator.close(),
      /fixture reviewer cleanup failed/,
    );

    assert.equal(signal.aborted, true);
  } finally {
    send.resolve();
    hold.resolve();
    delivery.mockRestore();
    retire.mockRestore();
    run.mockRestore();
  }
});

test('a copy of a sent mechanical failure that the correction adds above it reaches the next correction', async (t) => {
  const h = await harness(t, {
    plan: `${['one', 'two — dash', ...target.slice(2)].join('\n')}\n`,
  });

  h.corrections.push(
    () => h.setLines({ 1: 'two — dash' }),
    () => h.setLines({ 1: 'one', 2: 'two' }),
  );

  assert.equal(await h.coordinator.review('plan.md'), true);
  const [first, copy, ...others] = h.correctionReports();
  assert.match(first!, /plan\.md:2: em dash in prose/);

  // which copy is new can't be told apart, so both go
  assert.match(
    copy!,
    /plan\.md:1: em dash in prose\n- plan\.md:2: em dash in prose/,
  );

  assert.deepEqual(others, []);
});

test('a copy of a sent mechanical failure that a later correction brings back is not listed as already reported', async (t) => {
  const plan = [...target];
  plan[1] = 'two — dash';
  plan[3] = 'two — dash';
  const h = await harness(t, { plan: `${plan.join('\n')}\n` });

  h.corrections.push(
    () => h.setLines({ 4: 'four', 6: 'six, see [x](missing.md)' }),
    () => h.setLines({ 4: 'two — dash', 6: 'six' }),
  );

  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.equal(h.correctionReports().length, 2);
  assert.doesNotMatch(h.rounds[0]!.brief, /already reported/);
});
