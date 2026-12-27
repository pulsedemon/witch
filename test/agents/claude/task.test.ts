import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import { ClaudeTask } from '../../../src/agents/claude/task.js';
import type { FamiliarProgress } from '../../../src/agents/familiar-report.js';

const init = {
  type: 'system',
  subtype: 'init',
  session_id: 'review',
  model: 'native-model',
};

const success = {
  type: 'result',
  subtype: 'success',
  session_id: 'review',
  is_error: false,
  result: 'Reviewed.',
  permission_denials: [],
};

const read = {
  type: 'assistant',
  session_id: 'review',
  parent_tool_use_id: null,
  message: {
    model: 'native-model',
    content: [
      {
        type: 'tool_use',
        id: 'read-1',
        name: 'Read',
        input: { file_path: '/work/plan.md' },
      },
    ],
  },
};

test('observed init and unique top-level tool uses supply identity and activity until process exit', () => {
  const events: FamiliarProgress[] = [];
  const review = new ClaudeTask('/work', (progress) => events.push(progress));
  review.message(init);
  review.message(read);
  review.message(read);
  review.message({ ...read, parent_tool_use_id: 'nested-parent' });
  review.message({ ...read, agent_id: 'nested-agent' });
  review.message({ ...init, session_id: 'foreign', model: 'wrong-model' });
  review.message({ ...init, model: 'refreshed-model' });
  review.message(success);

  assert.deepEqual(events, [
    { status: 'running', model: 'native-model', tools: 0, activity: undefined },
    {
      status: 'running',
      model: 'native-model',
      tools: 1,
      activity: 'Read  ./plan.md',
    },
    {
      status: 'running',
      model: 'refreshed-model',
      tools: 1,
      activity: 'Read  ./plan.md',
    },
  ]);

  assert.deepEqual(review.closed(0, null), {
    status: 'completed',
    model: 'refreshed-model',
    tools: 1,
    activity: 'Read  ./plan.md',
    report: 'Reviewed.',
  });
});

test('native permission denials remain in the final report even when the review itself succeeds', () => {
  const review = new ClaudeTask('/work', () => {});
  review.message(init);

  review.message({
    ...success,
    permission_denials: [
      {
        tool_name: 'Write',
        tool_use_id: 'denied-1',
        tool_input: { file_path: '/work/forbidden.txt' },
      },
    ],
  });

  assert.equal(
    review.closed(0, null).report,
    'Reviewed.\n\nPermission denied: Write  ./forbidden.txt',
  );

  assert.equal(review.answer, 'Reviewed.');
});

test('Claude attributes saved text to the model that supplied it before a model change', () => {
  const task = new ClaudeTask('/work', () => {});
  task.message(init);

  task.message({
    ...read,
    message: {
      model: 'answer-model',
      content: [{ type: 'text', text: success.result }],
    },
  });

  task.message({ ...init, model: 'later-model' });
  task.message(success);
  assert.equal(task.answer, success.result);
  assert.equal(task.closed(0, null).model, 'answer-model');
});

const reportCall = (id: string, model: string, input: unknown) => ({
  ...read,
  message: {
    model,
    content: [
      {
        type: 'tool_use',
        id,
        name: 'mcp__witch__report_findings',
        input,
      },
    ],
  },
});

const toolResult = (id: string, content: unknown, isError = false) => ({
  type: 'user',
  session_id: 'review',
  message: {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: id, content, is_error: isError },
    ],
  },
});

test('a findings call keeps the model of the message that made it through a later model change and the turn result, until the next turn begins', () => {
  const task = new ClaudeTask('/work', () => {});
  const input = { findings: [{ file: 'plan.md', line: 1 }] };
  task.message(init);
  task.message(reportCall('report-1', 'calling-model', input));

  task.message(
    toolResult('report-1', [{ type: 'text', text: 'Recorded. Receipt 1.' }]),
  );

  task.message({
    ...read,
    message: {
      model: 'later-model',
      content: [{ type: 'text', text: 'Done.' }],
    },
  });

  task.message(success);
  assert.equal(task.reportModel('Recorded. Receipt 1.'), 'calling-model');
  assert.equal(task.reportModel('Recorded. Receipt 2.'), undefined);
  assert.equal(task.results, 1);

  task.message({
    ...read,
    message: {
      model: 'later-model',
      content: [{ type: 'text', text: 'Again.' }],
    },
  });

  assert.equal(task.reportModel('Recorded. Receipt 1.'), undefined);
});

