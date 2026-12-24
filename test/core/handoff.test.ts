import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  AgentSession,
  Subagent,
  TurnResult,
} from '../../src/agents/types.js';
import { ConversationOutput } from '../../src/core/conversation-output.js';
import {
  handoff,
  HandoffReplies,
  interruptedFamiliarContext,
  transcriptContext,
  transcriptLimit,
} from '../../src/core/handoff.js';
import type { Memory } from '../../src/memory/memory.js';
import { initialSnapshot, type Snapshot } from '../../src/core/snapshot.js';
import { unreadRows } from '../../src/core/state.js';
import type { ConversationRecord, DisplayItem } from '../../src/core/state.js';
import { StateStore } from '../../src/persistence/store.js';
import { scratch } from '../fixtures/scratch.js';
import { record } from '../fixtures/store.js';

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

/** a host whose source answers the summary request with `summary`, recording what happens in order. */
function stubHost(summary: TurnResult, activity = false, rows = items) {
  const conversation: ConversationRecord = {
    ...record('c', '/w', 'claude'),
    lastTurn: { id: 'turn', status: 'failed' },
    ...(activity
      ? {
          activity: {
            id: 'handoff',
            agent: 'claude',
            kind: 'handoff',
            baseRevision: 'r',
            startedAt: new Date().toISOString(),
          },
        }
      : {}),
  };

  const events: string[] = [];

  const host = {
    conversation: () => conversation,
    snapshot: (): Snapshot => ({ ...initialSnapshot([]), items: rows }),
    memory: () => ({}) as Memory,
    coordination: () => undefined,
    cancelled: () => false,
    closed: () => false,
    session: (): AgentSession | undefined => undefined,
    send: (_prompt: string, kind: 'turn' | 'handoff') => {
      events.push(`send ${kind}`);

      return Promise.resolve(
        kind === 'handoff'
          ? summary
          : { status: 'completed' as const, text: '' },
      );
    },
    connect: (): Promise<AgentSession | undefined> =>
      Promise.resolve({} as AgentSession),
    select: () =>
      Promise.resolve({
        id: 'codex-session',
        model: 'gpt-6.1-astra',
        hasHistory: false,
      }),
    disconnect: () => Promise.resolve(),
    save: () => {
      events.push(`save ${conversation.handoff?.activated ?? 'none'}`);

      return Promise.resolve();
    },
    publish: () => {},
    notice: (text: string) => events.push(`notice ${text}`),
    activated: () => events.push('activated'),
  };

  return { host, conversation, events };
}

const selection = { agent: 'codex', id: 'gpt-6.1-astra' };

test('shutdown context supplied after an empty summary continues the unfinished task', async () => {
  const { host, conversation, events } = stubHost({
    status: 'completed',
    text: '',
  });

  const tail = 'run: last-familiar';
  const context = 'x'.repeat(transcriptLimit / 2 - tail.length - 18) + tail;

  conversation.handoff = {
    from: 'codex',
    to: 'claude',
    activated: true,
    summary: 'Older pending work',
  };

  let received: string | undefined;
  const send = host.send;

  host.connect = () => {
    conversation.handoff!.summary = context;

    return Promise.resolve({} as AgentSession);
  };

  host.send = (prompt, kind) => {
    if (kind === 'turn') received = conversation.handoff?.summary;

    return send(prompt, kind);
  };

  await handoff(host, selection);
  assert.ok(received);
  assert.ok(received.startsWith(context + '\n\n'));
  assert.ok(received.includes('Olde [truncated]'));
  assert.ok(received.includes('User: migrate the store'));
  assert.equal(conversation.handoff?.summary, received);
  assert.equal(events.filter((event) => event === 'send turn').length, 1);
});

test('fallback keeps a completed worker visible while its report still awaits separate delivery', async (t) => {
  const { host, conversation } = stubHost({ status: 'completed', text: '' });
  let snapshot = host.snapshot();
  host.snapshot = () => snapshot;
  const store = await StateStore.open(await scratch('witch-handoff-rows-'));
  const history = await store.create(conversation);
  t.onTestFinished(() => history.close());
  const writes: Promise<void>[] = [];

  const output = new ConversationOutput({
    snapshot: host.snapshot,
    record: host.conversation,
    publish: (update) => (snapshot = { ...snapshot, ...update }),
    persist: (row) => writes.push(history.append(row)),
    exhausted: () => {},
    backgroundChanged: () => {},
  });

  const worker: Subagent = {
    id: 'claude-familiar/run-17',
    run: 'run-17',
    name: 'reader',
    kind: '',
    status: 'running',
  };

  const report = 'Report awaiting exit verification.';
  const connect = host.connect;
  output.launchEvent({ type: 'subagent', subagent: worker });

  host.connect = () => {
    output.launchEvent({
      type: 'subagent',
      subagent: { ...worker, status: 'completed', report },
    });

    return connect();
  };

  let instruction: string | undefined;
  const send = host.send;

  host.send = (prompt, kind) => {
    if (kind === 'turn') instruction = prompt;

    return send(prompt, kind);
  };

  await handoff(host, selection, {
    summarize: false,
    workers: { resume: () => true, continuation: 'task' },
  });

  await Promise.all(writes);
  await history.close();
  const reopened = await store.claim(conversation.id);
  t.onTestFinished(() => reopened.close());
  const rows = await reopened.items();
  const fallback = transcriptContext(rows);
  assert.equal(rows.at(-1)?.text, report);
  assert.match(fallback, /Familiar completed/);
  assert.ok(!fallback.includes(report));
  const summary = conversation.handoff?.summary;
  assert.ok(summary);
  assert.match(summary, /Tool: Edit src\/store.ts\nfull output/);
  assert.match(summary, /Tool: Familiar completed {2}reader/);
  assert.ok(!summary.includes(report));
  assert.equal(snapshot.items.at(-1)?.text, report);
  assert.match(instruction!, /Continue the task/);
  assert.doesNotMatch(instruction!, /review loop/);
});

