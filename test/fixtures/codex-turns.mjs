import process from 'node:process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { marker } from './native-markers.mjs';
import { setInterval } from 'node:timers';

/** a schema-valid reroute of the main thread's first turn. */
export function firstTurnReroute(notify, fromModel, toModel) {
  notify('model/rerouted', {
    threadId: 'native-thread',
    turnId: 'turn-1',
    fromModel,
    toModel,
    reason: 'highRiskCyberActivity',
  });
}

/** a fork's total starts at its parent's, so only `last` is the answer's own. */
export function answerUsage(notify) {
  notify('thread/tokenUsage/updated', {
    threadId: 'answer-thread',
    turnId: 'turn-1',
    tokenUsage: {
      total: {
        totalTokens: 21300,
        inputTokens: 21000,
        cachedInputTokens: 16000,
        cacheWriteInputTokens: 0,
        outputTokens: 300,
        reasoningOutputTokens: 120,
      },
      last: {
        totalTokens: 1300,
        inputTokens: 1250,
        cachedInputTokens: 1000,
        cacheWriteInputTokens: 0,
        outputTokens: 50,
        reasoningOutputTokens: 20,
      },
      modelContextWindow: 256000,
    },
  });
}

export function exitFamiliar(process, mode, threadId) {
  const completion = {
    'late-turn-status': 'inProgress',
    'late-unknown-status': 'unknown',
    'late-turn-failure': 'failed',
  }[mode];

  let frame;

  if (mode === 'late-envelope') frame = {};
  else if (mode === 'late-summary')
    frame = {
      method: 'turn/completed',
      params: {
        threadId,
        turn: {
          id: 'turn-1',
          status: 'completed',
          error: null,
          items: [summary('A different answer.', 'final_answer')],
        },
      },
    };
  else if (mode === 'late-answer')
    frame = {
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'turn-1',
        item: summary('A different answer.', 'final_answer'),
      },
    };
  else if (mode === 'late-retyped-answer')
    frame = {
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'turn-1',
        item: {
          type: 'reasoning',
          id: 'review-report',
          summary: [],
          content: [],
        },
      },
    };
  else if (mode === 'late-error')
    frame = {
      method: 'error',
      params: {
        threadId,
        turnId: 'turn-1',
        error: { message: 'Native late error.' },
        willRetry: false,
      },
    };
  else if (mode === 'late-turn-start')
    frame = { method: 'turn/started', params: { threadId } };
  else if (mode === 'late-no-start-status' || mode === 'late-turn-restarted')
    frame = {
      method: 'turn/started',
      params: {
        threadId,
        turn: {
          id: 'turn-1',
          ...(mode === 'late-turn-restarted' && { status: 'inProgress' }),
        },
      },
    };
  else if (completion)
    frame = {
      method: 'turn/completed',
      params: {
        threadId,
        turn: {
          id: 'turn-1',
          status: completion,
          ...(completion === 'failed' && {
            error: { message: 'Native late failure.' },
          }),
        },
      },
    };
  else if (
    [
      'late-message',
      'late-empty-thread',
      'late-empty-turn',
      'late-empty-message',
    ].includes(mode)
  )
    frame = {
      method: 'item/completed',
      params: {
        threadId: mode === 'late-empty-thread' ? '' : threadId,
        turnId: mode === 'late-empty-turn' ? '' : 'turn-1',
        item: {
          type: 'agentMessage',
          id: mode === 'late-empty-message' ? '' : 'late',
          phase: 'final_answer',
          ...(mode !== 'late-message' && { text: 'A later answer.' }),
        },
      },
    };

  if (frame)
    process.stdout.write(JSON.stringify(frame) + '\n', () => process.exit());
  else process.exit();
}

function reviewEnvelope(mode, threadId) {
  if (mode === 'bad-envelope') return {};

  if (mode === 'fractional-id') return { id: 1.5, result: null };

  if (mode === 'different-turn-completion' || mode === 'bad-start-reply')
    return {
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-1', status: 'inProgress' } },
    };

  if (mode === 'start-notification-error')
    return {
      method: 'turn/started',
      params: {
        threadId,
        turn: {
          id: 'turn-1',
          status: 'inProgress',
          error: { message: 'Native start error.' },
        },
      },
    };

  if (mode === 'mixed-envelope' || mode === 'mixed-error')
    return {
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-1' } },
      ...(mode === 'mixed-error'
        ? { error: { code: -32603, message: 'Fixture error.' } }
        : { result: null }),
    };
}

/** the completion summary each mode sends after the review answer. */
const summaries = {
  'summary-mismatch': () => [summary('A different answer.', 'final_answer')],
  'malformed-summary': () => [{ type: 'agentMessage', phase: 'final_answer' }],
  'explicit-then-legacy-summary': () => [
    summary('Follow-up.', null, 'later-legacy'),
  ],
  'reused-summary-id': () => [summary('Follow-up.', null)],
  'extra-summary-item': (text) => [
    summary(text, 'final_answer'),
    summary(text, 'final_answer'),
  ],
};

