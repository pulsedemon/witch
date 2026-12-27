import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join } from 'node:path';
import timers from 'node:timers/promises';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { onTestFinished, test, vi } from 'vitest';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import { boundMarker } from '../../src/agents/familiar-report.js';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { parseCommand } from '../../src/cli/cli-control.js';
import { repeatAnswerInstruction } from '../../src/cli/cli-familiar.js';
import {
  FamiliarReports,
  startupDeadlineMs,
  watchSuspension,
} from '../../src/cli/familiar-run.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import { identifyProcess, ps, runs } from '../../src/persistence/process.js';
import {
  assertEffortHooks,
  claudeFamiliar,
  releaseClaude,
  launchedSettings,
} from '../fixtures/claude-familiar.js';
import {
  cliDeadlineHook,
  shortControlWindow,
} from '../fixtures/cli-deadline.js';
import { killRecorded } from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { exists, within, written } from '../fixtures/within.js';

const closedInput = ['--import', cliDeadlineHook('closed-input')];

function stubbornClaude(
  mode:
    | 'claude-closed-input-ignore-term'
    | 'claude-closes-input-on-stop'
    | 'ignore-term',
  preload: string[] = [],
  handle?: Parameters<typeof claudeFamiliar>[1],
) {
  return claudeFamiliar(mode, handle, undefined, [], {
    ...(mode !== 'ignore-term' && { prompt: 'x'.repeat(1 << 20) }),
    preload,
    manualEscalation: true,
  });
}

async function acknowledged(file: string, signal: AbortSignal) {
  await files.appendFile(file, '');
  await written(file, async () => (await readFile(file)).length > 0, signal);
}

/** Claude can handle SIGTERM before the wrapper arms its escalation. */
async function escalate(
  f: Awaited<ReturnType<typeof claudeFamiliar>>,
  signal: AbortSignal,
) {
  await acknowledged(join(f.root, 'kill-armed'), signal);
  await acknowledged(join(f.root, 'terminated'), signal);
  assert.ok(f.child.kill('SIGUSR2'));
}

test('a Claude familiar signals each published request without directory notifications', async ({
  onTestFinished,
}) => {
  const f = await claudeFamiliar();
  onTestFinished(f.close);
  const messages: unknown[] = [];
  f.child.on('message', (message) => messages.push(message));
  assert.equal(await f.closed, 0, f.output().stderr);
  assert.equal(f.requests[0]!.action.kind, 'familiar-register');
  assert.equal(f.updates().at(-1)!.progress.status, 'completed');

  assert.deepEqual(
    messages,
    f.requests.map(() => 'posted'),
  );
});

test('a familiar launched from a foreground Claude command is backgrounded, registers and exits 0', async () => {
  let owner: ClaudeCommands | undefined;
  let stdout = () => '';
  let registrations = 0;
  const backgrounded: string[] = [];

  const emit = (fields: object) =>
    owner!.receive({
      type: 'system',
      session_id: 'session',
      uuid: randomUUID(),
      ...fields,
    } as SDKMessage);

  const f = await claudeFamiliar('success', async (request) => {
    if (!owner) {
      owner = new ClaudeCommands(
        {
          getTaskOutput: async () => ({ output: stdout() }),
          backgroundTasks: async (toolUse) => {
            backgrounded.push(toolUse);

            emit({
              subtype: 'task_updated',
              task_id: 'launch',
              patch: { is_backgrounded: true },
            });

            return true;
          },
          stopTask: async () => {},
        },
        {
          directory: '',
          conversation: request.conversation,
          activation: request.activation,
        },
        () => 'session',
        () => false,
        () => {},
      );

      emit({
        subtype: 'task_started',
        task_id: 'launch',
        task_type: 'local_bash',
        tool_use_id: 'toolu_launch',
        description: 'familiar',
        is_backgrounded: false,
      });
    }

    if (request.action.kind === 'familiar-register') registrations++;

    return owner.report(request.action as FamiliarAction, request.deadline);
  });

  stdout = () => f.output().stdout;

  try {
    assert.equal(
      await within(f.closed, 20_000, 'foreground familiar'),
      0,
      f.output().stderr,
    );

    assert.deepEqual(backgrounded, ['toolu_launch']);
    assert.doesNotMatch(f.output().stderr, /registration timed out/);

    assert.equal(
      f
        .output()
        .stdout.split('\n')
        .filter((line) => line.startsWith('WITCH_FAMILIAR ')).length,
      registrations,
    );
  } finally {
    await f.close();
  }
});

test('a Claude familiar with discarded stdout fails on its first pending registration', async () => {
  const f = await claudeFamiliar(
    'success',
    async () => ({ kind: 'familiar-pending' }),
    undefined,
    [],
    {
      discardStdout: true,
      // keeps a regression to the window's timeout inside the test timeout
      preload: ['--import', cliDeadlineHook('control-window')],
    },
  );

  try {
    assert.equal(await f.closed, 1);
    await assert.rejects(readFile(join(f.root, 'started')), { code: 'ENOENT' });
    assert.equal(f.requests.length, 1);
    const message = /stdout is discarded\. Keep its stdout connected/;
    assert.match(f.output().stderr, message);
    assert.match(await readFile(join(f.root, 'report.txt'), 'utf8'), message);
  } finally {
    await f.close();
  }
});

