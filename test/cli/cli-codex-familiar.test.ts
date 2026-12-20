import { quote } from '../../src/shell.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../fixtures/codex-markers.js';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test, vi } from 'vitest';
import { terminateGraceMs } from '../../src/agents/shutdown.js';
import { finding, launch } from '../fixtures/plan-review-launch.js';
import { codexArguments } from '../../src/cli/cli-codex-familiar.js';
import { familiarMarker } from '../../src/agents/familiar-report.js';
import { parseCommand } from '../../src/cli/cli-control.js';
import { startupDeadlineMs } from '../../src/cli/familiar-run.js';
import * as reviewFiles from '../../src/core/review/review-files.js';
import type { UserResponse } from '../../src/agents/types.js';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlRequest,
  ControlOutcome,
} from '../../src/persistence/control.js';
import {
  reroute,
  settings,
  spawned,
  turnStarted,
} from '../fixtures/codex-native.js';
import { identifyProcess } from '../../src/persistence/process.js';
import {
  cliDeadlineHook,
  shortControlWindow,
} from '../fixtures/cli-deadline.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import {
  hostLossBound,
  hostPollHook,
  standInHost,
} from '../fixtures/stand-in-host.js';
import {
  exists,
  onChange,
  unlessAborted,
  within,
  written,
} from '../fixtures/within.js';

async function fixture(
  options: {
    mode?: string;
    prompt?: string;
    openStdin?: boolean;
    manualHeartbeat?: boolean;
    preload?: string[];
    startupDeadline?: 'stalled';
    response?: UserResponse;
    waitForResponse?: boolean;
    reject?: boolean;
    pending?: boolean;
    discardStdout?: boolean;
    existing?: boolean;
    lean?: boolean;
    nativeOverrides?: string[];
    config?: Record<string, unknown>;
    frames?: unknown[];
    tools?: unknown[];
    /** registers it with this stand-in Witch, whose mailbox holds `held` requests. */
    witch?: Awaited<ReturnType<typeof standInHost>>;
    held?: ControlRequest['action']['kind'];
  } = {},
  beforeReply?: (request: ControlRequest) => Promise<void>,
) {
  const root = await scratch('codex-familiar-');
  const bin = join(root, 'codex');

  const script = fileURLToPath(
    new URL('../fixtures/codex.mjs', import.meta.url),
  );

  await writeFile(
    bin,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
    { mode: 0o700 },
  );

  const report = join(root, 'report.txt');

  const preload = [
    ...(options.preload ?? []),
    ...(options.witch ? hostPollHook : []),
  ];

  const probe = new URL(
    '../fixtures/codex-familiar-probe.mjs',
    import.meta.url,
  );

  if (options.manualHeartbeat) probe.searchParams.set('heartbeat', '');

  if (options.startupDeadline) {
    probe.searchParams.set('startup', String(startupDeadlineMs));
    probe.searchParams.set('window', String(shortControlWindow));

    if (options.openStdin) probe.searchParams.set('stdin', '');
  }

  preload.push('--import', probe.href);

  if (options.existing) await writeFile(report, 'Retain me');

  for (const [name, value] of Object.entries({
    config: options.config,
    frames: options.frames,
    'answer-tools': options.tools,
  }))
    if (value)
      await writeFile(join(root, name + '.json'), JSON.stringify(value));

  const binding = {
    directory: join(root, 'control'),
    conversation: 'owner',
    activation: randomUUID(),
  };

  const requests: ControlRequest[] = [];
  const changes = new EventEmitter();

  const waitFor = (signal: AbortSignal, ready: () => boolean) =>
    onChange(
      (notify) => {
        changes.on('change', notify);

        return () => changes.off('change', notify);
      },
      ready,
      signal,
    );

  const errors: unknown[] = [];
  let rejectUpdates = false;

  let response = options.waitForResponse
    ? undefined
    : (options.response ?? { decision: 'accept' as const });

  const host = await ControlHost.open(
    binding.directory,
    async (request): Promise<ControlOutcome> => {
      requests.push(request);
      changes.emit('change');
      await beforeReply?.(request);

      await options.witch?.answer(
        request,
        request.action.kind === options.held,
      );

      switch (request.action.kind) {
        case 'familiar-register':
          return options.reject
            ? { kind: 'error', message: 'No active connection' }
            : {
                kind: options.pending
                  ? 'familiar-pending'
                  : 'familiar-registered',
                ...(options.witch && { host: options.witch.pid }),
                ...(options.mode === 'stalled-control' && {
                  readOnlyReview: true,
                }),
              };

        case 'familiar-request':
          return { kind: 'familiar-request-pending' };

        case 'familiar-request-poll':
          return response
            ? { kind: 'familiar-response', response }
            : { kind: 'familiar-request-pending' };

        case 'familiar-update':
          return rejectUpdates
            ? { kind: 'error', message: 'Native connection closed' }
            : { kind: 'familiar-updated' };

        default:
          return { kind: 'familiar-updated' };
      }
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
      '--familiar-codex',
      'implementation',
      '--report-file',
      report,
      ...(options.lean ? ['--lean'] : []),
      '--',
      '-c',
      'model="requested-alias"',
      ...(options.nativeOverrides ?? []).flatMap((setting) => ['-c', setting]),
      '-c',
      'approval_policy="on-request"',
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        WITCH_CODEX_EXECUTABLE: bin,
        WITCH_CODEX_FAMILIAR_FIXTURE: options.mode ?? 'success',
        WITCH_JOBS: 'owned-mark',
      },
      stdio: ['pipe', options.discardStdout ? 'ignore' : 'pipe', 'pipe', 'ipc'],
    },
  ) as ChildProcessByStdio<Writable, Readable | null, Readable>;

  let stdout = '',
    stderr = '';

  child.on('message', (message) => {
    if (message === 'posted') host['poll']('change');
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    changes.emit('change');
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', resolve),
  );

  child.stdin.write(options.prompt ?? 'implement');

  if (!options.openStdin) child.stdin.end();

  const updates = () =>
    requests.flatMap((r) =>
      r.action.kind === 'familiar-update' ? [r.action.progress] : [],
    );

  return {
    root,
    marker: (run: string = randomUUID()) => ({
      version: 1 as const,
      conversation: binding.conversation,
      activation: binding.activation,
      run,
    }),
    report,
    child,
    closed,
    requests,
    updates,
    waitFor,
    answer: (value: UserResponse) => {
      response = value;
    },
    output: () => ({ stdout, stderr }),
    rejectUpdates: () => {
      rejectUpdates = true;
      assert.ok(child.kill('SIGUSR2'));
    },
    launch: async () =>
      JSON.parse(await readFile(join(root, 'launched.json'), 'utf8')) as {
        pid: number;
        argv: string[];
        mark: string;
      },
    ready: async (signal: AbortSignal) => {
      await waitFor(signal, () => updates().length > 0);
      const prompts = join(root, 'prompts.jsonl');
      await writeFile(prompts, '', { flag: 'a' });

      await written(
        prompts,
        async () => (await readFile(prompts, 'utf8')).endsWith('\n'),
        signal,
      );
    },
    close: async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGTERM');

      // the runner fails the test if cleanup stalls; a shorter wall-clock bound fails under machine load
      await closed;
      await host.close();
      assert.deepEqual(errors, []);
    },
  };
}

