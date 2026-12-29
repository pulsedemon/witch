import {
  answerUsage,
  codedFailures,
  dispatchReply,
  exitFamiliar,
  refreshOnExit,
  scriptedQuestion,
  firstTurnReroute,
  mcpStatuses,
  reviewAnswer,
  resendTurn,
  turns,
  modelSettings,
  exitWithScratch,
} from './codex-turns.mjs';
import { peerAnswer } from './peer-answer.mjs';
import { discovery, replyOpened } from './codex-permissions.mjs';
import { marker } from './native-markers.mjs';
import { clearInterval, setInterval, setTimeout } from 'node:timers';
import process from 'node:process';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

if (process.argv.includes('debug') && process.argv.includes('models')) {
  process.stdout.write('{"models":[]}\n');
  process.exit(0);
}

const familiar = process.env.WITCH_CODEX_FAMILIAR_FIXTURE;

if (familiar) {
  writeFileSync(
    'launched.json',
    JSON.stringify({
      pid: process.pid,
      argv: process.argv.slice(2),
      mark: process.env.WITCH_JOBS,
    }),
  );

  if (familiar === 'nonzero-close') {
    process.exitCode = 2;
    process.stderr.write('close exit text\n');
  }

  process.on('SIGTERM', () => exitFamiliar(process, reviewMode, mainThreadId));
}

const mode = familiar ? '' : (process.argv[2] ?? '');

if (process.argv.includes('--ignore-term')) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}

let mainThreadId = 'native-thread';
let threadStarts = 0;
const run = { model: 'model-a', skillAdded: false };
let effort = 'low';
const lines = readline.createInterface({ input: process.stdin });
exitWithScratch();
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
let answering = false;
let reviewMode;
let permissionProfile;

const readOnlyReview =
  process.argv.includes('sandbox_mode="read-only"') &&
  process.argv.includes('approval_policy="never"');

/** like Codex, a completed review turn repeats its last final or unphased nonblank message unless the mode drops it. */
const turnSummaries = new Map();

const notify = (method, params) => {
  if (params.threadId === 'native-thread')
    params = {
      ...params,
      threadId: answering ? 'answer-thread' : mainThreadId,
    };
  else if (answering && params.threadId)
    params = { ...params, threadId: 'answer-thread' };

  const key = `${params.threadId}/${params.turnId ?? params.turn?.id}`;
  const { item, turn } = params;

  if (
    method === 'item/completed' &&
    item?.type === 'agentMessage' &&
    (item.phase === 'final_answer' || item.phase == null) &&
    item.text?.trim()
  )
    turnSummaries.set(key, item);

  if (method === 'turn/completed') {
    const summary = turnSummaries.get(key);
    turnSummaries.delete(key);

    if (
      summary &&
      (reviewMode || readOnlyReview) &&
      turn.status === 'completed' &&
      Array.isArray(turn.items) &&
      !turn.items.length &&
      reviewMode !== 'empty-summary'
    )
      params = { ...params, turn: { ...turn, items: [summary] } };
  }

  send({ method, params });
};

const file = (name) => join(process.cwd(), name);

const configuration = () =>
  existsSync(file('config.json'))
    ? JSON.parse(readFileSync(file('config.json'), 'utf8'))
    : {};

// publish atomically so the reader always sees a complete record
const record = (name, value) => {
  writeFileSync(file(`${name}.next`), JSON.stringify(value));
  renameSync(file(`${name}.next`), file(name));
  process.send?.(name);
};

/** a thread opened read-only: an answer, a review launched read-only, or one opened with Witch's review profile. */
const isolated = () =>
  answering ||
  readOnlyReview ||
  permissionProfile?.startsWith('witch-read-only-review-');

const session = () => ({
  thread: { id: answering ? 'answer-thread' : mainThreadId },
  model: run.model,
  cwd: process.cwd(),
  approvalPolicy:
    isolated() &&
    reviewMode !== 'approval-policy' &&
    familiar !== 'ordinary-overrides'
      ? 'never'
      : 'on-request',
  approvalsReviewer: 'user',
  reasoningEffort: effort,
  ...(isolated() &&
    reviewMode !== 'missing-policy' && {
      sandbox: {
        type:
          reviewMode === 'writable-policy' ||
          familiar === 'writable-review' ||
          (answering && mode === 'writable-answer')
            ? 'workspaceWrite'
            : 'readOnly',
        networkAccess: reviewMode === 'network-policy',
      },
    }),
  ...(mode === 'named-profile' ||
  (answering && mode === 'unconfirmed-answer-profile')
    ? { activePermissionProfile: { id: 'owner' } }
    : permissionProfile && reviewMode !== 'missing-profile'
      ? {
          activePermissionProfile: {
            id: reviewMode === 'wrong-profile' ? 'owner' : permissionProfile,
          },
        }
      : {}),
});

