import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { claudeArguments } from '../../src/cli/cli-familiar.js';
import {
  assertEffortHooks,
  claudeFamiliar,
  launchedSettings,
} from '../fixtures/claude-familiar.js';
import { eventually, until } from '../fixtures/within.js';

test("the effort hook reports the main thread's effort, nothing for a subagent and none for a skill call", () => {
  const argv = claudeArguments([], false, 'witch-effort-test:');

  const { command, args } =
    launchedSettings(argv).hooks!.PreToolUse![0]!.hooks[0]!;

  const toolUse = {
    session_id: 'session',
    transcript_path: '/work/transcript.jsonl',
    cwd: '/work',
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_use_id: 'tool',
  };

  const run = (input: object) =>
    execFileSync(command, args, {
      input: JSON.stringify(input),
      encoding: 'utf8',
    });

  assert.equal(
    run({ ...toolUse, effort: { level: 'high' } }),
    'witch-effort-test:high',
  );

  // a model without effort support reports none, which clears the shown effort
  assert.equal(run(toolUse), 'witch-effort-test:');

  assert.equal(
    run({ ...toolUse, agent_id: 'agent', effort: { level: 'high' } }),
    '',
  );

  // a skill's own effort applies from the next request, so its call's level is stale
  assert.equal(
    run({
      ...toolUse,
      tool_name: 'Skill',
      tool_input: { skill: 'probe' },
      effort: { level: 'low' },
    }),
    'witch-effort-test:',
  );
});

test('an empty later result leaves the saved answer attributed to its original model', async () => {
  const f = await claudeFamiliar('review-empty-turn', undefined, undefined, [
    '--lean',
  ]);

  try {
    assert.equal(await f.closed, 0, f.output().stderr);

    assert.equal(
      await readFile(join(f.root, 'report.txt'), 'utf8'),
      'Full review.\n'.repeat(7000),
    );

    assert.equal(f.updates().at(-1)!.progress.model, 'claude-response');
    // Claude applied its effort to claude-observed, not to the answer's model
    assert.equal('effort' in f.updates().at(-1)!.progress, false);
  } finally {
    await f.close();
  }
});

/** waits for the turn's tool calls, checks they showed no effort before the hook reported, then releases the hook's report. */
async function reportEffort(f: Awaited<ReturnType<typeof claudeFamiliar>>) {
  await until('the running turn before its hook report', () =>
    f
      .updates()
      .some(
        ({ progress }) => progress.status === 'running' && progress.tools === 2,
      ),
  );

  assert.equal(
    f.updates().some(({ progress }) => 'effort' in progress),
    false,
  );

  await writeFile(join(f.root, 'report'), '');

  await until("a running update with the hook's effort", () =>
    f
      .updates()
      .some(
        ({ progress }) =>
          progress.status === 'running' && progress.effort === 'medium',
      ),
  );
}

test('a Claude familiar shows the effort its hook reports for the turn, not a launch or requested one', async () => {
  const f = await claudeFamiliar('claude-effort-gated');

  try {
    await reportEffort(f);
    await writeFile(join(f.root, 'release'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    // a hook report describes only a running turn
    assert.equal('effort' in f.updates().at(-1)!.progress, false);

    // the fixture launches with --effort high and answers a launch settings request with xhigh
    assert.ok(
      f
        .updates()
        .every(({ progress }) =>
          [undefined, 'medium'].includes(progress.effort),
        ),
    );
  } finally {
    await f.close();
  }
});

test("a non-lean read-only Claude review keeps its effort hooks and ends without the turn's effort", async () => {
  const f = await claudeFamiliar('claude-effort-gated', async (request) => ({
    ...(request.action.kind === 'familiar-register'
      ? { kind: 'familiar-registered', readOnlyReview: true }
      : { kind: 'familiar-updated' }),
  }));

  try {
    await reportEffort(f);
    // a review rebuilds its settings to keep the control directory unreadable
    assertEffortHooks(launchedSettings((await f.launch()).argv).hooks);
    await writeFile(join(f.root, 'release'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    assert.equal(f.updates().at(-1)!.progress.model, 'claude-observed');
    assert.equal('effort' in f.updates().at(-1)!.progress, false);
  } finally {
    await f.close();
  }
});

test("a lean read-only Claude review's final update keeps the effort Claude applied to its answer's model", async ({
  signal,
}) => {
  const f = await claudeFamiliar(
    'claude-effort-gated',
    async (request) => ({
      ...(request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', readOnlyReview: true }
        : { kind: 'familiar-updated' }),
    }),
    undefined,
    ['--lean'],
  );

  try {
    await eventually(signal, 'a running update with the applied effort', () =>
      f.updates().some(({ progress }) => progress.effort === 'xhigh'),
    );

    await writeFile(join(f.root, 'release'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    assert.equal(f.updates().at(-1)!.progress.model, 'claude-observed');
    assert.equal(f.updates().at(-1)!.progress.effort, 'xhigh');
  } finally {
    await f.close();
  }
});

test("a read-only Claude review whose empty last answer has no model ends without the earlier answer's effort", async () => {
  const f = await claudeFamiliar(
    'review-effort-later-model',
    async (request) => ({
      ...(request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', readOnlyReview: true }
        : { kind: 'familiar-updated' }),
    }),
    undefined,
    ['--lean'],
  );

  try {
    assert.equal(await f.closed, 1, f.output().stderr);
    const last = f.updates().at(-1)!.progress;
    assert.equal(last.status, 'failed');
    assert.match(last.report ?? '', /unreported model/);
    assert.equal('effort' in last, false);
  } finally {
    await f.close();
  }
});

test("a failed Claude review's report keeps its failed effort lookup", async () => {
  const f = await claudeFamiliar(
    'review-later-model-settings-error',
    async (request) => ({
      ...(request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', readOnlyReview: true }
        : { kind: 'familiar-updated' }),
    }),
    undefined,
    ['--lean'],
  );

  try {
    assert.equal(await f.closed, 1, f.output().stderr);
    const { report } = f.updates().at(-1)!.progress;
    assert.match(report ?? '', /unreported model/);
    assert.match(report ?? '', /Claude did not report its effort: unsupported/);
  } finally {
    await f.close();
  }
});

test("a read-only Claude review's failed effort lookup reaches stderr", async () => {
  const f = await claudeFamiliar(
    'claude-settings-error',
    async (request) => ({
      ...(request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', readOnlyReview: true }
        : { kind: 'familiar-updated' }),
    }),
    undefined,
    ['--lean'],
  );

  try {
    await f.closed;

    assert.match(
      f.output().stderr,
      /witch: Claude did not report its effort: unsupported/,
    );
  } finally {
    await f.close();
  }
});