async function runToExit(options: Parameters<typeof fixture>[0], code: number) {
  const f = await fixture(options);
  onTestFinished(f.close);
  assert.equal(await f.closed, code, f.output().stderr);

  return f;
}

test('a Codex familiar reports progress before stdin ends without waiting for a heartbeat', async ({
  signal,
}) => {
  const f = await fixture({
    prompt: 'implement ',
    openStdin: true,
    manualHeartbeat: true,
  });

  try {
    await f.waitFor(signal, () =>
      f.updates().some((progress) => progress.status === 'running'),
    );

    const registration = f.requests[0]!.action;
    assert.equal(registration.kind, 'familiar-register');
    assert.equal(registration.runtime, 'codex');
    const marker = familiarMarker(f.marker(registration.run));
    await f.waitFor(signal, () => f.output().stdout.includes(marker));
    assert.deepEqual(f.updates()[0], { status: 'running', tools: 0 });
    await assert.rejects(f.launch(), { code: 'ENOENT' });
    f.child.stdin.end('this');
    assert.equal(await f.closed, 0);

    const delivered = JSON.parse(
      await readFile(join(f.root, 'prompt.json'), 'utf8'),
    ) as { params: { input: { text: string }[] } };

    assert.equal(delivered.params.input[0]!.text, 'implement this');
    assert.equal(f.updates().at(-1)!.status, 'completed');
  } finally {
    await f.close();
  }
});

for (const cause of ['signal', 'connection'] as const)
  test(`a Codex familiar waiting for stdin closes after ${cause} and saves its report`, async ({
    signal,
  }) => {
    const f = await fixture({ openStdin: true, manualHeartbeat: true });

    try {
      await f.waitFor(signal, () =>
        f.updates().some((progress) => progress.status === 'running'),
      );

      if (cause === 'signal') f.child.kill('SIGTERM');
      else f.rejectUpdates();

      assert.equal(await f.closed, cause === 'signal' ? 130 : 1);
      await assert.rejects(f.launch(), { code: 'ENOENT' });
      const report = await readFile(f.report, 'utf8');

      if (cause === 'signal') {
        assert.equal(f.updates().at(-1)!.status, 'stopped');
        assert.equal(report, 'Codex familiar stopped.');
        assert.equal(f.updates().at(-1)!.report, report);
      } else assert.match(report, /Native connection closed/);

      assert.ok(
        f.output().stdout.endsWith(`${report}\n\nSaved report: ${f.report}\n`),
      );
    } finally {
      await f.close();
    }
  });

test('a Codex implementation task retains native configuration, approval and its full report', async () => {
  const f = await runToExit({}, 0);

  assert.equal(
    await readFile(join(f.root, 'approved.txt'), 'utf8'),
    'approved',
  );

  const launch = await f.launch();

  assert.deepEqual(launch.argv, [
    'app-server',
    '--stdio',
    '-c',
    'model="requested-alias"',
    '-c',
    'approval_policy="on-request"',
  ]);

  assert.equal(launch.mark, 'owned-mark');
  assert.equal(await identifyProcess(launch.pid), undefined);
  const final = f.updates().at(-1)!;
  assert.equal(final.status, 'completed');
  assert.equal(final.model, 'observed-codex');
  assert.equal(final.tools, 2);
  const expected = 'Completed implementation.\n'.repeat(5000);
  assert.equal(await readFile(f.report, 'utf8'), expected);
  assert.equal(final.report, expected);
  assert.match(f.output().stdout, /Saved report:/);

  assert.equal(
    f.requests.filter((r) => r.action.kind === 'familiar-request').length,
    1,
  );

  assert.equal(
    f.requests.filter((r) => r.action.kind === 'familiar-request-resolved')
      .length,
    1,
  );
});

