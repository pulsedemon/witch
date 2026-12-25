import assert from 'node:assert/strict';
import { test } from 'vitest';
import { transcriptContext } from '../../src/core/handoff.js';
import type { DisplayItem } from '../../src/core/state.js';

const items: DisplayItem[] = [
  { id: 'u1', kind: 'user', text: 'migrate the store', cwd: '/w' },
  { id: 'a1', kind: 'assistant', title: 'claude', text: 'started', cwd: '/w' },
  {
    id: 't1',
    kind: 'tool',
    title: 'Edit',
    path: 'src/store.ts',
    text: 'full output',
    done: true,
    cwd: '/w',
  },
];

test('a phase move retains approval context or refuses the entire transfer', () => {
  const rows: DisplayItem[] = [
    { id: '1', cwd: '/w', kind: 'user', text: 'Do not deploy' },
    {
      id: '2',
      cwd: '/w',
      kind: 'assistant',
      title: 'Claude',
      text: 'Run checks?',
    },
    { id: '3', cwd: '/w', kind: 'user', text: 'yes' },
    { id: '4', cwd: '/w', kind: 'user', text: 'withdrawn', unread: true },
  ];

  assert.equal(transcriptContext(rows, 30, undefined, undefined, true), '');
  const text = transcriptContext(rows, 200, undefined, undefined, true);
  assert.match(text, /Do not deploy.*Run checks.*yes/s);
  assert.doesNotMatch(text, /withdrawn/);
});

test('an unavailable familiar question blocks a phase reply but allows a standalone request', () => {
  const report = { ...items[1]!, reportRun: 'worker', text: 'Approve?' };

  const transfer = (text: string) =>
    transcriptContext(
      [report, { ...items[0]!, text }],
      200,
      undefined,
      undefined,
      true,
    );

  assert.match(transfer('Write a plan'), /Write a plan/);
  assert.equal(transfer('yes'), '');
});

test('a phase transfer keeps the plan behind a separate approval question ahead of tool output', () => {
  const rows = [
    items[0]!,
    { ...items[1]!, text: 'Keep the original model' },
    { ...items[0]!, id: 'clarify', text: 'Can I approve that plan now?' },
    { ...items[2]!, text: 'x'.repeat(500) },
    { ...items[1]!, id: 'a2', text: 'Approve?' },
    { ...items[0]!, id: 'u2', text: 'yes' },
    { ...items[1]!, id: 'a3', text: 'Switching' },
  ];

  const transfer = (budget: number) =>
    transcriptContext(rows, budget, undefined, undefined, true);

  assert.match(transfer(200), /Keep the original model.*Approve.*yes/s);
  assert.equal(transfer(95), '');
});

test('a phase transfer after a standalone approval carries the earlier plan whole', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan only' },
    { ...items[1]!, id: 'a1', text: 'Plan: keep the cache step last' },
    { ...items[0]!, id: 'u2', text: 'Implement the approved plan' },
    { ...items[1]!, id: 'a2', text: 'Switching' },
  ];

  const transfer = (budget: number) =>
    transcriptContext(rows, budget, undefined, undefined, true);

  assert.match(transfer(400), /keep the cache step last.*Implement/s);
  assert.equal(transfer(80), '');
});

test('an earlier reply to an unavailable question does not block a later standalone task', () => {
  const rows = [
    { ...items[1]!, id: 'r', reportRun: 'worker', text: 'Approve?' },
    { ...items[0]!, id: 'u1', text: 'yes' },
    { ...items[0]!, id: 'u2', text: 'Write a plan for the cache' },
  ];

  const context = transcriptContext(rows, 400, undefined, undefined, true);
  assert.match(context, /Write a plan for the cache/);
  assert.doesNotMatch(context, /User: yes/);
});

test('a phase transfer binds a bare approval to the plan before it', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan only' },
    { ...items[1]!, id: 'a1', text: 'Plan: keep the cache step last' },
    { ...items[0]!, id: 'u2', text: 'approved' },
  ];

  assert.match(
    transcriptContext(rows, 400, undefined, undefined, true),
    /keep the cache step last.*approved/s,
  );
});

