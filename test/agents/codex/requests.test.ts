import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  answerRequest,
  parseRequest,
  settleRequests,
  TurnRoots,
} from '../../../src/agents/codex/requests.js';
import type { AgentEvent } from '../../../src/agents/types.js';
import { plain } from '../../../src/ui/links.js';
import { close, fixture, turnFrame } from '../../fixtures/codex-adapter.js';

const proposals = new Map();

test('a native question keeps its text as the title and its option labels as choices', () => {
  const request = parseRequest(
    {
      id: 7,
      method: 'item/tool/requestUserInput',
      params: {
        questions: [
          {
            id: 'target',
            header: 'Target',
            question: 'Which target?',
            isSecret: false,
            options: [
              { label: 'Preview', description: 'staging slot' },
              { label: 'Production', description: 'live slot' },
            ],
          },
        ],
      },
    },
    proposals,
  );

  assert.deepEqual(request?.questions, [
    {
      id: 'target',
      title: 'Which target?',
      secret: false,
      options: ['Preview', 'Production'],
    },
  ]);
});

test('an MCP elicitation keeps its sign-in url', () => {
  const request = parseRequest(
    {
      id: 8,
      method: 'mcpServer/elicitation/request',
      params: {
        serverName: 'docs',
        threadId: 'thread-1',
        mode: 'url',
        elicitationId: 'sign-in',
        message: 'Sign in to the docs server',
        url: 'https://docs.example/oauth/start',
      },
    },
    proposals,
  );

  assert.equal(request?.url, 'https://docs.example/oauth/start');
});

test('a request title prefers reason, then message, then command, then the method', () => {
  const method = 'item/commandExecution/requestApproval';

  const cases = [
    [{ reason: 'why', message: 'what', command: 'rm -r out' }, 'why'],
    [{ message: 'what', command: 'rm -r out' }, 'what'],
    [{ command: 'rm -r out' }, 'rm -r out'],
    [{}, method],
  ] as const;

  for (const [params, title] of cases)
    assert.equal(
      parseRequest({ id: 9, method, params }, proposals)?.title,
      title,
    );
});

test('a managed command approval leads with its command and opens on Decline, unlike an ordinary one', () => {
  const method = 'item/commandExecution/requestApproval';
  const params = { reason: 'why', command: 'rm -r out' };

  const parse = (kind?: string) =>
    parseRequest(
      { id: 10, method, params: { ...params, ...(kind && { kind }) } },
      proposals,
    );

  assert.partialDeepStrictEqual(parse('humanCommand'), {
    kind: 'approval',
    title: 'rm -r out',
    commandTitle: true,
    declineFirst: true,
    warning:
      'Codex requires your approval. The command may continue off screen.',
  });

  const ordinary = parse();
  assert.equal(ordinary?.title, 'why');
  assert.equal(ordinary?.declineFirst, undefined);
  assert.equal(ordinary?.warning, undefined);
});

test('a managed command approval carries the decisions Codex offers, and needs a refusal', () => {
  const parse = (availableDecisions?: string[], command = 'rm -r out') =>
    parseRequest(
      {
        id: 11,
        method: 'item/commandExecution/requestApproval',
        params: { kind: 'humanCommand', command, availableDecisions },
      },
      proposals,
    );

  assert.throws(
    () => parse(['accept']),
    /a managed approval must offer decline or cancel/,
  );

  assert.deepEqual(parse(['cancel', 'accept'])?.decisions, [
    'accept',
    'cancel',
  ]);

  assert.equal(parse()?.decisions, undefined);
  // a request with no command to show can only be refused
  const blank = parse(undefined, ' ');
  assert.deepEqual(blank?.decisions, ['decline', 'cancel']);
  assert.equal(blank?.commandTitle, undefined);
});

test('a managed command shows the characters a terminal would hide as escapes, and the view drops none of it', () => {
  const title = parseRequest(
    {
      id: 14,
      method: 'item/commandExecution/requestApproval',
      params: {
        kind: 'humanCommand',
        command: 'ls \u001b]0;rm x\u0007 \u009b31m\r\u202e\u2063\tok\nnext',
      },
    },
    proposals,
  )!.title;

  assert.equal(
    title,
    'ls \\u{1b}]0;rm x\\u{7} \\u{9b}31m\\u{d}\\u{202e}\\u{2063}\\u{9}ok\\u{a}next',
  );

  assert.equal(plain(title), title);
});