test('an empty summary rebuilds the transcript and continues unfinished work', async () => {
  const { host, conversation, events } = stubHost({
    status: 'completed',
    text: '',
  });

  await handoff(host, selection);
  assert.equal(conversation.handoff?.summary, transcriptContext(items));
  assert.equal(events.includes('send turn'), true);
});

test('a deferred handoff restores earlier context without inventing interrupted work', async () => {
  const { host, conversation, events } = stubHost({
    status: 'completed',
    text: 'Source summary',
  });

  const previous = {
    from: 'other',
    to: 'claude',
    summary: 'Earlier context',
    activated: true,
  };

  conversation.handoff = previous;
  host.connect = () => Promise.resolve(undefined);
  await handoff(host, selection);
  assert.equal(conversation.agent, 'claude');
  assert.equal(conversation.handoff, previous);
  assert.equal(events.includes('send turn'), false);
  assert.equal(events.includes('activated'), false);
});

test('interrupted familiar context identifies each incomplete run without accepting its partial report', () => {
  assert.equal(interruptedFamiliarContext([]), undefined);

  const context = interruptedFamiliarContext([
    {
      id: 'first',
      run: 'first-run',
      name: 'schema review',
      kind: '',
      runtime: 'codex',
      model: 'gpt-6.1-sol',
      status: 'stopped',
      report: 'All checks passed.',
    },
    { id: 'second', name: 'caller review', kind: '', status: 'stopped' },
  ])!;

  assert.match(context, /results are incomplete/);
  assert.match(context, /Recover or rerun/);

  assert.match(
    context,
    /schema review.*codex.*gpt-6.1-sol.*id: first.*run: first-run/,
  );

  assert.match(context, /caller review.*id: second/);
  assert.doesNotMatch(context, /All checks passed|undefined/);
});

test('a failed summary activates with transcript context and announces activation before the continuation', async () => {
  const { host, conversation, events } = stubHost({
    status: 'failed',
    text: '',
    error: 'weekly limit',
  });

  await handoff(host, selection);
  assert.equal(conversation.agent, 'codex');
  assert.equal(conversation.handoff?.summary, transcriptContext(items));

  assert.deepEqual(events.slice(-4), [
    'save true',
    'activated',
    'send turn',
    'save true',
  ]);
});

test('without summarizing, the source is never asked', async () => {
  const { host, conversation, events } = stubHost({
    status: 'completed',
    text: 'unused',
  });

  await handoff(host, selection, { summarize: false });
  assert.ok(!events.includes('send handoff'));
  assert.equal(conversation.handoff?.summary, transcriptContext(items));
  assert.equal(conversation.agent, 'codex');
});

test('an activation failure keeps its error and restores the source, noting a failed disconnect', async () => {
  for (const shutdown of [new Error('shutdown timed out'), undefined]) {
    const { host, conversation, events } = stubHost({
      status: 'completed',
      text: 'summary',
    });

    const activation = new Error('activation refused');
    const previous = { id: 'old-codex', model: 'gpt-5', hasHistory: true };
    conversation.sessions.codex = previous;
    host.select = () => Promise.reject(activation);
    host.session = () => ({ info: { agent: 'codex' } }) as AgentSession;

    host.disconnect = () =>
      shutdown ? Promise.reject(shutdown) : Promise.resolve();

    await assert.rejects(
      handoff(host, selection),
      (error) => error === activation,
    );

    assert.equal(conversation.agent, 'claude');
    assert.equal(conversation.sessions.codex, previous);
    assert.equal(conversation.handoff, undefined);

    assert.deepEqual(
      events.filter((event) => event.startsWith('notice')),
      shutdown
        ? [
            'notice Closing the session after the failed runtime switch also failed: shutdown timed out',
          ]
        : [],
    );
  }
});

test('a summary that leaves memory pending, or is interrupted, keeps the source', async () => {
  for (const [result, activity] of [
    [{ status: 'failed', text: '', error: 'weekly limit' }, true],
    [{ status: 'interrupted', text: '' }, false],
  ] as const) {
    const { host, conversation, events } = stubHost(result, activity);
    await assert.rejects(handoff(host, selection));
    assert.equal(conversation.agent, 'claude');
    assert.equal(conversation.handoff, undefined);
    assert.ok(!events.includes('activated'));
  }
});

