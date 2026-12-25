import { turns } from './claude-turns.mjs';
import {
  checkMarkers,
  marker,
  once,
  watchMarkerWrites,
} from './native-markers.mjs';
import { peerAnswer } from './peer-answer.mjs';
import { setInterval, clearInterval, setImmediate } from 'node:timers';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';

// modes that a prompt can't reach come from the command line
const mode = process.argv[2] ?? '';
const sessionState = !process.argv.includes('--no-session-state');

if (process.channel || mode === 'background') watchMarkerWrites();

if (mode === 'ignore-term') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}

const mcpServers = () =>
  mode === 'mcp'
    ? JSON.parse(readFileSync(join(process.cwd(), 'mcp-status.json'), 'utf8'))
    : [];

const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

// Claude Code echoes the launch's session id
const session_id =
  process.argv
    .find((arg) => arg.startsWith('--session-id='))
    ?.slice('--session-id='.length) ?? randomUUID();

const nativeVersion = JSON.parse(
  readFileSync(new URL('./native/manifest.json', import.meta.url), 'utf8'),
).claude.version;

const stateCommands = [
  ['autocompact', []],
  ['config', ['settings']],
  ['output-style', []],
  ['rename', ['name']],
  ['clear', ['reset', 'new']],
  ['advisor', []],
  ['auto-mode-setup', []],
].map(([name, aliases]) => ({
  name,
  description: 'Native command',
  argumentHint: '',
  builtin: true,
  ...(aliases.length ? { aliases } : {}),
}));

const reloading = ['reload-skills', 'reload-late', 'reload-linger'].includes(
  mode,
);

if (mode === 'reload-linger') process.on('SIGTERM', () => {});

const simplify = {
  name: 'simplify',
  description: 'Review the changed code',
  argumentHint: '',
  builtin: true,
};

const commands = [
  {
    name: 'compact',
    description: 'Compact the conversation',
    argumentHint: '',
    builtin: true,
    aliases: ['squash'],
  },
  {
    name: 'compact',
    description: 'Shadowed',
    argumentHint: '',
    aliases: ['shadowed'],
  },
  {
    name: 'effort',
    description: 'Set the effort level',
    argumentHint: '[low|high]',
    builtin: true,
  },
  ...stateCommands,
  { name: 'config', description: 'Shadowed', argumentHint: '' },
  { name: 'rename', description: 'Shadowed', argumentHint: '' },
  {
    name: 'review',
    description: 'Review changes',
    argumentHint: '<target>',
    aliases: ['rv'],
  },
  ...(reloading ? [simplify] : []),
];

/**
 * `permissions.json` scripts the permission mode: `initial` is the mode at launch, `unreported` leaves it out of the
 * initialize response, `init` is the mode each turn's init frame names, and `changes` answers each mode change in
 * turn with an `error`, another `mode`, an `empty` reply, no status message (`silent`), no reply at all (`mute`) or
 * one `held` until a test writes `release-mode`, after a status message for each mode in `before`. `late` is a mode a status message names as the settings are read,
 * after the connect has considered the mode.
 */
const permissions = existsSync('permissions.json')
  ? JSON.parse(readFileSync('permissions.json', 'utf8'))
  : {};

let permissionMode = permissions.initial ?? 'default';
let modeChanges = 0;
let initialization = 0;
let model = 'claude-a';
let appliedEffort = 'high';

const run = {
  lastPrompt: '',
  /** where a `reporting familiar` turn is: `before` the report, `reported` and not yet idle, `idle`, or `running` again. */
  reporting: '',
};

let lastInput = '';
let inputsStarted = false;
/** the uuids of prompts sent during a steerable turn. */
const steered = [];
/** the uuids of prompts the CLI holds unread for an interrupt receipt. */
const held = [];

const state = (state) => {
  if (
    !sessionState ||
    (state === 'idle' && existsSync(join(process.cwd(), 'hold-idle')))
  )
    return;

  send({
    type: 'system',
    subtype: 'session_state_changed',
    state,
    uuid: randomUUID(),
    session_id,
  });
};

const task = (subtype, fields) =>
  send({ type: 'system', subtype, ...fields, uuid: randomUUID(), session_id });