test("the wrapper retries a lost marker, preserves native inputs and saves the latest turn's result only after child exit", async (t) => {
  const tmp = await scratch('witch-native-tmp-');
  vi.stubEnv('TMPDIR', tmp);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  let registrations = 0;

  const f = await claudeFamiliar(
    'later-turn',
    async (request) => ({
      kind:
        request.action.kind === 'familiar-register'
          ? ++registrations === 1
            ? 'familiar-pending'
            : 'familiar-registered'
          : 'familiar-updated',
    }),
    undefined,
    [],
    { preload: ['--import', cliDeadlineHook('registration-retry')] },
  );

  const waiting = new AbortController();

  try {
    const progress = f.received(
      ({ action }) =>
        action.kind === 'familiar-update' &&
        action.progress.status === 'running' &&
        action.progress.tools === 2,
      AbortSignal.any([t.signal, waiting.signal]),
    );

    assert.equal(
      await Promise.race([progress, f.closed]),
      true,
      f.output().stderr,
    );

    assert.equal(await readFile(join(f.root, 'report.txt'), 'utf8'), '');

    assert.equal(
      f.updates().some((action) => action.progress.status !== 'running'),
      false,
    );

    const launch = await f.launch();
    const at = launch.argv.indexOf('--settings') + 1;
    const { hooks, ...settings } = launchedSettings(launch.argv);

    assert.deepEqual(launch.argv.with(at, 'settings'), [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--settings',
      'settings',
      '--include-hook-events',
      '--append-system-prompt',
      repeatAnswerInstruction,
      '--model',
      'requested-alias',
      '--effort',
      'high',
      '--permission-prompts',
      'none',
    ]);

    assert.deepEqual(settings, {
      env: {
        CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
        CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
        CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
        CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
      },
    });

    assertEffortHooks(hooks);

    // a hooked familiar's effort comes from its hook, so it asks for no launch settings
    assert.deepEqual(launch.input, [
      {
        type: 'user',
        message: { role: 'user', content: 'Read the supplied plan.' },
        parent_tool_use_id: null,
        session_id: '',
      },
    ]);

    assert.equal(launch.mark, 'kept');
    assert.equal(launch.tmp, tmp);
    await releaseClaude(f.root, 'exit');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.requests[0]!.deadline, f.requests[1]!.deadline);
    assert.equal(f.updates().at(-1)!.progress.model, 'claude-response');
    assert.equal(f.updates().at(-1)!.progress.tools, 2);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    const answer = '{"verdict":"final"}';
    const report = `${'Full review.\n'.repeat(7000)}\n\n${answer}`;
    assert.equal(await readFile(join(f.root, 'report.txt'), 'utf8'), answer);
    assert.equal((await stat(join(f.root, 'report.txt'))).mode & 0o777, 0o600);

    const markers = f
      .output()
      .stdout.split('\n')
      .filter((line) => line.startsWith('WITCH_FAMILIAR '));

    assert.equal(markers.length, 2);
    assert.equal(markers[0], markers[1]);

    for (const [index, line] of markers.entries()) {
      const request = f.requests[index]!;
      const marker = boundMarker(line, request);
      assert.ok(marker);
      assert.equal(request.action.kind, 'familiar-register');
      const { warningCwd, ...action } = request.action;
      assert.ok(warningCwd && isAbsolute(warningCwd));

      assert.deepEqual(action, {
        kind: 'familiar-register',
        run: marker.run,
        name: 'plan review',
        runtime: 'claude',
        pid: f.child.pid,
        warningScope: true,
      });
    }

    assert.equal(
      f.output().stdout,
      `${markers.join('\n')}\n${report}\n\nSaved report: ${join(f.root, 'report.txt')}\n`,
    );

    assert.equal(f.output().stderr, 'native stderr\n');
    assert.equal(await identifyProcess(launch.pid), undefined);
  } finally {
    waiting.abort();
    await f.close();
  }
});

test('an answer the familiar repeats after a background turn is saved once', async () => {
  const f = await claudeFamiliar('repeat-turn');

  try {
    await f.ready();
    await releaseClaude(f.root, 'exit');
    assert.equal(await f.closed, 0, f.output().stderr);

    assert.equal(
      await readFile(join(f.root, 'report.txt'), 'utf8'),
      '{"verdict":"final"}',
    );
  } finally {
    await f.close();
  }
});

/** the Claude fixture's process, from the pid it writes before reading its input; undefined once it has exited. */
async function nativeChild(
  signal: AbortSignal,
  root: string,
): Promise<ProcessIdentity | undefined> {
  const started = join(root, 'started');
  await files.appendFile(started, '');
  let pid = 0;

  await written(
    started,
    async () => {
      pid = Number(await readFile(started, 'utf8'));

      return pid > 0;
    },
    signal,
  );

  return identifyProcess(pid);
}