test("a Codex familiar lists its spells before its turn and reports its own and its nested familiar's casts once each", async () => {
  const f = await runToExit({ mode: 'spell-reads' }, 0);

  const methods = (await readFile(join(f.root, 'methods.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string);

  const listed = methods.indexOf('skills/list');

  assert.ok(
    listed >= 0 && listed < methods.indexOf('turn/start'),
    methods.join(),
  );

  const path = await realpath(join(f.root, '.agents/skills/a/SKILL.md'));
  const final = f.updates().at(-1)!;
  assert.equal(final.status, 'completed');

  assert.deepEqual(final.spells, [
    { id: `native-thread/turn-1/${path}`, name: 'a' },
    { id: `child-thread/child-turn-1/${path}`, name: 'a' },
  ]);
});

test('a Codex familiar relays only live bound command markers', async ({
  signal,
}) => {
  const f = await fixture({ mode: 'nested-markers', openStdin: true });
  const { marker } = f;
  const first = marker();
  const second = marker();
  const valid = familiarMarker(first);
  const recovered = familiarMarker(second);

  const relayed = [first, second].map((value) =>
    familiarMarker({ ...value, relayed: true }),
  );

  const foreign = familiarMarker({ ...marker(), activation: randomUUID() });
  const noncommand = familiarMarker(marker());
  const discarded = familiarMarker(marker());
  const late = familiarMarker(marker());

  try {
    await writeFile(
      join(f.root, 'marker-input.json'),
      JSON.stringify({
        valid,
        recovered,
        foreign,
        noncommand,
        discarded,
        late,
      }),
    );

    f.child.stdin.end();
    await f.waitFor(signal, () => f.output().stdout.includes(relayed[1]!));
    assert.equal(f.output().stdout.split(relayed[0]!).length - 1, 1);
    assert.equal(f.child.exitCode, null);
    assert.equal(f.output().stdout.includes('Saved report:'), false);
    assert.equal(f.output().stdout.includes('ordinary command output'), false);
    await writeMarker(f.root, 'release');
    assert.equal(await f.closed, 0);
    const prefix = 'WITCH_FAMILIAR ';

    const registration = f.requests.find(
      ({ action }) => action.kind === 'familiar-register',
    )!;

    assert.ok('run' in registration.action);
    const ownRun = registration.action.run;

    assert.deepEqual(
      f
        .output()
        .stdout.split('\n')
        .filter((line) => line.startsWith(prefix))
        .filter((line) => JSON.parse(line.slice(prefix.length)).run !== ownRun),
      relayed.map((line) => line.trimEnd()),
    );

    assert.equal(await readFile(f.report, 'utf8'), 'Nested markers finished.');
    assert.equal(f.updates().at(-1)!.status, 'completed');
    assert.equal(await identifyProcess((await f.launch()).pid), undefined);
  } finally {
    await f.close();
  }
});

test('a repeated command start preserves a split familiar marker', async () => {
  const f = await fixture({ prompt: 'repeated command', openStdin: true });
  onTestFinished(f.close);
  const marker = f.marker();
  await writeFile(join(f.root, 'marker'), familiarMarker(marker));
  f.child.stdin.end();
  assert.equal(await f.closed, 0);
  const relayed = familiarMarker({ ...marker, relayed: true });
  assert.equal(f.output().stdout.split(relayed).length, 2);
});

test('ordinary lean Codex familiars preserve a later native permission override', async () => {
  const f = await runToExit(
    {
      mode: 'ordinary-overrides',
      lean: true,
      nativeOverrides: ['sandbox_mode="read-only"', 'approval_policy="never"'],
    },
    0,
  );

  const { argv } = await f.launch();

  assert.deepEqual(
    argv.filter((arg) => arg.startsWith('approval_policy=')),
    ['approval_policy="never"', 'approval_policy="on-request"'],
  );

  assert.match(
    await readFile(join(f.root, 'prompt.json'), 'utf8'),
    /implement/,
  );
});

test('a Codex familiar whose spell listing fails still runs its task', async () => {
  const f = await runToExit({ mode: 'skills-fail' }, 0);
  assert.equal(f.updates().at(-1)!.status, 'completed');
});

test('a lean Codex familiar whose spell listing fails exits before sending its turn', async () => {
  const f = await runToExit({ mode: 'skills-fail', lean: true }, 1);
  assert.match(f.updates().at(-1)!.report!, /skills unavailable/);

  await assert.rejects(readFile(join(f.root, 'prompt.json')), {
    code: 'ENOENT',
  });
});

test('declining the native approval prevents the requested write', async () => {
  const f = await runToExit({ response: { decision: 'decline' } }, 0);

  await assert.rejects(readFile(join(f.root, 'approved.txt')), {
    code: 'ENOENT',
  });

  assert.equal(f.updates().at(-1)!.status, 'completed');
});

test('stopping abandons a stalled approval reply without granting it', async () => {
  const f = await runToExit({ mode: 'stop-approval' }, 130);
  assert.equal(f.updates().at(-1)!.status, 'stopped');
  assert.equal(await exists(join(f.root, 'approved.txt')), false);
});

for (const when of ['after', 'during'] as const)
  test(`an async question answered ${when} the native turn reaches Codex before the familiar completes`, async ({
    signal,
  }) => {
    const f = await fixture(
      { mode: `question-${when}`, waitForResponse: true },
      async ({ action }) => {
        if (when !== 'during' || action.kind !== 'familiar-request-resolved')
          return;

        // hold Witch's acknowledgement until Codex has accepted the steer, finished and exited.
        await written(
          f.report,
          async () =>
            (await readFile(f.report, 'utf8')).includes('Implemented preview.'),
          signal,
        );

        process.kill((await f.launch()).pid, 'SIGTERM');

        await f.waitFor(signal, () =>
          f.output().stdout.includes('native closed'),
        );
      },
    );

    try {
      await f.waitFor(signal, () =>
        f.requests.some(
          (request) => request.action.kind === 'familiar-request',
        ),
      );

      if (when === 'after')
        await written(
          f.report,
          async () => (await readFile(f.report, 'utf8')) === 'Which target?',
          signal,
        );

      assert.equal(f.child.exitCode, null);

      assert.equal(
        f.updates().some((progress) => progress.status !== 'running'),
        false,
      );

      f.answer({ decision: 'accept', answers: { '0': ['preview'] } });
      assert.equal(await f.closed, 0);

      const delivered = JSON.parse(
        await readFile(join(f.root, 'question-answer.json'), 'utf8'),
      ) as { method: string; params: { input: { text: string }[] } };

      assert.equal(
        delivered.method,
        when === 'after' ? 'turn/start' : 'turn/steer',
      );

      assert.equal(
        delivered.params.input[0]!.text,
        '**Which target?**\n→ preview',
      );

      const final = f.updates().at(-1)!;
      assert.equal(final.status, 'completed');
      assert.match(final.report!, /Which target\?[\s]+Implemented preview\./);
      assert.equal(await readFile(f.report, 'utf8'), 'Implemented preview.');
      assert.ok(f.output().stdout.includes(final.report!));

      assert.equal(
        f.requests.filter(
          (request) => request.action.kind === 'familiar-request-resolved',
        ).length,
        1,
      );
    } finally {
      await f.close();
    }
  });

test('closed stdin ends a pending question even with stdout open', async () => {
  const f = await runToExit(
    { mode: 'question-pipe', waitForResponse: true },
    1,
  );

  assert.equal(f.updates().at(-1)!.status, 'failed');

  assert.match(
    await readFile(f.report, 'utf8'),
    /closed stdin while awaiting a question/,
  );
});

for (const reply of ['unconfirmed', 'missing', 'wrong'])
  test(`the ${reply} steer reply prevents success without resending the answer`, async () => {
    const f = await runToExit(
      {
        mode: `question-during-${reply}`,
        response: { decision: 'accept', answers: { '0': ['preview'] } },
      },
      1,
    );

    assert.equal(f.updates().at(-1)!.status, 'failed');

    assert.match(
      await readFile(f.report, 'utf8'),
      /did not acknowledge the question response/,
    );

    const prompts = await readFile(join(f.root, 'prompts.jsonl'), 'utf8');
    assert.equal(prompts.trim().split('\n').length, 1);
  });

for (const cause of ['cancel', 'signal', 'native-exit'] as const)
  test(`an unanswered async question does not prevent ${cause} cleanup`, async ({
    signal,
  }) => {
    const f = await fixture({
      mode: cause === 'native-exit' ? 'question-exit' : 'question-after',
      waitForResponse: true,
    });

    try {
      await f.ready(signal);

      await written(
        f.report,
        async () => (await readFile(f.report, 'utf8')) === 'Which target?',
        signal,
      );

      const launch = await f.launch();

      if (cause === 'cancel') f.answer({ decision: 'cancel' });
      else if (cause === 'signal') f.child.kill('SIGTERM');
      else await writeMarker(f.root, 'exit-question');

      assert.equal(await f.closed, cause === 'native-exit' ? 1 : 130);
      assert.equal(await identifyProcess(launch.pid), undefined);

      assert.equal(
        f.updates().at(-1)!.status,
        cause === 'native-exit' ? 'failed' : 'stopped',
      );

      if (cause === 'native-exit')
        assert.match(
          await readFile(f.report, 'utf8'),
          /awaiting a question response: question exit text/,
        );

      await assert.rejects(readFile(join(f.root, 'question-answer.json')), {
        code: 'ENOENT',
      });
    } finally {
      await f.close();
    }
  });

for (const held of ['familiar-request', 'familiar-request-poll'] as const)
  test(`a Codex familiar whose Witch exits during an unanswered ${held} stops Codex and exits with the reason`, async ({
    signal,
  }) => {
    const witch = await standInHost();

    const f = await fixture({
      mode: 'question-after',
      waitForResponse: true,
      witch,
      held,
    });

    try {
      await witch.held(held, signal);
      const { pid } = await f.launch();
      await witch.kill();
      f.child.kill('SIGUSR2');
      assert.equal(await within(f.closed, hostLossBound, 'wrapper exit'), 1);

      assert.equal(
        (await readFile(f.report, 'utf8')).match(/Witch exited/g)?.length,
        1,
      );

      assert.equal(await identifyProcess(pid), undefined);
    } finally {
      witch.release();
      await f.close();
    }
  });

test('rejected registration and an existing report both prevent Codex from launching', async () => {
  for (const options of [
    { reject: true, openStdin: true },
    { existing: true },
  ]) {
    const f = await runToExit(options, 1);
    await assert.rejects(f.launch(), { code: 'ENOENT' });

    if ('existing' in options)
      assert.equal(await readFile(f.report, 'utf8'), 'Retain me');
    else assert.equal(await readFile(f.report, 'utf8'), 'No active connection');
  }
});

test('a Codex familiar with discarded stdout fails on its first pending registration', async () => {
  const f = await runToExit(
    {
      pending: true,
      discardStdout: true,
      // keeps a regression to the window's timeout inside the test timeout
      preload: ['--import', cliDeadlineHook('control-window')],
    },
    1,
  );

  await assert.rejects(f.launch(), { code: 'ENOENT' });
  assert.equal(f.requests.length, 1);

  assert.match(
    await readFile(f.report, 'utf8'),
    /stdout is discarded\. Keep its stdout connected/,
  );
});

test('a Codex familiar reports the effort Codex confirms for its thread, not the one it requested', async ({
  signal,
}) => {
  // the fixture ignores the command-line override and confirms low on thread/start
  const f = await fixture({
    prompt: 'hold',
    nativeOverrides: ['model_reasoning_effort="max"'],
  });

  try {
    await f.waitFor(signal, () =>
      f
        .updates()
        .some(
          (progress) =>
            progress.status === 'running' &&
            progress.model === 'model-a' &&
            progress.effort === 'low',
        ),
    );

    assert.equal(
      f.updates().some((progress) => progress.effort === 'max'),
      false,
    );

    f.child.kill('SIGTERM');
    assert.equal(await f.closed, 130);
  } finally {
    await f.close();
  }
});

test("a running Codex familiar follows its thread's effort changes, a cleared one included", async ({
  signal,
}) => {
  const f = await fixture({ prompt: 'effort changes' });

  const running = () =>
    f.updates().filter((progress) => progress.status === 'running');

  try {
    await f.waitFor(signal, () =>
      running().some((progress) => progress.effort === 'high'),
    );

    await writeMarker(f.root, 'release');
    await f.waitFor(signal, () => !('effort' in running().at(-1)!));
    f.child.kill('SIGTERM');
    assert.equal(await f.closed, 130);
  } finally {
    await f.close();
  }
});

test('a Codex familiar shows its effort only beside the model it was reported for, and omits an empty model', async ({
  signal,
  onTestFinished,
}) => {
  const frames = [
    settings('native-thread', 'model-a', 'high'),
    reroute('native-thread', 'turn-1', 'model-a', 'rr-2'),
    // confirms the destination with the effort the configured model had
    settings('native-thread', 'rr-2', 'high'),
    reroute('native-thread', 'turn-1', 'rr-2', 'rr-3'),
    reroute('native-thread', 'turn-1', 'rr-3', 'rr-2'),
    settings('native-thread', '', 'medium'),
  ];

  const f = await fixture({ prompt: 'scripted frames', frames });
  // vitest ends the file without waiting for a timed-out body's own cleanup
  onTestFinished(f.close);

  const pair = () => {
    const { model, effort } = f.updates().at(-1)!;

    return [model, effort];
  };

  const step = async (index: number, expected: (string | undefined)[]) => {
    await writeMarker(f.root, `go${index}`);

    await f.waitFor(signal, () => {
      const [model, effort] = pair();

      return model === expected[0] && effort === expected[1];
    });
  };

  // the fixture's own reroute to another model, before any settings; it can replace the thread's pair before that is sent
  await f.waitFor(signal, () => f.updates().at(-1)?.model === 'observed-codex');
  assert.equal(pair()[1], undefined);
  await step(0, ['model-a', 'high']);
  // the reroute away from the configured model
  await step(1, ['rr-2', undefined]);
  await step(2, ['rr-2', 'high']);
  await step(3, ['rr-3', undefined]);
  // back to the configured model, with no settings update between
  await step(4, ['rr-2', 'high']);
  await step(5, [undefined, undefined]);
  await writeMarker(f.root, 'go6');
  assert.equal(await f.closed, 0);

  // the empty model and its effort are left out of the running and terminal updates alike
  assert.equal(
    f.updates().some((progress) => progress.model === ''),
    false,
  );

  const last = f.updates().slice(-2);

  assert.deepEqual(
    last.map((progress) => progress.status),
    ['running', 'completed'],
  );

  for (const progress of last) {
    assert.equal('model' in progress, false);
    assert.equal('effort' in progress, false);
  }
});

test("a native child's model and effort stay out of its wrapper's progress", async ({
  signal,
  onTestFinished,
}) => {
  const frames = [
    spawned('child-thread', 'child-model', 'xhigh'),
    turnStarted('child-thread', 'child-turn'),
    settings('child-thread', 'child-model', 'medium'),
  ];

  const f = await fixture({ prompt: 'scripted frames', frames });
  onTestFinished(f.close);

  await f.waitFor(signal, () =>
    f.updates().some((progress) => progress.model === 'observed-codex'),
  );

  for (const index of [...frames.keys(), frames.length])
    await writeMarker(f.root, `go${index}`);

  assert.equal(await f.closed, 0);

  for (const progress of f.updates()) {
    assert.notEqual(progress.model, 'child-model');
    assert.notEqual(progress.effort, 'xhigh');
    assert.notEqual(progress.effort, 'medium');
  }
});

test('a follow-up Codex turn keeps the rerouted model without its effort until a model observation changes it', async ({
  signal,
  onTestFinished,
}) => {
  const f = await fixture({
    mode: 'question-scripted',
    waitForResponse: true,
    frames: [reroute('native-thread', 'turn-1', 'model-a', 'rr-2')],
  });

  onTestFinished(f.close);

  await f.waitFor(signal, () =>
    f.updates().some((progress) => progress.model === 'rr-2'),
  );

  await f.waitFor(signal, () =>
    f.requests.some((request) => request.action.kind === 'familiar-request'),
  );

  f.answer({ decision: 'accept', answers: { '0': ['preview'] } });

  await f.waitFor(signal, () =>
    f.updates().some((progress) => progress.tools === 1),
  );

  const running = f.updates().filter((progress) => progress.tools === 1);
  assert.notEqual(running.length, 0);

  for (const progress of running) {
    assert.equal(progress.model, 'rr-2');
    assert.equal('effort' in progress, false);
  }

  assert.equal(await f.closed, 0);
});

test('a silent Codex task stops on interruption or loss of its reporting connection', async ({
  signal,
  onTestFinished,
}) => {
  for (const cause of ['signal', 'connection'] as const) {
    const f = await fixture({ prompt: 'hold', manualHeartbeat: true });
    onTestFinished(f.close);
    await f.ready(signal);
    const launch = await f.launch();

    if (cause === 'signal') f.child.kill('SIGTERM');
    else f.rejectUpdates();

    assert.equal(await f.closed, cause === 'signal' ? 130 : 1);
    assert.equal(await identifyProcess(launch.pid), undefined);
    const report = await readFile(f.report, 'utf8');

    if (cause === 'signal') {
      assert.equal(f.updates().at(-1)!.status, 'stopped');
      assert.equal(report, 'Codex familiar stopped.');
    } else assert.match(report, /Native connection closed/);
  }
});

test('a Codex familiar survives an exhausted progress timeout and delivers its pending final report', async ({
  signal,
  onTestFinished,
}) => {
  const gate = Promise.withResolvers<void>();
  const timedOut = join(await scratch('witch-progress-timeout-'), 'marker');
  const entered = Promise.withResolvers<void>();
  await writeFile(timedOut, 'pending');
  let approvalResolved = false;

  const f = await fixture(
    {
      mode: 'gated-completion',
      manualHeartbeat: true,
      startupDeadline: 'stalled',
      preload: ['--import', cliDeadlineHook('progress-report', timedOut)],
    },
    async (request) => {
      if (request.action.kind === 'familiar-request-resolved')
        approvalResolved = true;

      if (
        approvalResolved &&
        request.action.kind === 'familiar-update' &&
        request.action.progress.status === 'running'
      ) {
        entered.resolve();
        await gate.promise;
      }
    },
  );

  onTestFinished(async () => {
    gate.resolve();
    await writeMarker(f.root, 'release');
    await f.close();
  });

  await f.waitFor(signal, () => approvalResolved);
  assert.ok(f.child.kill('SIGUSR2'));
  await unlessAborted(entered.promise, signal);
  // a startup deadline still armed mid-turn would fire on this marker and end the turn
  const stalled = join(f.root, 'startup-stalled');
  await writeFile(stalled, '');
  const launch = await f.launch();
  const native = await identifyProcess(launch.pid);
  assert.ok(native);

  await written(
    timedOut,
    async () => (await readFile(timedOut, 'utf8')) === '',
    signal,
  );

  await written(
    stalled,
    async () => (await readFile(stalled, 'utf8')) === 'checked',
    signal,
  );

  assert.equal(await exists(join(f.root, 'startup-deadline-fired')), false);
  assert.equal(f.child.exitCode, null);
  assert.deepEqual(await identifyProcess(launch.pid), native);
  await writeMarker(f.root, 'release');
  const expected = 'Completed implementation.\n'.repeat(5000);

  await written(
    f.report,
    async () => (await readFile(f.report, 'utf8')) === expected,
    signal,
  );

  gate.resolve();
  assert.equal(await f.closed, 0);
  assert.equal(await readFile(f.report, 'utf8'), expected);
  assert.equal(f.updates().at(-1)!.status, 'completed');
  assert.equal(f.updates().at(-1)!.report, expected);
  assert.equal(await identifyProcess(launch.pid), undefined);
});

for (const [mode, prompt, reason] of [
  ['nonzero-close', undefined, /Codex exited \(2\): close exit text/],
  [undefined, 'self kill on stop', /Codex exited \(SIGKILL\)/],
  [undefined, 'RPC failure after completion', /invalid JSON|RPC failed/],
] as const)
  test(`a completed answer cannot hide ${prompt ?? mode}`, async () => {
    const f = await runToExit({ mode, prompt }, 1);
    assert.equal(f.updates().at(-1)!.status, 'failed');
    const report = await readFile(f.report, 'utf8');

    assert.match(
      report,
      mode ? /^Completed implementation\./ : /^Stopped late\./,
    );

    assert.match(report, reason);
  });

test('a spell refresh after Codex closes stdin preserves the completed answer', async () => {
  const f = await runToExit({ prompt: 'refresh on exit' }, 0);
  const final = f.updates().at(-1)!;
  assert.equal(final.status, 'completed');
  assert.deepEqual(final.notices, ['write EPIPE']);
  assert.equal(await readFile(f.report, 'utf8'), 'bravo tail');
});

test('a completed answer survives SIGTERM from the wrapper', async () => {
  const f = await runToExit({ prompt: 'exit on SIGTERM' }, 0);
  assert.equal(f.updates().at(-1)!.status, 'completed');
  assert.equal(await readFile(f.report, 'utf8'), 'Stopped late.');
});

test('an ordinary familiar reports a forced stop once and saves only the answer', async () => {
  const f = await runToExit(
    { mode: 'ignore-term', prompt: 'ignore SIGTERM' },
    0,
  );

  const final = f.updates().at(-1)!;
  assert.equal(final.status, 'completed');

  assert.equal(
    final.report,
    'Stopped late.\n\nCodex did not exit within its stop grace.',
  );

  assert.equal(final.notices, undefined);
  assert.equal(await readFile(f.report, 'utf8'), 'Stopped late.');
});

test('a SIGKILL before turn completion fails the review even with a final answer', async (t) => {
  vi.stubEnv('WITCH_TEST_CODEX_KILL', 'before completion');

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const run = await launch(t, 'codex', 'whole-plan');
  const receipt = await run.outcome(1);
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.reason, /findings[\s\S]*exited \(SIGKILL\)/);
  assert.equal(run.updates.at(-1)!.status, 'failed');
});

test('the wrapper escalating to SIGKILL preserves the completed receipt and posts a notice', async (t) => {
  vi.stubEnv('WITCH_TEST_CODEX_KILL', 'after completion');

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const run = await launch(t, 'codex', 'whole-plan');
  const term = join(run.checkout, 'term');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  await writeFile(term, '', { flag: 'a' });

  await written(
    term,
    async () => (await readFile(term, 'utf8')) === 'received',
    t.signal,
  );

  await vi.advanceTimersByTimeAsync(terminateGraceMs);
  const receipt = await run.outcome(0);
  vi.useRealTimers();
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(receipt.findings, [{ ...finding, line: 0 }]);

  assert.deepEqual(run.updates.at(-1)!.notices, [
    'Codex did not exit within its stop grace.',
  ]);
});

test('a stop during checkout verification reports why the turn never started', async (t) => {
  const checking = Promise.withResolvers<void>();
  const reviewDirectory = reviewFiles.reviewDirectory;

  vi.spyOn(reviewFiles, 'reviewDirectory').mockImplementation(
    async (...args) => ({
      ...(await reviewDirectory(...args)),
      verify: () => {
        checking.resolve();

        return new Promise<never>(() => {});
      },
    }),
  );

  const run = await launch(t, 'codex', 'whole-plan');
  await unlessAborted(checking.promise, t.signal);
  run.child.kill('SIGTERM');
  const receipt = await run.outcome(130);
  assert.equal(receipt.status, 'stopped');
  assert.equal(receipt.reason, 'Codex familiar stopped before its turn.');
  assert.equal(await exists(join(run.checkout, 'launched.json')), false);
});

test('the first checkout verification names the checkout before launching Codex', async (t) => {
  const run = await launch(t, 'codex', 'stalled-verify');

  assert.match(
    (await run.outcome(1)).reason,
    /waiting for the admitted checkout/,
  );

  assert.equal(await exists(join(run.checkout, 'launched.json')), false);
});

for (const [prompt, message, code, exhausted] of [
  ['policy', 'limit reached', 'cyberPolicy', undefined],
  ['rate-limit', 'limit reached', 'rateLimitExceeded', undefined],
  ['usage-limit', 'limit reached', 'usageLimitExceeded', {}],
  ['disconnect', 'limit reached', 'responseStreamDisconnected', undefined],
  ['failed', 'native failure', undefined, undefined],
] as const)
  test(`a failed Codex familiar reports its native diagnostic for ${prompt}`, async () => {
    const f = await runToExit({ prompt }, 1);
    const last = f.updates().at(-1)!;
    const expected = code ? `${message}\n\nCodex error code: ${code}` : message;
    assert.equal(await readFile(f.report, 'utf8'), expected);
    assert.equal(last.report, expected);
    assert.equal(last.status, 'failed');
    assert.deepEqual(last.exhausted, exhausted);
  });

test('a stop during a coded failure checkpoint keeps the stopped report', async () => {
  const f = await runToExit(
    { prompt: 'usage-limit', mode: 'stop-checkpoint' },
    130,
  );

  const last = f.updates().at(-1)!;
  assert.equal(last.status, 'stopped');
  assert.equal(last.exhausted, undefined);

  assert.equal(
    await readFile(f.report, 'utf8'),
    'limit reached\n\nCodex familiar stopped.',
  );
});

test('a Codex familiar posts a failed MCP server as a notice and keeps app-server logs off its stderr', async () => {
  const f = await runToExit({ mode: 'mcp-failed' }, 0);

  assert.deepEqual(f.updates().at(-1)!.notices, [
    'Codex could not start MCP server unreal: MCP client for `unreal` failed to start: handshake failed',
    'Codex could not start MCP server auth.',
  ]);

  assert.doesNotMatch(f.output().stderr, /rmcp::transport::worker/);
});

test('an app-server that exits during startup leaves its stderr tail in the report', async () => {
  const f = await runToExit({ mode: 'exit-on-init' }, 1);
  const final = f.updates().at(-1)!;
  assert.equal(final.status, 'failed');
  assert.match(final.report!, /init exit text/);
  assert.match(await readFile(f.report, 'utf8'), /init exit text/);
  assert.match(f.output().stdout, /init exit text/);
  assert.doesNotMatch(f.output().stderr, /init exit text/);
});

for (const stall of [
  { step: 'the prompt on stdin', options: { openStdin: true } },
  { step: 'the Witch mailbox', options: { mode: 'stalled-control' } },
  {
    step: 'Codex to start',
    options: { mode: 'hang-on-init' },
    stderr: /init hang text/,
  },
  { step: 'the spell listing', options: { mode: 'hang-on-skills' } },
])
  test(`a Codex familiar stalled waiting for ${stall.step} fails at its startup deadline and names the step`, async () => {
    const f = await fixture({ ...stall.options, startupDeadline: 'stalled' });

    try {
      // finish before the native startup and spell-list fixtures exit on their own at 30 s.
      assert.equal(await within(f.closed, 20_000, 'startup cleanup'), 1);
      assert.ok(await exists(join(f.root, 'startup-deadline-fired')));
      const report = await readFile(f.report, 'utf8');

      assert.match(
        report,
        new RegExp(
          `did not send its turn within 3M00S; waiting for ${stall.step}`,
        ),
      );

      if (stall.stderr) assert.match(report, stall.stderr);

      assert.equal(f.updates().at(-1)!.status, 'failed');
      assert.equal(f.updates().at(-1)!.report, report);

      assert.ok(
        f.output().stdout.endsWith(`${report}\n\nSaved report: ${f.report}\n`),
      );

      if (stall.options.mode === 'stalled-control')
        await assert.rejects(f.launch(), { code: 'ENOENT' });
      else if (stall.options.mode)
        assert.equal(await identifyProcess((await f.launch()).pid), undefined);

      if (stall.options.mode === 'hang-on-skills')
        await assert.rejects(readFile(join(f.root, 'prompt.json')), {
          code: 'ENOENT',
        });
    } finally {
      await f.close();
    }
  });

test('Codex familiar arguments keep configuration but reject a different transport or command', () => {
  assert.deepEqual(
    codexArguments([
      '--config=model="gpt-6-astra"',
      '--enable',
      'multi_agent',
      '--strict-config',
    ]),
    [
      'app-server',
      '--stdio',
      '--config=model="gpt-6-astra"',
      '--enable',
      'multi_agent',
      '--strict-config',
    ],
  );

  for (const args of [
    ['--listen', 'off'],
    ['--stdio'],
    ['daemon'],
    ['--help'],
    ['--version'],
    ['-c'],
  ])
    assert.throws(() => codexArguments(args));

  const args = [
    '--control-dir',
    '/control',
    '--control-conversation',
    'owner',
    '--control-activation',
    randomUUID(),
    '--familiar-codex',
    'implement',
    '--report-file',
    '/new-report',
  ];

  assert.equal(
    parseCommand([...args, '--', '-c', 'model="gpt-6-astra"']).familiar!
      .runtime,
    'codex',
  );

  assert.throws(() =>
    parseCommand([...args, '--familiar-claude', 'other', '--']),
  );

  assert.throws(() => parseCommand(['--lean']));
});

test('a lean Codex familiar disables every spell and MCP source, hides the spell catalog and refuses an MCP server Codex still exposes', async () => {
  const connect = async (root: string) =>
    (
      JSON.parse(await readFile(join(root, 'connect.json'), 'utf8')) as {
        params: { config: Record<string, unknown> };
      }
    ).params.config;

  const connected = [
    {
      name: 'unreal',
      authStatus: 'unsupported',
      runtimeStatus: 'connected',
      resources: [],
      resourceTemplates: [],
      tools: { write: { name: 'write', inputSchema: { type: 'object' } } },
    },
  ];

  const isolated = await fixture({
    lean: true,
    config: {
      mcp_servers: { unreal: { url: 'http://x' }, node_repl: { command: 'n' } },
    },
  });

  try {
    assert.equal(await isolated.closed, 0, isolated.output().stderr);
    const config = await connect(isolated.root);
    assert.equal(config['features.apps'], false);
    assert.equal(config['features.plugins'], false);
    assert.equal(config['features.skill_mcp_dependency_install'], false);

    assert.deepEqual(config.mcp_servers, {
      unreal: { url: 'http://x', enabled: false },
      node_repl: { command: 'n', enabled: false },
    });

    assert.equal(config['features.hooks'], undefined);
    assert.equal(config['skills.bundled.enabled'], false);

    // the fixture lists review twice and off disabled; each name gets one rule
    assert.deepEqual(config['skills.config'], [
      { name: 'review', enabled: false },
      { name: 'off', enabled: false },
      { name: 'legacy', enabled: false },
      { name: 'bare', enabled: false },
    ]);

    assert.deepEqual((await isolated.launch()).argv, [
      'app-server',
      '--stdio',
      '-c',
      'skills.include_instructions=false',
      '-c',
      'model="requested-alias"',
      '-c',
      'approval_policy="on-request"',
    ]);
  } finally {
    await isolated.close();
  }

  const ordinary = await fixture({
    config: { mcp_servers: { unreal: { url: 'http://x' } } },
    tools: connected,
  });

  try {
    assert.equal(await ordinary.closed, 0, ordinary.output().stderr);
    const config = await connect(ordinary.root);
    assert.equal(config.mcp_servers, undefined);
    assert.equal(config['skills.bundled.enabled'], undefined);
    assert.equal(config['skills.config'], undefined);
  } finally {
    await ordinary.close();
  }

  const exposed = await fixture({ lean: true, tools: connected });

  try {
    assert.equal(await exposed.closed, 1);
    assert.deepEqual((await connect(exposed.root)).mcp_servers, {});

    assert.match(
      exposed.updates().at(-1)!.report!,
      /Codex exposed MCP tools to a familiar\./,
    );

    await assert.rejects(readFile(join(exposed.root, 'prompt.json')), {
      code: 'ENOENT',
    });
  } finally {
    await exposed.close();
  }
});

test('a failed report write cannot publish success', async () => {
  const f = await runToExit({ mode: 'write-failure' }, 1);

  assert.equal(
    f.updates().some((progress) => progress.status === 'completed'),
    false,
  );

  assert.match(f.output().stderr, /Report write failed: ENOSPC/);
});