function startScriptedFrames() {
  if (process.channel) {
    process.on('message', checkMarkers);
    process.channel.unref();
  }

  const read = (index) =>
    once(`events-${index}.json`, () => {
      for (const frame of JSON.parse(
        readFileSync(join(process.cwd(), `events-${index}.json`), 'utf8'),
      )) {
        if (
          (mode === 'background' || mode === 'hold-initial') &&
          frame.type === 'result'
        )
          result(frame);
        else send({ uuid: randomUUID(), session_id, ...frame });

        if (
          frame.type === 'command_lifecycle' &&
          frame.state !== 'queued' &&
          (!frame.session_id || frame.session_id === session_id)
        ) {
          const index = held.indexOf(frame.command_uuid);

          if (index !== -1) held.splice(index, 1);
        }
      }

      task('commands_changed', {
        commands: [
          { name: `barrier-${index}`, description: '', argumentHint: '' },
        ],
      });

      read(index + 1);
    });

  read(1);

  if (mode === 'background')
    once('exit-now', () =>
      process.stderr.write('fixture stderr text\n', () => process.exit(1)),
    );
}

/** the live background tasks, as `background_tasks_changed` lists them. */
const level = (tasks) => task('background_tasks_changed', { tasks });

const streamEvent = (event, parent) =>
  send({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id,
    parent_tool_use_id: parent,
    event,
  });

/**
 * streams a text reply as a delta before its full message, as partial messages do; `agent` marks a familiar's
 * frame, and frames that share `id` are blocks of one message.
 */
const assistant = (
  text,
  content = [{ type: 'text', text }],
  parent = null,
  agent = undefined,
  id = randomUUID(),
) => {
  if (text) {
    streamEvent({ type: 'message_start', message: { id } }, parent);

    streamEvent(
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      },
      parent,
    );
  }

  send({
    type: 'assistant',
    uuid: randomUUID(),
    session_id,
    parent_tool_use_id: parent,
    ...(agent ? { agent_id: agent } : {}),
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
};

const toolResult = (id, content, parent = null, extra = {}) =>
  send({
    type: 'user',
    uuid: randomUUID(),
    session_id,
    parent_tool_use_id: parent,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content }],
    },
    ...extra,
  });

let results = 0;

const result = (fields = {}) => {
  // a result that ran no turn is no later native frame for a test to wait on
  const turn = fields.num_turns !== 0;

  if (turn) results++;

  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Finished.',
    uuid: randomUUID(),
    session_id,
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    total_cost_usd: 0,
    ...fields,
  });

  // a later native frame proves the adapter consumed the result before a test continues.
  if (
    turn &&
    (mode === 'background' ||
      [
        'background familiar',
        'background workflow',
        'reporting familiar',
        'dropped tasks',
      ].includes(run.lastPrompt))
  )
    task('commands_changed', {
      commands: [
        { name: `result-${results}`, description: '', argumentHint: '' },
      ],
    });
};