test('teardown cancels a queued prompt before killing the wrapper', async () => {
  const f = await stubbornClaude('claude-closes-input-on-stop', [
    '--import',
    "data:text/javascript,process.kill(process.pid, 'SIGSTOP')",
  ]);

  const errors: Error[] = [];
  f.child.stdin.on('error', (error) => errors.push(error));
  assert.ok(f.child.stdin.writableLength > 0);

  f.afterTeardown(() => {
    assert.equal(f.child.signalCode, 'SIGKILL');
    assert.deepEqual(errors, []);
  });
});

test('teardown stops the wrapper and Claude without a recorded native pid', async ({
  signal,
}) => {
  const f = await stubbornClaude(
    'claude-closed-input-ignore-term',
    closedInput,
  );

  await acknowledged(join(f.root, 'terminated'), signal);
  await acknowledged(join(f.root, 'kill-armed'), signal);

  f.afterTeardown(async () => {
    const pid = Number(await readFile(join(f.root, 'started'), 'utf8'));
    const states = await ps('stat=', [pid]);
    assert.equal(f.child.signalCode, 'SIGKILL');
    assert.ok(states.every((state) => state.trim().startsWith('Z')));
  });
});

test('a Claude child killed by another process before the kill escalation reports a stop', async ({
  signal,
}) => {
  const f = await stubbornClaude(
    'claude-closed-input-ignore-term',
    closedInput,
  );

  const child = await nativeChild(signal, f.root);
  assert.ok(child);
  await acknowledged(join(f.root, 'terminated'), signal);
  assert.ok(await killRecorded(child));
  assert.equal(await f.closed, 130, f.output().stderr);
  const { progress } = f.updates().at(-1)!;
  assert.equal(progress.status, 'stopped');
  assert.match(progress.report ?? '', /Could not send the prompt/);
  assert.match(progress.report ?? '', /Claude task stopped \(SIGKILL\)/);
});

test('a Claude familiar whose stdin stays open fails at the startup deadline', async () => {
  const root = await scratch('witch-stdin-deadline-');
  const hook = join(root, 'startup-deadline.mjs');

  await writeFile(
    hook,
    `const timeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, milliseconds, ...rest) =>
  milliseconds === ${startupDeadlineMs} ? setImmediate(callback, ...rest) : timeout(callback, milliseconds, ...rest);
`,
  );

  const f = await claudeFamiliar('success', undefined, undefined, [], {
    openStdin: true,
    preload: ['--import', hook],
  });

  try {
    assert.equal(await within(f.closed, 10_000, 'the deadline'), 1);
    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'failed');

    assert.match(
      progress.report ?? '',
      /Supply the Claude familiar prompt on stdin\. Its input did not end within/,
    );

    await assert.rejects(readFile(join(f.root, 'started')), {
      code: 'ENOENT',
    });
  } finally {
    await f.close();
  }
});

/** advance only the prompt write's deadline, even if the wrapper already cancelled it. */
async function sendDeadline() {
  const hook = join(await scratch('witch-send-deadline-'), 'deadline.mjs');

  await writeFile(
    hook,
    `import { writeFileSync } from 'node:fs';
const cancel = globalThis.clearTimeout;
const deadline = new Promise((resolve) => process.once('SIGUSR2', resolve));
globalThis.sendDeadline = (expire) => {
  const timer = {};
  globalThis.clearTimeout = (handle) => {
    if (handle === timer) expire = undefined;
    else cancel(handle);
  };
  deadline.then(() => {
    expire?.();
    writeFileSync('deadline-checked', 'yes');
  });
  return timer;
};
`,
  );

  return ['--import', hook, '--import', cliDeadlineHook('send-deadline')];
}

test('a Claude familiar whose prompt write never finishes fails at the startup deadline', async ({
  signal,
}) => {
  const f = await stubbornClaude(
    'claude-closes-input-on-stop',
    await sendDeadline(),
  );

  const child = await nativeChild(signal, f.root);
  assert.ok(child);
  assert.ok(f.child.kill('SIGUSR2'));
  await escalate(f, signal);
  assert.equal(await f.closed, 1, f.output().stderr);
  const { progress } = f.updates().at(-1)!;
  assert.equal(progress.status, 'failed');

  assert.match(
    progress.report ?? '',
    /Could not send the prompt: its write did not finish within/,
  );

  // the child's close after the deadline's SIGTERM must not fail the send again
  assert.equal(await readFile(join(f.root, 'terminated'), 'utf8'), 'x');
  assert.equal(await runs(child), false);
});

test('a Claude familiar whose prompt was sent keeps running past the startup deadline', async ({
  signal,
}) => {
  const f = await claudeFamiliar(
    'claude-effort-gated',
    undefined,
    undefined,
    [],
    {
      preload: await sendDeadline(),
    },
  );

  try {
    await f.received(
      ({ action }) =>
        action.kind === 'familiar-update' &&
        action.progress.status === 'running' &&
        action.progress.tools === 2,
      signal,
    );

    await releaseClaude(f.root, 'report');
    const checked = join(f.root, 'deadline-checked');
    await writeFile(checked, '');
    assert.ok(f.child.kill('SIGUSR2'));

    await written(
      checked,
      async () => (await readFile(checked, 'utf8')) === 'yes',
      signal,
    );

    await releaseClaude(f.root, 'release');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
  } finally {
    await f.close();
  }
});