const finish = (status, error = null, id = 'turn-1') =>
  notify('turn/completed', {
    threadId: 'native-thread',
    turn: { id, status, error, items: [] },
  });

const held = async () => {
  writeFileSync(file('replied'), 'yes');
  process.send?.('replied');
  await marker(file('release'));
};

// `spell-reads` lists one spell, `a`, which its turns cast by reading its SKILL.md
const spellReads = [mode, familiar].includes('spell-reads');
const spellPath = join(process.cwd(), '.agents', 'skills', 'a', 'SKILL.md');
const skillErrors = mode === 'skill-errors';

if (spellReads) {
  mkdirSync(join(spellPath, '..', 'scripts'), { recursive: true });
  writeFileSync(spellPath, '---\nname: a\ndescription: A\n---\n');
  writeFileSync(join(spellPath, '..', 'scripts', 'run.py'), '');
}

/** a command reading the spell, on `item/started` and `item/completed`, or only the latter when `completedOnly`. */
const readSpell = (threadId, turnId, id, completedOnly = false) => {
  const item = {
    type: 'commandExecution',
    id,
    command: `cat ${spellPath}`,
    cwd: process.cwd(),
    source: 'agent',
    processId: null,
    commandActions: [
      { type: 'read', command: 'cat', name: 'SKILL.md', path: spellPath },
    ],
  };

  if (!completedOnly)
    notify('item/started', {
      threadId,
      turnId,
      item: { ...item, status: 'inProgress' },
    });

  notify('item/completed', {
    threadId,
    turnId,
    item: { ...item, status: 'completed', exitCode: 0 },
  });
};

const spellTurn = (prompt, input, turnId) => {
  if (prompt === 'cast') {
    const message = { type: 'userMessage', id: 'user-1', content: input };

    notify('item/started', {
      threadId: 'native-thread',
      turnId,
      item: message,
    });

    notify('item/completed', {
      threadId: 'native-thread',
      turnId,
      item: message,
    });

    readSpell('native-thread', turnId, 'read-1');
    readSpell('native-thread', turnId, 'read-2');
  } else if (prompt === 'again')
    readSpell('native-thread', turnId, 'read-3', true);
  else if (prompt === 'familiar') {
    const started = (id) =>
      notify('turn/started', {
        threadId: 'child-thread',
        turn: { id, status: 'inProgress' },
      });

    started('child-turn-1');
    readSpell('child-thread', 'child-turn-1', 'child-read-1');
    readSpell('child-thread', 'child-turn-1', 'child-read-2');
    // the child starts again before its last turn's read arrives
    started('child-turn-2');
    readSpell('child-thread', 'child-turn-1', 'child-read-3');
    // a thread that never started a turn here is no familiar
    readSpell('stray-thread', 'stray-turn', 'stray-read');
  } else {
    // a familiar reads once and its nested child twice
    readSpell('native-thread', turnId, 'read-1');

    notify('turn/started', {
      threadId: 'child-thread',
      turn: { id: 'child-turn-1', status: 'inProgress' },
    });

    readSpell('child-thread', 'child-turn-1', 'child-read-1');
    readSpell('child-thread', 'child-turn-1', 'child-read-2');
  }

  notify('turn/completed', {
    threadId: 'native-thread',
    turn: { id: turnId, status: 'completed', error: null, items: [] },
  });
};

let spellTurns = 0;
let lastPrompt = '';
/** a `!` command of `hold` runs until an interrupt or the test's release. */
let shellHeld = false;

const shellItem = (method, command, fields) =>
  notify(method, {
    threadId: 'native-thread',
    turnId: 'turn-shell',
    item: {
      type: 'commandExecution',
      id: 'shell-1',
      command: `/bin/zsh -lc '${command}'`,
      source: 'userShell',
      cwd: process.cwd(),
      ...fields,
    },
  });

const window = (usedPercent, windowDurationMins, resetsAt) => ({
  usedPercent,
  windowDurationMins,
  resetsAt,
});

const skill = (name, fields) => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  enabled: true,
  ...fields,
});

let brewTurn = 0;
let terminalReads = 0;
let threadReads = 0;
let accountReads = 0;
let questionTurn = 0;

const finishQuestion = () => {
  notify('item/completed', {
    threadId: 'native-thread',
    turnId: `turn-${questionTurn}`,
    item: {
      type: 'agentMessage',
      id: `answer-${questionTurn}`,
      text: 'Implemented preview.',
    },
  });

  finish('completed', null, `turn-${questionTurn}`);
};

const reportedTerminals = new Set();