function summary(text, phase, id = 'review-report') {
  return { type: 'agentMessage', id, text, phase };
}

/** the retry flag on the error each mode sends before completion. */
const retries = {
  'error-before-completion': false,
  'string-retry': 'false',
  'retry-then-completion': true,
};

/** the thread's findings server, the one MCP server its config gives an endpoint, as its name and table. */
function findingsServer(file) {
  if (!existsSync(file('connect.json'))) return;

  const servers = JSON.parse(readFileSync(file('connect.json'), 'utf8')).params
    .config?.mcp_servers;

  return Object.entries(servers ?? {}).find(([, table]) => table.http_headers);
}

/** the MCP servers Codex lists, where a findings server names the endpoint the thread's config gave it. */
export function mcpStatuses(file) {
  if (!existsSync(file('answer-tools.json'))) return [];

  const witch = findingsServer(file)?.[1];

  return JSON.parse(readFileSync(file('answer-tools.json'), 'utf8')).map(
    (server) =>
      server.httpUrl === 'findings'
        ? { ...server, httpUrl: witch?.url }
        : server,
  );
}

/** whether the findings call at this index lost its reply, as the marker lists, or every call when it is empty. */
const lost = (file, index) => {
  if (!existsSync(file('review-tool-lost.txt'))) return false;

  const listed = readFileSync(file('review-tool-lost.txt'), 'utf8').trim();

  return !listed || listed.split(',').includes(String(index));
};

/** a review thread whose config names the findings server calls it, with the item events Codex sends around each call. */
async function callCodexFindings(notify, file) {
  const [name, server] = findingsServer(file) ?? [];

  if (!server || !existsSync(file('review-tool-calls.json'))) return;

  const calls = JSON.parse(
    readFileSync(file('review-tool-calls.json'), 'utf8'),
  );

  for (const [index, input] of calls.entries()) {
    const item = {
      type: 'mcpToolCall',
      id: `report-${index}`,
      server: name,
      tool: 'report_findings',
      arguments: input,
    };

    const event = (method, more) =>
      notify(method, {
        threadId: 'native-thread',
        turnId: 'turn-1',
        item: { ...item, ...more },
      });

    event('item/started', { status: 'inProgress' });

    const response = await globalThis.fetch(server.url, {
      method: 'POST',
      headers: { ...server.http_headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: index,
        method: 'tools/call',
        params: { name: 'report_findings', arguments: input },
      }),
    });

    const text = await response.text();
    appendFileSync(file('tool-replies.jsonl'), `${text}\n`);

    // a rejected call completes too, with the reason in place of the acknowledgement
    event(
      'item/completed',
      lost(file, index)
        ? { status: 'failed', result: null }
        : {
            status: 'completed',
            result: { content: JSON.parse(text).result.content },
          },
    );
  }
}