test('a managed command shows only in its escaped title, not again raw in the detail', () => {
  const request = parseRequest(
    {
      id: 15,
      method: 'item/commandExecution/requestApproval',
      params: { kind: 'humanCommand', command: 'ls \u202e', cwd: '/work' },
    },
    proposals,
  )!;

  assert.equal(request.title, 'ls \\u{202e}');

  assert.deepEqual(JSON.parse(request.detail), {
    kind: 'humanCommand',
    cwd: '/work',
  });
});

test('a managed command approval is marked replayed unless the dispatched turn owns it', () => {
  const replayed = (owns?: (turn: unknown) => boolean) =>
    parseRequest(
      {
        id: 12,
        method: 'item/commandExecution/requestApproval',
        params: {
          kind: 'humanCommand',
          command: 'rm -r out',
          threadId: 'thread',
          turnId: 'turn-2',
        },
      },
      proposals,
      owns,
    )?.replayed;

  assert.equal(replayed(), true);

  assert.equal(
    replayed(() => false),
    true,
  );

  assert.equal(
    replayed((turn) => turn === 'turn-2'),
    undefined,
  );
});

test('a turn belongs to the dispatched one by its root, so an older turn and its subagents do not', () => {
  const dispatched: { turn?: string } = {};
  const roots = new TurnRoots(() => dispatched.turn);
  roots.observe({ id: 'child-of-new', rootTurnId: 'new' });
  roots.observe({ id: 'child-of-old', rootTurnId: 'old' });
  assert.equal(roots.owns('new'), false, 'none is dispatched yet');
  dispatched.turn = 'new';
  assert.equal(roots.owns('new'), true);
  assert.equal(roots.owns('child-of-new'), true);
  assert.equal(roots.owns('child-of-old'), false);
  assert.equal(roots.owns('old'), false);
  assert.equal(roots.owns('unseen'), false);
  assert.equal(roots.owns(undefined), false);
});

const managedAsk = (id: number, threadId: string, turnId: string) => ({
  id,
  method: 'item/commandExecution/requestApproval',
  params: { threadId, turnId, command: 'ls', kind: 'humanCommand' },
});

const openAll = (
  messages: ReturnType<typeof managedAsk>[],
  owns: (turn: unknown) => boolean,
) =>
  new Map(
    messages.map((message) => [
      String(message.id),
      { message, request: parseRequest(message, proposals, owns)! },
    ]),
  );

test('a turn that ends retires its own requests and settles who owns the rest', () => {
  const dispatched = new Set(['parent-turn', 'child-a-turn']);
  const owns = (turn: unknown) => dispatched.has(turn as string);

  const requests = openAll(
    [
      managedAsk(1, 'parent', 'parent-turn'),
      managedAsk(2, 'child-a', 'child-a-turn'),
      managedAsk(3, 'child-b', 'child-b-turn'),
    ],
    owns,
  );

  assert.deepEqual(
    [...requests.values()].map(({ request }) => request.replayed),
    [undefined, undefined, true],
  );

  const events: AgentEvent[] = [];

  settleRequests(
    requests,
    { thread: 'parent', turn: 'parent-turn' },
    () => false,
    (event) => events.push(event),
  );

  assert.deepEqual([...requests.keys()], ['2', '3']);
  assert.equal(events.length, 1);

  assert.partialDeepStrictEqual(events[0], {
    type: 'requests-changed',
    resolved: ['1'],
    updated: [{ id: '2', replayed: true }],
  });

  // the owner is settled, so a repeat changes nothing
  settleRequests(
    requests,
    undefined,
    () => false,
    (event) => events.push(event),
  );

  assert.equal(events.length, 1);
});

test('a request becomes owned, and independent again, as the dispatched turn changes', () => {
  let owner: string | undefined;
  const owns = (turn: unknown) => turn === owner;
  const requests = openAll([managedAsk(1, 'thread', 'turn-1')], owns);
  const events: AgentEvent[] = [];
  const emit = (event: AgentEvent) => events.push(event);
  owner = 'turn-1';
  settleRequests(requests, undefined, owns, emit);
  owner = undefined;
  settleRequests(requests, undefined, owns, emit);

  assert.deepEqual(
    events.map((event) =>
      event.type === 'requests-changed' ? event.updated[0]?.replayed : 'other',
    ),
    [undefined, true],
  );

  assert.equal(
    events.every(
      (event) =>
        event.type === 'requests-changed' &&
        event.updated[0]?.instance === requests.get('1')!.request.instance,
    ),
    true,
  );
});

