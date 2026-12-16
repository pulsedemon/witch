import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { state } from '../../fixtures/claude-background.js';
import {
  launcher,
  stubClaudeSideQueries,
} from '../../fixtures/claude-adapter.js';
import { hookDriver } from '../../fixtures/claude-hooks.js';
import { coordinationFixture } from '../../fixtures/coordination.js';
import { claudeRoute, harness } from '../../fixtures/review-harness.js';
import { until } from '../../fixtures/within.js';

test("the session's hold names the targets from the review's first read until it ends, its correction turn included", async (t) => {
  const h = await harness(t);
  const held = () => h.claude.sessions.at(-1)!.options.reviewHold!();
  const plan = await realpath(join(h.cwd, 'plan.md'));
  const expected = { names: ['plan.md'], paths: [plan] };
  const seen: unknown[] = [];

  h.state.outcome = (round) =>
    round === 1 ? { findings: [{ line: 5, blocking: false }] } : {};

  h.state.during = async () => void seen.push(held());

  h.corrections.push(async () => {
    seen.push(held());
    await h.setLines({ 5: 'fixed five' });
  });

  assert.equal(held(), undefined);
  assert.equal(await h.coordinator.review('plan.md'), true);
  assert.deepEqual(seen, [expected, expected]);
  assert.equal(held(), undefined);
});

test('an edit a notification run attempts while reviewers read is refused, and the review settles', async (t) => {
  const source = await launcher('background');
  stubClaudeSideQueries(source.adapter);
  const f = await coordinationFixture(t.onTestFinished);

  const { coordinator, coordination } = await f.start('A', {}, [
    { adapter: source.adapter, executable: '/fake/claude' },
  ]);

  const skill = () => coordinator.snapshot.skills[0]?.name;
  const initial = coordinator.send('Start');
  await until('the first reply', () => skill() === 'result-1');

  const native = await hookDriver(
    source.cwd,
    source.children.at(-1)!,
    (name) => skill() === name,
  );

  await native.emit(state('idle'));
  await initial;
  await until('idle', () => coordinator.snapshot.phase === 'idle');
  const plan = join(coordinator.snapshot.conversation!.cwd, 'plan.md');
  await writeFile(plan, 'one\ntwo\n');
  coordination.router = async () => ({ kind: 'route', routes: [claudeRoute] });
  let attempt: unknown;

  coordinator.reviewers.run = async ({ reviewers, settled }) => {
    await native.emit(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'security-review',
        status: 'completed',
        summary: 'findings',
      },
      state('running'),
    );

    await until('the native run', () => !!coordinator.snapshot.nativeRunning);

    attempt = await native.hook('PreToolUse', 1, {
      tool_name: 'Edit',
      tool_input: { file_path: plan, old_string: 'one', new_string: 'uno' },
    });

    await native.emit(state('idle'));

    return reviewers.map((_, index) => {
      const result = {
        code: 0,
        status: 'completed' as const,
        model: claudeRoute.model,
        report: 'Report.\n\n```json\n{"findings":[]}\n```',
      };

      settled?.(index, result);

      return result;
    });
  };

  assert.equal(await coordinator.review('plan.md'), true);

  assert.deepEqual(
    (attempt as { hookSpecificOutput: object }).hookSpecificOutput,
    {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        "A /review is reading plan.md. Edits to those files and every shell command are refused until it ends. Leave the files and the checked-out commit as they are, and continue this work in the turn that brings the review's outcome.",
    },
  );

  assert.equal(await readFile(plan, 'utf8'), 'one\ntwo\n');
});
