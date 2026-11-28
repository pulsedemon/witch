import { exitFamiliar, reviewEnvelope, turns } from './codex-turns.mjs';
import { peerAnswer } from './peer-answer.mjs';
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
import { setTimeout as delay } from 'node:timers/promises';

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
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
let answering = false;
let reviewMode;
let permissionProfile;

const readOnlyReview =
  process.argv.includes('sandbox_mode="read-only"') &&
  process.argv.includes('approval_policy="never"');

const notify = (method, params) =>
  send({
    method,
    params:
      params.threadId === 'native-thread'
        ? { ...params, threadId: answering ? 'answer-thread' : mainThreadId }
        : answering && params.threadId
          ? { ...params, threadId: 'answer-thread' }
          : params,
  });

const file = (name) => join(process.cwd(), name);

const configuration = () =>
  existsSync(file('config.json'))
    ? JSON.parse(readFileSync(file('config.json'), 'utf8'))
    : {};

// whole, through a rename, since a test polling for a record would read one half written
const record = (name, value) => {
  writeFileSync(file(`${name}.next`), JSON.stringify(value));
  renameSync(file(`${name}.next`), file(name));
};

const session = () => ({
  thread: { id: answering ? 'answer-thread' : mainThreadId },
  model: run.model,
  cwd: process.cwd(),
  approvalPolicy:
    (answering || readOnlyReview) &&
    reviewMode !== 'approval-policy' &&
    familiar !== 'ordinary-overrides'
      ? 'never'
      : 'on-request',
  approvalsReviewer: 'user',
  reasoningEffort: effort,
  ...((answering || readOnlyReview) &&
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
  ...(mode === 'named-profile'
    ? { activePermissionProfile: { id: 'owner' } }
    : permissionProfile && reviewMode !== 'missing-profile'
      ? {
          activePermissionProfile: {
            id: reviewMode === 'wrong-profile' ? 'owner' : permissionProfile,
          },
        }
      : {}),
});

const finish = (status, error = null) =>
  notify('turn/completed', {
    threadId: 'native-thread',
    turn: { id: 'turn-1', status, error },
  });

const held = async () => {
  writeFileSync(file('replied'), 'yes');

  while (!existsSync(file('release'))) await delay(5);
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
    // a familiar's own read, and its nested child's, sent twice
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
    turn: { id: turnId, status: 'completed', error: null },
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

const limitTurns = {
  'usage-limit': ['failed', 'usageLimitExceeded'],
  'rate-limit': ['failed', 'rateLimitExceeded'],
  'interrupted usage-limit': ['interrupted', 'usageLimitExceeded'],
};

const finishShell = (status) =>
  notify('turn/completed', {
    threadId: 'native-thread',
    turn: { id: 'turn-shell', status, error: null },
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

  notify('turn/completed', {
    threadId: 'native-thread',
    turn: { id: `turn-${questionTurn}`, status: 'completed', error: null },
  });
};

const reportedTerminals = new Set();

const waitFor = async (name) => {
  while (!existsSync(file(name))) {
    if (existsSync(file('exit'))) process.exit(1);

    await delay(5);
  }
};

const deferReply = (kind, index, request) => {
  record(`${kind}-${index}.json`, request);

  void (async () => {
    await waitFor(`${kind}-reply-${index}.json`);

    send({
      id: request.id,
      ...JSON.parse(readFileSync(file(`${kind}-reply-${index}.json`), 'utf8')),
    });

    writeFileSync(file(`${kind}-replied-${index}`), '');
  })();
};

if (
  [
    'brews',
    'identity',
    'file-approvals',
    'compaction',
    'initial-account',
  ].includes(mode)
)
  void (async () => {
    for (let index = 1; ; index++) {
      await waitFor(`events-${index}.json`);

      for (const message of JSON.parse(
        readFileSync(file(`events-${index}.json`), 'utf8'),
      )) {
        if (
          message.method === 'item/started' &&
          message.params.item?.type === 'commandExecution' &&
          message.params.item.processId
        )
          reportedTerminals.add(
            `${message.params.threadId}/${message.params.item.processId}`,
          );

        send(message);
      }
    }
  })();

const finishPeerAnswer = () => {
  const context = JSON.parse(readFileSync(file('context.json'), 'utf8'));

  const text = context.items
    .flatMap((item) => item.content.map((part) => part.text))
    .join('\n');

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
  limitTurns,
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

  if (request.method === 'turn/start' && existsSync(file('hold-start'))) {
    record('prompt.json', request);

    continue;
  }

  if (
    request.method === 'turn/interrupt' &&
    existsSync(file('hold-interrupt'))
  ) {
    record('interrupt.json', request);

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

    continue;
  }

  if (request.method === 'thread/inject_items') {
    record('context.json', request.params);

    if (mode === 'context-error')
      send({
        id: request.id,
        error: { code: -32603, message: 'Context rejected' },
      });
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

  if (request.method === 'config/read') {
    reply({
      config: configuration(),
      origins: {},
    });

    continue;
  }

  if (request.method === 'mcpServerStatus/list') {
    reply({
      data: existsSync(file('answer-tools.json'))
        ? JSON.parse(readFileSync(file('answer-tools.json'), 'utf8'))
        : [],
      nextCursor: null,
    });

    continue;
  }

  if (request.method === 'initialize') {
    if (familiar === 'hang-on-init') {
      process.stderr.write('init hang text\n');
      // past the familiar's stall bound, so an ignored abort fails the test instead of hanging it
      setTimeout(() => process.exit(1), 30_000);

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
    appendFileSync(
      file('terminated.jsonl'),
      `${JSON.stringify(request.params)}\n`,
    );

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
    if (mode === 'no-limits' || reviewMode === 'bad-rpc-error')
      send({
        id: request.id,
        error: { message: 'rate limits need a ChatGPT login' },
      });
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
    send({
      id: request.id,
      error: {
        message: `no rollout found for thread id ${request.params.threadId}`,
      },
    });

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

    reply(session());
  }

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
        turn: { id: 'turn-shell', status: 'inProgress' },
      });

      shellItem('item/started', command, { status: 'inProgress' });

      shellItem('item/completed', command, {
        status: 'completed',
        exitCode: 0,
        aggregatedOutput: 'finished before refusal',
      });

      finishShell('completed');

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

    if (command === 'die soon') {
      setTimeout(() => process.exit(1), 100);

      continue;
    }

    notify('turn/started', {
      threadId: 'native-thread',
      turn: { id: 'turn-shell', status: 'inProgress' },
    });

    shellItem('item/started', command, { status: 'inProgress' });

    if (command === 'hold') {
      shellHeld = true;

      // without a turn/started handler, close would wait on the interrupt forever, so the release ends the turn
      void held().then(() => {
        if (!shellHeld) return;

        shellHeld = false;
        finishShell('interrupted');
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

    finishShell('completed');

    continue;
  }

  if (request.method === 'turn/interrupt' && shellHeld) {
    shellHeld = false;
    record('interrupt.json', request);
    reply({});

    shellItem('item/completed', 'hold', {
      status: 'failed',
      exitCode: -1,
      aggregatedOutput: 'command aborted by user',
    });

    finishShell('interrupted');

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

        if (familiar !== 'question-during') finish('completed');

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

    if (reviewMode !== 'bad-start-reply') reply({ turn: { id: 'turn-1' } });

    if (familiar === 'plan-review') {
      const mode = readFileSync(file('review-mode'), 'utf8');

      if (Object.hasOwn(limitTurns, mode)) {
        const [status, codexErrorInfo] = limitTurns[mode];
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
        const fault = reviewEnvelope(mode, mainThreadId);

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

        if (
          mode === 'different-turn-reroute' ||
          mode === 'missing-turn-reroute'
        )
          notify('model/rerouted', {
            threadId: 'native-thread',
            ...(mode === 'different-turn-reroute' && { turnId: 'older-turn' }),
            toModel: 'later-model',
          });

        if (mode === 'different-turn-completion' || mode === 'bad-start-reply')
          notify('turn/started', {
            threadId: 'native-thread',
            turn: { id: 'turn-1' },
          });

        if (mode === 'different-turn-completion')
          notify('turn/completed', {
            threadId: 'native-thread',
            turn: { id: 'older-turn', status: 'completed', error: null },
          });

        notify(mode === 'started-only' ? 'item/started' : 'item/completed', {
          ...(mode !== 'missing-thread' && { threadId: 'native-thread' }),
          turnId: mode === 'different-turn' ? 'older-turn' : 'turn-1',
          item: {
            type: 'agentMessage',
            id: 'review-report',
            text: readFileSync(file('review-reply.txt'), 'utf8'),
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

        if (mode === 'model-after-answer' || mode === 'no-model')
          notify('model/rerouted', {
            threadId: 'native-thread',
            turnId: 'turn-1',
            toModel: mode === 'no-model' ? 'model-a' : 'later-model',
          });

        if (mode === 'explicit-then-legacy')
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

        if (
          mode === 'empty-completed-thread' ||
          mode === 'empty-completed-turn'
        )
          notify('turn/completed', {
            threadId: mode === 'empty-completed-thread' ? '' : 'native-thread',
            turn: {
              id: mode === 'empty-completed-turn' ? '' : 'turn-1',
              status: 'completed',
              error: null,
            },
          });
        else if (mode === 'turn-error') finish('completed', { message: mode });
        else finish('completed');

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

      notify('model/rerouted', {
        threadId: 'native-thread',
        turnId: 'turn-1',
        toModel: 'later-model',
      });

      finish('completed');

      continue;
    }

    if (familiar && prompt !== 'hold') {
      notify('model/rerouted', {
        threadId: 'native-thread',
        turnId: 'turn-1',
        toModel: 'observed-codex',
      });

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

  if ([88, 89, 91, 94].includes(request.id) && request.result) {
    record(`response-${request.id}.json`, request.result);
    finish('completed');
  }

  if ([90, 92].includes(request.id) && request.error) {
    record(`error-${request.id}.json`, request.error);
    finish('completed');
  }

  // Codex refuses a turn that has ended, which a prompt of `refused` stands in for
  if (request.method === 'turn/steer') {
    if (familiar === 'question-during') {
      record('question-answer.json', request);
      reply({ turnId: request.params.expectedTurnId });
      finishQuestion();

      continue;
    }

    record('steer.json', request);

    if (request.params.input[0].text !== 'refused')
      reply({ turnId: request.params.expectedTurnId });
    else
      send({
        id: request.id,
        error: { code: -32600, message: 'no active turn to steer' },
      });
  }

  if (request.method === 'turn/interrupt') {
    if (familiar) {
      reply({});
      finish('interrupted');

      continue;
    }

    if (mode === 'brews') {
      record('interrupt.json', request);

      void (async () => {
        while (
          !existsSync(file('allow-interrupt')) &&
          !existsSync(file('release'))
        )
          await delay(5);

        reply({});

        notify('turn/completed', {
          threadId: 'native-thread',
          turn: { id: `turn-${brewTurn}`, status: 'interrupted', error: null },
        });
      })();

      continue;
    }

    if (lastPrompt === 'die on interrupt') process.exit(1);

    if (lastPrompt === 'complete before interrupt') {
      finish('completed');

      send({
        id: request.id,
        error: { code: -32600, message: 'no active turn to interrupt' },
      });

      continue;
    }

    if (lastPrompt === 'refuse interrupt') {
      send({
        id: request.id,
        error: { code: -32600, message: 'no active turn to interrupt' },
      });

      await held();
      finish('completed');

      continue;
    }

    reply({});

    if (lastPrompt === 'die after interrupt') {
      process.stdout.write('', () => process.exit(1));

      continue;
    }

    await held();
    finish('interrupted');
  }
}