test('a call is credited to its own receipt, so a retry the tool recorded but whose reply never arrived leaves the earlier call its model', () => {
  const task = new ClaudeTask('/work', () => {});
  const input = { findings: [{ file: 'plan.md', line: 1 }] };
  task.message(init);
  task.message(reportCall('report-1', 'first-model', input));
  task.message(toolResult('report-1', 'Recorded. Receipt 1.'));
  task.message(reportCall('report-2', 'retry-model', input));
  task.message(toolResult('report-2', 'MCP server unavailable', true));
  task.message(reportCall('report-3', 'rejected-model', input));
  task.message(toolResult('report-3', 'the finding is past the end'));
  task.message(reportCall('report-4', 'lost-model', input));
  task.message(success);
  assert.equal(task.reportModel('Recorded. Receipt 1.'), 'first-model');
  assert.equal(task.reportModel('Recorded. Receipt 2.'), undefined);
});

test('the answer is the latest successful non-empty result and leaves out native errors and unfinished text', () => {
  const review = new ClaudeTask('/work', () => {});
  review.message(init);
  review.message({ ...success, result: 'First.' });

  review.message({
    ...success,
    subtype: 'error_during_execution',
    result: undefined,
    errors: ['Native error.'],
  });

  review.message({ ...success, result: 'Second.' });
  review.message({ ...success, is_error: true, result: 'Native failure.' });
  review.message({ ...success, result: '' });

  review.message({
    ...read,
    message: {
      model: 'native-model',
      content: [{ type: 'text', text: 'Still searching.' }],
    },
  });

  const closed = review.closed(0, null);
  assert.equal(closed.status, 'completed');

  assert.equal(
    closed.report,
    'First.\n\nNative error.\n\nSecond.\n\nNative failure.\n\nStill searching.',
  );

  assert.equal(review.answer, 'Second.');
});

const skill = (id: string, name: string, nested = {}) => ({
  ...read,
  ...nested,
  message: {
    model: 'native-model',
    content: [{ type: 'tool_use', id, name: 'Skill', input: { skill: name } }],
  },
});

test("a delegated Claude's spell call and familiar denial show Witch's names, and its spells, its own familiars' included, are reported once each", () => {
  const events: FamiliarProgress[] = [];
  const task = new ClaudeTask('/work', (progress) => events.push(progress));
  task.message(init);
  assert.equal('spells' in events.at(-1)!, false);
  task.message(skill('skill-1', 'review'));
  assert.equal(events.at(-1)!.activity, 'Spell  review');
  assert.deepEqual(events.at(-1)!.spells, [{ id: 'skill-1', name: 'review' }]);

  const nested = skill('nested-1', 'tdd', {
    parent_tool_use_id: 'agent-tool',
    agent_id: 'helper',
  });

  task.message(nested);
  task.message(nested);
  task.message(skill('skill-1', 'review'));
  assert.equal(events.length, 3);

  assert.deepEqual(events.at(-1), {
    status: 'running',
    model: 'native-model',
    tools: 1,
    activity: 'Spell  review',
    spells: [
      { id: 'skill-1', name: 'review' },
      { id: 'nested-1', name: 'tdd' },
    ],
  });

  task.message({
    ...success,
    permission_denials: [
      {
        tool_name: 'Agent',
        tool_use_id: 'denied-1',
        tool_input: { description: 'Fix lint', prompt: 'fix it' },
      },
    ],
  });

  const closed = task.closed(0, null);

  assert.equal(
    closed.report,
    'Reviewed.\n\nPermission denied: Familiar  Fix lint',
  );

  assert.deepEqual(closed.spells, [
    { id: 'skill-1', name: 'review' },
    { id: 'nested-1', name: 'tdd' },
  ]);
});

