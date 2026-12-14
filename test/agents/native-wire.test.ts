import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  observeWire,
  replayWire,
  normalizeWire,
  requireReloadReplyOnConnect,
} from '../fixtures/native-wire.js';
import type {
  AgentAdapter,
  AgentSession,
  SessionOptions,
} from '../../src/agents/types.js';
import { scratch } from '../fixtures/scratch.js';
import { until, within } from '../fixtures/within.js';
import { probeApproval } from '../../src/agents/native-check/native-scenario.js';

test('wire capture retains split JSON lines in both directions without consuming the streams', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    process.stdin.on('data', (data) => {
      process.stdout.write(data.subarray(0, 4));
      process.stdout.write(data.subarray(4));
    });
    process.stdin.on('end', () => process.exit());
  `,
    ],
    { stdio: 'pipe' },
  );

  const capture = observeWire(child);
  let output = '';

  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });

  child.stdin.write('{"id":');
  child.stdin.write('17,"text":"a\\nb"}\n');

  await new Promise<void>((resolve) => {
    child.stdout.on('data', () => {
      if (output.endsWith('\n')) resolve();
    });
  });

  child.stdin.end();
  await capture.finished();
  assert.equal(output, '{"id":17,"text":"a\\nb"}\n');

  assert.deepEqual(capture.frames, [
    { direction: 'client', message: { id: 17, text: 'a\nb' } },
    { direction: 'server', message: { id: 17, text: 'a\nb' } },
  ]);
});

test('wire callbacks retain split UTF-8 and final non-newline frames once in capture order', async () => {
  const child = spawn(
    process.execPath,
    ['-e', "process.stdin.on('data', (chunk) => process.stdout.write(chunk))"],
    { stdio: 'pipe' },
  );

  const observed: unknown[] = [];
  const capture = observeWire(child, (frame) => observed.push(frame));
  const bytes = Buffer.from('{"text":"猫"}');
  const split = bytes.indexOf(Buffer.from('猫')) + 1;
  child.stdin.write(bytes.subarray(0, split));
  child.stdin.write(bytes.subarray(split));
  child.stdin.end();
  await capture.finished();
  await capture.finished();

  assert.deepEqual(observed, [
    { direction: 'client', message: { text: '猫' } },
    { direction: 'server', message: { text: '猫' } },
  ]);

  assert.deepEqual(capture.frames, observed);
});

test('capture normalization removes account identity, credential expiry and encoded project paths without changing other protocol values', () => {
  const input = [
    {
      direction: 'server',
      message: {
        type: 'control_response',
        response: {
          request_id: 'request-a',
          response: {
            account: {
              email: 'private@example.com',
              organization: 'private organization',
            },
          },
        },
      },
    },
    {
      direction: 'server',
      message: {
        id: 17,
        result: {
          accountId: 'private-account',
          count: 17,
          missing: null,
          output_file:
            '/Users/person/project/-Users-person-project/tasks/output',
        },
      },
    },
    {
      direction: 'server',
      message: {
        method: 'remoteControl/status/changed',
        params: {
          serverName: 'personal-machine.local',
          installationId: 'personal-installation',
        },
      },
    },
    {
      direction: 'server',
      message: {
        type: 'result',
        credential_expires_at: '2031-04-05T06:07:08.000Z',
      },
    },
  ];

  assert.deepEqual(
    normalizeWire(input, '/Users/person/project', '/Users/person'),
    [
      {
        direction: 'server',
        message: {
          type: 'control_response',
          response: {
            request_id: 'request-a',
            response: {
              account: {
                email: 'native@example.invalid',
                organization: 'native account',
              },
            },
          },
        },
      },
      {
        direction: 'server',
        message: {
          id: 17,
          result: {
            accountId: 'native-account',
            count: 17,
            missing: null,
            output_file: '/native/project/-native-project/tasks/output',
          },
        },
      },
      {
        direction: 'server',
        message: {
          method: 'remoteControl/status/changed',
          params: {
            serverName: 'native-machine.invalid',
            installationId: 'native-installation',
          },
        },
      },
      {
        direction: 'server',
        message: {
          type: 'result',
          credential_expires_at: '2000-01-01T00:00:00.000Z',
        },
      },
    ],
  );

  assert.equal(input[1]!.message.result!.accountId, 'private-account');

  assert.equal(
    normalizeWire(
      '/Users/person/capture/tmp/cc-socks/42.sock',
      '/Users/person/capture/project',
      '/Users/person',
      '/Users/person/capture/config',
      '/Users/person/capture/tmp',
    ),
    '/native/tmp/cc-socks/42.sock',
  );

  assert.equal(
    normalizeWire(
      '/Users/person/capture/config/sessions',
      '/Users/person/capture/project',
      '/Users/person',
      '/Users/person/capture/config',
    ),
    '/native/config/sessions',
  );
});

test('Claude account billing uses consistent synthetic amounts in both native representations', () => {
  const frame = (extra_usage: unknown, spend: unknown) => ({
    message: {
      response: { response: { rate_limits: { extra_usage, spend } } },
    },
  });

  assert.deepEqual(
    normalizeWire(
      frame(
        { used_credits: 371, monthly_limit: 700, utilization: 53 },
        {
          used: { amount_minor: 371 },
          spent: { credits: { amount_minor: 371 } },
          limit: { amount_minor: 700 },
          cap: { credits: { amount_minor: 700 } },
          percent: 53,
          balance: null,
        },
      ),
      '/project',
      '/home/test',
    ),
    frame(
      { used_credits: 1800, monthly_limit: 2000, utilization: 90 },
      {
        used: { amount_minor: 1800 },
        spent: { credits: { amount_minor: 1800 } },
        limit: { amount_minor: 2000 },
        cap: { credits: { amount_minor: 2000 } },
        percent: 90,
        balance: null,
      },
    ),
  );
});

test('replay binds request IDs consistently and rejects a changed payload', async () => {
  const cwd = await scratch('witch-native-wire-');
  const file = join(cwd, 'wire.jsonl');

  await writeFile(
    file,
    [
      {
        direction: 'client',
        message: { id: 1, method: 'probe', params: { value: 'first' } },
      },
      {
        direction: 'server',
        message: { id: 1, result: { count: 1, text: 'reply' } },
      },
      {
        direction: 'client',
        message: { id: 2, method: 'probe', params: { value: 'second' } },
      },
      { direction: 'server', message: { id: 2, result: 'done' } },
    ]
      .map((frame) => JSON.stringify(frame))
      .join('\n') + '\n',
  );

  const replay = replayWire([file], cwd);
  const child = replay.launch();
  const capture = observeWire(child);

  child.stdin.write(
    JSON.stringify({ id: 41, method: 'probe', params: { value: 'first' } }) +
      '\n',
  );

  await new Promise<void>((resolve) =>
    child.stdout.once('data', () => resolve()),
  );

  child.stdin.write(
    JSON.stringify({ id: 73, method: 'probe', params: { value: 'wrong' } }) +
      '\n',
  );

  await assert.rejects(replay.finished(), /frame 2/);
  await capture.finished();

  assert.deepEqual(
    capture.frames.filter(({ direction }) => direction === 'server'),
    [
      {
        direction: 'server',
        message: { id: 41, result: { count: 1, text: 'reply' } },
      },
    ],
  );
});

for (const [name, issued, expected, actual] of [
  [
    'thread reference',
    { method: 'thread/started', params: { thread: { id: 'native-thread' } } },
    { id: 1, method: 'turn/start', params: { threadId: 'native-thread' } },
    { id: 41, method: 'turn/start', params: { threadId: 'wrong-thread' } },
  ],
  [
    'approval response',
    { id: 0, method: 'item/commandExecution/requestApproval', params: {} },
    { id: 0, result: { decision: 'accept' } },
    { id: 99, result: { decision: 'accept' } },
  ],
] as const) {
  test(`replay rejects a wrong server-issued ${name} on its first use`, async () => {
    const cwd = await scratch('witch-native-issued-id-');
    const file = join(cwd, 'wire.jsonl');

    await writeFile(
      file,
      [
        { direction: 'server', message: issued },
        { direction: 'client', message: expected },
      ]
        .map((frame) => JSON.stringify(frame))
        .join('\n') + '\n',
    );

    const replay = replayWire([file], cwd);
    const child = replay.launch();

    await new Promise<void>((resolve) =>
      child.stdout.once('data', () => resolve()),
    );

    child.stdin.end(JSON.stringify(actual) + '\n');
    await assert.rejects(replay.finished(), /ID mismatch/);
  });
}

for (const flag of ['--session-id', '--resume'])
  test(`replay gives a server frame sent before any client frame the ${flag} session id`, async () => {
    const cwd = await scratch('witch-native-session-');
    const file = join(cwd, 'wire.jsonl');

    await writeFile(
      file,
      [
        {
          direction: 'server',
          message: {
            type: 'system',
            subtype: 'commands_changed',
            session_id: 'recorded-session',
          },
        },
        {
          direction: 'client',
          message: { type: 'user', session_id: 'recorded-session' },
        },
      ]
        .map((frame) => JSON.stringify(frame))
        .join('\n') + '\n',
    );

    const replay = replayWire([file], cwd);
    const child = replay.launch([`${flag}=launch-session`]);
    const capture = observeWire(child);

    try {
      await within(
        new Promise<void>((resolve) =>
          child.stdout.once('data', () => resolve()),
        ),
        5000,
        'first replay frame',
      );

      child.stdin.end(
        JSON.stringify({ type: 'user', session_id: 'launch-session' }) + '\n',
      );

      await replay.finished();
    } finally {
      child.kill();
    }

    await capture.finished();

    assert.deepEqual(
      capture.frames.flatMap(({ direction, message }) =>
        direction === 'server' ? [message] : [],
      ),
      [
        {
          type: 'system',
          subtype: 'commands_changed',
          session_id: 'launch-session',
        },
      ],
    );
  });

test('a connection waits for the reply to its skill reload, not another success, and for the session to apply it', async () => {
  const frames: { direction: 'client' | 'server'; message: unknown }[] = [
    {
      direction: 'client',
      message: { request_id: 'init', request: { subtype: 'initialize' } },
    },
    {
      direction: 'server',
      message: { response: { subtype: 'success', request_id: 'init' } },
    },
    {
      direction: 'client',
      message: { request_id: 'reload', request: { subtype: 'reload_skills' } },
    },
  ];

  const session = { close: async () => {} } as AgentSession;
  let emit: SessionOptions['onEvent'] = () => {};

  const adapter = {
    connect: async (options: SessionOptions) => {
      emit = options.onEvent;

      return session;
    },
  } as unknown as AgentAdapter;

  let reads = 0;

  const capture = {
    get frames() {
      reads++;

      return frames;
    },
  };

  requireReloadReplyOnConnect(adapter, [
    capture as unknown as ReturnType<typeof observeWire>,
  ]);

  /** each poll of the capture reads its frames, so a read after `seen` is a check of the current ones. */
  const polled = (seen: number) => until('a poll', () => reads > seen);
  let connected = false;

  const connecting = adapter
    .connect({ onEvent: () => {} } as unknown as SessionOptions)
    .then(() => (connected = true));

  await polled(0);
  assert.equal(connected, false);

  frames.push({
    direction: 'server',
    message: { response: { subtype: 'success', request_id: 'reload' } },
  });

  await polled(reads);
  assert.equal(connected, false);

  emit({
    type: 'skills',
    skills: [{ name: 'security-review', description: '', bundled: true }],
  });

  await within(connecting, 2000, 'applied reload');
});

test('closing replay with a missing client request fails instead of accepting a partial recording', async () => {
  const cwd = await scratch('witch-native-incomplete-');
  const file = join(cwd, 'wire.jsonl');

  await writeFile(
    file,
    JSON.stringify({
      direction: 'client',
      message: { id: 1, method: 'required', params: {} },
    }) + '\n',
  );

  const replay = replayWire([file], cwd);
  replay.launch().stdin.end();
  await assert.rejects(replay.finished(), /Unconsumed native trace \(0\/1\)/);
});

test('native capture approves only its exact probe command', () => {
  const request = {
    id: 'probe',
    kind: 'approval' as const,
    title: 'command',
    detail: JSON.stringify({ command: 'node probe.mjs; touch unrelated' }),
  };

  assert.throws(() => probeApproval(request), /Unexpected capture command/);

  for (const command of ['node probe.mjs', "/bin/zsh -lc 'node probe.mjs'"]) {
    assert.deepEqual(
      probeApproval({ ...request, detail: JSON.stringify({ command }) }),
      { decision: 'accept' },
    );
  }
});
