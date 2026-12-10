import assert from 'node:assert/strict';
import { test } from 'vitest';
import { harness, names } from '../../fixtures/review-harness.js';

test('unapplied blockers stop the review', async (t) => {
  const h = await harness(t);

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude' ? { findings: [{ line: 5, blocking: true }] } : {};

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.ok(h.notice('Review stopped: the blockers were not applied'));
});

test('a regression stop fails when its correction leaves a blocker unapplied', async (t) => {
  const h = await harness(t);

  h.state.outcome = (_round, { runtime }) =>
    runtime === 'claude'
      ? {
          findings: [
            { line: 5, blocking: true },
            { line: 15, blocking: true },
          ],
        }
      : {};

  h.corrections.push(
    () => h.setLines({ 5: 'fixed five', 15: 'fixed fifteen' }),
    () => h.setLines({ 5: 'fixed five again' }),
  );

  assert.equal(await h.coordinator.review('plan.md'), false);
  assert.deepEqual(h.rounds.map(names), [['claude', 'codex'], ['claude']]);
  assert.equal(h.notice('Review finished'), undefined);

  assert.equal(
    h.notice('Review stopped'),
    'Review stopped: every blocker sat on lines corrected since the last round, and the correction left 1 of those lines unchanged',
  );
});

test('a blocker the correction declines leads to a closing pass that is told not to file it again', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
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

  assert.match(h.rounds[1]!.brief, /full text of every file/);

  assert.match(
    h.rounds[1]!.brief,
    /Do not file one again unless a later change makes its recorded reason no longer hold:\n- plan\.md:5: issue on line 5\n {2}Declined: line 5 is already right$/m,
  );

  assert.match(
    h.notice('Review finished')!,
    /^Review finished: settled: round 2 found no blockers in a full pass · 1 blockers declined · /,
  );
});