test('a Claude familiar on a terminal fails before it waits for stdin', async () => {
  const root = await scratch('witch-stdin-tty-');
  const hook = join(root, 'tty.mjs');

  await writeFile(
    hook,
    `Object.defineProperty(process.stdin, 'isTTY', { value: true });\n`,
  );

  const f = await claudeFamiliar('success', undefined, undefined, [], {
    openStdin: true,
    preload: ['--import', hook],
  });

  try {
    // well inside the unshortened startup deadline
    assert.equal(await within(f.closed, 10_000, 'the rejection'), 1);
    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'failed');

    assert.match(
      progress.report ?? '',
      /Supply the Claude familiar prompt on stdin\./,
    );

    assert.doesNotMatch(progress.report ?? '', /did not end/);

    await assert.rejects(readFile(join(f.root, 'started')), {
      code: 'ENOENT',
    });
  } finally {
    await f.close();
  }
});

test('a Claude familiar with an empty stdin prompt fails before launch, even beside a positional prompt', async () => {
  const f = await claudeFamiliar('success', undefined, undefined, [], {
    prompt: '',
    positional: ['Read the supplied plan.'],
  });

  try {
    assert.notEqual(await f.closed, 0);

    assert.match(
      f.output().stderr,
      /Supply the Claude familiar prompt on stdin\./,
    );

    assert.equal(f.updates().at(-1)!.progress.status, 'failed');

    assert.match(
      f.updates().at(-1)!.progress.report ?? '',
      /Supply the Claude familiar prompt on stdin\./,
    );

    await assert.rejects(readFile(join(f.root, 'started')), {
      code: 'ENOENT',
    });
  } finally {
    await f.close();
  }
});

test('a stop while a failure is being reported keeps the exit code on the reported failure', async ({
  signal,
}) => {
  const root = await scratch('witch-stop-observed-');
  const observed = join(root, 'stop-observed');
  const hook = join(root, 'stop-observed.mjs');

  await writeFile(
    hook,
    `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setImmediate(() => writeFileSync(${JSON.stringify(observed)}, 'yes')));
`,
  );

  const wrapper: { stop?: () => void } = {};

  const f = await claudeFamiliar(
    'success',
    async (request) => {
      if (
        request.action.kind === 'familiar-update' &&
        request.action.progress.status === 'failed'
      ) {
        wrapper.stop!();
        // the reply waits until the wrapper has handled the stop
        await acknowledged(observed, signal);
      }

      return {
        kind:
          request.action.kind === 'familiar-register'
            ? 'familiar-registered'
            : 'familiar-updated',
      };
    },
    undefined,
    [],
    { prompt: '', preload: ['--import', hook] },
  );

  wrapper.stop = () => f.child.kill('SIGTERM');

  try {
    assert.equal(await f.closed, 1, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'failed');
    assert.equal(await readFile(observed, 'utf8'), 'yes');
  } finally {
    await f.close();
  }
});

test('a Claude familiar whose prompt cannot be sent fails rather than stopping', async ({
  signal,
}) => {
  // larger than a pipe buffer, so the write is still pending when the child closes its input
  const f = await claudeFamiliar(
    'claude-closed-input',
    undefined,
    undefined,
    [],
    {
      prompt: 'x'.repeat(1 << 20),
      preload: closedInput,
    },
  );

  let child: ProcessIdentity | undefined;

  try {
    child = await nativeChild(signal, f.root);
    assert.equal(await f.closed, 1, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'failed');

    assert.match(
      f.updates().at(-1)!.progress.report ?? '',
      /Could not send the prompt/,
    );
  } finally {
    await killRecorded(child);
    await f.close();
  }
});

test('a Claude familiar whose child exits while its prompt is sent reports the exit, not the broken pipe', async () => {
  const f = await claudeFamiliar(
    'claude-exit-mid-prompt',
    undefined,
    undefined,
    [],
    {
      prompt: 'x'.repeat(1 << 20),
    },
  );

  try {
    assert.equal(await f.closed, 1, f.output().stderr);
    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'failed');
    assert.match(progress.report ?? '', /Claude exited with code 3/);
    assert.doesNotMatch(progress.report ?? '', /Could not send/);
  } finally {
    await f.close();
  }
});

test('a Claude familiar whose prompt cannot be sent fails when its child needs the kill escalation', async ({
  signal,
}) => {
  const f = await stubbornClaude(
    'claude-closed-input-ignore-term',
    closedInput,
  );

  const child = await nativeChild(signal, f.root);
  assert.ok(child);
  await escalate(f, signal);
  assert.equal(await f.closed, 1, f.output().stderr);
  assert.equal(f.updates().at(-1)!.progress.status, 'failed');
  assert.equal(await runs(child), false);
});

test('a Claude familiar stopped while its child closes the unsent prompt reports only the stop', async ({
  signal,
}) => {
  const checked = join(await scratch('witch-stopped-send-'), 'checked');
  await writeFile(checked, 'pending');

  const f = await stubbornClaude('claude-closes-input-on-stop', [
    '--import',
    cliDeadlineHook('closed-input', checked),
  ]);

  await acknowledged(join(f.root, 'started'), signal);
  assert.ok(f.child.kill('SIGTERM'));
  await written(checked, async () => (await stat(checked)).size === 0, signal);
  await escalate(f, signal);
  assert.equal(await f.closed, 130, f.output().stderr);
  const { progress } = f.updates().at(-1)!;
  assert.equal(progress.status, 'stopped');
  assert.doesNotMatch(progress.report ?? '', /Could not send/);
});

