import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { test, vi } from 'vitest';
import { ClaudeCommands } from '../../src/agents/claude/commands.js';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { parseCommand } from '../../src/cli/cli-control.js';
import { repeatAnswerInstruction } from '../../src/cli/cli-familiar.js';
import {
  FamiliarReports,
  startupDeadlineMs,
  watchSuspension,
} from '../../src/cli/familiar-run.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlRequest,
  ControlOutcome,
} from '../../src/persistence/control.js';
import { identifyProcess, runs } from '../../src/persistence/process.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { killRecorded } from '../fixtures/processes.js';
import { scratch } from '../fixtures/scratch.js';
import { appears, until, within } from '../fixtures/within.js';

async function fixture(
  mode = 'success',
  handle?: (request: ControlRequest) => Promise<ControlOutcome>,
  existing?: string,
  wrapper: readonly string[] = [],
  {
    prompt = 'Read the supplied plan.',
    openStdin = false,
    preload = [] as string[],
    positional = [] as string[],
  } = {},
) {
  const root = await scratch('witch-review-');
  await mkdir(join(root, 'bin'));

  await copyFile(
    fileURLToPath(new URL('../fixtures/claude-task.mjs', import.meta.url)),
    join(root, 'bin/claude'),
  );

  await chmod(join(root, 'bin/claude'), 0o700);

  if (existing) await writeFile(join(root, 'report.txt'), existing);

  const binding = {
    directory: join(root, 'control'),
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const requests: ControlRequest[] = [];
  const errors: unknown[] = [];

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      requests.push(request);

      if (handle) return handle(request);

      return {
        kind:
          request.action.kind === 'familiar-register'
            ? 'familiar-registered'
            : 'familiar-updated',
      };
    },
    (error) => errors.push(error),
  );

  const child = spawn(
    process.execPath,
    [
      ...preload,
      await compiledCli(),
      '--control-dir',
      binding.directory,
      '--control-conversation',
      binding.conversation,
      '--control-activation',
      binding.activation,
      '--familiar-claude',
      'plan review',
      '--report-file',
      join(root, 'report.txt'),
      ...wrapper,
      '--',
      '--model',
      'requested-alias',
      '--effort',
      'high',
      '--permission-prompts',
      'none',
      ...positional,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        WITCH_CLAUDE_EXECUTABLE: join(root, 'bin/claude'),
        WITCH_FAMILIAR_FIXTURE: mode,
        WITCH_FAMILIAR_MARK: 'kept',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';

  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  );

  if (openStdin) child.stdin.write(prompt);
  else child.stdin.end(prompt);

  return {
    root,
    child,
    requests,
    closed,
    output: () => ({ stdout, stderr }),
    updates: () =>
      requests.flatMap((request) =>
        request.action.kind === 'familiar-update' ? [request.action] : [],
      ),
    ready: () =>
      until('native result before exit', () =>
        readFile(join(root, 'result-sent')).then(
          () => true,
          () => false,
        ),
      ),
    launch: async () =>
      JSON.parse(await readFile(join(root, 'launched.json'), 'utf8')) as {
        pid: number;
        argv: string[];
        input: unknown[];
        mark: string;
        tmp: string;
      },
    close: async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGTERM');

      try {
        await within(closed, 4000, 'wrapper cleanup');
      } finally {
        await host.close();
      }

      assert.deepEqual(errors, []);
    },
  };
}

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

  const f = await fixture('success', async (request) => {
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

test("the wrapper retries a lost marker, preserves native inputs and saves the latest turn's result only after child exit", async () => {
  let registrations = 0;

  const f = await fixture('later-turn', async (request) => ({
    kind:
      request.action.kind === 'familiar-register'
        ? ++registrations === 1
          ? 'familiar-pending'
          : 'familiar-registered'
        : 'familiar-updated',
  }));

  try {
    await f.ready();

    assert.equal(
      f.updates().some((action) => action.progress.status !== 'running'),
      false,
    );

    const launch = await f.launch();

    assert.deepEqual(launch.argv, [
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
        },
      }),
      '--append-system-prompt',
      repeatAnswerInstruction,
      '--model',
      'requested-alias',
      '--effort',
      'high',
      '--permission-prompts',
      'none',
    ]);

    assert.deepEqual(launch.input, [
      {
        type: 'user',
        message: { role: 'user', content: 'Read the supplied plan.' },
        parent_tool_use_id: null,
        session_id: '',
      },
      {
        type: 'control_request',
        request_id: 'witch-settings',
        request: { subtype: 'get_settings' },
      },
    ]);

    assert.equal(launch.mark, 'kept');
    assert.equal(launch.tmp, process.env.TMPDIR);
    await writeFile(join(f.root, 'exit'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.requests[0]!.deadline, f.requests[1]!.deadline);

    assert.deepEqual(f.requests[0]!.action, {
      kind: 'familiar-register',
      run: (f.requests[0]!.action as { run: string }).run,
      name: 'plan review',
      runtime: 'claude',
    });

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

    assert.equal(
      f.output().stdout,
      `${markers.join('\n')}\n${report}\n\nSaved report: ${join(f.root, 'report.txt')}\n`,
    );

    assert.equal(f.output().stderr, 'native stderr\n');
    assert.equal(await identifyProcess(launch.pid), undefined);
  } finally {
    await f.close();
  }
});