test('delegated Claude observes assistant model changes', () => {
  const events: FamiliarProgress[] = [];
  const task = new ClaudeTask('/work', (progress) => events.push(progress));

  const thinking = (model: string) => ({
    ...read,
    message: {
      model,
      content: [
        { type: 'thinking', thinking: 'Inspecting', signature: 'signature' },
      ],
    },
  });

  task.message(init);
  task.message(read);
  task.message(thinking('observed-response'));
  task.message(thinking('<synthetic>'));
  task.message({ ...thinking('foreign-response'), session_id: 'foreign' });

  task.message({
    ...thinking('nested-response'),
    agent_id: 'nested',
    parent_tool_use_id: 'spawn-tool',
  });

  assert.deepEqual(events.at(-1), {
    status: 'running',
    model: 'observed-response',
    tools: 1,
    activity: 'Read  ./plan.md',
  });

  task.message(success);

  assert.deepEqual(task.closed(0, null), {
    status: 'completed',
    model: 'observed-response',
    tools: 1,
    activity: 'Read  ./plan.md',
    report: 'Reviewed.',
  });
});

test('native session model switches and reversions change displayed identity while local fallback leaves it alone', () => {
  const events: FamiliarProgress[] = [];
  const review = new ClaudeTask('/work', (progress) => events.push(progress));
  review.message(init);

  const change = {
    type: 'system',
    subtype: 'model_refusal_fallback',
    session_id: 'review',
    direction: 'retry',
    scope: 'session',
    original_model: 'native-model',
    fallback_model: 'actual-fallback',
  };

  review.message({ ...change, scope: 'local' });
  review.message(change);
  review.message({ ...change, direction: 'sticky' });
  review.message({ ...change, direction: 'revert' });

  assert.deepEqual(
    events.map((progress) => progress.model),
    ['native-model', 'actual-fallback', 'native-model'],
  );
});

for (const [name, frames, code, signal, status, report] of [
  [
    'missing result',
    [init],
    0,
    null,
    'failed',
    'Claude exited without a final result.',
  ],
  [
    'nonzero exit',
    [init, success],
    2,
    null,
    'failed',
    'Reviewed.\n\nClaude exited with code 2.',
  ],
  [
    'signal after result',
    [init, success],
    null,
    'SIGTERM',
    'stopped',
    'Reviewed.\n\nClaude task stopped (SIGTERM).',
  ],
  [
    'signal during a later turn',
    [
      init,
      success,
      {
        ...read,
        message: {
          model: 'native-model',
          content: [{ type: 'text', text: 'Stopping the search.' }],
        },
      },
    ],
    null,
    'SIGTERM',
    'stopped',
    'Reviewed.\n\nStopping the search.\n\nClaude task stopped (SIGTERM).',
  ],
  [
    'error flag on success',
    [init, { ...success, is_error: true }],
    0,
    null,
    'failed',
    'Reviewed.\n\nClaude task failed.',
  ],
  [
    'native error result',
    [
      init,
      {
        ...success,
        subtype: 'error_during_execution',
        is_error: true,
        result: undefined,
        errors: ['Permission policy blocked required work.'],
      },
    ],
    0,
    null,
    'failed',
    'Permission policy blocked required work.\n\nClaude task failed.',
  ],
  [
    'missing init',
    [success],
    0,
    null,
    'failed',
    'Reviewed.\n\nClaude did not report its native model.',
  ],
] as const)
  test(`${name} cannot become successful completion`, () => {
    const review = new ClaudeTask('/work', () => {});

    for (const frame of frames) review.message(frame);

    assert.deepEqual(review.closed(code, signal), {
      status,
      model: frames[0] === init ? 'native-model' : undefined,
      tools: 0,
      activity: undefined,
      report,
    });
  });

test('malformed required protocol fails even if a later result claims success', () => {
  const review = new ClaudeTask('/work', () => {});
  review.message({ ...init, model: null });
  review.message(init);
  review.message(success);
  const result = review.closed(0, null);
  assert.equal(result.status, 'failed');
  assert.match(result.report!, /^Reviewed\.\n\nInvalid Claude task stream:/);
});