test('a turn that retires several requests with no survivor publishes them as one event', () => {
  const requests = openAll(
    [managedAsk(1, 'thread', 'turn'), managedAsk(2, 'thread', 'turn')],
    () => true,
  );

  const events: AgentEvent[] = [];

  settleRequests(
    requests,
    { thread: 'thread', turn: 'turn' },
    () => true,
    (event) => events.push(event),
  );

  assert.deepEqual(events, [
    { type: 'requests-changed', resolved: ['1', '2'], updated: [] },
  ]);

  const rest = openAll([managedAsk(3, 'thread', 'turn')], () => true);

  settleRequests(
    rest,
    true,
    () => true,
    (event) => events.push(event),
  );

  assert.deepEqual(events.at(-1), { type: 'request-resolved', id: '3' });
});

test('a reply Codex did not offer is not sent, and an offered one is sent and resolves its request', () => {
  const sent: unknown[] = [];
  const events: unknown[] = [];
  const rpc = { respond: (...reply: unknown[]) => sent.push(reply) };
  const emit = (event: unknown) => events.push(event);

  const message = {
    id: 13,
    method: 'item/commandExecution/requestApproval',
    params: { kind: 'humanCommand', availableDecisions: ['decline'] },
  };

  const requests = new Map([
    ['13', { message, request: parseRequest(message, proposals)! }],
  ]);

  answerRequest(rpc, requests, '13', { decision: 'accept' }, emit);
  assert.deepEqual([sent, events, requests.size], [[], [], 1]);
  answerRequest(rpc, requests, '13', { decision: 'decline' }, emit);
  assert.deepEqual(sent, [[13, { decision: 'decline' }]]);
  assert.deepEqual(events, [{ type: 'request-resolved', id: '13' }]);
  assert.equal(requests.size, 0);
});

/** what the user sees of a request after every event so far. */
const lastReplayed = (events: AgentEvent[], id: string) =>
  events
    .flatMap((event) =>
      event.type === 'request'
        ? [event.request]
        : event.type === 'requests-changed'
          ? event.updated
          : [],
    )
    .filter((request) => request.id === id)
    .at(-1)?.replayed;

const approval = (id: number, turnId: string, cwd: string) => ({
  id,
  method: 'item/commandExecution/requestApproval',
  params: {
    threadId: 'native-thread',
    turnId,
    itemId: `item-${id}`,
    startedAtMs: 1,
    kind: 'humanCommand',
    command: 'ls',
    cwd,
  },
});

test('a refused dispatch keeps an approval of the older turn that started during it', async () => {
  const { session, cwd, written, emit, events } = await fixture(undefined, {
    mode: 'file-approvals',
    requiredHumanApproval: true,
  });

  try {
    await writeMarker(cwd, 'hold-start');
    const sending = session.send('hold');
    await written('prompt.json');

    const { id } = JSON.parse(
      await readFile(join(cwd, 'prompt.json'), 'utf8'),
    ) as { id: number };

    await emit(turnFrame('older', 'inProgress'), approval(2, 'older', cwd));
    await emit({ id, error: { code: -32602, message: 'refused' } });

    assert.partialDeepStrictEqual(await sending, {
      status: 'failed',
      inputUnsent: true,
    });

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'request-resolved' ||
        (event.type === 'requests-changed' && event.resolved.length > 0)
          ? [event]
          : [],
      ),
      [],
    );

    session.respond('2', { decision: 'cancel' });

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'request-resolved' ? [event.id] : [],
      ),
      ['2'],
    );
  } finally {
    await close(session, cwd);
  }
});

const native = (turnId: string, rootTurnId: string, threadId = 'child') => ({
  method: 'turn/started',
  params: {
    threadId,
    turn: { id: turnId, rootTurnId, items: [], status: 'inProgress' },
  },
});

const childAsk = (id: number, turnId: string, cwd: string) => ({
  ...approval(id, turnId, cwd),
  params: { ...approval(id, turnId, cwd).params, threadId: 'child' },
});