/** a plan review's answer and completion, with the fault its mode names. */
export async function reviewAnswer(context) {
  const { mode, threadId, text, notify, send, finish, file } = context;
  await callCodexFindings(notify, file);
  const fault = reviewEnvelope(mode, threadId);

  if (fault) send(fault);

  if (mode === 'unknown-request')
    send({
      id: 'review-unsupported',
      method: 'review/unknown',
      params: {},
    });

  if (mode === 'partial-and-final')
    notify('item/completed', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id: 'partial-answer',
        phase: 'partial_answer',
        text: 'Still reviewing.',
      },
    });

  if (mode === 'reroute-before-answer')
    notify('model/rerouted', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      toModel: 'later-model',
    });

  if (mode === 'different-turn-reroute' || mode === 'missing-turn-reroute')
    notify('model/rerouted', {
      threadId: 'native-thread',
      ...(mode === 'different-turn-reroute' && { turnId: 'older-turn' }),
      toModel: 'later-model',
    });

  if (mode === 'different-turn-completion')
    notify('turn/completed', {
      threadId: 'native-thread',
      turn: { id: 'older-turn', status: 'completed', error: null, items: [] },
    });

  notify(mode === 'started-only' ? 'item/started' : 'item/completed', {
    ...(mode !== 'missing-thread' && { threadId: 'native-thread' }),
    turnId: mode === 'different-turn' ? 'older-turn' : 'turn-1',
    item: {
      type: 'agentMessage',
      id: 'review-report',
      text,
      phase: mode.startsWith('legacy-')
        ? null
        : mode === 'partial-only'
          ? 'partial_answer'
          : mode === 'commentary-only'
            ? 'commentary'
            : 'final_answer',
      ...(mode === 'malformed-question' && {
        questions: [{ options: [123] }],
      }),
    },
  });

  if (mode === 'settings-after-answer')
    for (const frame of JSON.parse(readFileSync(file('frames.json'), 'utf8')))
      notify(frame.method, frame.params);

  const kill = process.env.WITCH_TEST_CODEX_KILL;

  if (kill === 'before completion')
    return process.stdout.write('', () => process.kill(process.pid, 'SIGKILL'));

  if (kill === 'after completion') {
    process.removeAllListeners('SIGTERM');
    process.on('SIGTERM', () => writeFileSync(file('term'), 'received'));
    // keep the process alive after stdin closes so the wrapper has to escalate.
    setInterval(() => {}, 1000);
  }

  if (mode === 'model-after-answer')
    firstTurnReroute(notify, 'model-a', 'later-model');
  else if (mode === 'no-model') firstTurnReroute(notify, '', 'model-a');

  if (
    mode === 'explicit-then-legacy' ||
    mode === 'explicit-then-legacy-summary'
  )
    notify('item/completed', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id: 'later-legacy',
        phase: null,
        text: 'Follow-up.',
      },
    });

  if (mode === 'legacy-then-blank')
    notify('item/completed', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id: 'blank-legacy',
        phase: null,
        text: '  ',
      },
    });

  if (mode === 'bad-notification')
    notify('item/completed', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: { type: 'agentMessage' },
    });

  if (mode === 'bad-final')
    notify('item/completed', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id: 'bad-final',
        phase: 'final_answer',
      },
    });

  if (mode === 'bad-reroute')
    notify('model/rerouted', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      toModel: null,
    });

  if (mode === 'empty-completed-thread' || mode === 'empty-completed-turn')
    notify('turn/completed', {
      threadId: mode === 'empty-completed-thread' ? '' : 'native-thread',
      turn: {
        id: mode === 'empty-completed-turn' ? '' : 'turn-1',
        status: 'completed',
        error: null,
        items: [],
      },
    });
  else if (mode === 'turn-error') finish('completed', { message: mode });
  else if (Object.hasOwn(summaries, mode))
    notify('turn/completed', {
      threadId: 'native-thread',
      turn: {
        id: 'turn-1',
        status: 'completed',
        error: null,
        items: summaries[mode](text),
      },
    });
  else {
    if (Object.hasOwn(retries, mode))
      notify('error', {
        threadId: 'native-thread',
        turnId: 'turn-1',
        error: { message: 'Native final error.' },
        willRetry: retries[mode],
      });

    finish('completed');
  }
}

export function dispatchReply(mode) {
  return {
    turn: {
      id: 'turn-1',
      status:
        mode === 'missing-start-status'
          ? undefined
          : mode === 'failed-start-status'
            ? 'failed'
            : 'inProgress',
    },
  };
}

function exitWhenIdle(context) {
  const { finish, process } = context;
  finish('completed');
  process.stdout.write('', () => process.exit(1));
}

export function refreshOnExit(context, complete) {
  process.removeAllListeners('SIGTERM');
  process.stdin.pause();
  closeSync(0);
  setInterval(() => {}, 1000);
  // deliver both frames before the wrapper can start closing the session.
  process.stdout.cork();
  complete();
  context.notify('skills/changed', {});
  process.stdout.uncork();
}

function exitAfterAnswer({ notify, finish }, request, prompt) {
  process.removeAllListeners('SIGTERM');

  if (prompt === 'self kill on stop')
    process.on('SIGTERM', () => process.kill(process.pid, 'SIGKILL'));
  else if (prompt === 'ignore SIGTERM') process.on('SIGTERM', () => {});

  setInterval(() => {}, 1000);

  notify('item/completed', {
    item: { type: 'agentMessage', id: 'message-1', text: 'Stopped late.' },
  });

  if (prompt === 'RPC failure after completion') {
    // send the bad frame with the completion before the wrapper can shut down the fixture.
    process.stdout.cork();
    finish('completed');
    process.stdout.write('invalid JSON\n');
    process.stdout.uncork();
  } else finish('completed');
}

function repeatedCommand({ notify, finish, file }) {
  const line = readFileSync(file('marker'), 'utf8');
  const turn = { threadId: 'native-thread', turnId: 'turn-1' };

  const item = {
    type: 'commandExecution',
    id: 'nested',
    command: 'nested wrapper',
    cwd: process.cwd(),
    processId: null,
    source: 'unifiedExecStartup',
    status: 'inProgress',
    commandActions: [],
  };

  for (const delta of [line.slice(0, 19), line.slice(19)]) {
    notify('item/started', { ...turn, item });

    notify('item/commandExecution/outputDelta', {
      ...turn,
      itemId: item.id,
      delta,
    });
  }

  finish('completed');
}