test('a recorded failure keeps the exit code of a child that exited on its own', () => {
  const task = new ClaudeTask('/work', () => {});
  task.failed('Could not send the prompt: write EPIPE');
  const failed = task.closed(3, null);
  assert.equal(failed.status, 'failed');

  assert.equal(
    failed.report,
    'Could not send the prompt: write EPIPE\n\nClaude exited with code 3.',
  );

  // a clean exit adds nothing to the failure
  assert.equal(
    task.closed(0, null).report,
    'Could not send the prompt: write EPIPE',
  );
});

const resetsAt = Math.floor(Date.now() / 1000) + 3600;

const rejected = {
  type: 'rate_limit_event',
  session_id: 'review',
  rate_limit_info: {
    status: 'rejected',
    resetsAt,
    rateLimitType: 'seven_day',
  },
};

const failure = {
  type: 'result',
  subtype: 'error_during_execution',
  session_id: 'review',
  is_error: true,
  errors: ['You have hit your limit.'],
  permission_denials: [],
};

test.each(['allowed', 'allowed_warning'])(
  'a Claude %s advisory leaves the completed review answer intact',
  (status) => {
    const task = new ClaudeTask('/work', () => {}, true);
    task.message(init);

    task.message({
      type: 'assistant',
      session_id: 'review',
      message: {
        model: 'observed',
        content: [{ type: 'text', text: success.result }],
      },
    });

    task.message(success);

    task.message({
      ...rejected,
      rate_limit_info: { ...rejected.rate_limit_info, status },
    });

    assert.deepEqual(task.latestAnswer, {
      text: success.result,
      model: 'observed',
    });
  },
);

test('a rejected rate limit before a failed result or a dying CLI reports the usage refusal, and overage, a success or a stop do not', () => {
  const close = (
    frames: object[],
    code: number | null = 0,
    signal: NodeJS.Signals | null = null,
  ) => {
    const task = new ClaudeTask('/work', () => {});

    for (const frame of [init, ...frames]) task.message(frame);

    return task.closed(code, signal).exhausted;
  };

  const limit = { window: '7D', resetsAt };
  assert.deepEqual(close([rejected, failure]), limit);
  assert.deepEqual(close([rejected], 1), limit);
  assert.equal(close([rejected, success, failure]), undefined);

  assert.equal(
    close([
      {
        ...rejected,
        rate_limit_info: { ...rejected.rate_limit_info, isUsingOverage: true },
      },
      failure,
    ]),
    undefined,
  );

  assert.equal(close([rejected], null, 'SIGTERM'), undefined);
  assert.equal(close([failure]), undefined);
});

test('a rate limit frame of another shape is skipped and does not fail the task', () => {
  const task = new ClaudeTask('/work', () => {});

  for (const frame of [
    init,
    { type: 'rate_limit_event', session_id: 'review' },
    success,
  ])
    task.message(frame);

  assert.equal(task.closed(0, null).status, 'completed');
});

const settingsReply = (effort: string | null, model = 'native-model') => ({
  type: 'control_response',
  response: {
    subtype: 'success',
    request_id: 'witch-settings',
    response: { applied: { model, effort } },
  },
});

test('the applied effort reaches progress whether Claude replies before or after init', () => {
  for (const order of ['before', 'after'] as const) {
    const events: FamiliarProgress[] = [];
    const task = new ClaudeTask('/work', (progress) => events.push(progress));

    if (order === 'before') task.message(settingsReply('xhigh'));

    task.message(init);

    if (order === 'after') task.message(settingsReply('xhigh'));

    // asserted before a tool frame, which would emit its own progress
    assert.equal(events.at(-1)!.effort, 'xhigh', order);
    task.message(read);
    task.message(success);
    assert.equal(task.closed(0, null).effort, 'xhigh', order);
  }
});

test('a task notice retains current progress and earlier notices', () => {
  const events: FamiliarProgress[] = [];
  const task = new ClaudeTask('/work', (progress) => events.push(progress));
  task.message(init);
  task.message(settingsReply('xhigh'));
  task.message(read);
  const running = events.at(-1);
  assert.equal(running?.tools, 1);
  assert.equal(running.effort, 'xhigh');
  task.notice('earlier warning');
  task.notice('acknowledgement unavailable');

  assert.deepEqual(events.at(-1), {
    ...running,
    notices: ['earlier warning', 'acknowledgement unavailable'],
  });
});