test('transcript context keeps the newest rows, tool titles and paths with their state, and skips an unread prompt', () => {
  const context = transcriptContext([
    ...items,
    {
      id: 't2',
      kind: 'tool',
      title: 'Bash git push',
      text: 'partial',
      done: false,
      cwd: '/w',
    },
    { id: 'n1', kind: 'notice', text: 'a notice', cwd: '/w' },
    {
      id: 'u2',
      kind: 'user',
      text: 'also update docs',
      cwd: '/w',
      unread: true,
    },
  ]);

  assert.equal(
    context,
    [
      'The previous runtime could not summarize, so Witch rebuilt this from the conversation transcript.',
      'User: migrate the store',
      'claude: started',
      'Tool: Edit src/store.ts\nfull output',
      'Tool (unfinished): Bash git push',
    ].join('\n\n'),
  );

  const long = Array.from(
    { length: transcriptLimit / 2000 + 10 },
    (_, index): DisplayItem => ({
      id: `u${index}`,
      kind: 'user',
      text: `${index} ${'x'.repeat(2000)}`,
      cwd: '/w',
    }),
  );

  const capped = transcriptContext(long);
  assert.ok(capped.length <= transcriptLimit + 200);
  assert.match(capped, /Some transcript rows are omitted\./);
  assert.ok(capped.endsWith(long.at(-1)!.text));
  assert.ok(!capped.includes(`User: 0 x`));
});

test('fallback context omits every row body marked for separate report delivery', () => {
  const context = transcriptContext([
    { id: 'request', kind: 'user', cwd: '/w', text: 'Read the reports.' },
    {
      id: 'tool',
      kind: 'tool',
      cwd: '/w',
      done: true,
      title: 'Worker finished',
      reportRun: '',
      text: 'First report body.',
    },
    {
      id: 'assistant',
      kind: 'assistant',
      cwd: '/w',
      title: 'Assistant',
      reportRun: 'worker',
      text: 'Second report body.',
    },
  ]);

  assert.match(context, /Read the reports/);
  assert.match(context, /Worker finished/);
  assert.doesNotMatch(context, /report body/);
});

test('an unread prompt marks only its own newest row, so an earlier identical request stays', () => {
  const items: DisplayItem[] = [
    { id: 'u1', kind: 'user', text: 'run the migration', cwd: '/w' },
    { id: 'a1', kind: 'assistant', title: 'claude', text: 'on it', cwd: '/w' },
    { id: 'u2', kind: 'user', text: 'run the migration', cwd: '/w' },
  ];

  assert.deepEqual(
    unreadRows(items, [], { unread: ['run the migration'] }).map(
      ({ id }) => id,
    ),
    ['u2'],
  );

  assert.deepEqual(
    unreadRows(
      [
        { id: 'u1', kind: 'user', text: '/review', cwd: '/w' },
        { id: 'u2', kind: 'user', text: '  /review', cwd: '/w' },
      ],
      [],
      { unread: ['/review'] },
    ).map(({ id }) => id),
    ['u2'],
  );
});

test('a newest row over the limit keeps its start instead of leaving no context', () => {
  const paste = `migrate the store ${'x'.repeat(transcriptLimit + 10_000)}`;

  const context = transcriptContext([
    { id: 'u1', kind: 'user', text: 'earlier', cwd: '/w' },
    { id: 'u2', kind: 'user', text: paste, cwd: '/w' },
  ]);

  assert.match(
    context,
    /Some transcript rows are omitted\.\n\nUser: migrate the store x/,
  );

  assert.ok(context.endsWith(' [truncated]'));
  assert.ok(!context.includes('User: earlier'));
});

/** a reviewer assignment, then output over the budget, then a later answer the assignment qualifies. */
const qualified: DisplayItem[] = [
  { id: 'assign', kind: 'user', text: 'Use a Codex reviewer.', cwd: '/w' },
  {
    id: 'a1',
    kind: 'assistant',
    title: 'claude',
    text: 'Reviewing.',
    cwd: '/w',
  },
  {
    id: 'output',
    kind: 'tool',
    title: 'Bash',
    done: true,
    text: `test log ${'x'.repeat(transcriptLimit + 10_000)}`,
    cwd: '/w',
  },
  { id: 'answer', kind: 'user', text: 'Skip the scope check.', cwd: '/w' },
  {
    id: 'a2',
    kind: 'assistant',
    title: 'claude',
    text: 'Skipping.',
    cwd: '/w',
  },
  {
    id: 'queued',
    kind: 'user',
    text: 'Queued request.',
    unread: true,
    cwd: '/w',
  },
];

/** asserts `context` holds each text once, in this order. */
function inOrder(context: string, ...texts: string[]) {
  const positions = texts.map((text) => {
    assert.equal(context.split(text).length, 2, text);

    return context.indexOf(text);
  });

  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
  );
}

test('an earlier instruction survives output over the budget beside the later answer it qualifies', () => {
  const context = transcriptContext(qualified);

  inOrder(
    context,
    'User: Use a Codex reviewer.',
    'Tool: Bash\ntest log x',
    'User: Skip the scope check.',
    'claude: Skipping.',
  );

  assert.ok(context.length <= transcriptLimit + 200);
  assert.match(context, /\[truncated\]/);
  assert.ok(!context.includes('Queued request.'));

  const after = transcriptContext([
    { id: 'assign', kind: 'user', text: 'Use a Codex reviewer.', cwd: '/w' },
    { id: 'answer', kind: 'user', text: 'Skip the scope check.', cwd: '/w' },
    {
      id: 'output',
      kind: 'tool',
      title: 'Bash',
      done: true,
      text: `test log ${'x'.repeat(transcriptLimit + 10_000)}`,
      cwd: '/w',
    },
  ]);

  inOrder(
    after,
    'User: Use a Codex reviewer.',
    'User: Skip the scope check.',
    'Tool: Bash\ntest log x',
  );

  assert.ok(after.endsWith(' [truncated]'));
});