test('a bare approval binds past an agent-requested command row to the plan', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan only' },
    { ...items[1]!, id: 'a1', text: 'Plan: keep the cache step last' },
    { ...items[0]!, id: 'c', title: 'Review', text: '/review src/cache.ts' },
    { ...items[0]!, id: 'u2', text: 'approved' },
  ];

  assert.match(
    transcriptContext(rows, 400, undefined, undefined, true),
    /keep the cache step last.*approved/s,
  );
});

test('a bare approval does not bind to an earlier plan when a later hidden report asks for approval', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan the deploy' },
    { ...items[1]!, id: 'a1', text: 'Plan: release to production' },
    {
      ...items[2]!,
      id: 'r',
      reportRun: 'worker',
      text: 'Reply approved to run staging checks.',
    },
    { ...items[0]!, id: 'c', title: 'Review', text: '/review deploy.ts' },
    { ...items[0]!, id: 'u2', text: 'approved' },
  ];

  assert.equal(transcriptContext(rows, 400, undefined, undefined, true), '');
});

test.for([
  'Staging is ready (reply yes).',
  'Staging is ready. Reply (yes) to deploy.',
  'Staging is ready. Reply [yes] to deploy.',
  'Staging is ready. Reply yes…',
  'Staging is ready. Reply yes。',
  'Reply yes，then I will run the staging checks.',
  'To check staging, reply [yes].',
  'Reply approved to run staging checks.',
  'You can reply [yes] to run staging checks.',
])(
  'a phase transfer refuses a reply when a hidden report directive (%s) supersedes the visible question',
  (text) => {
    const rows = [
      { ...items[0]!, id: 'u1', text: 'Plan the deploy' },
      { ...items[1]!, id: 'a1', text: 'Deploy to production?' },
      { ...items[2]!, id: 'r', reportRun: 'worker', text },
      { ...items[0]!, id: 'u2', text: 'Yes.' },
    ];

    assert.equal(transcriptContext(rows, 400, undefined, undefined, true), '');
  },
);

test.for([
  'The last reply (yes) is in the audit log.',
  'The reply approved the lockfile change.',
  'In the audit log, reply (yes) is a recorded value.',
])(
  'a phase transfer keeps the visible question when a hidden report describes a past reply (%s)',
  (text) => {
    const rows = [
      { ...items[0]!, id: 'u1', text: 'Plan the deploy' },
      { ...items[1]!, id: 'a1', text: 'Deploy to production?' },
      { ...items[2]!, id: 'r', reportRun: 'worker', text },
      { ...items[0]!, id: 'u2', text: 'Yes.' },
    ];

    const context = transcriptContext(rows, 400, undefined, undefined, true);
    assert.match(context, /Deploy to production\?/);
    assert.match(context, /User: Yes\./);
  },
);

test('a phase transfer refuses a reply with trailing directions whose question cannot travel', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan the cache' },
    { ...items[1]!, id: 'r', reportRun: 'worker', text: 'Approve?' },
    { ...items[0]!, id: 'u2', text: 'yes do that with the cache' },
  ];

  assert.equal(transcriptContext(rows, 400, undefined, undefined, true), '');
});

test('a phase transfer binds every reply after a question to it', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan the cache' },
    { ...items[1]!, id: 'a1', text: 'Run the checks?' },
    { ...items[0]!, id: 'u2', text: 'yes do that with the cache' },
    { ...items[0]!, id: 'u3', text: 'yes' },
  ];

  const context = transcriptContext(rows, 400, undefined, undefined, true);
  assert.match(context, /Run the checks\?/);
  assert.match(context, /yes do that with the cache/);
});

test('a phase transfer keeps an older standalone direction that opens like a reply', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'No production changes.' },
    { ...items[0]!, id: 'u2', text: 'Write a plan for the cache' },
  ];

  assert.match(
    transcriptContext(rows, 400, undefined, undefined, true),
    /User: No production changes\./,
  );
});

test('a phase transfer carries a standalone direction that opens with "No"', () => {
  const rows = [
    {
      ...items[0]!,
      id: 'u1',
      text: 'No production changes. Plan the cache migration.',
    },
  ];

  assert.match(
    transcriptContext(rows, 400, undefined, undefined, true),
    /No production changes\. Plan the cache migration\./,
  );
});

test('a phase transfer refuses a reply-like direction whose question is gone', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan the cache' },
    { ...items[1]!, id: 'a1', text: 'Plan: warm it on boot' },
    { ...items[0]!, id: 'u2', text: 'Yes do that with the cache' },
  ];

  assert.equal(transcriptContext(rows, 400, undefined, undefined, true), '');
});