for (const readOnlyReview of [false, true])
  test(`a Claude ${readOnlyReview ? 'review' : 'familiar'} whose child is stopped while its prompt is sent reports a stop`, async ({
    onTestFinished,
    signal,
  }) => {
    const hook = join(await scratch('witch-child-stop-'), 'hold.mjs');

    // the broken-pipe preload marks the failure timer just before scheduling it. only the child may send SIGTERM here.
    await writeFile(
      hook,
      `import { existsSync, writeFileSync } from 'node:fs';
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => {
  if (!existsSync('broken-pipe')) return timeout(callback, ms, ...args);
  globalThis.setTimeout = timeout;
  writeFileSync('stop', 'yes', { flag: 'r+' });
};
`,
    );

    const f = await claudeFamiliar(
      'claude-signaled',
      async (request) =>
        request.action.kind === 'familiar-register'
          ? {
              kind: 'familiar-registered',
              ...(readOnlyReview && { readOnlyReview: true }),
            }
          : { kind: 'familiar-updated' },
      undefined,
      [],
      { prompt: 'x'.repeat(1 << 20), preload: ['--import', hook] },
    );

    onTestFinished(f.close);
    const child = await nativeChild(signal, f.root);

    onTestFinished(async () => {
      await killRecorded(child);
    });

    const code = await f.closed;
    const { stdout, stderr } = f.output();
    assert.equal(code, 130, stderr || stdout);
    assert.ok(await exists(join(f.root, 'broken-pipe')));
    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'stopped');
    assert.match(progress.report ?? '', /Claude task stopped \(SIGTERM\)/);
    assert.doesNotMatch(progress.report ?? '', /Could not send the prompt/);
  });

test('a Claude familiar stopped while it reads its prompt from stdin exits', async ({
  signal,
}) => {
  const root = await scratch('familiar-stdin-read-');
  const reading = join(root, 'reading');
  const hook = join(root, 'reading.mjs');

  await writeFile(
    hook,
    `import { writeFileSync } from 'node:fs';
const setEncoding = process.stdin.setEncoding.bind(process.stdin);
process.stdin.setEncoding = (encoding) => {
  writeFileSync(${JSON.stringify(reading)}, 'yes');
  return setEncoding(encoding);
};
`,
  );

  const f = await claudeFamiliar('success', undefined, undefined, [], {
    openStdin: true,
    preload: ['--import', hook],
  });

  try {
    await acknowledged(reading, signal);
    f.child.kill('SIGTERM');
    assert.equal(await f.closed, 130);
    const output = f.output().stdout + f.output().stderr;
    assert.match(output, /Familiar stopped before launch\./);
    assert.doesNotMatch(output, /Premature close/);

    assert.deepEqual(f.updates().at(-1)!.progress, {
      status: 'stopped',
      report: 'Familiar stopped before launch.',
    });

    await assert.rejects(readFile(join(f.root, 'started')), {
      code: 'ENOENT',
    });
  } finally {
    await f.close();
  }
});

test('a hooked Claude reviewer with strict MCP config answers while stdin stays open for a resend', async ({
  onTestFinished,
}) => {
  const f = await claudeFamiliar(
    'success',
    async ({ action }) =>
      action.kind === 'familiar-register'
        ? {
            kind: 'familiar-registered',
            readOnlyReview: true,
            reviewTargets: ['plan.md'],
          }
        : { kind: 'familiar-updated' },
    undefined,
    [],
    { positional: ['--strict-mcp-config'] },
  );

  onTestFinished(f.close);
  assert.equal(await f.closed, 0, f.output().stderr);
  const { argv, input } = await f.launch();
  assert.ok(argv.includes('--strict-mcp-config'));
  assertEffortHooks(launchedSettings(argv).hooks);
  assert.equal(input.length, 1);
  assert.equal(f.updates().at(-1)!.progress.status, 'completed');
});

const reviewerCall = {
  findings: [
    { file: 'plan.md', line: 1, blocking: true, summary: 'a', correction: 'b' },
  ],
};

for (const [name, background] of [
  [
    'saves its accepted findings call, with the findings server in its launch',
    false,
  ],
  [
    'keeps its accepted findings call through a later turn that only repeats its reply',
    true,
  ],
] as const)
  test(`a registered Claude file reviewer ${name}`, async ({
    onTestFinished,
  }) => {
    const f = await claudeFamiliar(
      'success',
      async ({ action }) =>
        action.kind === 'familiar-register'
          ? {
              kind: 'familiar-registered',
              readOnlyReview: true,
              reviewTargets: ['plan.md'],
            }
          : { kind: 'familiar-updated' },
      undefined,
      [],
      {
        files: {
          'review-reply.txt': 'Full review.',
          'review-tool-calls.json': JSON.stringify([reviewerCall]),
          ...(background && { 'review-background-turn.txt': 'Done.' }),
        },
      },
    );

    onTestFinished(f.close);
    assert.equal(await f.closed, 0, f.output().stderr);
    const fenced = ['```json', JSON.stringify(reviewerCall), '```'].join('\n');
    assert.equal(await readFile(join(f.root, 'report.txt'), 'utf8'), fenced);
    // the published row shows the findings too, not only the saved file
    assert.ok(f.updates().at(-1)!.progress.report?.includes(fenced));
    const { argv } = await f.launch();
    const { mcpServers } = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]!);
    assert.deepEqual(Object.keys(mcpServers), ['witch']);
    assert.ok(argv.includes('mcp__witch__report_findings'));
  });