test('a null or failed settings reply leaves effort absent and the failure is reported', () => {
  const nullEffort = settingsReply(null);

  for (const reply of [
    nullEffort,
    {
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: 'witch-settings',
        error: 'unsupported',
      },
    },
    {
      type: 'control_response',
      response: { subtype: 'error', request_id: 'witch-settings', error: null },
    },
    {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'witch-settings',
        response: { effort: 'high' },
      },
    },
  ]) {
    const events: FamiliarProgress[] = [];
    const task = new ClaudeTask('/work', (progress) => events.push(progress));
    task.message(init);
    task.message(reply);
    task.message(read);
    task.message(success);
    const closed = task.closed(0, null);
    assert.equal(closed.status, 'completed');

    assert.equal(
      (closed.report ?? '').includes('Claude did not report its effort: '),
      reply !== nullEffort,
    );

    if ('error' in reply.response && reply.response.error)
      assert.match(closed.report ?? '', /its effort: unsupported/);
    else if (reply !== nullEffort)
      assert.match(
        closed.report ?? '',
        /its effort: its settings reply had no applied settings/,
      );

    assert.equal(
      [...events, closed].some((progress) => 'effort' in progress),
      false,
    );
  }
});

test('a control reply to another request neither supplies the effort nor reports a failed lookup', () => {
  const events: FamiliarProgress[] = [];
  const task = new ClaudeTask('/work', (progress) => events.push(progress));

  const other = (response: object) => ({
    type: 'control_response',
    response: { ...response, request_id: 'other-request' },
  });

  task.message(init);
  task.message(other(settingsReply('max').response));
  task.message(other({ subtype: 'error', error: 'unsupported' }));

  assert.equal(
    events.some((progress) => 'effort' in progress),
    false,
  );

  task.message(settingsReply('low'));
  assert.equal(events.at(-1)!.effort, 'low');
  task.message(read);
  task.message(success);
  const closed = task.closed(0, null);
  assert.equal(closed.effort, 'low');
  assert.doesNotMatch(closed.report ?? '', /did not report its effort/);
});

test("a strict review's unattributed answer closes without the init model's effort", () => {
  const task = new ClaudeTask('/work', () => {}, true);
  task.message(init);
  task.message(settingsReply('xhigh'));
  task.message(read);
  task.message(success);
  const closed = task.closed(0, null);
  assert.equal(closed.model, undefined);
  assert.equal('effort' in closed, false);
});

test("a 1M-context model keeps its effort when the API names it without Claude's suffix", () => {
  const events: FamiliarProgress[] = [];
  const task = new ClaudeTask('/work', (progress) => events.push(progress));
  const model = 'claude-sonnet-4-6';
  // init and get_settings as the pinned CLI reported them for a `[1m]` launch
  task.message({ ...init, model: `${model}[1m]` });
  task.message(settingsReply('high', `${model}[1m]`));
  task.message({ ...read, message: { ...read.message, model } });
  assert.equal(events.at(-1)!.model, model);
  assert.equal(events.at(-1)!.effort, 'high');
});

test('a model change hides the effort reported for the previous model', () => {
  const fallback = (scope: 'session' | 'local') => ({
    type: 'system',
    subtype: 'model_refusal_fallback',
    session_id: 'review',
    trigger: 'refusal',
    direction: 'retry',
    scope,
    original_model: 'native-model',
    fallback_model: 'fallback-model',
    request_id: null,
  });

  for (const change of [
    { ...read, message: { ...read.message, model: 'fallback-model' } },
    fallback('session'),
    fallback('local'),
  ]) {
    const events: FamiliarProgress[] = [];
    const task = new ClaudeTask('/work', (progress) => events.push(progress));
    task.message(init);
    task.message(settingsReply('xhigh'));
    const before = events.length;
    task.message(change);
    const after = events.slice(before);
    const local = 'scope' in change && change.scope === 'local';

    if (local) {
      assert.equal(
        after.some(({ model }) => model === 'fallback-model'),
        false,
      );

      task.message(read);
      assert.equal(events.at(-1)!.model, 'native-model');
      assert.equal(events.at(-1)!.effort, 'xhigh');
    } else {
      const first = after.find(({ model }) => model === 'fallback-model');
      assert.ok(first, 'a progress showing the fallback model');
      assert.equal('effort' in first, false);
    }
  }
});