function addSkill(context) {
  const { run, notify, finish } = context;
  run.skillAdded = true;
  notify('skills/changed', {});
  finish('completed');
}

function usage(context) {
  const { notify, window, finish } = context;

  const tokens = (threadId, totalTokens) =>
    notify('thread/tokenUsage/updated', {
      threadId,
      turnId: 'turn-1',
      tokenUsage: {
        total: { totalTokens: 900000 },
        last: { totalTokens },
        modelContextWindow: 256000,
      },
    });

  tokens('native-thread', 64000);
  tokens('subagent-thread', 200000);

  const diff = (body, turnId = 'turn-1', threadId = 'native-thread') =>
    notify('turn/diff/updated', {
      threadId,
      turnId,
      diff: body
        ? `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n${body}`
        : '',
    });

  const first = ' kept\n-old\n+one\n+++ added\n';

  const second =
    '+two\ndiff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n';

  diff('+one\n');
  // the turn's diff grows, and a content line can start like a header
  diff(first);
  // a later turn adds to the total, its second file's headers do not, and another thread's turn does not
  diff(second, 'turn-2');
  diff('+three\n+four\n-five\n', 'subagent-turn', 'subagent-thread');
  diff('+one\n');
  diff('', 'turn-2');
  diff('');
  diff(first);
  diff(second, 'turn-2');
  diff(second, 'turn-2');

  const limits = (limitId, primary) =>
    notify('account/rateLimits/updated', {
      rateLimits: { limitId, primary, secondary: null },
    });

  limits('codex', window(15, 300, 2000000100));
  limits('other', window(99, 300, 2000000100));
  finish('completed');
}

function familiarWork(context) {
  const { notify, process, join, finish } = context;

  const item = (method, threadId, fields) =>
    notify(method, {
      threadId,
      turnId: `${threadId}-turn`,
      item: fields,
    });

  notify('turn/started', {
    threadId: 'worker-thread',
    turn: { id: 'worker-thread-turn', status: 'inProgress' },
  });

  // its prompt and its thinking are no tool calls
  item('item/started', 'worker-thread', {
    type: 'userMessage',
    id: 'w-0',
    content: [],
  });

  const thinking = {
    type: 'reasoning',
    id: 'w-r',
    summary: [],
    content: [],
  };

  item('item/started', 'worker-thread', thinking);
  item('item/completed', 'worker-thread', thinking);

  const command = {
    type: 'commandExecution',
    id: 'w-1',
    command: 'pnpm test',
    cwd: process.cwd(),
  };

  item('item/started', 'worker-thread', command);

  item('item/completed', 'worker-thread', {
    ...command,
    status: 'completed',
  });

  item('item/started', 'worker-thread', {
    type: 'collabAgentToolCall',
    id: 'w-c',
    tool: 'spawnAgent',
    senderThreadId: 'worker-thread',
    receiverThreadIds: [],
    prompt: 'Check the docs',
    agentsStates: {},
    status: 'inProgress',
  });

  item('item/started', 'worker-thread', {
    type: 'imageView',
    id: 'w-2',
    path: join(process.cwd(), 'a.png'),
  });

  const message = { type: 'agentMessage', id: 'w-3', text: '' };
  item('item/started', 'worker-thread', message);
  item('item/completed', 'worker-thread', { ...message, text: 'Done.' });
  // a thread that never started a turn here is no familiar
  item('item/started', 'ghost-thread', { ...command, id: 'g-1' });

  notify('turn/completed', {
    threadId: 'worker-thread',
    turn: { id: 'worker-thread-turn', status: 'completed' },
  });

  // the finished thread is sent more input
  notify('turn/started', {
    threadId: 'worker-thread',
    turn: { id: 'worker-thread-turn-2', status: 'inProgress' },
  });

  // and starts again before that turn's last item and end arrive
  notify('turn/started', {
    threadId: 'worker-thread',
    turn: { id: 'worker-thread-turn-3', status: 'inProgress' },
  });

  notify('item/started', {
    threadId: 'worker-thread',
    turnId: 'worker-thread-turn-2',
    item: { ...command, id: 'w-4' },
  });

  notify('turn/completed', {
    threadId: 'worker-thread',
    turn: { id: 'worker-thread-turn-2', status: 'completed' },
  });

  finish('completed');
}