test('a lean familiar starts Claude with hooks, MCP servers and slash commands off', async () => {
  const f = await claudeFamiliar('repeat-turn', undefined, undefined, [
    '--lean',
  ]);

  try {
    await f.ready();
    await releaseClaude(f.root, 'exit');
    assert.equal(await f.closed, 0, f.output().stderr);

    assert.deepEqual((await f.launch()).argv, [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--settings',
      JSON.stringify({
        env: {
          CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
          CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
          CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
          CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
        },
        disableAllHooks: true,
      }),
      '--append-system-prompt',
      repeatAnswerInstruction,
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--model',
      'requested-alias',
      '--effort',
      'high',
      '--permission-prompts',
      'none',
    ]);

    // a lean familiar has no effort hook, so it reads the effort Claude resolves at launch
    assert.deepEqual((await f.launch()).input.slice(1), [
      {
        type: 'control_request',
        request_id: 'witch-settings',
        request: { subtype: 'get_settings' },
      },
    ]);
  } finally {
    await f.close();
  }
});

test('a completed familiar saves only its answer while its denials stay in stdout and its final report', async () => {
  const f = await claudeFamiliar('denied');

  try {
    assert.equal(
      await within(f.closed, 5000, 'denied completion'),
      0,
      f.output().stderr,
    );

    const answer = 'Full review.\n'.repeat(7000);
    const report = `${answer}\n\nPermission denied: Write  ./forbidden.txt`;
    const final = f.updates().at(-1)!.progress;
    assert.equal(final.status, 'completed');
    assert.equal(final.report, report);
    assert.equal(await readFile(join(f.root, 'report.txt'), 'utf8'), answer);

    const markers = f
      .output()
      .stdout.split('\n')
      .filter((line) => line.startsWith('WITCH_FAMILIAR '));

    assert.equal(
      f.output().stdout,
      `${markers.join('\n')}\n${report}\n\nSaved report: ${join(f.root, 'report.txt')}\n`,
    );
  } finally {
    await f.close();
  }
});

test('a slow accepted progress reply is not republished and the terminal snapshot follows it', async ({
  signal,
}) => {
  let delayed = false;
  const answer = Promise.withResolvers<void>();
  const pushed = join(await scratch('witch-terminal-report-'), 'marker');
  await writeFile(pushed, 'pending');

  const f = await claudeFamiliar(
    'success',
    async (request) => {
      if (request.action.kind === 'familiar-register')
        return { kind: 'familiar-registered' };

      if (!delayed) {
        delayed = true;
        await answer.promise;
      }

      return { kind: 'familiar-updated' };
    },
    undefined,
    [],
    { preload: ['--import', cliDeadlineHook('terminal-report', pushed)] },
  );

  try {
    // after writing the marker, the wrapper queues the terminal snapshot in the same turn, before it can process the reply.
    await written(pushed, async () => (await stat(pushed)).size === 0, signal);
    answer.resolve();
    assert.equal(await f.closed, 0, f.output().stderr);
    const updates = f.updates();
    const sequences = updates.map((action) => action.sequence);
    assert.equal(sequences[0], 0);

    assert.deepEqual(
      sequences,
      [...new Set(sequences)].sort((a, b) => a - b),
    );

    assert.equal(updates.at(-1)!.progress.status, 'completed');
    assert.equal(updates.at(-1)!.progress.tools, 2);
  } finally {
    answer.resolve();
    await f.close();
  }
});

test('SIGTERM escalates for an unresponsive child and reports stopped without accepting its early success result', async ({
  signal,
}) => {
  const f = await stubbornClaude('ignore-term');
  const child = await nativeChild(signal, f.root);
  assert.ok(child);
  await f.ready();
  assert.ok(f.child.kill('SIGTERM'));
  await escalate(f, signal);
  assert.equal(await within(f.closed, 4000, 'signal escalation'), 130);
  assert.equal(f.updates().at(-1)!.progress.status, 'stopped');
  assert.match(f.updates().at(-1)!.progress.report!, /stopped \(SIGTERM\)/);
  assert.equal(await runs(child), false);
});