test('earlier user rows never displace a report the newest rows keep whole', () => {
  const report: DisplayItem = {
    id: 'report',
    kind: 'tool',
    title: 'Review completed',
    done: true,
    text: 'Keep the foreign key.',
    cwd: '/w',
  };

  const paste: DisplayItem = {
    id: 'paste',
    kind: 'user',
    text: `p ${'x'.repeat(transcriptLimit + 10_000)}`,
    cwd: '/w',
  };

  // the newest request leaves room for the report and nothing else
  const crowded = transcriptContext([
    paste,
    {
      id: 'request',
      kind: 'user',
      text: 'r'.repeat(transcriptLimit - 60),
      cwd: '/w',
    },
    report,
  ]);

  assert.match(crowded, /Tool: Review completed\nKeep the foreign key\.$/);
  assert.ok(!crowded.includes('User: p'));

  const steered = transcriptContext([
    paste,
    report,
    { id: 'steer', kind: 'user', text: 'Also check the docs.', cwd: '/w' },
  ]);

  inOrder(
    steered,
    'User: p x',
    'Tool: Review completed\nKeep the foreign key.',
    'User: Also check the docs.',
  );

  assert.match(steered, / \[truncated\]\n\nTool: Review completed/);
  assert.ok(steered.length <= transcriptLimit + 200);
});

test('a newest report too large to fit keeps its start ahead of an earlier paste', () => {
  const context = transcriptContext([
    {
      id: 'paste',
      kind: 'user',
      text: `p ${'x'.repeat(transcriptLimit + 10_000)}`,
      cwd: '/w',
    },
    { id: 'request', kind: 'user', text: 'Run the tests.', cwd: '/w' },
    {
      id: 'log',
      kind: 'tool',
      title: 'Bash',
      done: true,
      text: `newest log ${'x'.repeat(transcriptLimit + 5_000)}`,
      cwd: '/w',
    },
  ]);

  inOrder(context, 'User: Run the tests.', 'Tool: Bash\nnewest log x');
  assert.ok(context.endsWith(' [truncated]'));
  assert.ok(!context.includes('User: p x'));
});

test('an earlier message too large to fit leaves room for shorter instructions before it', () => {
  const context = transcriptContext([
    { id: 'assign', kind: 'user', text: 'Use a Codex reviewer.', cwd: '/w' },
    {
      id: 'paste',
      kind: 'user',
      text: `p ${'x'.repeat(transcriptLimit + 10_000)}`,
      cwd: '/w',
    },
    {
      id: 'log',
      kind: 'tool',
      title: 'Bash',
      done: true,
      text: `test log ${'x'.repeat(transcriptLimit + 5_000)}`,
      cwd: '/w',
    },
    { id: 'answer', kind: 'user', text: 'Skip the scope check.', cwd: '/w' },
  ]);

  inOrder(
    context,
    'User: Use a Codex reviewer.',
    'Tool: Bash\ntest log x',
    'User: Skip the scope check.',
  );

  assert.ok(!context.includes('User: p x'));
  assert.ok(context.length <= transcriptLimit + 200);
});

test('a kept answer brings the agent question it replies to across output too large to fit', () => {
  const context = transcriptContext([
    { id: 'assign', kind: 'user', text: 'Use a Codex reviewer.', cwd: '/w' },
    {
      id: 'a1',
      kind: 'assistant',
      title: 'claude',
      text: 'Reviewing.',
      cwd: '/w',
    },
    {
      id: 'question',
      kind: 'assistant',
      title: 'claude',
      text: 'Should I run the scope check?',
      cwd: '/w',
    },
    {
      id: 'log',
      kind: 'tool',
      title: 'Bash',
      done: true,
      text: `test log ${'x'.repeat(transcriptLimit + 5_000)}`,
      cwd: '/w',
    },
    { id: 'answer', kind: 'user', text: 'Skip the scope check.', cwd: '/w' },
  ]);

  inOrder(
    context,
    'User: Use a Codex reviewer.',
    'claude: Should I run the scope check?',
    'Tool: Bash\ntest log x',
    'User: Skip the scope check.',
  );

  assert.ok(!context.includes('Reviewing.'));
});

test('a refused summary hands off every instruction since the last clear', async () => {
  const { host, conversation } = stubHost(
    { status: 'failed', text: '', error: 'usage limit reached' },
    false,
    [
      { id: 'old', kind: 'user', text: 'Pre-clear request.', cwd: '/w' },
      {
        id: 'clear',
        kind: 'notice',
        text: 'Context cleared',
        contextCleared: true,
        cwd: '/w',
      },
      ...qualified,
    ],
  );

  await handoff(host, selection);
  assert.equal(conversation.agent, 'codex');
  const summary = conversation.handoff?.summary;
  assert.ok(summary);

  inOrder(
    summary,
    'User: Use a Codex reviewer.',
    'User: Skip the scope check.',
  );

  assert.ok(!summary.includes('Pre-clear request.'));
  assert.ok(!summary.includes('Queued request.'));
});

test('a background failure continues completed work without changing its recorded outcome', async () => {
  const { host, conversation, events } = stubHost({
    status: 'completed',
    text: 'unused',
  });

  conversation.lastTurn = { id: 'completed', status: 'completed' };
  await handoff(host, selection, { summarize: false, continueTask: true });
  assert.equal(events.filter((event) => event === 'send turn').length, 1);
  assert.equal(events.includes('send handoff'), false);
  assert.equal(conversation.lastTurn.status, 'completed');
});