const reportTerminal = (threadId, item) => {
  if (item?.processId) reportedTerminals.add(`${threadId}/${item.processId}`);
};

const waitFor = async (name) => {
  if ((await marker(file(name), file('exit'))) === file('exit'))
    process.exit(1);
};

const scripted = async (name) => {
  await waitFor(name);

  return JSON.parse(readFileSync(file(name), 'utf8'));
};

const deferReply = (kind, index, request) => {
  record(`${kind}-${index}.json`, request);

  void (async () => {
    const response = await scripted(`${kind}-reply-${index}.json`);

    if (kind === 'list' && Array.isArray(response.result?.data))
      for (const item of response.result.data)
        reportTerminal(request.params.threadId, item);

    send({ id: request.id, ...response });
    const replied = `${kind}-replied-${index}`;
    writeFileSync(file(replied), '');
    process.send?.(replied);
  })();
};

const scriptedFrames = [
  'brews',
  'identity',
  'file-approvals',
  'compaction',
  'initial-account',
].includes(mode);

if (scriptedFrames)
  void (async () => {
    for (let index = 1; ; index++) {
      for (const message of await scripted(`events-${index}.json`)) {
        if (
          message.method === 'item/started' &&
          message.params.item?.type === 'commandExecution'
        )
          reportTerminal(message.params.threadId, message.params.item);

        send(message);
      }
    }
  })();

const finishPeerAnswer = () => {
  const context = JSON.parse(readFileSync(file('context.json'), 'utf8'));

  const text = context.items
    .flatMap((item) => item.content.map((part) => part.text))
    .join('\n');

  answerUsage(notify);

  for (const [id, message] of [
    ['commentary', 'Reading requests.'],
    ['final', peerAnswer(text)],
  ])
    notify('item/completed', {
      threadId: 'answer-thread',
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id,
        text: message,
        phase: id === 'final' ? 'final_answer' : 'commentary',
      },
    });

  finish('completed');
};

const context = {
  finish,
  process,
  run,
  notify,
  window,
  join,
  send,
  spawn,
  writeFileSync,
  file,
  held,
};