const marker = 'witch-effort-test:';

const hook = (stdout: string, outcome = 'success', event = 'PreToolUse') => ({
  type: 'system',
  subtype: 'hook_response',
  session_id: 'review',
  hook_id: randomUUID(),
  hook_name: event === 'Stop' ? event : `${event}:Read`,
  hook_event: event,
  output: stdout,
  stdout,
  stderr: '',
  exit_code: 0,
  outcome,
  uuid: randomUUID(),
});

/** a hooked task whose first turn is open on the init model. */
function hooked() {
  const events: FamiliarProgress[] = [];

  const task = new ClaudeTask(
    '/work',
    (progress) => events.push(progress),
    false,
    marker,
  );

  task.message(init);
  task.message(read);

  return { task, events };
}

test("a turn's hook reports replace each other on the same model", () => {
  const { task, events } = hooked();
  assert.equal('effort' in events.at(-1)!, false);
  task.message(hook(`${marker}low`));
  assert.equal(events.at(-1)!.effort, 'low');
  task.message(hook(`${marker}high`));
  assert.equal(events.at(-1)!.effort, 'high');
  assert.equal(events.at(-1)!.model, 'native-model');
});

test('a hook report without a level clears the shown effort', () => {
  const { task, events } = hooked();
  task.message(hook(`${marker}high`));
  task.message(hook(marker));
  assert.equal('effort' in events.at(-1)!, false);
});

test("another hook's output and a failed report change nothing", () => {
  const { task, events } = hooked();
  task.message(hook(`${marker}high`));
  const before = events.length;
  task.message(hook('witch-effort-other:low'));
  task.message(hook(`${marker}low`, 'error'));
  assert.equal(events.length, before);
  task.message(read);
  assert.equal(events.at(-1)!.effort, 'high');
});

test("a hooked task ignores Claude's launch settings", () => {
  const { task, events } = hooked();
  task.message(settingsReply('xhigh'));

  assert.equal(
    events.some((progress) => 'effort' in progress),
    false,
  );
});

test('a reported turn ends without its effort and the next turn shows none until it reports', () => {
  const { task, events } = hooked();
  task.message(hook(`${marker}high`, 'success', 'Stop'));
  assert.equal(events.at(-1)!.effort, 'high');
  task.message(success);
  assert.equal('effort' in events.at(-1)!, false);

  task.message({
    ...read,
    message: {
      ...read.message,
      content: [{ type: 'tool_use', id: 'next', name: 'Read', input: {} }],
    },
  });

  assert.equal('effort' in events.at(-1)!, false);
});

test('a report outside an open turn is ignored', () => {
  const events: FamiliarProgress[] = [];

  const task = new ClaudeTask(
    '/work',
    (progress) => events.push(progress),
    false,
    marker,
  );

  // before init, then after the turn's result
  task.message(hook(`${marker}high`));
  task.message(init);
  task.message(read);
  task.message(success);
  task.message(hook(`${marker}high`, 'success', 'Stop'));

  task.message({
    ...read,
    message: {
      ...read.message,
      content: [{ type: 'tool_use', id: 'next', name: 'Read', input: {} }],
    },
  });

  assert.equal(
    events.some((progress) => 'effort' in progress),
    false,
  );
});

test('a report hides once the shown model changes', () => {
  const { task, events } = hooked();
  task.message(hook(`${marker}high`));

  task.message({
    ...read,
    message: { ...read.message, model: 'fallback-model' },
  });

  assert.equal(events.at(-1)!.model, 'fallback-model');
  assert.equal('effort' in events.at(-1)!, false);
});

test("a hooked task's stop mid-turn closes without the turn's effort", () => {
  const { task } = hooked();
  task.message(hook(`${marker}high`));
  const closed = task.closed(null, 'SIGTERM');
  assert.equal(closed.status, 'stopped');
  assert.equal('effort' in closed, false);
});
