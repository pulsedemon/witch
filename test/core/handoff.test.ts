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
    session: () => undefined,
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
  const context = 'x'.repeat(transcriptLimit / 2 - tail.length) + tail;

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
  assert.ok(received.includes('[truncated]'));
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

  if (context.includes('Yes, proceed'))
    inOrder(context, 'Apply only in staging?', 'Yes, proceed');
});