/** exits beside a grandchild sharing stderr, which writes a line once this process is reaped and so after its `exit` event. */
const exitBeforeGrandchild = (code) => {
  spawn(
    '/bin/sh',
    [
      '-c',
      'while kill -0 "$0" 2>/dev/null; do :; done; echo grandchild line >&2',
      String(process.pid),
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );

  process.stderr.write('fixture stderr text\n', () => process.exit(code));
};

const finish = () => {
  // with lifecycle acknowledgements, a result names the input it answers
  result(mode === 'spell-user' ? { user_message_uuids: [lastInput] } : {});

  if (run.lastPrompt === 'wait for idle') {
    void (async () => {
      for (const next of ['running', 'requires_action', 'idle']) {
        await new Promise((resolve) => once(`allow-${next}`, resolve, true));
        state(next);

        if (next !== 'idle') assistant(next);
      }
    })();
  } else {
    state('idle');

    if (mode === 'exit-when-idle') exitBeforeGrandchild(1);
  }
};

const finishPeerAnswer = () => {
  assistant('Reading requests.');

  if (existsSync(join(process.cwd(), 'answer-refusal'))) {
    send({
      type: 'assistant',
      uuid: 'refused-frame',
      session_id,
      parent_tool_use_id: null,
      message: {
        id: 'refused-message',
        role: 'assistant',
        model,
        content: [
          { type: 'tool_use', id: 'refused-read', name: 'Read', input: {} },
        ],
      },
    });

    send({
      type: 'system',
      subtype: 'model_refusal_fallback',
      trigger: 'refusal',
      direction: 'retry',
      scope: 'session',
      original_model: model,
      fallback_model: model,
      request_id: null,
      retracted_message_uuids: ['refused-frame'],
      content: '',
      uuid: randomUUID(),
      session_id,
    });
  }

  const output = JSON.parse(peerAnswer(run.lastPrompt));

  assistant('', [
    {
      type: 'tool_use',
      id: 'answer-output',
      name: 'StructuredOutput',
      input: output,
    },
  ]);

  toolResult('answer-output', 'Valid output.');
  result({ structured_output: output });
  state('idle');
};

const context = {
  readFileSync,
  join,
  process,
  send,
  run,
  once,
  finish,
  assistant,
  toolResult,
  randomUUID,
  session_id,
  task,
  level,
  result,
  state,
  exitBeforeGrandchild,
  spawn,
  streamEvent,
  stateCommands,
};

const initSkills = new Map([
  ['swap skills', ['advisor']],
  ['repeat skills', ['advisor', 'advisor']],
]);

function lifecycle(command_uuid, state) {
  send({
    type: 'command_lifecycle',
    command_uuid,
    state,
    uuid: randomUUID(),
    session_id,
  });
}

/** acknowledges a pushed input and reports the init that starts its run. */
const begin = (message) => {
  // Claude Code starts a pushed input before init advertises lifecycle acknowledgements
  if (mode === 'spell-user' || mode === 'background')
    for (const state of ['queued', 'started']) lifecycle(message.uuid, state);

  send({
    type: 'system',
    subtype: 'init',
    model,
    permissionMode: permissions.init ?? permissionMode,
    cwd: process.cwd(),
    session_id,
    tools: [],
    mcp_servers: mcpServers().map(({ name, status }) => ({ name, status })),
    slash_commands: [],
    apiKeySource: 'none',
    output_style: 'default',
    agents: [],
    skills: !['init-skills', 'reload-late', 'reload-refused'].includes(mode)
      ? []
      : (initSkills.get(run.lastPrompt) ?? ['autocompact']),
    plugins: [],
    uuid: randomUUID(),
    claude_code_version: nativeVersion,
    ...(['background', 'spell-user'].includes(mode)
      ? { capabilities: ['msg_lifecycle_v1'] }
      : {}),
    ...(mode === 'init-effort' && run.lastPrompt !== 'omit effort'
      ? { effort: 'max' }
      : {}),
    ...(mode === 'no-effort' ? { effort: null } : {}),
  });
};

if (['compaction', 'background', 'hold-initial', 'mcp'].includes(mode))
  startScriptedFrames();

for await (const line of lines) {
  const message = JSON.parse(line);

  if (
    mode === 'peer-answer' &&
    message.type === 'control_response' &&
    message.response.request_id === 'answer-approval'
  ) {
    writeFileSync(
      join(process.cwd(), 'answer-response.json'),
      JSON.stringify(message.response),
    );

    finishPeerAnswer();

    continue;
  }

  if (mode === 'background' || mode === 'catalog' || mode === 'mcp')
    appendFileSync(join(process.cwd(), 'wire.jsonl'), `${line}\n`);

  if (message.type === 'control_request') {
    const request = message.request;
    let response = {};

    if (request.subtype === 'initialize') {
      initialization++;

      writeFileSync(
        join(process.cwd(), 'initialize.json'),
        JSON.stringify(request),
      );

      process.send?.('initialized');

      if (mode === 'hang-on-init') continue;

      if (mode === 'exit-on-init') {
        process.stderr.write('init exit text\n', () => process.exit(1));

        continue;
      }

      if (mode === 'init-error') {
        process.stderr.write('init failed text\n');

        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: message.request_id,
            error: 'initialize refused',
          },
        });

        continue;
      }

      response = {
        ...(!permissions.unreported && {
          current_permission_mode: permissionMode,
        }),
        commands,
        agents: [],
        output_style: 'default',
        available_output_styles: [],
        account: {},
        models: [
          ...(mode === 'aliases'
            ? [
                ['default', 'claude-opus-5-5'],
                ['opus', 'claude-opus-5-5'],
                ['haiku', 'claude-haiku-5-5'],
              ].map(([value, resolvedModel]) => ({
                value,
                resolvedModel,
                displayName: value,
                description: 'fixture alias',
              }))
            : []),
          {
            value: initialization === 1 ? 'claude-a' : 'claude-b',
            displayName: 'Claude fixture',
            description: 'fixture',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'high'],
          },
        ],
      };
    }

    if (request.subtype === 'set_permission_mode') {
      const step = permissions.changes?.[modeChanges++] ?? {};
      appendFileSync('modes.jsonl', `${JSON.stringify(request.mode)}\n`);
      process.send?.(`mode-${modeChanges}`);

      if (step.mute) continue;

      for (const named of step.before ?? [])
        task('status', { status: null, permissionMode: named });

      if (step.error) {
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: message.request_id,
            error: step.error,
          },
        });

        continue;
      }

      const confirm = () => {
        permissionMode = step.mode ?? request.mode;

        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: message.request_id,
            response: step.empty ? {} : { mode: permissionMode },
          },
        });

        if (!step.silent) task('status', { status: null, permissionMode });
      };

      if (step.held) once('release-mode', confirm, true);
      else confirm();

      continue;
    }

    if (
      (request.subtype === 'get_context_usage' && existsSync('hold-context')) ||
      (request.subtype === 'get_usage' && existsSync('hold-usage'))
    ) {
      process.send?.(message);

      continue;
    }

    if (request.subtype === 'get_context_usage')
      response = { percentage: 12.5, maxTokens: 200000 };

    if (request.subtype === 'reload_skills' && mode === 'reload-refused') {
      send({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: message.request_id,
          error: 'reload refused',
        },
      });

      // finish stderr with the refusal so Witch can collect it before the deadline
      process.stdin.destroy();

      break;
    }

    if (request.subtype === 'reload_skills') {
      response = {
        skills: reloading
          ? [simplify, { name: 'compact', description: '', argumentHint: '' }]
          : [],
      };

      if (mode === 'reload-linger') process.send?.('reload-answered');

      if (mode === 'reload-late') {
        process.send?.('reload-held');
        await new Promise(() => setInterval(() => {}, 1000));
      }
    }

    if (request.subtype === 'mcp_status') {
      if (mode === 'mcp' && existsSync(join(process.cwd(), 'hold-mcp')))
        continue;

      if (mode === 'mcp' && existsSync(join(process.cwd(), 'reject-mcp'))) {
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: message.request_id,
            error: 'MCP status unavailable',
          },
        });

        continue;
      }

      response = { mcpServers: mcpServers() };
    }

    if (request.subtype === 'get_task_output') {
      const outputs = JSON.parse(
        readFileSync(join(process.cwd(), 'task-outputs.json'), 'utf8'),
      );

      const output = outputs[request.task_id] ?? '';

      response = {
        output,
        total_bytes: Buffer.byteLength(output),
        truncated: false,
      };
    }

    if (
      request.subtype === 'stop_task' &&
      existsSync(join(process.cwd(), 'hold-stop'))
    ) {
      process.send?.('stop-held');

      continue;
    }

    if (request.subtype === 'stop_task')
      task('task_notification', {
        task_id: request.task_id,
        status: 'stopped',
        output_file: '',
        summary: 'Stopped',
      });

    if (request.subtype === 'get_usage')
      response = {
        session: {
          total_cost_usd: 0,
          total_api_duration_ms: 0,
          total_duration_ms: 0,
          total_lines_added: 4 * results,
          total_lines_removed: results,
          model_usage: {},
        },
        subscription_type: 'max',
        rate_limits_available: mode !== 'no-limits',
        rate_limits:
          mode === 'no-limits'
            ? null
            : {
                limits: [],
                five_hour: {
                  utilization: 23.5,
                  resets_at: '2033-05-18T03:33:20Z',
                },
                seven_day: { utilization: 61, resets_at: null },
                seven_day_opus: { utilization: 99, resets_at: null },
              },
        behaviors: null,
      };

    if (request.subtype === 'get_settings' && permissions.late) {
      permissionMode = permissions.late;
      task('status', { status: null, permissionMode });
    }

    if (
      (request.subtype === 'get_settings' &&
        existsSync(join(process.cwd(), 'reject-settings'))) ||
      (request.subtype === 'get_context_usage' &&
        existsSync(join(process.cwd(), 'reject-context'))) ||
      (request.subtype === 'set_model' &&
        existsSync(join(process.cwd(), 'reject-model'))) ||
      (request.subtype === 'apply_flag_settings' &&
        existsSync(join(process.cwd(), 'reject-effort')))
    ) {
      send({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: message.request_id,
          error: `${request.subtype} refused`,
        },
      });

      continue;
    }

    if (request.subtype === 'set_model') {
      if (mode === 'pending-model') {
        writeFileSync(join(process.cwd(), 'model-entered'), '');

        continue;
      }

      model = request.model;
    }

    if (
      request.subtype === 'get_settings' &&
      existsSync(join(process.cwd(), 'applied.json'))
    )
      response = {
        applied: JSON.parse(
          readFileSync(join(process.cwd(), 'applied.json'), 'utf8'),
        ),
      };
    else if (request.subtype === 'get_settings' && mode === 'init-effort')
      response = { applied: { model, effort: appliedEffort } };

    if (request.subtype === 'apply_flag_settings') {
      if (request.settings.effortLevel !== undefined)
        appliedEffort =
          request.settings.effortLevel === 'max'
            ? 'high'
            : request.settings.effortLevel;

      writeFileSync(
        join(process.cwd(), 'settings.json'),
        JSON.stringify(request.settings),
      );

      appendFileSync(
        join(process.cwd(), 'settings.jsonl'),
        `${JSON.stringify(request.settings)}\n`,
      );
    }

    if (request.subtype === 'interrupt') {
      appendFileSync(join(process.cwd(), 'interrupts.log'), 'interrupt\n');

      if (existsSync(join(process.cwd(), 'hold-interrupt'))) {
        if (existsSync(join(process.cwd(), 'late-interrupt'))) {
          const waiting = setInterval(() => {}, 1000);

          process.once('SIGTERM', () => {
            clearInterval(waiting);

            send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: message.request_id,
                response: { still_queued: [] },
              },
            });

            result();
            state('idle');
            result();
            state('idle');
            writeFileSync(join(process.cwd(), 'late-response.json'), 'true');
            process.stdout.end(() => process.exit(0));
          });
        }

        process.send?.('interrupt-held');

        continue;
      }

      const interrupt = (uuids) =>
        request.cancel_queued
          ? { still_queued: [], cancelled: uuids }
          : { still_queued: uuids };

      if (mode === 'background' || (mode === 'hold-initial' && held.length)) {
        const queued = existsSync('receipt.json')
          ? JSON.parse(readFileSync('receipt.json', 'utf8'))
          : held;

        response = Array.isArray(queued) ? interrupt(queued) : queued;

        for (const uuid of response.cancelled ?? [])
          lifecycle(uuid, 'cancelled');

        if (existsSync('pause-interrupt')) {
          process.send?.('receipt-ready');
          await marker('release-interrupt');
        }

        if (!response.still_queued?.length && !response.cancelled?.length)
          setImmediate(() => {
            result({
              subtype: 'error_during_execution',
              is_error: true,
              errors: ['Turn interrupted.'],
            });

            state('idle');

            if (existsSync('hold-idle')) process.send?.('idle-held');
          });
      } else if (run.lastPrompt === 'reporting familiar' && held.length)
        response = interrupt(
          mode === 'first-reply-read' ? held.slice(1) : held,
        );
      else if (run.lastPrompt === 'still queued')
        response = { still_queued: ['q-1'] };
      // the first steered prompt was folded in at a tool step, so the CLI still holds the rest
      else if (run.lastPrompt === 'steerable' && steered.length > 1)
        response = interrupt(steered.slice(1));
      // after the reply Claude Code stops the familiar and idles, with no fresh result
      else if (run.lastPrompt === 'background familiar') {
        task('task_notification', {
          task_id: 'helper',
          status: 'stopped',
          output_file: '',
          summary: '',
        });

        setImmediate(() => state('idle'));
      } else {
        result();
        state('idle');
      }
    }

    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: message.request_id,
        response,
      },
    });

    if (mode === 'background' && request.subtype === 'interrupt')
      for (const uuid of response.still_queued ?? [])
        lifecycle(uuid, 'started');
  } else if (message.type === 'user') {
    appendFileSync(join(process.cwd(), 'inputs.jsonl'), `${line}\n`);

    if (!inputsStarted) {
      inputsStarted = true;
      process.send?.('inputs.jsonl');
    }

    // a message that starts no turn still starts a run of its own and gets a zero-turn result, with no idle after it
    if (message.shouldQuery === false && mode !== 'hold-initial') {
      begin(message);

      result({
        result: '',
        num_turns: 0,
        user_message_uuid: message.uuid,
        user_message_uuids: [message.uuid],
      });

      continue;
    }

    if (mode === 'background') {
      if (run.lastPrompt) {
        held.push(message.uuid);

        continue;
      }
    }

    lastInput = message.uuid;

    if (mode === 'compaction' && message.message.content === '/compact')
      continue;

    if (mode === 'hold-initial') {
      held.push(message.uuid);
      writeFileSync(join(process.cwd(), 'held.json'), JSON.stringify(message));

      continue;
    }

    if (run.lastPrompt === 'reporting familiar' && run.reporting === 'before') {
      held.push(message.uuid);

      appendFileSync(
        join(process.cwd(), 'steered.jsonl'),
        `${JSON.stringify(message.message.content)}\n`,
      );

      continue;
    }

    if (
      run.lastPrompt === 'reporting familiar' &&
      ['reported', 'running'].includes(run.reporting)
    )
      appendFileSync(
        join(process.cwd(), 'early.jsonl'),
        `${JSON.stringify(message.message.content)}\n`,
      );

    // the CLI answers a prompt sent while it waits on a background familiar or workflow, then idles once it reports
    if (
      ['background familiar', 'background workflow'].includes(run.lastPrompt)
    ) {
      appendFileSync(
        join(process.cwd(), 'steered.jsonl'),
        `${JSON.stringify(message.message.content)}\n`,
      );

      assistant('Answered.');
      result();

      task('task_notification', {
        task_id:
          run.lastPrompt === 'background workflow' ? 'workflow' : 'helper',
        status: 'completed',
        output_file: '',
        summary: '',
      });

      assistant('Reported.');
      result();
      once('allow-idle', () => state('idle'));

      continue;
    }

    // the CLI folds a prompt sent during a turn into it, here until one says to wrap up
    if (run.lastPrompt === 'steerable') {
      steered.push(message.uuid);

      appendFileSync(
        join(process.cwd(), 'steered.jsonl'),
        `${JSON.stringify(message.message.content)}\n`,
      );

      if (steered.length === 2) process.send?.('both-steered');

      if (message.message.content === 'wrap up') {
        run.lastPrompt = '';
        finish();
      }

      continue;
    }

    run.lastPrompt = message.message.content;

    writeFileSync(
      join(process.cwd(), 'content.json'),
      JSON.stringify(run.lastPrompt),
    );

    begin(message);
    state('running');

    if (mode === 'peer-answer') {
      if (existsSync(join(process.cwd(), 'answer-approval'))) {
        send({
          type: 'control_request',
          request_id: 'answer-approval',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Read',
            input: {
              file_path:
                readFileSync(join(process.cwd(), 'answer-approval'), 'utf8') ||
                '/denied',
            },
            tool_use_id: 'denied-read',
          },
        });
      } else finishPeerAnswer();

      continue;
    }

    if (mode === 'background') {
      if (!sessionState) {
        assistant('Working.');

        continue;
      }

      assistant('Initial reply.');

      result({
        user_message_uuid: message.uuid,
        user_message_uuids: [message.uuid],
      });

      continue;
    }

    if (Object.hasOwn(turns, run.lastPrompt))
      turns[run.lastPrompt](context, message);
    else finish();
  } else if (
    message.type === 'control_response' &&
    ['permit-1', 'elicit-1', 'preview-request'].includes(
      message.response.request_id,
    )
  ) {
    const { response } = message.response;

    if (run.lastPrompt !== 'approval')
      writeFileSync(
        join(process.cwd(), 'response.json'),
        JSON.stringify(response),
      );
    else if (response.behavior === 'allow')
      writeFileSync(
        join(process.cwd(), 'approved.txt'),
        response.updatedInput.content,
      );

    finish();
  }
}

if (mode === 'reload-linger') {
  process.send?.('reload-closing');
  await marker('release-reload');
}