const dispatchReply = (id: number) => ({
  id,
  result: { turn: { id: 'joined', items: [], status: 'inProgress' } },
});

test('a subagent approval is owned by the dispatched turn only when its turn descends from it', async () => {
  const { session, cwd, written, emit, events } = await fixture(undefined, {
    mode: 'file-approvals',
    requiredHumanApproval: true,
  });

  try {
    await writeMarker(cwd, 'hold-start');
    const sending = session.send('hold');
    await written('prompt.json');

    const { id } = JSON.parse(
      await readFile(join(cwd, 'prompt.json'), 'utf8'),
    ) as { id: number };

    await emit(dispatchReply(id));

    await emit(
      native('mine', 'joined'),
      native('earlier', 'old-root'),
      childAsk(1, 'mine', cwd),
      childAsk(2, 'earlier', cwd),
    );

    assert.deepEqual(
      ['1', '2'].map((request) => lastReplayed(events, request)),
      [undefined, true],
    );

    await emit(turnFrame('joined'));
    await sending;

    // the turn that owned it is gone
    assert.deepEqual(
      ['1', '2'].map((request) => lastReplayed(events, request)),
      [true, true],
    );
  } finally {
    await close(session, cwd);
  }
});

test('a child turn start publishes after the approvals it owns have been reconciled', async () => {
  const { session, cwd, written, emit, events } = await fixture(undefined, {
    mode: 'file-approvals',
    requiredHumanApproval: true,
  });

  try {
    await writeMarker(cwd, 'hold-start');
    const sending = session.send('hold');
    await written('prompt.json');

    const { id } = JSON.parse(
      await readFile(join(cwd, 'prompt.json'), 'utf8'),
    ) as { id: number };

    await emit(dispatchReply(id));
    // the approval arrives before the turn it belongs to names its root
    await emit(childAsk(1, 'mine', cwd));
    assert.equal(lastReplayed(events, '1'), true);
    const seen = events.length;
    await emit(native('mine', 'joined'));
    const types = events.slice(seen).map((event) => event.type);
    assert.ok(types.includes('requests-changed'), types.join());
    assert.ok(types.includes('subagent'), types.join());

    assert.ok(
      types.indexOf('requests-changed') < types.indexOf('subagent'),
      types.join(),
    );

    assert.equal(lastReplayed(events, '1'), undefined);
    await emit(turnFrame('joined'));
    await sending;
  } finally {
    await close(session, cwd);
  }
});

test('an answer to a replayed approval reports its native turn running until that turn ends', async () => {
  const { session, cwd, emit, events, received } = await fixture(undefined, {
    mode: 'file-approvals',
    requiredHumanApproval: true,
  });

  try {
    await emit(approval(1, 'old', cwd), approval(2, 'older', cwd));
    await received((event) => event.type === 'request');

    const sequence = () =>
      events.flatMap((event) =>
        event.type === 'running'
          ? [`running ${event.running} ${event.run ?? ''}`.trim()]
          : event.type === 'request-resolved'
            ? [`resolved ${event.id}`]
            : [],
      );

    assert.deepEqual(sequence(), []);
    // a refusal lets Codex run the turn on as well
    session.respond('1', { decision: 'decline' });
    session.respond('2', { decision: 'cancel' });
    assert.deepEqual(sequence(), ['running true', 'resolved 1', 'resolved 2']);
    await emit(turnFrame('old', 'completed'));
    assert.deepEqual(sequence().slice(3), []);
    await emit(turnFrame('older', 'interrupted'));
    // one of the turns that ran did not finish
    assert.deepEqual(sequence().slice(3), ['running false unfinished']);
  } finally {
    await close(session, cwd);
  }
});

for (const [status, run] of [
  ['completed', 'completed'],
  ['failed', 'unfinished'],
] as const)
  test(`a resumed native turn that ${status} ends its run as ${run}`, async () => {
    const { session, cwd, emit, events, received } = await fixture(undefined, {
      mode: 'file-approvals',
      requiredHumanApproval: true,
    });

    try {
      await emit(approval(1, 'old', cwd));
      await received((event) => event.type === 'request');
      session.respond('1', { decision: 'decline' });
      await emit(turnFrame('old', status));

      assert.deepEqual(
        events.flatMap((event) => (event.type === 'running' ? [event] : [])),
        [
          { type: 'running', running: true },
          { type: 'running', running: false, run },
        ],
      );
    } finally {
      await close(session, cwd);
    }
  });