for (const refused of [false, true])
  test(`a large completed report retains the request with refusal ${refused}`, () => {
    const context = transcriptContext([
      {
        id: 'request',
        kind: 'user',
        text: 'Check index migration.',
        cwd: '/w',
      },
      {
        id: 'report',
        kind: 'tool',
        title: 'Review completed',
        done: true,
        text: `Keep the unique index. ${'x'.repeat(transcriptLimit + 10_000)}`,
        cwd: '/w',
      },
      ...(refused
        ? [
            {
              id: 'refusal',
              kind: 'assistant' as const,
              text: 'Usage limit reached',
              cwd: '/w',
            },
          ]
        : []),
      {
        id: 'unread',
        kind: 'user',
        text: 'Queued request.',
        unread: true,
        cwd: '/w',
      },
    ]);

    assert.match(context, /User: Check index migration\./);
    assert.equal(context.split('User: Check index migration.').length, 2);
    assert.match(context, /Keep the unique index/);
    assert.match(context, /\[truncated\]/);
    assert.ok(context.length <= transcriptLimit + 200);
    assert.equal(context.includes('Usage limit reached'), refused);
    assert.ok(!context.includes('Queued request.'));
  });

test('a final answer supplies the native handoff summary without progress', async () => {
  const { host, conversation } = stubHost({
    status: 'completed',
    text: 'Checking.\nDone.',
    final: 'Done.',
  });

  await handoff(host, selection);
  assert.equal(conversation.handoff?.summary, 'Done.');
});

test('a fallback carries a prior native summary only once', async () => {
  const previous = 'Apply only in staging?';
  const rows = [...items];

  const { host, conversation } = stubHost(
    { status: 'completed', text: previous },
    false,
    rows,
  );

  const send = host.send;

  host.send = (prompt, kind) => {
    if (kind === 'handoff')
      rows.push({ ...items[1]!, id: 'summary', text: previous });

    return send(prompt, kind);
  };

  conversation.lastTurn = { id: 'done', status: 'completed' };
  await handoff(host, selection);

  rows.push(
    { ...items[1]!, id: 'independent', text: previous },
    { ...items[0]!, id: 'approval', text: 'Yes, proceed' },
  );

  await handoff(host, { agent: 'claude', id: 'opus' }, { summarize: false });
  const summary = conversation.handoff!.summary!;
  assert.equal(summary.split(previous).length - 1, 2);

  assert.match(
    summary,
    /claude: Apply only in staging\?\n\nUser: Yes, proceed/,
  );
});

test('recent results and earlier approval questions survive a fitting older paste', () => {
  const paste = { ...items[0]!, text: 'x'.repeat(945) };
  const request = { ...items[0]!, text: 'Check status' };
  const report = { ...items[2]!, text: 'The migration deleted the index.' };
  const answer = { ...items[0]!, text: 'Yes, proceed' };
  const question = { ...items[1]!, text: 'Apply only in staging?' };

  inOrder(
    transcriptContext([paste, request, report], 1000),
    request.text,
    report.text,
  );

  inOrder(
    transcriptContext([paste, question, answer, request], 1000),
    question.text,
    answer.text,
    request.text,
  );
});

test('recent assistant conclusions and tool results survive an older paste', () => {
  const rows = [
    { ...items[0]!, text: 'p'.repeat(480) },
    { ...items[0]!, text: 'Check status' },
    { ...items[2]!, text: 'Deleted index. ' + 'x'.repeat(800) },
    { ...items[1]!, text: 'Conclusion. ' + 'y'.repeat(462) },
  ];

  inOrder(
    transcriptContext(rows, 1000),
    'User: Check status',
    'Deleted index.',
    'Conclusion.',
  );

  inOrder(
    transcriptContext(
      rows
        .slice(1)
        .map((row, i) =>
          i === 1 ? { ...row, text: 'Deleted index. ' + 'x'.repeat(942) } : row,
        ),
      1000,
    ),
    'User: Check status',
    'Deleted index.',
    'Conclusion.',
  );
});

test('a constrained transcript never retains approval without its question', () => {
  const context = transcriptContext(
    [
      { ...items[0]!, text: 'x'.repeat(12) },
      { ...items[1]!, text: 'Apply only in staging?' },
      { ...items[0]!, text: 'Yes, proceed' },
      { ...items[0]!, text: 'r'.repeat(910) },
      { ...items[2]!, title: 'Check', path: undefined, text: 't'.repeat(27) },
    ],
    1000,
  );

  assert.ok(context.includes('r'.repeat(910)));
  assert.ok(context.includes('Tool: Check\n' + 't'.repeat(27)));
  assert.ok(!context.includes('Yes, proceed'));
});

test('the latest approval reserves its whole question before an older paste', () => {
  const question = 'Deploy ' + 'x'.repeat(600) + '?';

  const context = transcriptContext(
    [
      { ...items[0]!, text: 'p'.repeat(960) },
      { ...items[1]!, text: question },
      { ...items[0]!, text: 'Yes, proceed' },
    ],
    1000,
  );

  inOrder(context, question, 'User: Yes, proceed');
});

test('an oversized progress message leaves an independent instruction eligible', () => {
  const context = transcriptContext(
    [
      { ...items[1]!, text: 'Progress. '.repeat(200) },
      { ...items[0]!, text: 'Do not alter production.' },
      { ...items[1]!, text: 'Checking.' },
      { ...items[0]!, text: 'Continue.' },
    ],
    1000,
  );

  inOrder(context, 'User: Do not alter production.', 'User: Continue.');
});