function familiars(context) {
  const { notify, send, process, run, finish } = context;

  const turn = (method, threadId, status) =>
    notify(method, { threadId, turn: { id: `${threadId}-turn`, status } });

  send({
    id: 95,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'child-thread',
      turnId: 'child-thread-turn',
      itemId: 'child-tool',
      command: 'ls',
      cwd: process.cwd(),
    },
  });

  notify('serverRequest/resolved', {
    threadId: 'child-thread',
    requestId: 95,
  });

  turn('turn/started', 'child-thread', 'inProgress');

  notify('item/agentMessage/delta', {
    threadId: 'child-thread',
    turnId: 'child-thread-turn',
    itemId: 'child-message',
    delta: 'Child text.',
  });

  notify('model/rerouted', {
    threadId: 'child-thread',
    turnId: 'child-thread-turn',
    fromModel: run.model,
    toModel: 'model-child',
    reason: 'highRiskCyberActivity',
  });

  turn('turn/started', 'grandchild-thread', 'inProgress');
  turn('turn/completed', 'grandchild-thread', 'interrupted');
  turn('turn/started', 'failed-thread', 'inProgress');
  turn('turn/completed', 'failed-thread', 'failed');
  turn('turn/started', 'done-thread', 'inProgress');
  turn('turn/completed', 'done-thread', 'completed');
  turn('turn/completed', 'child-thread', 'completed');
  // the finished child is sent more input
  turn('turn/started', 'child-thread', 'inProgress');
  notify('turn/completed', { threadId: 'stray-thread', turn: null });

  notify('item/agentMessage/delta', {
    threadId: 'native-thread',
    itemId: 'message-1',
    delta: 'Parent text.',
  });

  finish('completed');
}

function familiarRestart(context) {
  const { notify, finish } = context;

  // the familiars, named by now, are sent more input
  for (const threadId of ['child-thread', 'grandchild-thread'])
    notify('turn/started', {
      threadId,
      turn: { id: `${threadId}-turn-2`, status: 'inProgress' },
    });

  finish('completed');
}

function malformed(context) {
  const { notify, finish } = context;

  for (let count = 0; count < 2; count++)
    notify('item/agentMessage/delta', { itemId: 7, delta: 'bad' });

  finish('completed');
}

function nullTurn(context) {
  const { notify } = context;
  notify('turn/completed', { threadId: 'native-thread', turn: null });
}

function inProgress(context) {
  const { finish } = context;
  finish('inProgress');
}

function failed(context) {
  const { finish } = context;
  finish('failed', { message: 'native failure' });
}

export const codedFailures = {
  policy: ['failed', 'cyberPolicy'],
  disconnect: [
    'failed',
    { responseStreamDisconnected: { httpStatusCode: 502 } },
  ],
  'usage-limit': ['failed', 'usageLimitExceeded'],
  'rate-limit': ['failed', 'rateLimitExceeded'],
  'interrupted usage-limit': ['interrupted', 'usageLimitExceeded'],
};

function codedFailure(context, request, prompt) {
  const { finish } = context;
  const [status, codexErrorInfo] = codedFailures[prompt];

  finish(status, {
    message: 'limit reached',
    codexErrorInfo,
    additionalDetails: null,
  });
}

function reroute(context) {
  const { notify, run, finish } = context;
  firstTurnReroute(notify, run.model, 'model-c');
  finish('completed');
}

function turnText(context) {
  const { notify, finish } = context;

  for (const [itemId, delta] of [
    ['message-z', 'alpha draft'],
    ['message-a', 'bravo'],
    ['message-a', ' tail'],
  ])
    notify('item/agentMessage/delta', { itemId, delta });

  notify('item/completed', {
    item: { type: 'agentMessage', id: 'message-z', text: 'alpha final' },
  });

  notify('item/agentMessage/delta', {
    itemId: 'message-m',
    delta: 'discard',
  });

  notify('item/completed', {
    item: { type: 'agentMessage', id: 'message-m', text: '' },
  });

  finish('completed');
}

function error(context) {
  const { notify, finish } = context;

  const error = (message, additionalDetails = null) => ({
    message,
    codexErrorInfo: null,
    additionalDetails,
  });

  for (const [willRetry, message, details] of [
    [true, 'retry 1/2', 'at capacity\nnow'],
    [true, 'retry 2/2'],
    [false, 'native error'],
  ])
    notify('error', {
      threadId: 'native-thread',
      turnId: 'turn-1',
      willRetry,
      error: error(message, details),
    });

  finish('failed', error('native error'));
}

function tool(context) {
  const { notify, finish } = context;

  const item = {
    type: 'commandExecution',
    id: 'cmd-1',
    command: 'ls',
    cwd: '/elsewhere',
  };

  notify('item/started', {
    item: { type: 'userMessage', id: 'user-1', content: [] },
  });

  const reasoning = {
    type: 'reasoning',
    id: 'reasoning-1',
    summary: [],
    content: [],
  };

  notify('item/started', { item: reasoning });
  notify('item/completed', { item: reasoning });

  notify('item/started', {
    threadId: 'native-thread',
    turnId: 'turn-1',
    item: { ...item, status: 'inProgress', aggregatedOutput: null },
  });

  notify('item/commandExecution/outputDelta', {
    threadId: 'native-thread',
    turnId: 'turn-1',
    itemId: 'cmd-1',
    delta: 'a.md\n',
  });

  notify('item/completed', {
    threadId: 'native-thread',
    turnId: 'turn-1',
    item: { ...item, status: 'completed', aggregatedOutput: 'a.md\n' },
  });

  finish('completed');
}