const rebuilt =
  'The previous runtime could not summarize, so Witch rebuilt this from the conversation transcript.';

const leftOut =
  " Agent replies and tool output from the oldest exchanges did not fit and are omitted, leaving only the user's directions from them.";

test('a phase transfer leaves out an answer from before its task that does not fit', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Explain the cache' },
    { ...items[1]!, id: 'a1', text: 'x'.repeat(500) },
    { ...items[0]!, id: 'u2', text: 'Plan the store migration' },
    { ...items[1]!, id: 'a2', text: 'Migrate in place?' },
    { ...items[0]!, id: 'u3', text: 'yes' },
  ];

  const transfer = (origin: string | undefined, budget = 300) =>
    transcriptContext(rows, budget, undefined, undefined, true, origin);

  assert.equal(
    transfer('u2'),
    [
      rebuilt + leftOut,
      'User: Explain the cache',
      'User: Plan the store migration',
      'claude: Migrate in place?',
      'User: yes',
    ].join('\n\n'),
  );

  const whole = transfer('u2', 800);
  assert.match(whole, /x{500}/);
  assert.doesNotMatch(whole, /omitted/);

  // no recorded start, a row the context lacks and a reply all leave every answer in the task
  for (const origin of [undefined, 'gone', 'u3'])
    assert.equal(transfer(origin), '');
});

test("a phase transfer refuses when its task's own answers do not fit", () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Explain the cache' },
    { ...items[1]!, id: 'a1', text: 'It is warmed on boot.' },
    { ...items[0]!, id: 'u2', text: 'Plan the store migration' },
    { ...items[1]!, id: 'a2', text: 'x'.repeat(500) },
  ];

  assert.equal(
    transcriptContext(rows, 300, undefined, undefined, true, 'u2'),
    '',
  );
});

test('a phase transfer never carries part of an earlier exchange', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Scope the deploy' },
    {
      ...items[1]!,
      id: 'a1',
      text: 'Production is in scope. ' + 'y'.repeat(300),
    },
    { ...items[1]!, id: 'a2', text: 'Correction: staging only.' },
    { ...items[0]!, id: 'u2', text: 'List the files' },
    { ...items[1]!, id: 'a3', text: 'Listed' },
    { ...items[0]!, id: 'u3', text: 'Plan the cache' },
  ];

  const transfer = (budget: number) =>
    transcriptContext(rows, budget, undefined, undefined, true, 'u3');

  assert.match(
    transfer(800),
    /Production is in scope\..*staging only.*Listed/s,
  );

  // the correction alone would fit, and so does the newer exchange
  const context = transfer(200);
  assert.match(context, /claude: Listed/);
  assert.doesNotMatch(context, /Production is in scope|staging only/);
});

test('a phase transfer leaves out every exchange before one that does not fit', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Scope the deploy' },
    { ...items[1]!, id: 'a1', text: 'Production is in scope.' },
    { ...items[0]!, id: 'u2', text: 'Recheck the scope' },
    {
      ...items[1]!,
      id: 'a2',
      text: 'Correction: staging only. ' + 'y'.repeat(300),
    },
    { ...items[0]!, id: 'u3', text: 'Plan the cache' },
  ];

  assert.equal(
    transcriptContext(rows, 200, undefined, undefined, true, 'u3'),
    [
      rebuilt + leftOut,
      'User: Scope the deploy',
      'User: Recheck the scope',
      'User: Plan the cache',
    ].join('\n\n'),
  );
});

test('a phase transfer carries an earlier approval only with the exchange it answers', () => {
  const rows = [
    { ...items[1]!, id: 'q', text: 'Deploy to production?' },
    {
      ...items[1]!,
      id: 'c',
      text: 'Correction: The plan is to deploy to staging only.',
    },
    { ...items[0]!, id: 'u1', text: 'approved' },
    { ...items[0]!, id: 'u2', text: 'Review the release notes' },
  ];

  const transfer = (budget: number) =>
    transcriptContext(rows, budget, undefined, undefined, true, 'u2');

  assert.match(
    transfer(400),
    /Deploy to production\?.*staging only\..*User: approved.*Review the release notes/s,
  );

  // the question and the approval would fit without the correction
  assert.equal(
    transfer(130),
    [rebuilt + leftOut, 'User: Review the release notes'].join('\n\n'),
  );
});