test('a carried question stays between the older question and its reply', () => {
  const context = transcriptContext(
    [
      { ...items[1]!, id: 'production', text: 'Deploy to production?' },
      { ...items[1]!, id: 'staging', text: 'Deploy to staging?' },
      { ...items[0]!, text: 'Yes, proceed' },
    ],
    1000,
    new Map([['staging', { length: 'Deploy to staging?'.length }]]),
  );

  inOrder(
    context,
    'Deploy to production?',
    'Deploy to staging?',
    'User: Yes, proceed',
  );
});

test.each(['Yes, please.', 'No.', 'No, thank you.', 'Yes, do that.'])(
  'omits %s when its question cannot fit or is hidden',
  (reply) => {
    for (const question of [
      { ...items[1]!, text: 'x'.repeat(1200) + '?' },
      { ...items[1]!, text: 'Apply?', reportRun: 'report' },
      { ...items[2]!, text: 'Deploy to staging?', reportRun: 'report' },
    ]) {
      const pair = [
        { ...items[1]!, text: 'Deploy to production?' },
        question,
        { ...items[1]!, text: 'Checking now.' },
        { ...items[0]!, text: reply },
      ];

      assert.ok(!transcriptContext(pair, 1000).includes('User: ' + reply));

      assert.ok(
        !transcriptContext(
          [...pair, { ...items[0]!, text: 'Check staging.' }],
          1000,
        ).includes('User: ' + reply),
      );
    }
  },
);

test('a truncated native summary leaves room for the staging result across successive switches', async () => {
  const opening = 'Native summary opening.';
  const previous = opening + 'x'.repeat(51_000) + 'Keep the staging branch.';

  const rows = [
    ...items,
    { ...items[2]!, id: 'result', text: 'Staging check passed.' },
  ];

  const { host, conversation } = stubHost(
    { status: 'completed', text: previous },
    false,
    rows,
  );

  const send = host.send;

  host.send = (prompt, kind) => {
    if (kind === 'handoff')
      rows.push({ ...items[1]!, id: 'summary', text: previous });

    return send(prompt, kind);
  };

  await handoff(host, selection);
  let shutdown = 'First shutdown.';
  const connect = host.connect;

  host.connect = () => {
    conversation.handoff!.summary = shutdown;

    return connect();
  };

  await handoff(host, { agent: 'claude', id: 'opus' }, { summarize: false });
  shutdown = 'Second shutdown.';
  await handoff(host, selection, { summarize: false });
  const summary = conversation.handoff!.summary!;
  assert.ok(summary.startsWith('Second shutdown.\n\nFirst shutdown.'));
  assert.equal(summary.split(opening).length - 1, 1);
  assert.ok(summary.includes('Staging check passed.'));
  assert.ok(summary.includes('Keep the staging branch.'));
});

test('a carried question cannot displace a newer staging failure', () => {
  const question = 'Deploy to staging ' + 'x'.repeat(49_950) + '?';
  const failure = 'Staging check failed. ' + 'f'.repeat(120);

  const context = transcriptContext(
    [
      { ...items[1]!, id: 'carried', text: question },
      { ...items[0]!, text: 'Yes, proceed' },
      { ...items[2]!, text: failure, failed: true },
    ],
    50_050,
    new Map([['carried', { length: question.length }]]),
  );

  assert.ok(context.includes(failure));
  assert.ok(!context.includes('User: Yes, proceed'));
  assert.ok(!context.includes(question));
});

test('failed destination preparation preserves the live source and publishes recovery after a save failure', async () => {
  const { host, events, conversation } = stubHost({
    status: 'completed',
    text: 'summary',
  });

  const failure = new Error('destination unavailable');
  host.session = () => ({ info: { agent: 'claude' } }) as AgentSession;

  host.disconnect = async () => {
    events.push('disconnect');
  };

  host.connect = async () => {
    throw failure;
  };

  host.save = async () => {
    if (!conversation.handoff) throw new Error('disk full');
  };

  host.publish = () => {
    events.push('published');
  };

  for (const stage of ['scope', 'activation']) {
    await assert.rejects(
      handoff(
        {
          ...host,
          memory: () =>
            ({
              scopePaths: async () => {
                if (stage === 'scope') throw new Error('scope unavailable');

                return { project: 'project' };
              },
            }) as unknown as Memory,
          coordination: () =>
            ({
              activate: async () => {
                throw new Error('activation unavailable');
              },
            }) as unknown as NonNullable<
              ReturnType<Parameters<typeof handoff>[0]['coordination']>
            >,
        },
        selection,
      ),
      (error) => error === failure,
    );

    assert.ok(events.some((event) => event.includes(stage + ' unavailable')));
  }

  assert.ok(!events.includes('disconnect'));
  assert.ok(events.some((event) => event.includes('disk full')));
  assert.ok(events.includes('published'));
});

test.each(['completed', 'failed'] as const)(
  'forced continuation with a %s user turn sends only unfinished turn images',
  async (status) => {
    const { host, conversation } = stubHost({
      status: 'completed',
      text: 'summary',
    });

    conversation.lastTurn = { id: 'ordinary', status, images: ['saved-image'] };
    const received: (readonly string[] | undefined)[] = [];

    await handoff(
      {
        ...host,
        send: (prompt, kind, options) => {
          if (kind === 'turn') received.push(options?.images);

          return host.send(prompt, kind);
        },
      },
      selection,
      { continueTask: true },
    );

    assert.deepEqual(received, [
      status === 'failed' ? ['saved-image'] : undefined,
    ]);
  },
);