function toolItems(context) {
  const { join, process, notify, finish } = context;

  for (const item of [
    {
      type: 'fileChange',
      id: 'patch-1',
      changes: [
        {
          path: join(process.cwd(), 'a.md'),
          kind: { type: 'update' },
          diff: '',
        },
        { path: 'b.md', kind: { type: 'add' }, diff: '' },
      ],
      status: 'completed',
    },
    {
      type: 'mcpToolCall',
      id: 'mcp-1',
      server: 'browser',
      tool: 'screenshot',
      arguments: { url: 'https://example.com' },
      extra: 'tool metadata',
      result: {
        content: [
          { type: 'text', text: 'Captured.' },
          {
            type: 'image',
            data: 'iVBORw==',
            mimeType: 'image/png',
            extra: 'image metadata',
          },
          // deliberately invalid image data must remain visible in the tool text
          { type: 'image', data: 42, mimeType: 'image/png' },
          { type: 'text', text: 'Other.', data: 'literal' },
          null,
          [false, 3, 'nested'],
        ],
      },
    },
    {
      type: 'mcpToolCall',
      id: 'mcp-2',
      server: 'files',
      tool: 'read',
      arguments: { path: join(process.cwd(), 'c.txt') },
    },
    {
      type: 'dynamicToolCall',
      id: 'dynamic-1',
      tool: 'read',
      arguments: { path: join(process.cwd(), 'd.txt') },
      status: 'completed',
    },
    { type: 'imageView', id: 'view-1', path: '/shots/a.png' },
    {
      type: 'collabAgentToolCall',
      id: 'collab-1',
      tool: 'spawnAgent',
      senderThreadId: 'thread-1',
      receiverThreadIds: ['worker-thread'],
      prompt: 'Review the diff\nthen report',
      agentsStates: {},
      status: 'completed',
    },
    {
      type: 'collabAgentToolCall',
      id: 'collab-2',
      tool: 'closeAgent',
      senderThreadId: 'thread-1',
      receiverThreadIds: ['worker-thread'],
      prompt: null,
      agentsStates: {},
      status: 'completed',
    },
    {
      type: 'subAgentActivity',
      id: 'activity-1',
      agentThreadId: 'worker-thread',
      agentPath: '/root/worker',
      kind: 'started',
    },
  ])
    notify('item/completed', { item });

  finish('completed');
}

function fileChanges(context) {
  const { join, process, notify, finish } = context;
  const at = (name) => join(process.cwd(), name);

  const patch = {
    type: 'fileChange',
    id: 'patch-1',
    changes: [
      {
        path: at('a.txt'),
        kind: { type: 'update', move_path: null },
        diff: '@@ -3,3 +3,3 @@\n gamma\n-delta\n+DELTA\n epsilon\n',
      },
      {
        path: at('b.txt'),
        kind: { type: 'add' },
        diff: 'new one\nnew two\n',
      },
      {
        path: at('c.txt'),
        kind: { type: 'delete' },
        diff: 'remove me\nsecond line\n',
      },
      {
        path: at('d.txt'),
        kind: { type: 'update', move_path: at('e.txt') },
        diff: `@@ -1 +1 @@\n-x\n+y\n\n\nMoved to: ${at('e.txt')}`,
      },
    ],
  };

  notify('item/started', { item: { ...patch, status: 'inProgress' } });
  notify('item/completed', { item: { ...patch, status: 'completed' } });

  notify('item/completed', {
    item: {
      type: 'fileChange',
      id: 'patch-2',
      changes: [{ path: at('f.txt'), kind: { type: 'add' }, diff: 'f\n' }],
      status: 'declined',
    },
  });

  finish('completed');
}

function unknownRequest(context) {
  const { send } = context;
  send({ id: 92, method: 'item/unknown/request', params: {} });
}

function badRequest(context) {
  const { send } = context;

  send({
    id: 90,
    method: 'item/tool/requestUserInput',
    params: { questions: 'not a list' },
  });
}