for (const kind of ['permission', 'malformed'] as const)
  test(`a retry wait crossing the deadline preserves the ${kind} reply failure`, async (t) => {
    const directory = await scratch('familiar-retry-deadline-');
    await mkdir(join(directory, 'inbox'));
    await mkdir(join(directory, 'replies'));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const originalRead = files.readFile;
    const delay = timers.setTimeout;

    const retry = vi
      .spyOn(timers, 'setTimeout')
      .mockImplementation((...args) => {
        if (args[0] !== 100) return delay(...args);

        now.mockReturnValue(31_001);

        return Promise.resolve();
      });

    const reply = vi
      .spyOn(files, 'readFile')
      .mockImplementation(
        async (...args: Parameters<typeof files.readFile>) => {
          if (!String(args[0]).startsWith(join(directory, 'replies')))
            return originalRead(...args);

          now.mockReturnValue(30_950);

          if (kind === 'permission')
            throw Object.assign(new Error('EACCES: reply unreadable'), {
              code: 'EACCES',
            });

          return '{\n';
        },
      );

    syncBuiltinESMExports();

    t.onTestFinished(() => {
      reply.mockRestore();
      retry.mockRestore();
      syncBuiltinESMExports();
    });

    const failed = Promise.withResolvers<Error>();

    const reports = new FamiliarReports(
      { directory, conversation: 'owner', activation: randomUUID() },
      randomUUID(),
      failed.resolve,
    );

    reports.push({ status: 'running' });
    const error = await within(failed.promise, 3000, 'original reply failure');

    assert.match(
      error.message,
      kind === 'permission' ? /EACCES: reply unreadable/ : /JSON/,
    );

    assert.equal(reports.error, error);

    await assert.rejects(
      reports.finish({ status: 'completed', report: 'not delivered' }),
      (failure) => failure === error,
    );

    assert.equal((await files.readdir(join(directory, 'inbox'))).length, 1);
  });

test('an explicit reporting rejection stops its child and exits failed', async ({
  signal,
}) => {
  const reject = Promise.withResolvers<void>();

  const f = await stubbornClaude('ignore-term', [], async (request) => {
    if (request.action.kind === 'familiar-register')
      return { kind: 'familiar-registered' };

    await reject.promise;

    return { kind: 'error', message: 'This native session closed.' };
  });

  onTestFinished(() => reject.resolve());
  const child = await nativeChild(signal, f.root);
  assert.ok(child);
  await f.ready();
  reject.resolve();
  await escalate(f, signal);
  assert.equal(await within(f.closed, 4000, 'rejected reporter cleanup'), 1);

  assert.match(
    await readFile(join(f.root, 'report.txt'), 'utf8'),
    /Familiar reporting failed: This native session closed\./,
  );

  assert.equal(await runs(child), false);
  assert.equal(f.updates().length, 1);
});

test('an error exit overrides a native success result', async () => {
  const f = await claudeFamiliar('nonzero');

  try {
    assert.equal(await f.closed, 1);
    assert.equal(f.updates().at(-1)!.progress.status, 'failed');

    assert.match(
      f.updates().at(-1)!.progress.report!,
      /Claude exited with code 2\./,
    );
  } finally {
    await f.close();
  }
});

/** skip one report window only once the host has the request and is withholding its reply. */
async function reportDeadline(marker?: string) {
  const hook = join(await scratch('witch-report-clock-'), 'clock.mjs');

  await writeFile(
    hook,
    `const now = Date.now;
process.once('SIGUSR2', () => {
  Date.now = () => now() + ${shortControlWindow};
});
`,
  );

  return [
    '--import',
    hook,
    '--import',
    cliDeadlineHook(marker ? 'progress-report' : 'final-report', marker),
  ];
}

test('an exhausted progress timeout leaves the child running and delivers its final report after recovery', async ({
  signal,
}) => {
  const gate = Promise.withResolvers<void>();
  const timedOut = join(await scratch('witch-progress-timeout-'), 'marker');
  await writeFile(timedOut, 'pending');

  const f = await claudeFamiliar(
    'gated',
    async (request) => {
      if (request.action.kind === 'familiar-register')
        return { kind: 'familiar-registered' };

      await gate.promise;

      return { kind: 'familiar-updated' };
    },
    undefined,
    [],
    { preload: await reportDeadline(timedOut) },
  );

  try {
    await f.ready();
    const launch = await f.launch();
    const native = await identifyProcess(launch.pid);
    assert.ok(native);

    await f.received(
      ({ action }) =>
        action.kind === 'familiar-update' &&
        action.progress.status === 'running',
      signal,
    );

    assert.ok(f.child.kill('SIGUSR2'));

    await written(
      timedOut,
      async () => (await stat(timedOut)).size === 0,
      signal,
    );

    assert.equal(f.child.exitCode, null);
    assert.deepEqual(await identifyProcess(launch.pid), native);
    await releaseClaude(f.root, 'exit');
    const expected = 'Full review.\n'.repeat(7000);
    const report = join(f.root, 'report.txt');

    await written(
      report,
      async () => (await readFile(report, 'utf8')) === expected,
      signal,
    );

    gate.resolve();

    assert.equal(
      await within(f.closed, 5000, 'recovered completion'),
      0,
      f.output().stderr,
    );

    assert.equal(await readFile(report, 'utf8'), expected);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    assert.equal(f.updates().at(-1)!.progress.report, expected);
    assert.equal(await identifyProcess(launch.pid), undefined);
  } finally {
    gate.resolve();
    await f.close();
  }
});