test('a recent summary suffix keeps its budget ahead of an older paste', () => {
  const suffix = 's'.repeat(880) + 'Keep the staging branch.';

  const context = transcriptContext(
    [
      { ...items[0]!, text: 'p'.repeat(980) },
      { ...items[0]!, text: 'Check staging' },
      { ...items[1]!, id: 'summary', text: 'prefix' + suffix },
    ],
    1050,
    new Map([['summary', { length: 6 }]]),
  );

  assert.ok(context.includes(suffix));
  assert.ok(!context.includes('prefix'));
});

test('a newer staging instruction owns its reply across transcript budgets', () => {
  const staging =
    'Production is canceled. ' +
    'x'.repeat(300) +
    ' Reply yes to run staging checks.';

  const rows = [
    { ...items[1]!, text: 'Deploy to production?' },
    { ...items[1]!, text: staging },
    { ...items[0]!, text: 'Yes, proceed.' },
  ];

  inOrder(transcriptContext(rows, 900), staging, 'User: Yes, proceed.');
  assert.ok(!transcriptContext(rows, 100).includes('User: Yes, proceed.'));
});

test.each(['yes', '"yes"', '“no”', '`yes`', '**yes**', '_no_'])(
  'a hidden reply directive (%s) applies to consecutive answers',
  (token) => {
    const context = transcriptContext([
      { ...items[1]!, text: 'Deploy to production?' },
      {
        ...items[2]!,
        reportRun: 'report',
        text: `Reply ${token} to run staging checks.`,
      },
      { ...items[0]!, text: 'Yes.' },
      { ...items[0]!, text: 'Yes, proceed. Let me know when it finishes.' },
    ]);

    assert.ok(context.includes('Deploy to production?'));
    assert.ok(!context.includes('run staging checks'));
    assert.ok(!context.includes('User: Yes'));
    assert.ok(context.includes('User: Let me know when it finishes.'));
  },
);

test.each([
  ['Yes, please, go ahead.', undefined],
  ['Yes, that sounds good.', undefined],
  ['Yes, proceed, then update the docs.', 'User: then update the docs.'],
])(
  'an approval of a hidden question (%s) never pairs with an older one',
  (answer, follow) => {
    const context = transcriptContext([
      { ...items[1]!, text: 'Deploy to production?' },
      {
        ...items[2]!,
        reportRun: 'report',
        text: 'Reply yes to run staging checks.',
      },
      { ...items[0]!, text: answer },
    ]);

    assert.ok(context.includes('Deploy to production?'));
    assert.ok(!context.includes('User: Yes'));

    if (follow) assert.ok(context.includes(follow));
  },
);

test('Escape during the activation save leaves the summary for the next manual turn', async () => {
  const { host, conversation, events } = stubHost({
    status: 'completed',
    text: 'Pending staging check.',
  });

  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let cancelled = false;
  host.cancelled = () => cancelled;
  const save = host.save;

  host.save = async () => {
    if (conversation.handoff?.activated) {
      saving.resolve();
      await release.promise;
    }

    await save();
  };

  const switching = handoff(host, selection);
  await saving.promise;
  cancelled = true;
  release.resolve();
  await switching;
  assert.equal(conversation.agent, 'codex');
  assert.equal(conversation.handoff?.activated, true);
  assert.equal(conversation.handoff.summary, 'Pending staging check.');
  assert.ok(!events.includes('send turn'));
});

test.each([
  'Status: /status?target=staging',
  'Status: `/status?target=staging`',
  'Status: https://host/status?target=staging',
  'Set `port ?? 3000`.',
  'Updated:\n```\nconst port = env.PORT ?? 3000;\n```',
  'I will wait for your answer.',
])('a follow-up keeps the question that owns the approval: %s', (progress) => {
  const question = 'Do the staging checks?';
  const answer = 'Yes, proceed.';

  const context = transcriptContext(
    [
      { ...items[1]!, text: question },
      { ...items[1]!, text: progress },
      { ...items[0]!, text: answer },
    ],
    60,
  );

  inOrder(context, question, answer);
});

test.each([
  'Check https://host/staging?',
  'Check https://host/staging？',
  'Should I open ./notes.md?',
  'Delete /tmp/build?',
  'Reply with yes to run staging checks.',
  'Reply with no to cancel.',
])('the newer reply cue owns the answer: %s', (cue) => {
  const answer = 'Yes, proceed.';

  const context = transcriptContext(
    [
      { ...items[1]!, text: 'Deploy to production?' },
      { ...items[1]!, text: cue },
      { ...items[0]!, text: answer },
    ],
    `claude: ${cue}\n\nUser: ${answer}\n\n`.length,
  );

  inOrder(context, cue, answer);
});

test('the latest instruction after an unavailable question keeps its start beside oversized output', () => {
  const instruction = 'Then update the docs ' + 'd'.repeat(400);

  const context = transcriptContext(
    [
      { ...items[1]!, reportRun: 'report', text: 'Deploy?' },
      { ...items[0]!, text: `Yes. ${instruction}` },
      { ...items[2]!, text: 'o'.repeat(2000) },
    ],
    200,
  );

  assert.match(context, /User: Then update the docs d+ \[truncated\]/);
  assert.ok(!context.includes('User: Yes'));
});

test('a tool row names a path its title already holds once', () => {
  const context = transcriptContext([
    { ...items[2]!, title: 'Read  ./notes.md', path: './notes.md' },
  ]);

  assert.ok(context.includes('Tool: Read  ./notes.md\nfull output'));
  assert.ok(!context.includes('./notes.md ./notes.md'));
});