function grandchild(context) {
  const { spawn, writeFileSync, file, process } = context;

  const grandchild = spawn('/bin/sleep', ['3'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  writeFileSync(file('grandchild.pid'), String(grandchild.pid));
  process.exit(1);
}

function question(context) {
  const { send } = context;

  send({
    id: 88,
    method: 'item/tool/requestUserInput',
    params: {
      questions: [
        {
          id: 'value',
          header: 'Value',
          question: 'Private value?',
          isOther: false,
          isSecret: true,
          options: null,
        },
      ],
    },
  });
}

async function withdrawn(context) {
  const { send, process, notify, held, finish } = context;

  send({
    id: 93,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'native-thread',
      turnId: 'turn-1',
      itemId: 'tool-1',
      command: 'write withdrawn.txt',
      cwd: process.cwd(),
    },
  });

  notify('serverRequest/resolved', {
    threadId: 'native-thread',
    requestId: 93,
  });

  await held();
  finish('completed');
}

function permissions(context) {
  const { send } = context;

  send({
    id: 91,
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 'native-thread',
      turnId: 'turn-1',
      itemId: 'tool-1',
      permissions: { network: { enabled: true }, fileSystem: null },
    },
  });
}

function fileChange(context) {
  const { send } = context;

  send({
    id: 94,
    method: 'item/fileChange/requestApproval',
    params: {
      threadId: 'native-thread',
      turnId: 'turn-1',
      itemId: 'patch-1',
      reason: 'write a.md',
    },
  });
}

function elicitation(context) {
  const { send } = context;

  send({
    id: 89,
    method: 'mcpServer/elicitation/request',
    params: {
      message: 'Provide a label',
      requestedSchema: {
        type: 'object',
        properties: { label: { type: 'string' } },
      },
    },
  });
}

function mcpFlap(context) {
  const { notify, finish } = context;

  for (const status of ['failed', 'starting', 'failed', 'ready', 'failed'])
    notify('mcpServer/startupStatus/updated', {
      threadId: 'native-thread',
      name: 'flaky',
      status,
      error: 'handshake failed',
      failureReason: null,
    });

  finish('completed');
}

/** a familiar's effort changes, then clears on release, while its turn runs. */
async function effortChanges(context) {
  const { notify, run, held } = context;

  const change = (effort) =>
    notify('thread/settings/updated', {
      threadId: 'native-thread',
      threadSettings: { model: run.model, effort },
    });

  change('high');
  await held();
  change(null);
}

/** sends each frame in frames.json once its `go<index>` file exists, and completes once `go<frame count>` does. */
async function scriptedFrames(context) {
  const { notify, finish, file } = context;
  const frames = JSON.parse(readFileSync(file('frames.json'), 'utf8'));
  const release = (index) => marker(file(`go${index}`));

  for (const [index, frame] of frames.entries()) {
    await release(index);
    notify(frame.method, frame.params);
  }

  await release(frames.length);
  finish('completed');
}

/**
 * a subagent turn withdraws a managed approval and asks another under the same RPC id, which outlives the dispatched
 * turn, which fails when the prompt ends `after failure`; its answer resumes that turn, which then completes unless the answer declined.
 */
function managedApproval({ notify, send, finish }, _request, prompt) {
  notify('turn/started', {
    threadId: 'native-thread',
    turn: { id: 'turn-sub', rootTurnId: 'turn-1', status: 'inProgress' },
  });

  for (const command of ['withdrawn command', 'deploy production']) {
    send({
      id: 78,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-sub',
        itemId: 'managed',
        kind: 'humanCommand',
        command,
        availableDecisions: ['accept', 'decline'],
      },
    });

    if (command === 'withdrawn command')
      notify('serverRequest/resolved', {
        threadId: 'native-thread',
        requestId: 78,
      });
  }

  finish(prompt.endsWith('after failure') ? 'failed' : 'completed');
}

/** records a scripted request's answer or error and returns the `finish` arguments of the turn it ends; a declined managed approval fails its subagent turn. */
export function answered(request, record) {
  if ([78, 88, 89, 91, 94].includes(request.id) && request.result) {
    record(`response-${request.id}.json`, request.result);

    if (request.id !== 78) return ['completed'];

    const { decision } = request.result;

    return [decision === 'accept' ? 'completed' : 'failed', null, 'turn-sub'];
  }

  if ([90, 92].includes(request.id) && request.error) {
    record(`error-${request.id}.json`, request.error);

    return ['completed'];
  }
}

export const turns = {
  'managed approval': managedApproval,
  'managed approval after failure': managedApproval,
  'scripted frames': scriptedFrames,
  'effort changes': effortChanges,
  'exit when idle': exitWhenIdle,
  'refresh on exit': (context) =>
    refreshOnExit(context, () => turnText(context)),
  'self kill on stop': exitAfterAnswer,
  'RPC failure after completion': exitAfterAnswer,
  'exit on SIGTERM': exitAfterAnswer,
  'ignore SIGTERM': exitAfterAnswer,
  'repeated command': repeatedCommand,
  'add skill': addSkill,
  usage,
  'familiar-work': familiarWork,
  familiars,
  'familiar-restart': familiarRestart,
  malformed,
  'null-turn': nullTurn,
  'in-progress': inProgress,
  failed,
  policy: codedFailure,
  disconnect: codedFailure,
  'usage-limit': codedFailure,
  'rate-limit': codedFailure,
  'interrupted usage-limit': codedFailure,
  reroute,
  'turn text': turnText,
  error,
  tool,
  'tool-items': toolItems,
  'file-changes': fileChanges,
  'unknown-request': unknownRequest,
  'bad-request': badRequest,
  grandchild,
  question,
  withdrawn,
  permissions,
  'file change': fileChange,
  elicitation,
  'mcp-flap': mcpFlap,
};