test('a turn that ends before its dispatch reply never leaves a subagent approval marked owned', async () => {
  const { session, cwd, written, emit, events } = await fixture(undefined, {
    mode: 'file-approvals',
    requiredHumanApproval: true,
  });

  try {
    await writeMarker(cwd, 'hold-start');
    const sending = session.send('hold');
    await written('prompt.json');

    const { id } = JSON.parse(
      await readFile(join(cwd, 'prompt.json'), 'utf8'),
    ) as { id: number };

    await emit(
      native('mine', 'joined'),
      approval(1, 'joined', cwd),
      childAsk(2, 'mine', cwd),
      turnFrame('joined'),
    );

    await emit(dispatchReply(id));
    await sending;

    assert.deepEqual(
      events
        .flatMap((event) =>
          event.type === 'requests-changed' || event.type === 'request'
            ? [event.type === 'request' ? [event.request] : event.updated]
            : [],
        )
        .flat()
        .filter((request) => request.id === '2' && !request.replayed),
      [],
    );
  } finally {
    await close(session, cwd);
  }
});

test('a shell command settles only on the turn that ran its item, whatever other turns start or end first', async () => {
  const { session, cwd, written, emit } = await fixture(undefined, {
    mode: 'file-approvals',
  });

  try {
    await writeMarker(cwd, 'hold-start');
    let settled = false;
    const shell = session.shell('hold');
    void shell.then(() => (settled = true));
    await written('shell.json');

    // an older turn starts and ends before the command's own turn exists
    await emit(
      turnFrame('older', 'inProgress'),
      turnFrame('older', 'interrupted'),
    );

    assert.equal(settled, false);

    await emit(
      turnFrame('turn-shell', 'inProgress'),
      {
        method: 'item/started',
        params: {
          threadId: 'native-thread',
          turnId: 'turn-shell',
          startedAtMs: 1,
          item: {
            type: 'commandExecution',
            id: 'shell-1',
            command: "/bin/zsh -lc 'hold'",
            source: 'userShell',
            cwd,
            status: 'inProgress',
            commandActions: [{ type: 'unknown', command: 'hold' }],
          },
        },
      },
      turnFrame('older', 'interrupted'),
    );

    assert.equal(settled, false);
    await emit(turnFrame('turn-shell'));
    assert.equal((await shell).status, 'completed');
  } finally {
    await close(session, cwd);
  }
});

const failure = (turnId: string, message: string) => ({
  method: 'error',
  params: {
    threadId: 'native-thread',
    turnId,
    willRetry: false,
    error: { message },
  },
});

const failed = (turnId: string, message: string) => ({
  method: 'turn/completed',
  params: {
    threadId: 'native-thread',
    turn: { id: turnId, items: [], status: 'failed', error: { message } },
  },
});

const posted = (events: AgentEvent[]) =>
  events.flatMap((event) =>
    event.type === 'notice' && !event.text.startsWith('fixture barrier')
      ? [event.text]
      : [],
  );

for (const reply of ['before', 'after'])
  test(`an error of another turn is posted once, and the dispatched turn's own is left to its result (reply ${reply} the errors)`, async () => {
    const { session, cwd, written, emit, events } = await fixture(undefined, {
      mode: 'file-approvals',
    });

    try {
      await writeMarker(cwd, 'hold-start');
      const sending = session.send('hold');
      await written('prompt.json');

      const { id } = JSON.parse(
        await readFile(join(cwd, 'prompt.json'), 'utf8'),
      ) as { id: number };

      if (reply === 'before') await emit(dispatchReply(id));

      await emit(
        failure('older', 'older failed'),
        failure('joined', 'own'),
        failed('older', 'older failed'),
        failed('other', 'other failed'),
      );

      if (reply === 'after') {
        assert.deepEqual(posted(events), []);
        await emit(dispatchReply(id));
      }

      assert.deepEqual(posted(events), ['older failed', 'other failed']);
      await emit(failed('joined', 'own'));

      assert.partialDeepStrictEqual(await sending, {
        status: 'failed',
        error: 'own',
      });

      assert.deepEqual(posted(events), ['older failed', 'other failed']);
    } finally {
      await close(session, cwd);
    }
  });