test('an answer the familiar repeats after a background turn is saved once', async () => {
  const f = await fixture('repeat-turn');

  try {
    await f.ready();
    await writeFile(join(f.root, 'exit'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);

    assert.equal(
      await readFile(join(f.root, 'report.txt'), 'utf8'),
      '{"verdict":"final"}',
    );
  } finally {
    await f.close();
  }
});

test('an empty later result leaves the saved answer attributed to its original model', async () => {
  const f = await fixture('review-empty-turn');

  try {
    assert.equal(await f.closed, 0, f.output().stderr);

    assert.equal(
      await readFile(join(f.root, 'report.txt'), 'utf8'),
      'Full review.\n'.repeat(7000),
    );

    assert.equal(f.updates().at(-1)!.progress.model, 'claude-response');
    // Claude applied its effort to claude-observed, not to the answer's model
    assert.equal('effort' in f.updates().at(-1)!.progress, false);
  } finally {
    await f.close();
  }
});

test('a Claude familiar reports the effort Claude applied, not the one it requested', async () => {
  const f = await fixture('claude-effort-gated');

  try {
    await until('a running update with the applied effort', () =>
      f
        .updates()
        .some(
          ({ progress }) =>
            progress.status === 'running' && progress.effort === 'xhigh',
        ),
    );

    await writeFile(join(f.root, 'release'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    assert.equal(f.updates().at(-1)!.progress.effort, 'xhigh');

    // the fixture launches with --effort high
    assert.ok(
      f
        .updates()
        .every(({ progress }) =>
          [undefined, 'xhigh'].includes(progress.effort),
        ),
    );
  } finally {
    await f.close();
  }
});

test("a read-only Claude review's final update keeps the effort Claude applied to its answer's model", async () => {
  const f = await fixture('claude-effort-gated', async (request) => ({
    ...(request.action.kind === 'familiar-register'
      ? { kind: 'familiar-registered', readOnlyReview: true }
      : { kind: 'familiar-updated' }),
  }));

  try {
    await until('a running update with the applied effort', () =>
      f.updates().some(({ progress }) => progress.effort === 'xhigh'),
    );

    await writeFile(join(f.root, 'release'), 'yes');
    assert.equal(await f.closed, 0, f.output().stderr);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    assert.equal(f.updates().at(-1)!.progress.model, 'claude-observed');
    assert.equal(f.updates().at(-1)!.progress.effort, 'xhigh');
  } finally {
    await f.close();
  }
});

test("a read-only Claude review whose empty last answer has no model ends without the earlier answer's effort", async () => {
  const f = await fixture('review-effort-later-model', async (request) => ({
    ...(request.action.kind === 'familiar-register'
      ? { kind: 'familiar-registered', readOnlyReview: true }
      : { kind: 'familiar-updated' }),
  }));

  try {
    assert.equal(await f.closed, 1, f.output().stderr);
    const last = f.updates().at(-1)!.progress;
    assert.equal(last.status, 'failed');
    assert.match(last.report ?? '', /unreported model/);
    assert.equal('effort' in last, false);
  } finally {
    await f.close();
  }
});

/** the Claude fixture's process, from the pid it writes before reading its input; undefined once it has exited. */
async function nativeChild(root: string): Promise<ProcessIdentity | undefined> {
  let pid = 0;

  await until('the child', async () => {
    pid = Number(await readFile(join(root, 'started'), 'utf8').catch(() => ''));

    return pid > 0;
  });

  return identifyProcess(pid);
}

test('a Claude child killed by another process before the kill escalation reports a stop', async () => {
  const root = await scratch('witch-held-escalation-');
  const hook = join(root, 'held-escalation.mjs');

  // holds the wrapper's kill escalation, so the external kill always comes first
  await writeFile(
    hook,
    `const timeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, milliseconds, ...rest) => timeout(callback, milliseconds === 2000 ? 600_000 : milliseconds, ...rest);
`,
  );

  const f = await fixture(
    'claude-closed-input-ignore-term',
    undefined,
    undefined,
    [],
    { prompt: 'x'.repeat(1 << 20), preload: ['--import', hook] },
  );

  let child: ProcessIdentity | undefined;

  try {
    child = await nativeChild(f.root);

    // after the wrapper's SIGTERM for the failed send, before its kill escalation
    await until('the SIGTERM for the failed send', () =>
      readFile(join(f.root, 'terminated')).then(
        () => true,
        () => false,
      ),
    );

    process.kill(child!.pid, 'SIGKILL');
    assert.equal(await f.closed, 130, f.output().stderr);
    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'stopped');
    assert.match(progress.report ?? '', /Could not send the prompt/);
    assert.match(progress.report ?? '', /Claude task stopped \(SIGKILL\)/);
  } finally {
    await killRecorded(child);
    await f.close();
  }
});

test("a failed Claude review's report keeps its failed effort lookup", async () => {
  const f = await fixture(
    'review-later-model-settings-error',
    async (request) => ({
      ...(request.action.kind === 'familiar-register'
        ? { kind: 'familiar-registered', readOnlyReview: true }
        : { kind: 'familiar-updated' }),
    }),
  );

  try {
    assert.equal(await f.closed, 1, f.output().stderr);
    const { report } = f.updates().at(-1)!.progress;
    assert.match(report ?? '', /unreported model/);
    assert.match(report ?? '', /Claude did not report its effort: unsupported/);
  } finally {
    await f.close();
  }
});

test("a read-only Claude review's failed effort lookup reaches stderr", async () => {
  const f = await fixture('claude-settings-error', async (request) => ({
    ...(request.action.kind === 'familiar-register'
      ? { kind: 'familiar-registered', readOnlyReview: true }
      : { kind: 'familiar-updated' }),
  }));

  try {
    await f.closed;

    assert.match(
      f.output().stderr,
      /witch: Claude did not report its effort: unsupported/,
    );
  } finally {
    await f.close();
  }
});

test('a Claude familiar whose stdin stays open fails at the startup deadline', async () => {
  const root = await scratch('witch-stdin-deadline-');
  const hook = join(root, 'startup-deadline.mjs');

  await writeFile(
    hook,
    `const timeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, milliseconds, ...rest) => timeout(callback, milliseconds === ${startupDeadlineMs} ? 500 : milliseconds, ...rest);
`,
  );

  const f = await fixture('success', undefined, undefined, [], {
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

/** holds each startup deadline until the test writes `go` in the wrapper's cwd, then runs it and writes `fired`. */
async function deadlineHook(): Promise<string> {
  const hook = join(await scratch('witch-send-deadline-'), 'deadline.mjs');

  await writeFile(
    hook,
    `import { existsSync, writeFileSync } from 'node:fs';
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, milliseconds, ...rest) => {
  if (milliseconds !== ${startupDeadlineMs}) return timeout(callback, milliseconds, ...rest);
  const gate = setInterval(() => {
    if (!existsSync('go')) return;
    clearInterval(gate);
    callback(...rest);
    writeFileSync('fired', '');
  }, 20);
  return gate;
};
`,
  );

  return hook;
}

test('a Claude familiar whose prompt write never finishes fails at the startup deadline', async () => {
  const f = await fixture(
    'claude-closes-input-on-stop',
    undefined,
    undefined,
    [],
    {
      prompt: 'x'.repeat(1 << 20),
      preload: ['--import', await deadlineHook()],
    },
  );

  let child: ProcessIdentity | undefined;

  try {
    child = await nativeChild(f.root);
    assert.ok(child);
    await appears(join(f.root, 'trapped'), 'the stop trap');
    await writeFile(join(f.root, 'go'), '');

    assert.equal(
      await within(f.closed, 10_000, 'the send deadline'),
      1,
      f.output().stderr,
    );

    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'failed');

    assert.match(
      progress.report ?? '',
      /Could not send the prompt: its write did not finish within/,
    );

    // the child's close after the deadline's SIGTERM must not fail the send again
    assert.equal(await readFile(join(f.root, 'terminated'), 'utf8'), 'x');
    assert.equal(await runs(child), false);
  } finally {
    try {
      await killRecorded(child);
    } finally {
      await f.close();
    }
  }
});

test('a Claude familiar whose prompt was sent keeps running past the startup deadline', async () => {
  const f = await fixture('claude-effort-gated', undefined, undefined, [], {
    preload: ['--import', await deadlineHook()],
  });

  try {
    await until('a running update with the applied effort', () =>
      f
        .updates()
        .some(
          ({ progress }) =>
            progress.status === 'running' && progress.effort === 'xhigh',
        ),
    );

    await writeFile(join(f.root, 'go'), '');
    await appears(join(f.root, 'fired'), 'the send deadline');
    await writeFile(join(f.root, 'release'), 'yes');

    assert.equal(
      await within(f.closed, 10_000, 'the released child'),
      0,
      f.output().stderr,
    );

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

  const f = await fixture('success', undefined, undefined, [], {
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
  const f = await fixture('success', undefined, undefined, [], {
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

test('a stop while a failure is being reported keeps the exit code on the reported failure', async () => {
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

  const f = await fixture(
    'success',
    async (request) => {
      if (
        request.action.kind === 'familiar-update' &&
        request.action.progress.status === 'failed'
      ) {
        wrapper.stop!();

        // the reply waits until the wrapper has handled the stop
        await until('the wrapper handling the stop', () =>
          readFile(observed).then(
            () => true,
            () => false,
          ),
        );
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

test('a Claude familiar whose prompt cannot be sent fails rather than stopping', async () => {
  // larger than a pipe buffer, so the write is still pending when the child closes its input
  const f = await fixture('claude-closed-input', undefined, undefined, [], {
    prompt: 'x'.repeat(1 << 20),
  });

  let child: ProcessIdentity | undefined;

  try {
    child = await nativeChild(f.root);

    assert.equal(
      await within(f.closed, 10_000, 'the wrapper'),
      1,
      f.output().stderr,
    );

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
  const f = await fixture('claude-exit-mid-prompt', undefined, undefined, [], {
    prompt: 'x'.repeat(1 << 20),
  });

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

test('a Claude familiar whose prompt cannot be sent fails when its child needs the kill escalation', async () => {
  const f = await fixture(
    'claude-closed-input-ignore-term',
    undefined,
    undefined,
    [],
    { prompt: 'x'.repeat(1 << 20) },
  );

  let child: ProcessIdentity | undefined;

  try {
    child = await nativeChild(f.root);

    assert.equal(
      await within(f.closed, 10_000, 'the kill escalation'),
      1,
      f.output().stderr,
    );

    assert.equal(f.updates().at(-1)!.progress.status, 'failed');
    // the escalation followed a SIGTERM rather than replacing it
    await readFile(join(f.root, 'terminated'));

    assert.notEqual(
      (await identifyProcess(child!.pid))?.started,
      child!.started,
    );
  } finally {
    await killRecorded(child);
    await f.close();
  }
});

test('a Claude familiar stopped while its child closes the unsent prompt reports only the stop', async () => {
  const f = await fixture(
    'claude-closes-input-on-stop',
    undefined,
    undefined,
    [],
    { prompt: 'x'.repeat(1 << 20) },
  );

  let child: ProcessIdentity | undefined;

  try {
    child = await nativeChild(f.root);

    await until('the native child trapping its stop', () =>
      readFile(join(f.root, 'trapped')).then(
        () => true,
        () => false,
      ),
    );

    f.child.kill('SIGTERM');

    assert.equal(
      await within(f.closed, 10_000, 'the stop'),
      130,
      f.output().stderr,
    );

    const { progress } = f.updates().at(-1)!;
    assert.equal(progress.status, 'stopped');
    assert.doesNotMatch(progress.report ?? '', /Could not send/);
  } finally {
    await killRecorded(child);
    await f.close();
  }
});

for (const readOnlyReview of [false, true])
  test(`a Claude ${readOnlyReview ? 'review' : 'familiar'} whose child is stopped while its prompt is sent reports a stop`, async () => {
    const f = await fixture(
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
      { prompt: 'x'.repeat(1 << 20) },
    );

    try {
      assert.equal(await f.closed, 130, f.output().stderr);
      assert.equal(f.updates().at(-1)!.progress.status, 'stopped');
    } finally {
      await f.close();
    }
  });

test('a Claude familiar stopped while it reads its prompt from stdin exits', async () => {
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

  const f = await fixture('success', undefined, undefined, [], {
    openStdin: true,
    preload: ['--import', hook],
  });

  try {
    await until('the wrapper reading stdin', () =>
      readFile(reading).then(
        () => true,
        () => false,
      ),
    );

    f.child.kill('SIGTERM');
    assert.equal(await within(f.closed, 5000, 'stdin read stop'), 130);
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

test('a lean familiar starts Claude with hooks, MCP servers and slash commands off', async () => {
  const f = await fixture('repeat-turn', undefined, undefined, ['--lean']);

  try {
    await f.ready();
    await writeFile(join(f.root, 'exit'), 'yes');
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
  } finally {
    await f.close();
  }
});

test('a completed familiar saves only its answer while its denials stay in stdout and its final report', async () => {
  const f = await fixture('denied');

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

test('a slow accepted progress reply is not republished and the terminal snapshot follows it', async () => {
  let delayed = false;

  const f = await fixture('success', async (request) => {
    if (request.action.kind === 'familiar-register')
      return { kind: 'familiar-registered' };

    if (!delayed) {
      delayed = true;
      await delay(1800);
    }

    return { kind: 'familiar-updated' };
  });

  try {
    assert.equal(
      await within(f.closed, 5000, 'slow reply completion'),
      0,
      f.output().stderr,
    );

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
    await f.close();
  }
});

test('SIGTERM escalates for an unresponsive child and reports stopped without accepting its early success result', async () => {
  const f = await fixture('ignore-term');

  try {
    await f.ready();
    const launch = await f.launch();
    f.child.kill('SIGTERM');
    assert.equal(await within(f.closed, 4000, 'signal escalation'), 130);
    assert.equal(f.updates().at(-1)!.progress.status, 'stopped');
    assert.match(f.updates().at(-1)!.progress.report!, /stopped \(SIGTERM\)/);
    assert.equal(await identifyProcess(launch.pid), undefined);
  } finally {
    await f.close();
  }
});

for (const kind of ['permission', 'malformed'] as const)
  test(`a retry wait crossing the deadline preserves the ${kind} reply failure`, async (t) => {
    const directory = await scratch('familiar-retry-deadline-');
    await mkdir(join(directory, 'inbox'));
    await mkdir(join(directory, 'replies'));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const originalRead = files.readFile;
    let advance: ReturnType<typeof setTimeout> | undefined;
    t.onTestFinished(() => clearTimeout(advance));

    vi.spyOn(files, 'readFile').mockImplementation(
      async (...args: Parameters<typeof files.readFile>) => {
        if (!String(args[0]).startsWith(join(directory, 'replies')))
          return originalRead(...args);

        now.mockReturnValue(30_950);
        advance = setTimeout(() => now.mockReturnValue(31_001), 0);

        if (kind === 'permission')
          throw Object.assign(new Error('EACCES: reply unreadable'), {
            code: 'EACCES',
          });

        return '{\n';
      },
    );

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

test('an explicit reporting rejection stops its child and exits failed', async () => {
  const reject = Promise.withResolvers<void>();

  const f = await fixture('ignore-term', async (request) => {
    if (request.action.kind === 'familiar-register')
      return { kind: 'familiar-registered' };

    await reject.promise;

    return { kind: 'error', message: 'This native session closed.' };
  });

  try {
    await f.ready();
    const launch = await f.launch();
    reject.resolve();
    assert.equal(await within(f.closed, 4000, 'rejected reporter cleanup'), 1);

    assert.match(
      await readFile(join(f.root, 'report.txt'), 'utf8'),
      /Familiar reporting failed: This native session closed\./,
    );

    assert.equal(await identifyProcess(launch.pid), undefined);
    assert.equal(f.updates().length, 1);
  } finally {
    reject.resolve();
    await f.close();
  }
});

test('an error exit overrides a native success result', async () => {
  const f = await fixture('nonzero');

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

test('an exhausted progress timeout leaves the child running and delivers its final report after recovery', async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();

  const f = await fixture('gated', async (request) => {
    if (request.action.kind === 'familiar-register')
      return { kind: 'familiar-registered' };

    entered.resolve();
    await gate.promise;

    return { kind: 'familiar-updated' };
  });

  try {
    await f.ready();
    const launch = await f.launch();
    const native = await identifyProcess(launch.pid);
    assert.ok(native);
    await within(entered.promise, 3000, 'stalled progress');
    await delay(32_000);
    assert.equal(f.child.exitCode, null);
    assert.deepEqual(await identifyProcess(launch.pid), native);
    await writeFile(join(f.root, 'exit'), 'yes');
    const expected = 'Full review.\n'.repeat(7000);

    await until(
      'final report saved during the outage',
      async () =>
        (await readFile(join(f.root, 'report.txt'), 'utf8')) === expected,
    );

    gate.resolve();

    assert.equal(
      await within(f.closed, 5000, 'recovered completion'),
      0,
      f.output().stderr,
    );

    assert.equal(await readFile(join(f.root, 'report.txt'), 'utf8'), expected);
    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
    assert.equal(f.updates().at(-1)!.progress.report, expected);
    assert.equal(await identifyProcess(launch.pid), undefined);
  } finally {
    gate.resolve();
    await writeFile(join(f.root, 'exit'), 'yes');
    await f.close();
  }
});

test('registration and the final report succeed when the host answers after 10 s', async () => {
  const f = await fixture('success', async (request) => {
    if (
      request.action.kind === 'familiar-register' ||
      (request.action.kind === 'familiar-update' &&
        request.action.progress.status !== 'running')
    )
      await delay(11_000);

    return {
      kind:
        request.action.kind === 'familiar-register'
          ? 'familiar-registered'
          : 'familiar-updated',
    };
  });

  try {
    assert.equal(
      await within(f.closed, 48_000, 'slow host completion'),
      0,
      f.output().stderr,
    );

    assert.doesNotMatch(
      await readFile(join(f.root, 'report.txt'), 'utf8'),
      /Familiar reporting failed/,
    );
  } finally {
    await f.close();
  }
});

test('an exhausted final report timeout retains the result and exits failed', async () => {
  const gate = Promise.withResolvers<void>();

  const f = await fixture('success', async (request) => {
    if (request.action.kind === 'familiar-register')
      return { kind: 'familiar-registered' };

    if (
      request.action.kind === 'familiar-update' &&
      request.action.progress.status !== 'running'
    )
      await gate.promise;

    return { kind: 'familiar-updated' };
  });

  try {
    assert.equal(await within(f.closed, 36_000, 'final delivery budget'), 1);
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

test('a descendant retaining stdout cannot hold the wrapper open after the review child exits', async () => {
  const f = await fixture('held-pipe');
  let descendant: Awaited<ReturnType<typeof identifyProcess>>;

  try {
    assert.equal(await within(f.closed, 3000, 'bounded pipe drain'), 0);
    const pid = Number(await readFile(join(f.root, 'descendant.pid'), 'utf8'));
    descendant = await identifyProcess(pid);

    assert.ok(
      descendant,
      'the inherited pipe was still held when the wrapper completed',
    );

    assert.equal(f.updates().at(-1)!.progress.status, 'completed');
  } finally {
    if (await killRecorded(descendant))
      await until(
        'fixture descendant cleanup',
        async () => !(await identifyProcess(descendant!.pid)),
      );

    await f.close();
  }
});

for (const refusal of ['registration', 'existing report'] as const)
  test(`${refusal} prevents the native launch`, async () => {
    const f = await fixture(
      'success',
      async () => ({ kind: 'error', message: 'Stale activation.' }),
      refusal === 'existing report' ? 'Keep this report.' : undefined,
    );

    try {
      assert.equal(await f.closed, 1);

      await assert.rejects(readFile(join(f.root, 'launched.json')), {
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