/** the `question-scripted` familiar replays frames.json on its first turn and runs a tool on its follow-up, which publishes its wrapper's progress. */
export function scriptedQuestion(familiar, turn, notify, file) {
  if (familiar !== 'question-scripted') return;

  if (turn === 1)
    for (const frame of JSON.parse(readFileSync(file('frames.json'), 'utf8')))
      notify(frame.method, frame.params);
  else {
    notify('turn/started', {
      threadId: 'native-thread',
      turn: {
        id: `turn-${turn}`,
        items: [],
        itemsView: 'notLoaded',
        status: 'inProgress',
        error: null,
        startedAt: 1,
        completedAt: null,
        durationMs: null,
      },
    });

    notify('item/started', {
      threadId: 'native-thread',
      turnId: `turn-${turn}`,
      item: {
        id: 'follow-up',
        type: 'commandExecution',
        processId: null,
        command: 'cat source.ts',
        cwd: process.cwd(),
        source: 'unifiedExecStartup',
        status: 'inProgress',
        commandActions: [],
      },
    });
  }
}

let turnUpdates = 0;

/**
 * answers the feature list and turn settings updates. `step-switching` turns the native feature on, `feature-pages`
 * lists it on a second page and `feature-fail` refuses the read; `turn-settings-refused` refuses as a model-safety
 * check does, `turn-settings-ended` answers as for an ended turn, `hold-turn-settings` answers after `release`,
 * `turn-restore-refused` refuses every turn update after the first and `thread-settings-refused` refuses the thread
 * update.
 */
export async function modelSettings(request, { reply, reject, file }) {
  if (
    request.method === 'thread/settings/update' &&
    existsSync(file('thread-settings-refused'))
  ) {
    reject(-32600, 'thread settings refused');

    return true;
  }

  if (request.method === 'experimentalFeature/list') {
    if (existsSync(file('feature-fail'))) {
      reject(-32600, 'feature list failed');

      return true;
    }

    const later = existsSync(file('feature-pages')) && !request.params.cursor;

    reply({
      data: later
        ? [{ name: 'other_feature', enabled: true }]
        : [
            {
              name: 'step_model_switching',
              stage: 'underDevelopment',
              enabled: existsSync(file('step-switching')),
              defaultEnabled: false,
            },
          ],
      nextCursor: later ? 'page-2' : null,
    });

    return true;
  }

  if (request.method !== 'turn/settings/update') return false;

  turnUpdates++;

  if (existsSync(file('hold-turn-settings'))) await marker(file('release'));

  if (turnUpdates > 1 && existsSync(file('turn-restore-refused'))) {
    reject(-32600, 'the turn can no longer change');

    return true;
  }

  if (existsSync(file('turn-settings-refused')))
    reject(-32600, 'the destination changes the admitted safety settings');
  else
    reply({
      status: existsSync(file('turn-settings-ended'))
        ? 'targetUnavailable'
        : 'applied',
    });

  return true;
}

/** exit when the fixture's scratch directory disappears after a test times out. */
export function exitWithScratch() {
  setInterval(
    (directory) => existsSync(directory) || process.exit(0),
    1000,
    process.cwd(),
  ).unref();
}

/** a plan review's resend request, any turn after its first, gets review-resend.txt or the first reply again. */
export function resendTurn(threadId, reply, notify, file) {
  if (
    process.env.WITCH_CODEX_FAMILIAR_FIXTURE !== 'plan-review' ||
    readFileSync(file('prompts.jsonl'), 'utf8').trim().split('\n').length < 2
  )
    return false;

  const turn = { id: 'turn-2', status: 'inProgress' };

  const item = {
    type: 'agentMessage',
    id: 'review-resend',
    text: readFileSync(
      file(
        existsSync(file('review-resend.txt'))
          ? 'review-resend.txt'
          : 'review-reply.txt',
      ),
      'utf8',
    ),
    phase: 'final_answer',
  };

  reply({ turn });
  notify('turn/started', { threadId, turn });
  notify('item/completed', { threadId, turnId: turn.id, item });

  notify('turn/completed', {
    threadId,
    turn: { ...turn, status: 'completed', error: null, items: [item] },
  });

  return true;
}
