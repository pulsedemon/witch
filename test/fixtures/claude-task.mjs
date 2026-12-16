#!/usr/bin/env node
import {
  appendFileSync,
  closeSync,
  readFileSync,
  writeFileSync,
  existsSync,
  openSync,
  watch,
} from 'node:fs';
import { once } from 'node:events';
import { Socket } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setInterval } from 'node:timers';
import { execFileSync, spawn } from 'node:child_process';

function marker(file) {
  return new Promise((resolve) => {
    const check = () => {
      if (!existsSync(file)) return;

      watcher.close();
      resolve();
    };

    const watcher = watch('.', check);
    check();
  });
}

/** open both ends before publishing the launch. a release can arrive before its turn reads it. */
function gate(file) {
  execFileSync('mkfifo', [file]);

  const pipe = new Socket({
    fd: openSync(file, 'r+'),
    readable: true,
    writable: false,
  });

  return once(pipe, 'data').finally(() => pipe.destroy());
}

const mode = process.env.WITCH_FAMILIAR_FIXTURE;
// written before reading input, so a test can tell the wrapper never started Claude
writeFileSync('started', String(process.pid));

// the task input cannot arrive, and the native process stays up without output
if (
  mode === 'claude-closed-input' ||
  mode === 'claude-closed-input-ignore-term'
) {
  // the marker lets a test act only after the wrapper's SIGTERM arrived
  if (mode === 'claude-closed-input-ignore-term')
    process.on('SIGTERM', () => writeFileSync('terminated', ''));

  // destroying process.stdin leaves file descriptor 0 open
  closeSync(0);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

// the first SIGTERM closes the unsent input, every one is counted in `terminated`, and only the kill escalation ends the native process
if (mode === 'claude-closes-input-on-stop') {
  process.on('SIGTERM', () => {
    if (!existsSync('terminated')) closeSync(0);

    appendFileSync('terminated', 'x');
  });

  writeFileSync('trapped', '');
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

// a stop signaled to the child alone, or a native failure such as a rejected argument, after the first chunk of
// the prompt, so the wrapper's write of a prompt larger than the pipe is still pending
if (mode === 'claude-signaled' || mode === 'claude-exit-mid-prompt') {
  // an input that ends without any prompt fails with its own code
  process.stdin.once('end', () => process.exit(9));
  await new Promise((resolve) => process.stdin.once('data', resolve));
  process.stdin.pause();

  if (mode === 'claude-exit-mid-prompt') process.exit(3);

  // start the watch before closing stdin so Linux can't reuse fd 0 for inotify.
  const brokenPipe = marker('broken-pipe');
  closeSync(0);
  // the wrapper must observe the write error before the child exits.
  await brokenPipe;
  process.kill(process.pid, 'SIGTERM');
}

const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const session_id = 'native-review';
const argv = process.argv.slice(2);

const { hooks, disableAllHooks } = JSON.parse(
  argv[argv.indexOf('--settings') + 1],
);

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();

const nextFrame = async () => {
  for (;;) {
    const { value, done } = await lines.next();

    if (done) return;

    if (value) return JSON.parse(value);
  }
};

const input = [];

// reviews keep stdin open. only a lean launch sends a settings request after the prompt.
while (input.length < (disableAllHooks ? 2 : 1)) {
  const frame = await nextFrame();

  if (!frame) break;

  input.push(frame);
}

// a later empty turn on the response model, optionally after a failed settings lookup
const laterModel =
  mode === 'review-effort-later-model' ||
  mode === 'review-later-model-settings-error';

const settings = input.find(
  (frame) =>
    frame.type === 'control_request' &&
    frame.request.subtype === 'get_settings',
);

// these first answer on the init model, the one a successful settings reply names
const responseModel =
  mode === 'claude-effort-gated' || laterModel
    ? 'claude-observed'
    : 'claude-response';

const launch = {
  pid: process.pid,
  argv,
  prompt: input.find((frame) => frame.type === 'user')?.message.content,
  input,
  mark: process.env.WITCH_FAMILIAR_MARK,
  tmp: process.env.TMPDIR,
};

const effort = mode === 'claude-effort-gated';
const report = effort && hooks && gate('report');
const release = effort && gate('release');

const exit =
  [
    'gated',
    'ignore-term',
    'later-turn',
    'repeat-turn',
    'claude-bad-state',
  ].includes(mode) && gate('exit');

writeFileSync('launched.json', JSON.stringify(launch) + '\n');

if (mode === 'ignore-term') process.on('SIGTERM', () => {});

const init = `${JSON.stringify({ type: 'system', subtype: 'init', session_id, model: 'claude-observed' })}\r\n`;
process.stdout.write(init.slice(0, 37));
process.stdout.write(init.slice(37));

if (settings)
  emit({
    type: 'control_response',
    response:
      mode === 'claude-settings-error' ||
      mode === 'review-later-model-settings-error'
        ? {
            subtype: 'error',
            request_id: settings.request_id,
            error: 'unsupported',
          }
        : {
            subtype: 'success',
            request_id: settings.request_id,
            response: {
              applied: { model: 'claude-observed', effort: 'xhigh' },
            },
          },
  });

const read = (id) =>
  emit({
    type: 'assistant',
    session_id,
    parent_tool_use_id: null,
    message: {
      model: responseModel,
      content: [
        {
          type: 'tool_use',
          id,
          name: 'Read',
          input: { file_path: join(process.cwd(), 'plan.md') },
        },
      ],
    },
  });

read('read-a');
read('read-a');

if (mode !== 'later-turn') read('read-b');

process.stderr.write('native stderr\n');
const answer = '{"verdict":"final"}';

const deniedRead =
  mode === 'claude-denied' || mode === 'claude-denied-then-result';

const result = {
  type: 'result',
  subtype: 'success',
  session_id,
  is_error: false,
  result: existsSync('review-reply.txt')
    ? readFileSync('review-reply.txt', 'utf8')
    : mode === 'repeat-turn'
      ? answer
      : 'Full review.\n'.repeat(7000),
  permission_denials:
    mode === 'denied' || deniedRead
      ? [
          deniedRead
            ? {
                tool_name: 'Read',
                tool_use_id: 'denied-read',
                tool_input: { file_path: join(process.cwd(), 'plan.md') },
              }
            : {
                tool_name: 'Write',
                tool_use_id: 'denied-write',
                tool_input: { file_path: join(process.cwd(), 'forbidden.txt') },
              },
        ]
      : [],
};

if (
  mode === 'claude-requires-action' &&
  process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === '1'
)
  emit({
    type: 'system',
    subtype: 'session_state_changed',
    session_id,
    state: 'requires_action',
  });

if (mode === 'claude-failed-then-success')
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    session_id,
    is_error: true,
    errors: ['Native execution error.'],
    permission_denials: [],
  });