test('an exhausted final report timeout retains the result and exits failed', async ({
  signal,
}) => {
  const gate = Promise.withResolvers<void>();

  const f = await claudeFamiliar(
    'success',
    async (request) => {
      if (request.action.kind === 'familiar-register')
        return { kind: 'familiar-registered' };

      if (
        request.action.kind === 'familiar-update' &&
        request.action.progress.status !== 'running'
      )
        await gate.promise;

      return { kind: 'familiar-updated' };
    },
    undefined,
    [],
    { preload: await reportDeadline() },
  );

  try {
    await f.received(
      ({ action }) =>
        action.kind === 'familiar-update' &&
        action.progress.status === 'completed',
      signal,
    );

    assert.ok(f.child.kill('SIGUSR2'));

    assert.equal(
      await within(f.closed, 6000, 'final delivery budget'),
      1,
      f.output().stderr,
    );

    const report = await readFile(join(f.root, 'report.txt'), 'utf8');
    assert.ok(report.startsWith('Full review.\n'.repeat(7000)));

    assert.match(
      report,
      /Familiar reporting failed: Coordination result unknown/,
    );

    assert.ok(
      f
        .output()
        .stdout.endsWith(
          `${report}\n\nSaved report: ${join(f.root, 'report.txt')}\n`,
        ),
    );

    assert.equal(await identifyProcess((await f.launch()).pid), undefined);
  } finally {
    gate.resolve();
    await f.close();
  }
});

test('a descendant retaining stdout cannot hold the wrapper open after the review child exits', async ({
  onTestFinished,
  signal,
}) => {
  const f = await claudeFamiliar('held-pipe', undefined, undefined, [], {
    preload: ['--import', cliDeadlineHook('output-drain')],
  });

  const descendant = async () => {
    const pid = Number(
      await readFile(join(f.root, 'descendant.pid'), 'utf8').catch(() => ''),
    );

    return pid > 0 ? identifyProcess(pid) : undefined;
  };

  // a hook rather than finally, so a wrapper the pipe holds open is still cleaned up once the test times out
  onTestFinished(async () => {
    await killRecorded(await descendant());
    await f.close();
  });

  await f.received(
    ({ action }) =>
      action.kind === 'familiar-update' && action.progress.tools === 2,
    signal,
  );

  await releaseClaude(f.root, 'exit');
  assert.equal(await f.closed, 0, f.output().stderr);

  assert.ok(
    await descendant(),
    'the inherited pipe was still held when the wrapper completed',
  );

  assert.equal(f.updates().at(-1)!.progress.status, 'completed');
});

for (const refusal of ['registration', 'existing report'] as const)
  test(`${refusal} prevents the native launch`, async () => {
    const f = await claudeFamiliar(
      'success',
      async () => ({ kind: 'error', message: 'Stale activation.' }),
      refusal === 'existing report' ? 'Keep this report.' : undefined,
    );

    try {
      assert.equal(await f.closed, 1);

      await assert.rejects(readFile(join(f.root, 'started')), {
        code: 'ENOENT',
      });

      if (refusal === 'existing report') {
        assert.deepEqual(f.requests, []);

        assert.equal(
          await readFile(join(f.root, 'report.txt'), 'utf8'),
          'Keep this report.',
        );
      } else assert.match(f.output().stderr, /Stale activation/);
    } finally {
      await f.close();
    }
  });

test('familiar CLI arguments reject mixed actions and conflicting native stream modes before launch', () => {
  const args = [
    '--control-dir',
    '/control',
    '--control-conversation',
    'a',
    '--control-activation',
    randomUUID(),
    '--familiar-claude',
    'review',
    '--report-file',
    '/report',
  ];

  for (const extra of [
    ['--peers', '--'],
    ['--continue', '--'],
    ['--', '--output-format=json'],
    ['--', '--input-format', 'stream-json'],
    ['--', '--remote-control'],
    // Witch's own settings keep the routed model from being remapped or swapped
    ['--', '--settings', '{}'],
    // a second appended system prompt replaces Witch's answer instruction
    ['--', '--append-system-prompt', 'x'],
    [],
  ])
    assert.throws(() => parseCommand([...args, ...extra]));

  assert.deepEqual(
    parseCommand([
      ...args,
      '--',
      '--model',
      'opus',
      '--permission-mode',
      'manual',
      // the documented way to add instructions beside Witch's appended prompt
      '--append-system-prompt-file',
      'extra.md',
    ]).familiar?.args,
    [
      '--model',
      'opus',
      '--permission-mode',
      'manual',
      '--append-system-prompt-file',
      'extra.md',
    ],
  );
});

test('a run reports the time its process was suspended and stays silent without a gap', () => {
  vi.useFakeTimers({ now: 0 });

  try {
    const steady = watchSuspension();
    vi.advanceTimersByTime(60_000);
    assert.equal(steady(), undefined);
    const slept = watchSuspension();
    vi.advanceTimersByTime(4000);
    // the clock moves 26 minutes with no timer firing, as across a sleep
    vi.setSystemTime(Date.now() + 26 * 60_000);
    vi.advanceTimersByTime(2000);
    vi.setSystemTime(Date.now() + 25 * 60_000);

    assert.equal(
      slept(),
      'This run was suspended for 51M02S of its 51M06S, as when the Mac sleeps, so its elapsed time overstates its work.',
    );
  } finally {
    vi.useRealTimers();
  }
});