test('a turn being prepared owns no replayed approval and survives the replayed turn ending, and the dispatched turn owns what it asks', async () => {
  const { session, cwd, events, emit, written } = await fixture(undefined, {
    mode: 'file-approvals',
    requiredHumanApproval: true,
  });

  const preparing = Promise.withResolvers<void>();
  const context = Promise.withResolvers<string>();

  const replayed = (id: number) =>
    events.flatMap((event) =>
      event.type === 'request' && event.request.id === String(id)
        ? [event.request.replayed]
        : [],
    );

  try {
    let asked = false;

    const sending = session.send('hold', {
      // one rebuild holds the send between its turn and `turn/start`
      refreshContext() {
        if (asked) return undefined;

        asked = true;
        preparing.resolve();

        return context.promise;
      },
    });

    await preparing.promise;

    const output = (turnId: string) => [
      {
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'native-thread',
          turnId,
          itemId: turnId + '-delta',
          delta: turnId + ' delta',
        },
      },
      {
        method: 'item/completed',
        params: {
          threadId: 'native-thread',
          turnId,
          completedAtMs: 1,
          item: {
            type: 'agentMessage',
            id: turnId + '-message',
            text: turnId + ' message',
          },
        },
      },
    ];

    await emit(...output('turn-0'));
    await emit(approval(21, 'turn-0', cwd));
    assert.deepEqual(replayed(21), [true]);
    session.respond('21', { decision: 'cancel' });
    // Codex's cancel ends the replayed turn, which must not end the one being prepared
    await emit(turnFrame('turn-0', 'interrupted'));
    context.resolve('');
    await written('prompt.json');
    await emit(approval(22, 'turn-1', cwd));
    assert.deepEqual(replayed(22), [undefined]);
    await emit(...output('late'), ...output('turn-1'), turnFrame());
    assert.equal((await sending).text, 'turn-1 delta\n\nturn-1 message');
  } finally {
    await close(session, cwd);
  }
});

for (const order of [
  'older first',
  'joined first',
  'before reply',
  'after reply',
])
  test(`only the dispatched send supplies the result (${order})`, async () => {
    let interrupts = 0;

    const { session, cwd, written, emit, events } = await fixture(undefined, {
      mode: 'file-approvals',
      requiredHumanApproval: true,
      onClient({ method }) {
        if (method === 'turn/interrupt') interrupts++;
      },
    });

    try {
      await writeMarker(cwd, 'hold-start');
      const sending = session.send('hold');
      await written('prompt.json');

      const { id } = JSON.parse(
        await readFile(join(cwd, 'prompt.json'), 'utf8'),
      ) as { id: number };

      const reply = {
        id,
        result: { turn: { id: 'joined', items: [], status: 'inProgress' } },
      };

      const output = {
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'native-thread',
          turnId: 'joined',
          itemId: 'answer',
          delta: 'current',
        },
      };

      const older = turnFrame('older', 'interrupted');
      const done = turnFrame('joined');

      if (order === 'older first' || order === 'joined first') {
        const stopping = session.interrupt();
        await emit(turnFrame('joined', 'inProgress'));

        await emit(
          {
            ...output,
            params: { ...output.params, turnId: 'older', delta: 'old' },
          },
          output,
          ...(order === 'older first' ? [older, done] : [done, older]),
        );

        await emit(reply);
        await stopping;
        assert.equal(interrupts, 0);
      } else {
        if (order === 'after reply') await emit(reply);
        else
          await emit({
            method: 'turn/started',
            params: {
              threadId: 'native-thread',
              turn: { id: 'older', items: [], status: 'inProgress' },
            },
          });

        await emit(
          approval(1, 'joined', cwd),
          approval(2, 'older', cwd),
          older,
        );

        assert.deepEqual(
          events.flatMap((event) =>
            event.type === 'request-resolved' ? [event.id] : [],
          ),
          ['2'],
        );

        // an approval seen before its turn is known is independent until the reply names that turn
        assert.equal(
          lastReplayed(events, '1'),
          order === 'before reply' ? true : undefined,
        );

        if (order === 'before reply') await emit(reply);

        assert.equal(lastReplayed(events, '1'), undefined);
        await emit(output, done);
      }

      assert.partialDeepStrictEqual(await sending, {
        status: 'completed',
        text: 'current',
      });
    } finally {
      await close(session, cwd);
    }
  });