if (mode !== 'claude-unreported-model')
  emit({
    type: 'assistant',
    ...(mode !== 'claude-missing-answer-id' && { session_id }),
    message: {
      model: responseModel,
      content: [
        {
          type: 'text',
          text:
            mode === 'claude-mismatched-answer'
              ? 'Earlier assistant text.'
              : result.result,
        },
      ],
    },
  });

// a hooked launch runs the wrapper's own Stop hook as Claude would, once the test has seen the turn without a report
if (report) {
  await report;
  const [{ command, args }] = hooks.Stop[0].hooks;

  const stdout = execFileSync(command, args, {
    encoding: 'utf8',
    input: JSON.stringify({
      session_id,
      transcript_path: join(process.cwd(), 'transcript.jsonl'),
      cwd: process.cwd(),
      permission_mode: 'default',
      hook_event_name: 'Stop',
      stop_hook_active: false,
      effort: { level: 'medium' },
    }),
  });

  emit({
    type: 'system',
    subtype: 'hook_response',
    session_id,
    hook_id: 'stop-hook',
    hook_name: 'Stop',
    hook_event: 'Stop',
    output: stdout,
    stdout,
    stderr: '',
    exit_code: 0,
    outcome: 'success',
    uuid: 'stop-hook-response',
  });
}

if (release) await release;

// a plan review's send deadline fires while its result is still pending
if (mode === 'send-deadline') await marker('send-deadline-fired');

emit(result);

// the second tool's progress tells the test that the wrapper consumed the first result.
if (mode === 'later-turn') read('read-b');

if (mode === 'claude-denied-then-result')
  emit({ ...result, permission_denials: [] });

if (mode === 'claude-rate-after')
  emit({
    type: 'rate_limit_event',
    session_id,
    rate_limit_info: {
      status: 'rejected',
      rateLimitType: 'seven_day',
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
    },
  });

if (
  (mode === 'claude-started-turn' ||
    mode === 'claude-bad-state' ||
    mode === 'claude-missing-state-id') &&
  process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === '1'
) {
  emit({
    type: 'system',
    subtype: 'session_state_changed',
    ...(mode !== 'claude-missing-state-id' && { session_id }),
    state: mode === 'claude-bad-state' ? 'unknown-state' : 'running',
  });

  emit({
    type: 'system',
    subtype: 'init',
    session_id,
    model: 'claude-response',
  });
}

writeFileSync('result-sent', 'yes');

if (
  mode === 'review-empty-turn' ||
  mode === 'claude-unfinished-turn' ||
  laterModel
) {
  emit({
    type: 'assistant',
    session_id,
    message: {
      model: laterModel ? 'claude-response' : 'claude-observed',
      content: [],
    },
  });

  if (mode !== 'claude-unfinished-turn')
    emit({
      type: 'result',
      subtype: 'success',
      session_id,
      is_error: false,
      result: '',
      permission_denials: [],
    });
}

if (mode === 'nonzero') process.exitCode = 2;
else if (mode === 'held-pipe') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},600_000)'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  writeFileSync('descendant.pid', String(child.pid));
  child.unref();
} else if (exit) {
  // let stdout drain before exit so the wrapper receives the full result.
  void exit.then(() => {
    // a finished background task starts a turn after the first result
    if (mode === 'later-turn' || mode === 'repeat-turn')
      emit({
        type: 'result',
        subtype: 'success',
        session_id,
        is_error: false,
        result: answer,
        permission_denials: [],
      });
  });
}

// a plan review's resend request gets review-resend.txt, or the first reply again
const resend = await nextFrame();

if (resend?.type === 'user') {
  writeFileSync('resend.json', JSON.stringify(resend.message.content));

  const text = existsSync('review-resend.txt')
    ? readFileSync('review-resend.txt', 'utf8')
    : result.result;

  emit({
    type: 'assistant',
    session_id,
    message: { model: responseModel, content: [{ type: 'text', text }] },
  });

  emit({ ...result, result: text, permission_denials: [] });
}