test('a full carry budget reports the omitted prior summary', async () => {
  const { host, conversation } = stubHost({ status: 'completed', text: '' });
  const current = 's'.repeat(transcriptLimit / 2);

  conversation.handoff = {
    from: 'codex',
    to: 'claude',
    activated: true,
    summary: 'Earlier constraints.',
  };

  const connect = host.connect;

  host.connect = () => {
    conversation.handoff!.summary = current;

    return connect();
  };

  await handoff(host, selection);
  assert.equal(conversation.handoff?.carriedContextLength, current.length);

  assert.ok(
    conversation.handoff.summary!.startsWith(
      current + '\n\nThe prior handoff summary was omitted.',
    ),
  );
});

const cost = (text: string) => text.length + 2;

const agentReview: DisplayItem = {
  id: 'review',
  kind: 'user',
  title: 'claude',
  text: '/review a.ts',
  cwd: '/w',
};

test('an agent-requested /review is credited to its agent and leaves the request slot to the user', () => {
  const request = 'Migrate the store and keep the schema stable. '.repeat(4);
  const rows = [{ ...items[0]!, text: request }, agentReview];
  const context = transcriptContext(rows, cost(`User: ${request}`) + 10);
  assert.ok(context.includes(`User: ${request}`));
  assert.ok(!context.includes('User: /review a.ts'));

  assert.ok(
    transcriptContext(rows, 1000).includes(
      'claude asked Witch to run: /review a.ts',
    ),
  );
});

test('an agent-requested /review between a question and its reply keeps them paired', () => {
  const question = 'Should I deploy the migration to staging now?';
  const reply = 'Yes, proceed.';

  const context = transcriptContext(
    [
      { ...items[1]!, text: question },
      agentReview,
      { ...items[0]!, text: reply },
      { ...items[1]!, id: 'progress', text: 'Deploying the migration now.' },
    ],
    cost(`User: ${reply}`) + cost(`claude: ${question}`),
  );

  inOrder(context, `claude: ${question}`, `User: ${reply}`);
});

test('an older reply keeps its question ahead of a later agent-requested /review', () => {
  const question = 'Should I refactor the store module?';

  const reply =
    'Yes, proceed with the refactor and keep the public API unchanged.';

  const request = 'Then run the tests.';

  const context = transcriptContext(
    [
      { ...items[1]!, text: question },
      { ...items[0]!, id: 'reply', text: reply },
      agentReview,
      { ...items[0]!, text: request },
    ],
    cost(`User: ${request}`) +
      cost(`claude: ${question}`) +
      cost(`User: ${reply}`),
  );

  inOrder(context, `claude: ${question}`, `User: ${reply}`, `User: ${request}`);
});

test('a typed /review keeps the request slot under a limited budget', () => {
  const older = 'Migrate the store and keep the schema stable. '.repeat(4);
  const typed = 'User: /review a.ts';
  const done = 'Started.';

  const context = transcriptContext(
    [
      { ...items[0]!, id: 'older', text: older },
      { ...items[0]!, text: '/review a.ts' },
      { ...items[1]!, text: done },
    ],
    cost(typed) + 10,
  );

  assert.ok(context.includes(typed));
});

test('a later agent-requested /review takes no room from a carried question, its approval or newer progress', () => {
  const question = 'Deploy the migration to staging now?';
  const reply = 'Yes, proceed.';
  const progress = 'Deploying the migration to staging.';

  const context = transcriptContext(
    [
      { ...items[1]!, id: 'question', text: question },
      { ...items[0]!, text: reply },
      { ...items[1]!, text: progress },
      agentReview,
    ],
    cost(`User: ${reply}`) +
      cost(`claude: ${question}`) +
      cost(`claude: ${progress}`) +
      2,
    new Map([['question', { length: question.length }]]),
  );

  inOrder(
    context,
    `claude: ${question}`,
    `User: ${reply}`,
    `claude: ${progress}`,
  );
});

test('an approval stripped across an agent-requested /review keeps its saved images only while the whole row fits', () => {
  const stripped = (path: string, budget: number) =>
    transcriptContext(
      [
        { ...items[2]!, text: 'Deploy to staging?', reportRun: 'report' },
        agentReview,
        {
          ...items[0]!,
          text: 'Yes. Keep the schema stable. [Image #1]',
          images: [path],
        },
      ],
      budget,
      new Map(),
      new HandoffReplies([], record('c', '/w', 'claude')),
    );

  const instruction = 'Keep the schema stable. [Image #1]';

  assert.ok(
    stripped('/tmp/a.png', 1000).includes(
      `User (saved images: ["/tmp/a.png"]): ${instruction}`,
    ),
  );

  const budget = cost(`User: ${instruction}`);
  // a saved path longer than the room left
  const tight = stripped(`/tmp/${'d'.repeat(60)}.png`, budget);
  assert.ok(tight.includes(`User: ${instruction}`));
});

test('an oversized agent-requested /review leaves room for an older one that fits', () => {
  const context = transcriptContext(
    [
      { ...items[0]!, text: 'Review the store.' },
      agentReview,
      { ...agentReview, id: 'long', text: `/review ${'src/a.ts '.repeat(15)}` },
    ],
    100,
  );

  inOrder(
    context,
    'User: Review the store.',
    'claude asked Witch to run: /review a.ts',
  );
});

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