for await (const line of lines) {
  const request = JSON.parse(line);

  if (answering && request.id === 'answer-approval' && !request.method) {
    record('answer-response.json', request);
    finishPeerAnswer();

    continue;
  }

  if (mode === 'catalog') appendFileSync(file('wire.jsonl'), `${line}\n`);

  if (mode === 'file-approvals' && request.method === undefined) {
    record(`response-${request.id}.json`, request);

    continue;
  }

  const reply = (result) => send({ id: request.id, result });

  const reject = (code, message) =>
    send({ id: request.id, error: { code, message } });

  if (request.method === 'turn/start' && existsSync(file('hold-start'))) {
    record('prompt.json', request);

    continue;
  }

  if (
    request.method === 'turn/interrupt' &&
    existsSync(file('hold-interrupt'))
  ) {
    if (existsSync(file('late-interrupt'))) {
      // stdin can close before SIGTERM reaches the late-response handler.
      const waiting = setInterval(() => {}, 1000);

      process.once('SIGTERM', () => {
        clearInterval(waiting);
        reply({});
        finish('completed');
        finish('completed');
        record('late-response.json', { sent: true });
        process.stdout.end(() => process.exit(0));
      });
    }

    // published after the handler, since an unhandled SIGTERM kills the process even mid-block.
    record('interrupt.json', request);

    continue;
  }

  if (request.method === 'thread/inject_items') {
    record('context.json', request.params);

    if (mode === 'context-error' || mode === 'context-refused')
      reject(mode === 'context-refused' ? -32600 : -32603, 'Context rejected');
    else if (mode === 'context-exit') process.exit(1);
    else if (mode === 'context-held')
      void (async () => {
        await waitFor('release-context');
        reply({});
      })();
    else reply({});

    continue;
  }

  if (request.method === 'turn/start' && mode === 'context-start-error') {
    record('prompt.json', request);

    send({
      id: request.id,
      error: { code: -32603, message: 'Turn response lost' },
    });

    continue;
  }

  if (request.method === 'thread/compact/start') {
    record('compact.json', request.params);
    reply({});
  }

  if (discovery(request, configuration, reply, reject)) continue;

  if (request.method === 'mcpServerStatus/list') {
    reply({ data: mcpStatuses(file), nextCursor: null });

    continue;
  }

  if (request.method === 'initialize') {
    if (mode === 'file-approvals' || familiar)
      record('initialize.json', request.params);

    if (familiar === 'hang-on-init') {
      process.stderr.write('init hang text\n');
      // past the familiar's stall bound, so an ignored abort fails the test instead of hanging it
      setTimeout(() => process.exit(1), 30_000);
      writeFileSync(file('startup-stalled'), '');

      continue;
    }

    if (mode === 'hang-on-init') {
      record('initializing.json', request);
      // bounded, so an ignored abort fails the test instead of hanging it
      setTimeout(() => process.exit(1), 5000);

      continue;
    }

    if (mode === 'exit-on-init' || familiar === 'exit-on-init')
      process.stderr.write('init exit text\n', () => process.exit(1));
    else reply({ userAgent: 'fixture' });
  }

  if (request.method === 'thread/backgroundTerminals/list') {
    if (mode !== 'brews') reply({ data: [], nextCursor: null });
    else deferReply('list', ++terminalReads, request);

    continue;
  }

  if (request.method === 'thread/backgroundTerminals/terminate') {
    const name = 'terminated.jsonl';
    appendFileSync(file(name), `${JSON.stringify(request.params)}\n`);
    process.send?.(name);

    if (existsSync(file('hold-termination')))
      await waitFor('release-termination');

    reply({
      terminated:
        !existsSync(file('terminal-gone')) &&
        reportedTerminals.delete(
          `${request.params.threadId}/${request.params.processId}`,
        ),
    });

    continue;
  }

  if (request.method === 'model/list' && existsSync(file('models-fail'))) {
    send({
      id: request.id,
      error: { code: -32603, message: 'model/list failed' },
    });

    continue;
  }

  if (request.method === 'model/list') {
    const second = request.params.cursor === 'page-2';

    reply({
      data: [
        {
          id: second ? 'model-b' : 'model-a',
          model: second ? 'model-b' : 'model-a',
          displayName: second ? 'B' : 'A',
          description: 'fixture',
          isDefault: existsSync(file('default-second')) ? second : !second,
          supportedReasoningEfforts: [
            { reasoningEffort: second ? 'high' : 'low' },
          ],
        },
        // the scripted ids are hidden too, so a selection reaches their handlers
        ...(second && request.params.includeHidden
          ? ['model-hidden', 'exit', 'held', 'bad-settings', 'parent-next'].map(
              (id) => ({
                id,
                model: id,
                displayName: id,
                description: 'fixture',
                isDefault: false,
                supportedReasoningEfforts: [],
              }),
            )
          : []),
      ],
      nextCursor: second ? null : 'page-2',
    });
  }

  if (spellReads)
    appendFileSync(
      file('methods.jsonl'),
      `${JSON.stringify(request.method)}\n`,
    );

  if (request.method === 'skills/list' && familiar === 'hang-on-skills') {
    setTimeout(() => process.exit(1), 30_000);
    writeFileSync(file('startup-stalled'), '');

    continue;
  }

  if (
    request.method === 'skills/list' &&
    [mode, familiar].includes('skills-fail')
  ) {
    send({
      id: request.id,
      error: { code: -32603, message: 'skills unavailable' },
    });

    continue;
  }

  if (request.method === 'skills/list' && spellReads) {
    reply({
      data: [
        {
          cwd: process.cwd(),
          errors: [],
          skills: [skill('a', { path: spellPath, description: 'A' })],
        },
      ],
    });

    continue;
  }

  if (request.method === 'skills/list') {
    record('skills.json', request);

    if (threadStarts) record('skills-after-start.json', request);

    reply({
      data: [
        {
          cwd: process.cwd(),
          errors: skillErrors
            ? [
                {
                  path: '/skills/broken/SKILL.md',
                  message: 'missing YAML frontmatter delimited by ---',
                },
              ]
            : [],
          skills: [
            skill('review', {
              description: 'review description',
              shortDescription: 'review short',
              interface: { shortDescription: 'review interface' },
            }),
            skill('off', { description: 'disabled', enabled: false }),
            skill('legacy', {
              description: 'legacy description',
              shortDescription: 'legacy short',
            }),
            { ...skill('review', { description: 'duplicate' }), path: '/x' },
            skill('bare', { description: 'bare description' }),
            ...(run.skillAdded
              ? [skill('later', { description: 'added later' })]
              : []),
          ],
        },
      ],
    });
  }

  // the session reads limits once connected, so these arrive after connect as real Codex's do
  if (
    request.method === 'account/rateLimits/read' &&
    [mode, familiar].includes('mcp-failed')
  ) {
    process.stderr.write('rmcp::transport::worker: worker quit with fatal\n');

    for (const [name, status, error, failureReason] of [
      ['unreal', 'starting'],
      ['docs', 'starting'],
      ['docs', 'ready'],
      ['slow', 'cancelled'],
      [
        'unreal',
        'failed',
        'MCP client for `unreal` failed to start: handshake failed',
      ],
      ['auth', 'failed', null, 'reauthenticationRequired'],
    ])
      notify('mcpServer/startupStatus/updated', {
        threadId: 'native-thread',
        name,
        status,
        error: error ?? null,
        failureReason: failureReason ?? null,
      });
  }

  if (request.method === 'account/rateLimits/read') {
    if (reviewMode === 'bad-rpc-error')
      send({
        id: request.id,
        error: { message: 'rate limits need a ChatGPT login' },
      });
    else if (mode === 'no-limits')
      reject(-32600, 'rate limits need a ChatGPT login');
    else if (mode === 'initial-account' || existsSync(file('hold-account')))
      deferReply('account', ++accountReads, request);
    else if (existsSync(file('account-usage.json')))
      reply(JSON.parse(readFileSync(file('account-usage.json'), 'utf8')));
    else
      reply({
        rateLimits: {
          limitId: 'codex',
          primary: window(12, 300, 2000000000),
          secondary:
            mode === 'sparse-limits' ? null : window(40, 10080, 2000500000),
        },
      });
  }

  if (request.method === 'thread/unsubscribe') {
    reply({ status: 'unsubscribed' });

    continue;
  }

  if (request.method === 'thread/resume' && existsSync(file('resume-fail'))) {
    send({
      id: request.id,
      error: { code: -32603, message: 'resume refused' },
    });

    continue;
  }

  if (
    request.method === 'thread/resume' &&
    request.params.threadId !== mainThreadId
  )
    reject(-32600, `no rollout found for thread id ${request.params.threadId}`);

  if (
    request.method === 'thread/start' ||
    request.method === 'thread/fork' ||
    (request.method === 'thread/resume' &&
      request.params.threadId === mainThreadId)
  ) {
    if (request.method === 'thread/start' && ++threadStarts > 1)
      mainThreadId = `native-thread-${threadStarts}`;

    answering = request.params.ephemeral === true;

    reviewMode =
      familiar === 'plan-review'
        ? readFileSync(file('review-mode'), 'utf8')
        : undefined;

    permissionProfile = request.params.permissions;

    if (reviewMode?.startsWith('late-')) setInterval(() => {}, 1000);

    effort = request.params.config?.model_reasoning_effort ?? effort;
    record(answering ? 'answer-connect.json' : 'connect.json', request);

    run.model =
      request.params.model ??
      (request.method === 'thread/start' ? configuration().model : undefined) ??
      (request.method === 'thread/start' && existsSync(file('default-second'))
        ? 'model-b'
        : run.model);

    if (reviewMode === 'no-model') run.model = '';

    if (reviewMode === 'checkout-moved-at-start') {
      renameSync(request.params.cwd, `${request.params.cwd}-native`);
      mkdirSync(request.params.cwd);
    }

    if (mode === 'file-approvals' && existsSync(file('hold-open')))
      await waitFor('release-open');

    replyOpened(request, session());
  }

  if (await modelSettings(request, { reply, reject, file })) continue;

  if (request.method === 'thread/settings/update') {
    if (mode === 'identity') {
      record('settings.json', request);
      reply({});

      continue;
    }

    if (request.params.model === 'exit') process.exit(1);

    const previous = `${run.model}/${effort}`;
    run.model = request.params.model;
    // the server can't clear effort, so an omitted one stays in force
    effort = request.params.effort ?? effort;
    reply({});

    if (run.model === 'held') await held();

    if (`${run.model}/${effort}` !== previous)
      notify('thread/settings/updated', {
        threadId: 'native-thread',
        threadSettings:
          run.model === 'bad-settings'
            ? { model: 5 }
            : { model: run.model, effort },
      });
  }

  if (request.method === 'thread/read') {
    if (mode === 'identity') {
      deferReply('read', ++threadReads, request);

      continue;
    }

    if (request.params.threadId === mainThreadId) {
      reply({
        thread: {
          ...session().thread,
          model: run.model,
          reasoningEffort: effort,
        },
      });

      continue;
    }

    const threads = {
      'child-thread': [
        'native-thread',
        'Euclid',
        'explorer',
        '/root/inspect_config',
      ],
      'grandchild-thread': [
        'child-thread',
        'Hypatia',
        null,
        '/root/inspect_config/check_defaults',
      ],
    };

    const thread = threads[request.params.threadId];

    if (thread) {
      const [parentThreadId, agentNickname, agentRole, agentPath] = thread;

      reply({
        thread: {
          parentThreadId,
          agentNickname,
          agentRole,
          preview: '',
          source: {
            subAgent: {
              thread_spawn: {
                parent_thread_id: parentThreadId,
                depth: parentThreadId === 'native-thread' ? 1 : 2,
                agent_path: agentPath,
                agent_nickname: agentNickname,
                agent_role: agentRole,
              },
            },
          },
        },
      });
    } else
      send({ id: request.id, error: { code: -32600, message: 'no thread' } });
  }

  if (request.method === 'thread/shellCommand') {
    const { command } = request.params;
    record('shell.json', request);

    if (command === 'refuse') {
      send({
        id: request.id,
        error: { code: -32600, message: 'command must not be empty' },
      });

      continue;
    }

    if (command === 'late refusal') {
      const id = request.id;

      notify('turn/started', {
        threadId: 'native-thread',
        turn: { id: 'turn-shell', status: 'inProgress', items: [] },
      });

      shellItem('item/started', command, { status: 'inProgress' });

      shellItem('item/completed', command, {
        status: 'completed',
        exitCode: 0,
        aggregatedOutput: 'finished before refusal',
      });

      finish('completed', null, 'turn-shell');

      notify('error', {
        error: { message: 'shell refusal barrier' },
        willRetry: true,
      });

      void waitFor('release-refusal').then(() =>
        send({ id, error: { code: -32600, message: 'late refusal' } }),
      );

      continue;
    }

    reply({});

    if (command === 'hold' && existsSync(file('hold-start'))) continue;

    if (command === 'die soon') {
      setTimeout(() => process.exit(1), 100);

      continue;
    }

    notify('turn/started', {
      threadId: 'native-thread',
      turn: { id: 'turn-shell', status: 'inProgress', items: [] },
    });

    shellItem('item/started', command, { status: 'inProgress' });

    if (command === 'hold') {
      shellHeld = true;

      // the release ends the turn, so cleanup finishes before the shutdown deadline
      void held().then(() => {
        if (!shellHeld) return;

        shellHeld = false;
        finish('interrupted', null, 'turn-shell');
      });

      continue;
    }

    notify('item/commandExecution/outputDelta', {
      threadId: 'native-thread',
      turnId: 'turn-shell',
      itemId: 'shell-1',
      delta: 'hi\n',
    });

    shellItem('item/completed', command, {
      status: 'completed',
      exitCode: 0,
      aggregatedOutput: 'hi\n',
    });

    finish('completed', null, 'turn-shell');

    continue;
  }

  if (request.method === 'turn/interrupt' && shellHeld) {
    const { threadId, turnId } = request.params;

    if (threadId !== mainThreadId || turnId !== 'turn-shell') {
      reject(-32600, 'no active turn to interrupt');

      continue;
    }

    shellHeld = false;
    record('interrupt.json', request);
    reply({});

    shellItem('item/completed', 'hold', {
      status: 'failed',
      exitCode: -1,
      aggregatedOutput: 'command aborted by user',
    });

    finish('interrupted', null, 'turn-shell');

    continue;
  }

  if (request.method === 'turn/start') {
    const prompt = request.params.input[0].text;

    appendFileSync(
      file('prompts.jsonl'),
      `${JSON.stringify(request.params.input)}\n`,
    );

    lastPrompt = prompt;
    record('prompt.json', request);

    if (answering) {
      reply({ turn: { id: 'turn-1' } });

      if (existsSync(file('answer-approval'))) {
        send({
          id: 'answer-approval',
          method: 'item/permissions/requestApproval',
          params: {
            threadId: 'answer-thread',
            turnId: 'turn-1',
            itemId: 'read',
            permissions: { network: { enabled: true } },
          },
        });
      } else finishPeerAnswer();

      continue;
    }

    if (spellReads) {
      const turnId = `turn-${++spellTurns}`;
      reply({ turn: { id: turnId } });
      spellTurn(prompt, request.params.input, turnId);

      continue;
    }

    if (familiar?.startsWith('question-')) {
      reply({ turn: { id: `turn-${++questionTurn}` } });
      scriptedQuestion(familiar, questionTurn, notify, file);

      if (questionTurn > 1) {
        record('question-answer.json', request);
        finishQuestion();
      } else {
        notify('item/completed', {
          threadId: 'native-thread',
          turnId: 'turn-1',
          item: {
            type: 'agentMessage',
            id: 'question',
            text: 'Which target?',
            phase: 'final_answer',
            delivery: 'async',
            questions: [
              { title: 'Which target?', options: ['preview', 'production'] },
            ],
          },
        });

        if (familiar === 'question-pipe')
          refreshOnExit(context, () => finish('completed'));
        else if (!familiar.startsWith('question-during')) finish('completed');

        if (familiar === 'question-exit')
          void waitFor('exit-question').then(() =>
            process.stderr.write('question exit text\n', () => process.exit(3)),
          );
      }

      continue;
    }

    if (mode === 'brews') {
      const turn = { id: `turn-${++brewTurn}`, status: 'inProgress' };
      reply({ turn });
      notify('turn/started', { threadId: 'native-thread', turn });
      record(`turn-${brewTurn}.json`, request);

      continue;
    }

    if (resendTurn(mainThreadId, reply, notify, file)) continue;

    const started = (id) => ({
      method: 'turn/started',
      params: { threadId: mainThreadId, turn: { id, status: 'inProgress' } },
    });

    if (reviewMode === 'chunked-older-completion') {
      const answer = {
        type: 'agentMessage',
        id: 'review-report',
        text: readFileSync(file('review-reply.txt'), 'utf8'),
        phase: 'final_answer',
      };

      // the frames are written together; a pipe can still split them between reads
      const frames = [
        { id: request.id, result: dispatchReply(reviewMode) },
        {
          method: 'turn/completed',
          params: {
            threadId: mainThreadId,
            turn: {
              id: 'older-turn',
              status: 'completed',
              error: null,
              items: [],
            },
          },
        },
        started('turn-1'),
        {
          method: 'item/completed',
          params: {
            threadId: mainThreadId,
            turnId: 'turn-1',
            item: answer,
          },
        },
        {
          method: 'turn/completed',
          params: {
            threadId: mainThreadId,
            turn: {
              id: 'turn-1',
              status: 'completed',
              error: null,
              items: [answer],
            },
          },
        },
      ];

      process.stdout.write(
        frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
      );

      continue;
    }

    if (reviewMode === 'completion-before-reply')
      send({
        method: 'turn/completed',
        params: {
          threadId: mainThreadId,
          turn: { id: 'turn-1', status: 'completed', error: null, items: [] },
        },
      });

    if (reviewMode === 'early-mismatched-start') send(started('turn-2'));

    if (
      reviewMode !== 'bad-start-reply' &&
      reviewMode !== 'unacknowledged-start'
    )
      reply(dispatchReply(reviewMode));

    if (reviewMode === 'duplicate-error-reply')
      send({
        id: request.id,
        error: { code: -32603, message: 'Dispatch failed.' },
      });

    // these modes send their own start record, or none
    if (
      ![
        'bad-start-reply',
        'different-turn-completion',
        'start-notification-error',
        'mixed-envelope',
        'mixed-error',
        'missing-start-notification',
      ].includes(reviewMode)
    )
      send(started(reviewMode === 'mismatched-start' ? 'turn-2' : 'turn-1'));

    if (familiar === 'plan-review') {
      const mode = readFileSync(file('review-mode'), 'utf8');

      if (Object.hasOwn(codedFailures, mode)) {
        const [status, codexErrorInfo] = codedFailures[mode];
        finish(status, { message: 'Review unavailable', codexErrorInfo });
      } else if (mode === 'question') {
        notify('item/completed', {
          threadId: 'native-thread',
          turnId: 'turn-1',
          item: {
            type: 'agentMessage',
            id: 'review-question',
            text: 'Which target?',
            phase: 'final_answer',
            delivery: 'async',
            questions: [
              { title: 'Which target?', options: ['draft', 'brief'] },
            ],
          },
        });

        finish('completed');
      } else {
        await reviewAnswer({
          mode,
          threadId: mainThreadId,
          text: readFileSync(file('review-reply.txt'), 'utf8'),
          notify,
          send,
          finish,
          file,
        });

        if (mode === 'bad-start-reply') reply({ turn: {} });
      }

      continue;
    }

    if (familiar === 'nested-markers') {
      const markers = JSON.parse(
        readFileSync(file('marker-input.json'), 'utf8'),
      );

      const item = (id) => ({
        type: 'commandExecution',
        id,
        command: 'nested wrapper',
        cwd: process.cwd(),
        processId: null,
        status: 'inProgress',
      });

      const output = (id, delta) =>
        notify('item/commandExecution/outputDelta', {
          threadId: 'native-thread',
          turnId: 'turn-1',
          itemId: id,
          delta,
        });

      for (const id of ['nested-a', 'nested-b'])
        notify('item/started', {
          threadId: 'native-thread',
          turnId: 'turn-1',
          item: item(id),
        });

      notify('item/started', {
        threadId: 'native-thread',
        turnId: 'turn-1',
        item: {
          type: 'mcpToolCall',
          id: 'read',
          server: 'fixture',
          tool: 'read',
          arguments: {},
        },
      });

      output('read', markers.noncommand);
      output('nested-a', markers.valid.slice(0, 19));
      output('nested-b', 'ordinary command output\n' + markers.foreign);
      output('nested-a', markers.valid.slice(19));
      output('nested-b', 'x'.repeat(4097));
      output('nested-b', markers.discarded + markers.recovered);

      void held().then(() => {
        for (const id of ['nested-a', 'nested-b'])
          notify('item/completed', {
            threadId: 'native-thread',
            turnId: 'turn-1',
            item: {
              ...item(id),
              status: 'completed',
              exitCode: 0,
              aggregatedOutput: markers.valid + markers.recovered,
            },
          });

        output('nested-a', markers.late);

        notify('item/completed', {
          threadId: 'native-thread',
          turnId: 'turn-1',
          item: {
            type: 'agentMessage',
            id: 'result',
            text: 'Nested markers finished.',
          },
        });

        finish('completed');
      });

      continue;
    }

    if (familiar === 'review-model-after-answer') {
      notify('item/completed', {
        threadId: 'native-thread',
        turnId: 'turn-1',
        item: {
          type: 'agentMessage',
          id: 'review-answer',
          text: 'Reviewed.',
          phase: 'final_answer',
        },
      });

      firstTurnReroute(notify, 'model-a', 'later-model');
      finish('completed');

      continue;
    }

    if (familiar && prompt !== 'hold') {
      firstTurnReroute(notify, 'model-a', 'observed-codex');

      for (const id of ['first', 'first', 'second'])
        notify('item/started', {
          threadId: 'native-thread',
          turnId: 'turn-1',
          item: {
            id,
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

    if (
      [
        'hold',
        'die on interrupt',
        'die after interrupt',
        'refuse interrupt',
        'complete before interrupt',
      ].includes(prompt)
    )
      continue;

    if (Object.hasOwn(turns, prompt)) {
      await turns[prompt](context, request, prompt);

      continue;
    }

    send({
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-1',
        itemId: 'tool-1',
        command: 'write approved.txt',
        cwd: process.cwd(),
      },
    });
  }

  if (request.id === 77 && request.result) {
    if (request.result.decision === 'accept')
      writeFileSync(file('approved.txt'), 'approved');

    const text = familiar
      ? 'Completed implementation.\n'.repeat(5000)
      : 'Finished.';

    notify('item/agentMessage/delta', {
      itemId: 'message-1',
      delta: text,
    });

    notify('item/completed', {
      item: { type: 'agentMessage', id: 'message-1', text },
    });

    if (familiar === 'gated-completion')
      void held().then(() => finish('completed'));
    else finish('completed');
  }

  if ([78, 88, 89, 91, 94].includes(request.id) && request.result) {
    record(`response-${request.id}.json`, request.result);
    finish('completed', null, request.id === 78 ? 'turn-sub' : undefined);
  }

  if ([90, 92].includes(request.id) && request.error) {
    record(`error-${request.id}.json`, request.error);
    finish('completed');
  }

  if (request.method === 'turn/steer') {
    const { expectedTurnId, input } = request.params;
    const fragments = Object.values(request.params.additionalContext ?? {});

    const text = fragments.length
      ? fragments.map(({ value }) => value).join('')
      : input[0].text;

    if (familiar === 'question-during') {
      record('question-answer.json', request);
      reply({ turnId: expectedTurnId });
      finishQuestion();
    } else if (familiar?.startsWith('question-during-')) {
      if (familiar.endsWith('-unconfirmed')) reject(-32603, 'ambiguous reply');
      else reply(familiar.endsWith('-wrong') ? { turnId: 'wrong-turn' } : {});

      finish('completed');
    } else if (text === 'deferred report') deferReply('steer', 1, request);
    else {
      record('steer.json', request);

      if (text === 'exit without steer reply') process.exit(0);

      if (text === 'refused')
        send({
          id: request.id,
          error: { code: -32600, message: 'no active turn to steer' },
        });
      else reply({ turnId: expectedTurnId });
    }
  }

  if (request.method === 'turn/interrupt') {
    const { turnId } = request.params;

    if (mode === 'brews') {
      record('interrupt.json', request);

      void (async () => {
        await marker(file('allow-interrupt'), file('release'));
        reply({});
        finish('interrupted', null, turnId);
      })();

      continue;
    }

    if (familiar || readOnlyReview) {
      reply({});
      finish('interrupted', null, turnId);

      continue;
    }

    if (lastPrompt === 'die on interrupt') process.exit(1);

    if (lastPrompt === 'complete before interrupt') {
      finish('completed', null, turnId);
      reject(-32600, 'no active turn to interrupt');

      continue;
    }

    if (lastPrompt === 'refuse interrupt') {
      reject(-32600, 'no active turn to interrupt');
      await held();
      finish('completed', null, turnId);

      continue;
    }

    reply({});

    if (lastPrompt === 'die after interrupt') {
      process.stdout.write('', () => process.exit(1));

      continue;
    }

    await held();
    finish('interrupted', null, turnId);
  }
}