test('a phase transfer keeps a plan and its approval together across an agent-requested command', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Plan only' },
    {
      ...items[1]!,
      id: 'a1',
      text: 'Plan: keep the cache step last ' + 'x'.repeat(300),
    },
    { ...items[0]!, id: 'c', title: 'Review', text: '/review src/cache.ts' },
    { ...items[0]!, id: 'u2', text: 'approved' },
    { ...items[0]!, id: 'u3', text: 'Plan the logs' },
  ];

  const transfer = (budget: number) =>
    transcriptContext(rows, budget, undefined, undefined, true, 'u3');

  assert.match(transfer(800), /keep the cache step last.*User: approved/s);

  assert.equal(
    transfer(200),
    [rebuilt + leftOut, 'User: Plan only', 'User: Plan the logs'].join('\n\n'),
  );
});

test('a phase transfer keeps the directions of an earlier reply whose question is left out', () => {
  const rows = [
    { ...items[0]!, id: 'u0', text: 'List the files' },
    { ...items[1]!, id: 'a0', text: 'Listed' },
    { ...items[0]!, id: 'u1', text: 'Update the changelog' },
    {
      ...items[1]!,
      id: 'a1',
      text: 'Keep the current format? ' + 'x'.repeat(300),
    },
    { ...items[0]!, id: 'u2', text: 'Yes, keep the changelog format.' },
    { ...items[0]!, id: 'u3', text: 'Plan the release' },
  ];

  const transfer = (budget: number) =>
    transcriptContext(rows, budget, undefined, undefined, true, 'u3');

  const directions = [
    rebuilt + leftOut,
    'User: List the files',
    'User: Update the changelog',
    'User: keep the changelog format.',
    'User: Plan the release',
  ].join('\n\n');

  // with their separators the four directions take 108 characters and main keeps 2 spare
  assert.equal(transfer(109), '');
  assert.equal(transfer(110), directions);
  // the question takes 335 more and the assent 5
  assert.equal(transfer(447), directions);
  const answered = transfer(448);
  assert.match(answered, /Keep the current format\?.*User: Yes, keep/s);
  assert.doesNotMatch(answered, /claude: Listed/);
  // the oldest answer takes the last 16
  assert.doesNotMatch(transfer(463), /claude: Listed/);
  const whole = transfer(464);

  assert.match(
    whole,
    /claude: Listed.*Keep the current format\?.*User: Yes, keep/s,
  );

  assert.doesNotMatch(whole, /omitted/);
});

test('a phase transfer with a task start still drops an earlier answer whose question cannot travel', () => {
  const rows = [
    { ...items[1]!, id: 'r', reportRun: 'worker', text: 'Approve?' },
    { ...items[0]!, id: 'u1', text: 'yes' },
    { ...items[0]!, id: 'u2', text: 'Write a plan for the cache' },
  ];

  const context = transcriptContext(
    rows,
    400,
    undefined,
    undefined,
    true,
    'u2',
  );

  assert.match(context, /Write a plan for the cache/);
  assert.doesNotMatch(context, /User: yes|omitted/);
});

test('a phase transfer fills tool output from its task and none from an exchange it leaves out', () => {
  const rows = [
    { ...items[0]!, id: 'u1', text: 'Explain the cache' },
    { ...items[2]!, id: 't1', text: 'old output' },
    { ...items[1]!, id: 'a1', text: 'x'.repeat(500) },
    { ...items[0]!, id: 'u2', text: 'Plan the store migration' },
    { ...items[2]!, id: 't2', text: 'first ' + 'o'.repeat(300) },
    { ...items[2]!, id: 't3', text: 'second ' + 'o'.repeat(300) },
    { ...items[2]!, id: 't4', text: 'new output' },
    { ...items[1]!, id: 'a2', text: 'Switching' },
  ];

  const context = transcriptContext(
    rows,
    300,
    undefined,
    undefined,
    true,
    'u2',
  );

  assert.ok(
    context.startsWith(
      `${rebuilt}${leftOut} Some transcript rows are omitted.\n\n`,
    ),
  );

  assert.match(context, /new output/);
  assert.match(context, /second o+ \[truncated\]/);
  assert.doesNotMatch(context, /old output|first/);
});
