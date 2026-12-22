import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, vi } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeResult } from '../../src/agents/claude/turn.js';
import { ClaudeModes } from '../../src/agents/claude/permission-mode.js';
import { AnswerTurn } from '../../src/agents/answer-turn.js';
import type {
  AgentEvent,
  AgentSession,
  AnswerTokens,
} from '../../src/agents/types.js';
import { writeJson } from '../../src/persistence/json.js';
import {
  peerAnswerOutputSchema,
  preparePeerAnswers,
  parsePeerAnswers,
} from '../../src/core/coordination/peer-answers.js';
import {
  answerInstruction,
  requestContext,
} from '../../src/core/coordination/peer-requests.js';
import {
  fixture as codex,
  controlledFixture,
} from '../fixtures/codex-adapter.js';
import { jsonLines, launcher as claude } from '../fixtures/claude-adapter.js';
import { scratch } from '../fixtures/scratch.js';
import type { ControlBinding } from '../../src/persistence/control.js';

/** a Codex answer denies the control directory its owner's binding names. */
async function owner(): Promise<ControlBinding> {
  return {
    directory: join(await scratch('witch-control-'), 'familiars'),
    conversation: 'owner',
    activation: randomUUID(),
  };
}

async function input(cwd: string) {
  const requests = ['First private question', 'Second private question'].map(
    (message) => ({
      id: randomUUID(),
      claim: randomUUID(),
      project: 'project',
      from: 'asker',
      to: 'owner',
      reference: 'task:answer',
      message,
      askedAt: '2026-10-30T00:00:00Z',
    }),
  );

  const batch = await preparePeerAnswers(requests, cwd);

  return { requests, file: batch.file, context: requestContext(batch) };
}

async function answer(session: AgentSession, cwd: string) {
  const batch = await input(cwd);

  const result = await session.send(answerInstruction, {
    context: batch.context,
    purpose: 'peer-answer',
    answer: { outputSchema: peerAnswerOutputSchema, requestFile: batch.file },
  });

  assert.equal(result.status, 'completed');

  assert.deepEqual(
    parsePeerAnswers(result.text, batch.requests),
    batch.requests.map(({ id, message }) => ({
      id,
      message: `Read: ${message}`,
    })),
  );

  return batch;
}

for (const runtime of ['codex', 'claude']) {
  test(`${runtime} preserves the isolated answer's delivery receipt when placement is interrupted`, async (t) => {
    const f =
      runtime === 'codex'
        ? await codex(undefined, { familiarBinding: await owner() })
        : await claude();

    const session = 'session' in f ? f.session : await f.connect();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();

    t.onTestFinished(async () => {
      release.resolve(false);
      await session.close();
    });

    const batch = await input(f.cwd);
    const writes: string[] = [];

    const send = (canStart: () => boolean | Promise<boolean>) =>
      session.send(answerInstruction, {
        purpose: 'peer-answer',
        context: batch.context,
        answer: {
          requestFile: batch.file,
          outputSchema: peerAnswerOutputSchema,
        },
        canStart,
        onWrite: (kind) => writes.push(kind),
      });

    assert.equal((await send(() => false)).inputUnsent, true);

    const pending = send(() => {
      entered.resolve();

      return release.promise;
    });

    await entered.promise;
    await session.interrupt({ restart: true });
    const interrupted = await pending;
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.inputUnsent, true);
    release.resolve(true);
    assert.deepEqual(writes, []);
    assert.equal((await send(() => true)).status, 'completed');

    assert.deepEqual(
      writes,
      runtime === 'claude' ? ['input'] : ['context', 'input'],
    );
  });

  test(`${runtime} reviews use the ordinary session without peer-answer restrictions`, async (t) => {
    const processes: (number | undefined)[] = [];
    const requests: string[] = [];

    const onAnswerProcess = async (pid: number | undefined) => {
      processes.push(pid);
    };

    const onEvent = (event: AgentEvent) => {
      if (event.type === 'request') {
        requests.push(event.request.kind);
        session.respond(event.request.id, { decision: 'accept' });
      }
    };

    const f =
      runtime === 'codex'
        ? await codex(onEvent, {
            onAnswerProcess,
            familiarBinding: await owner(),
          })
        : await claude();

    const session: AgentSession =
      'session' in f
        ? f.session
        : await f.connect({ onAnswerProcess, onEvent });

    t.onTestFinished(() => session.close());
    assert.equal((await session.send('normal')).status, 'completed');
    const id = session.info.id;
    requests.length = 0;

    assert.equal(
      (
        await session.send('normal review', {
          context: 'task context',
          purpose: 'pr-review',
        })
      ).status,
      'completed',
    );

    assert.equal(session.info.id, id);
    assert.deepEqual(processes, []);

    if ('session' in f) {
      const frame = JSON.parse(
        await readFile(join(f.cwd, 'prompt.json'), 'utf8'),
      ) as { params: Record<string, unknown> };

      assert.equal(frame.params.threadId, id);
      assert.equal(frame.params.outputSchema, undefined);
      assert.ok(requests.includes('approval'));
    } else {
      const content = await readFile(join(f.cwd, 'content.json'), 'utf8');
      assert.match(content, /Witch request/);
      assert.equal(f.children.length, 1);
    }

    assert.equal((await session.send('normal afterward')).status, 'completed');
  });
}

test('a Codex peer answer of a thread under automatic review is opened without it', async (t) => {
  const f = await codex(undefined, {
    autoReview: true,
    familiarBinding: await owner(),
  });

  t.onTestFinished(() => f.session.close());
  assert.equal(f.session.info.permissions?.inForce, true);
  await answer(f.session, f.cwd);

  const { params } = JSON.parse(
    await readFile(join(f.cwd, 'answer-connect.json'), 'utf8'),
  ) as { params: Record<string, unknown> };

  assert.equal(params.approvalsReviewer, undefined);
  assert.equal(params.approvalPolicy, 'never');
  assert.match(String(params.permissions), /^witch-read-only-answer-/);

  // without a default, Codex refuses the MCP check that follows the open when no sandbox mode is configured
  assert.equal(
    (params.config as Record<string, unknown>).default_permissions,
    params.permissions,
  );

  assert.equal(f.session.info.permissions?.inForce, true);
});

test('a Claude peer answer that starts in auto returns to default, and is refused when Claude does not confirm it', async (t) => {
  for (const [changes, refused] of [
    [[], false],
    [[{ mode: 'auto' }], true],
    [[{ error: 'mode change refused' }], true],
  ] as const) {
    const f = await claude();

    // the fork inherits its owner's mode, which the fixture's answer process reads from the same script
    await writeJson(join(f.cwd, 'permissions.json'), {
      initial: 'auto',
      changes,
    });

    const session = await f.connect({ autoReview: true });
    t.onTestFinished(() => session.close());
    assert.equal(session.info.permissions?.inForce, true);

    if (refused) {
      const batch = await input(f.cwd);

      await assert.rejects(
        session.send(answerInstruction, {
          context: batch.context,
          purpose: 'peer-answer',
          answer: {
            outputSchema: peerAnswerOutputSchema,
            requestFile: batch.file,
          },
        }),
        /did not confirm the default permission mode/,
      );
    } else await answer(session, f.cwd);

    // only the answer asked for a mode; its owner started in auto
    assert.deepEqual(await jsonLines(join(f.cwd, 'modes.jsonl')), ['default']);
    assert.equal(session.info.permissions?.inForce, true);
  }
});

test('a Claude peer answer whose fork names no mode is set to default before its input, or refused', async (t) => {
  for (const [changes, refused] of [
    [[], false],
    [[{ error: 'mode change refused' }], true],
  ] as const) {
    const f = await claude();

    // an unnamed mode may be the owner's auto, so the answer may not run on it
    await writeJson(join(f.cwd, 'permissions.json'), {
      unreported: true,
      changes,
    });

    const session = await f.connect({});
    t.onTestFinished(() => session.close());

    if (refused) {
      const batch = await input(f.cwd);

      await assert.rejects(
        session.send(answerInstruction, {
          context: batch.context,
          purpose: 'peer-answer',
          answer: {
            outputSchema: peerAnswerOutputSchema,
            requestFile: batch.file,
          },
        }),
        /did not confirm the default permission mode/,
      );
    } else await answer(session, f.cwd);

    assert.deepEqual(await jsonLines(join(f.cwd, 'modes.jsonl')), ['default']);
  }
});

test('a Claude peer answer whose fork names auto after its connect is reset before its input, or left unsent', async (t) => {
  for (const [changes, refused] of [
    [[], false],
    [[{ error: 'mode change refused' }], true],
  ] as const) {
    const f = await claude();
    // the fork starts in default, and a status message names auto while its settings are read
    await writeJson(join(f.cwd, 'permissions.json'), { late: 'auto', changes });
    const session = await f.connect({});
    t.onTestFinished(() => session.close());

    if (refused) {
      const batch = await input(f.cwd);

      const result = await session.send(answerInstruction, {
        context: batch.context,
        purpose: 'peer-answer',
        answer: {
          outputSchema: peerAnswerOutputSchema,
          requestFile: batch.file,
        },
      });

      assert.equal(result.status, 'failed');

      assert.match(
        result.error!,
        /did not confirm the default permission mode/,
      );

      assert.equal(result.inputUnsent, true);
    } else await answer(session, f.cwd);

    assert.deepEqual(await jsonLines(join(f.cwd, 'modes.jsonl')), ['default']);
  }
});

test('a Claude peer answer whose fork names auto as its input is written is left unsent', async (t) => {
  const f = await claude();
  const guarded = ClaudeModes.prototype.guarded;

  // a status message read after the input was queued, in the step that writes it to stdin
  const written = vi
    .spyOn(ClaudeModes.prototype, 'guarded')
    .mockImplementation(function (this: ClaudeModes, onWrite) {
      const guard = guarded.call(this, onWrite);

      return (kind) => {
        this.status('auto');
        guard?.(kind);
      };
    });

  t.onTestFinished(() => written.mockRestore());
  const session = await f.connect({});
  t.onTestFinished(() => session.close());
  const batch = await input(f.cwd);

  const result = await session.send(answerInstruction, {
    context: batch.context,
    purpose: 'peer-answer',
    answer: { outputSchema: peerAnswerOutputSchema, requestFile: batch.file },
  });

  assert.equal(result.status, 'failed');
  assert.match(result.error!, /left the default permission mode/);
  assert.equal(result.inputUnsent, true);
  // the fork was in default at every check before the write, so no mode was asked for
  await assert.rejects(access(join(f.cwd, 'modes.jsonl')), { code: 'ENOENT' });
});

test('an effective writable Codex policy prevents peer-answer dispatch', async (t) => {
  const { session, cwd } = await codex(undefined, {
    mode: 'writable-answer',
    familiarBinding: await owner(),
  });

  t.onTestFinished(() => session.close());
  const batch = await input(cwd);

  await assert.rejects(
    session.send(answerInstruction, {
      context: batch.context,
      purpose: 'peer-answer',
      answer: { outputSchema: peerAnswerOutputSchema, requestFile: batch.file },
    }),
    /did not grant read-only permissions/,
  );

  for (const name of ['context.json', 'prompt.json'])
    await assert.rejects(access(join(cwd, name)), { code: 'ENOENT' });
});

for (const history of [false, true]) {
  test(`Codex answers in a separate restricted ${history ? 'fork' : 'fresh thread'} and preserves its owner`, async (t) => {
    const events: AgentEvent[] = [];
    const processes: (number | undefined)[] = [];
    const spent: AnswerTokens[][] = [];
    const binding = await owner();

    const { session, cwd, child } = await codex(
      (event) => {
        events.push(event);

        if (event.type === 'request')
          session.respond(event.request.id, { decision: 'accept' });
      },
      {
        familiarBinding: binding,
        onAnswerProcess: async (pid) => {
          if (pid === undefined)
            assert.throws(() => process.kill(processes[0]!, 0), {
              code: 'ESRCH',
            });

          processes.push(pid);
        },
        onAnswerUsage: async (tokens) => {
          spent.push(tokens);
        },
      },
    );

    t.onTestFinished(() => session.close());

    if (history) await session.send('normal');

    const before = { ...session.info };
    events.length = 0;

    await writeFile(
      join(cwd, 'config.json'),
      JSON.stringify({
        mcp_servers: {
          connected: { command: 'fake', tool_timeout_sec: null },
          remote: { url: 'https://probe.invalid/mcp', tool_timeout_sec: null },
        },
      }),
    );

    await answer(session, cwd);
    assert.deepEqual(session.info, before);
    assert.equal(child.exitCode, null);
    assert.notEqual(processes[0], child.pid);
    assert.equal(processes.length, 2);
    assert.equal(processes[1], undefined);

    assert.deepEqual(spent, [
      [
        {
          model: before.model,
          requests: 1,
          uncached: 250,
          write: 0,
          read: 1000,
          output: 50,
          thinking: 20,
        },
      ],
    ]);

    assert.ok(
      !events.some((event) =>
        ['text', 'info', 'request', 'closed'].includes(event.type),
      ),
    );

    const request = JSON.parse(
      await readFile(join(cwd, 'answer-connect.json'), 'utf8'),
    ) as { method: string; params: Record<string, unknown> };

    assert.equal(request.method, history ? 'thread/fork' : 'thread/start');
    assert.equal(request.params.threadId, history ? before.id : undefined);
    assert.equal(request.params.excludeTurns, history ? true : undefined);
    assert.equal(request.params.approvalPolicy, 'never');
    assert.equal(request.params.sandbox, undefined);
    assert.equal(request.params.ephemeral, true);
    const config = request.params.config as Record<string, unknown>;
    const profile = request.params.permissions as string;
    assert.match(profile, /^witch-read-only-answer-[\da-f-]{36}$/);

    // without a denied read, a saved command grant would run outside the sandbox
    assert.deepEqual(config.permissions, {
      [profile]: {
        extends: ':read-only',
        filesystem: {
          [await realpath(dirname(binding.directory))]: { '.': 'deny' },
        },
        network: { enabled: false },
      },
    });

    for (const feature of [
      'apps',
      'plugins',
      'hooks',
      'multi_agent',
      'multi_agent_v2',
      'skill_mcp_dependency_install',
    ])
      assert.equal(config[`features.${feature}`], false);

    assert.deepEqual(config.mcp_servers, {
      connected: { command: 'fake', enabled: false },
      remote: { url: 'https://probe.invalid/mcp', enabled: false },
    });

    assert.deepEqual(config.notify, []);

    const turn = JSON.parse(
      await readFile(join(cwd, 'prompt.json'), 'utf8'),
    ) as { params: Record<string, unknown> };

    assert.deepEqual(turn.params.outputSchema, peerAnswerOutputSchema);
    assert.equal((await session.send('normal afterward')).status, 'completed');
  });

  test(`Claude answers in a separate restricted ${history ? 'fork' : 'fresh session'} and preserves its owner`, async (t) => {
    const f = await claude();
    const events: AgentEvent[] = [];
    const processes: (number | undefined)[] = [];
    const spent: AnswerTokens[][] = [];

    const session = await f.connect({
      onEvent: (event) => {
        events.push(event);

        if (event.type === 'request')
          session.respond(event.request.id, { decision: 'accept' });
      },
      onAnswerProcess: async (pid) => {
        if (pid === undefined)
          assert.throws(() => process.kill(processes[0]!, 0), {
            code: 'ESRCH',
          });

        processes.push(pid);
      },
      onAnswerUsage: async (tokens) => {
        spent.push(tokens);
      },
    });

    t.onTestFinished(() => session.close());

    if (history) await session.send('normal');

    const before = { ...session.info };
    events.length = 0;
    await answer(session, f.cwd);

    // the fixture's two answer messages each report one input and one output token
    assert.deepEqual(spent, [
      [
        {
          model: 'claude-a',
          requests: 2,
          uncached: 2,
          write: 0,
          read: 0,
          output: 2,
          thinking: 0,
        },
      ],
    ]);

    assert.deepEqual(session.info, before);
    assert.equal(f.children[0]!.exitCode, null);
    assert.equal(processes[0], f.children[1]!.pid);
    assert.deepEqual(processes.slice(1), [undefined]);

    // the answer process shares its owner's directory and initializes last
    const initialize = JSON.parse(
      await readFile(join(f.cwd, 'initialize.json'), 'utf8'),
    ) as { jsonSchema?: unknown; hooks?: unknown };

    assert.deepEqual(initialize.jsonSchema, peerAnswerOutputSchema);
    assert.equal(initialize.hooks, undefined);

    assert.ok(
      !events.some((event) =>
        ['text', 'info', 'request', 'closed', 'tool'].includes(event.type),
      ),
      JSON.stringify(events),
    );

    const args = f.args[1]!;
    assert.equal(args.includes('--fork-session'), history);
    assert.equal(args.includes(`--resume=${before.id}`), history);

    for (const argument of [
      '--tools=Read,Grep,Glob',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--setting-sources=user,project,local',
    ])
      assert.ok(args.includes(argument), argument);

    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]!), {
      disableAllHooks: true,
    });

    assert.deepEqual(
      JSON.parse(
        args
          .find((arg) => arg.startsWith('--json-schema='))!
          .slice('--json-schema='.length),
      ),
      peerAnswerOutputSchema,
    );

    assert.equal((await session.send('normal afterward')).status, 'completed');
  });
}

for (const [name, explanation, expectedError] of [
  [
    'with its native explanation',
    'Bash is disabled, so I cannot complete the requested check.',
    'Bash is disabled, so I cannot complete the requested check.',
  ],
  ['without an explanation', '', 'Claude returned no structured answer.'],
] as const) {
  test(`Claude refuses a completed answer without structured output ${name}`, async () => {
    const capture = await readFile(
      new URL('../fixtures/native/claude/basic-0.jsonl', import.meta.url),
      'utf8',
    );

    const native = capture
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).message as SDKMessage)
      .find(
        (message) => message.type === 'result' && message.subtype === 'success',
      );

    assert.ok(native?.type === 'result' && native.subtype === 'success');
    assert.equal(native.structured_output, undefined);

    assert.deepEqual(
      claudeResult({ ...native, result: explanation }, true, ''),
      {
        status: 'failed',
        text: explanation,
        error: expectedError,
      },
    );
  });
}

for (const builtin of [undefined, ':workspace']) {
  test(`Codex permits the request file and preserves named boundaries${builtin ? ' with a builtin parent' : ''}`, async (t) => {
    const binding = await owner();

    const { session, cwd } = await codex(
      (event) => {
        if (event.type === 'request')
          session.respond(event.request.id, { decision: 'accept' });
      },
      { mode: 'named-profile', familiarBinding: binding },
    );

    t.onTestFinished(() => session.close());

    await writeFile(
      join(cwd, 'config.json'),
      JSON.stringify({
        permissions: {
          owner: {
            description: null,
            extends: 'base',
            workspace_roots: null,
            filesystem: {
              glob_scan_max_depth: null,
              '/project': 'write',
              '/secret': 'deny',
              ':workspace_roots': { cache: 'write', denied: 'deny' },
            },
            network: {
              enabled: true,
              proxy_url: null,
              domains: { 'example.com': 'allow' },
            },
          },
          base: {
            extends: builtin ?? null,
            filesystem: {
              glob_scan_max_depth: 3,
              '/readable': 'read',
              '/inherited-secret': 'deny',
            },
            network: null,
          },
        },
      }),
    );

    const batch = await answer(session, await scratch('private-requests-'));

    const { params } = JSON.parse(
      await readFile(join(cwd, 'answer-connect.json'), 'utf8'),
    ) as { params: Record<string, unknown> };

    assert.equal(params.permissions, 'owner');
    assert.equal(params.sandbox, undefined);

    assert.deepEqual((params.config as Record<string, unknown>).permissions, {
      owner: {
        extends: 'base',
        filesystem: {
          '/project': 'read',
          '/secret': 'deny',
          ':workspace_roots': { cache: 'read', denied: 'deny' },
          [batch.file]: { '.': 'read' },
          [await realpath(dirname(binding.directory))]: { '.': 'deny' },
        },
        network: { enabled: false, domains: { 'example.com': 'allow' } },
      },
      base: {
        ...(builtin ? { extends: ':read-only' } : {}),
        filesystem: {
          glob_scan_max_depth: 3,
          '/readable': 'read',
          '/inherited-secret': 'deny',
        },
        network: { enabled: false },
      },
    });
  });
}

test('Codex answers follow changed and cleared native permission profiles', async (t) => {
  const f = await controlledFixture('identity', undefined, await owner());
  t.onTestFinished(() => f.session.close());

  await writeJson(join(f.cwd, 'config.json'), {
    permissions: {
      updated: {
        filesystem: { ':root': 'read', '/updated-secret': 'deny' },
        network: { enabled: false },
      },
    },
  });

  for (const expected of [
    { profile: { id: 'updated' }, permissions: 'updated', sandbox: undefined },
    {
      profile: null,
      permissions: /^witch-read-only-answer-/,
      sandbox: undefined,
    },
  ]) {
    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: {
          activePermissionProfile: expected.profile,
          model: 'model-a',
          effort: 'low',
          cwd: f.cwd,
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          modelProvider: 'openai',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          collaborationMode: {
            mode: 'default',
            settings: {
              model: 'model-a',
              reasoning_effort: 'low',
              developer_instructions: null,
            },
          },
        },
      },
    });

    await answer(f.session, f.cwd);

    const { params } = JSON.parse(
      await readFile(join(f.cwd, 'answer-connect.json'), 'utf8'),
    ) as { params: Record<string, unknown> };

    if (expected.permissions instanceof RegExp)
      assert.match(params.permissions as string, expected.permissions);
    else assert.equal(params.permissions, expected.permissions);

    assert.equal(params.sandbox, expected.sandbox);
  }
});

for (const reason of [
  'missing profile',
  'unconfirmed profile',
  'exposed tool',
  'registration',
]) {
  test(`Codex refuses an answer before sending input on ${reason} failure`, async (t) => {
    const { session, cwd, child } = await codex(
      (event) => {
        if (event.type === 'request')
          session.respond(event.request.id, { decision: 'accept' });
      },
      {
        mode: {
          'missing profile': 'named-profile',
          'unconfirmed profile': 'unconfirmed-answer-profile',
        }[reason],
        familiarBinding: await owner(),
        onAnswerProcess: async (pid) => {
          if (pid && reason === 'registration')
            throw new Error('Registration failed');
        },
      },
    );

    t.onTestFinished(() => session.close());

    if (reason === 'exposed tool')
      await writeFile(
        join(cwd, 'answer-tools.json'),
        JSON.stringify([
          {
            name: 'unreal',
            authStatus: 'unsupported',
            runtimeStatus: 'connected',
            resources: [],
            resourceTemplates: [],
            tools: {
              write: { name: 'write', inputSchema: { type: 'object' } },
            },
          },
        ]),
      );

    await assert.rejects(
      answer(session, cwd),
      /permission profile|read-only answer profile|exposed MCP|Registration failed/,
    );

    await assert.rejects(readFile(join(cwd, 'prompt.json')), {
      code: 'ENOENT',
    });

    assert.equal(child.exitCode, null);
    assert.equal((await session.send('normal afterward')).status, 'completed');
  });
}

for (const control of ['missing', 'unresolvable'] as const) {
  test(`Codex refuses an answer before its process starts with a ${control} control directory`, async (t) => {
    const launches: (number | undefined)[] = [];

    const { session, cwd, child } = await codex(
      (event) => {
        if (event.type === 'request')
          session.respond(event.request.id, { decision: 'accept' });
      },
      {
        // the binding names a directory whose parent, the control directory, doesn't exist
        familiarBinding:
          control === 'unresolvable'
            ? {
                ...(await owner()),
                directory: join(
                  await scratch('witch-gone-'),
                  'gone',
                  'familiars',
                ),
              }
            : undefined,
        onAnswerProcess: async (pid) => {
          launches.push(pid);
        },
      },
    );

    t.onTestFinished(() => session.close());

    await assert.rejects(
      answer(session, cwd),
      control === 'missing' ? /requires the control directory/ : /ENOENT/,
    );

    assert.deepEqual(launches, []);
    assert.equal(child.exitCode, null);
    assert.equal((await session.send('normal afterward')).status, 'completed');
  });
}

for (const runtime of ['codex', 'claude'] as const) {
  test(`${runtime} declines interactive answer requests without prompting the owner`, async (t) => {
    const events: AgentEvent[] = [];
    const onEvent = (event: AgentEvent) => events.push(event);

    const f =
      runtime === 'codex'
        ? await codex(onEvent, { familiarBinding: await owner() })
        : await claude();

    const session = 'session' in f ? f.session : await f.connect({ onEvent });
    t.onTestFinished(() => session.close());
    await writeFile(join(f.cwd, 'answer-approval'), '');
    await answer(session, f.cwd);

    const response: unknown = JSON.parse(
      await readFile(join(f.cwd, 'answer-response.json'), 'utf8'),
    );

    assert.match(
      JSON.stringify(response),
      runtime === 'codex'
        ? /cannot request user input or approval/
        : /"behavior":"deny"/,
    );

    assert.ok(!events.some((event) => event.type === 'request'));
  });
}

test('Claude allows its exact request file when the native read needs approval', async (t) => {
  const f = await claude();
  const events: AgentEvent[] = [];
  const session = await f.connect({ onEvent: (event) => events.push(event) });
  t.onTestFinished(() => session.close());
  assert.equal(f.sideChildren.length, 1);
  const batch = await input(f.cwd);
  await writeFile(join(f.cwd, 'answer-approval'), batch.file);

  const result = await session.send(answerInstruction, {
    context: batch.context,
    purpose: 'peer-answer',
    answer: { outputSchema: peerAnswerOutputSchema, requestFile: batch.file },
  });

  assert.equal(result.status, 'completed');

  const response = JSON.parse(
    await readFile(join(f.cwd, 'answer-response.json'), 'utf8'),
  ) as { response: { behavior: string; updatedInput: unknown } };

  assert.equal(response.response.behavior, 'allow');
  assert.deepEqual(response.response.updatedInput, { file_path: batch.file });
  assert.ok(!events.some((event) => event.type === 'request'));
  // an answer's skill catalog goes unused, so only the owner starts a reload
  assert.equal(f.sideChildren.length, 1);

  assert.deepEqual(
    parsePeerAnswers(result.text, batch.requests),
    batch.requests.map(({ id, message }) => ({
      id,
      message: `Read: ${message}`,
    })),
  );
});

test("Claude's answer process passes on the retraction of a tool call it showed", async (t) => {
  const f = await claude();
  const events: AgentEvent[] = [];
  const session = await f.connect({ onEvent: (event) => events.push(event) });
  t.onTestFinished(() => session.close());
  await writeFile(join(f.cwd, 'answer-refusal'), '');
  await answer(session, f.cwd);

  assert.deepEqual(
    events.flatMap((event) =>
      event.type === 'tool' && event.id === 'refused-read'
        ? ['shown']
        : event.type === 'retracted'
          ? [`retracted ${event.ids.join()}`]
          : [],
    ),
    ['shown', 'retracted refused-read'],
  );
});

test('Claude closes a child whose process registration fails and keeps its owner usable', async (t) => {
  const f = await claude();

  const session = await f.connect({
    onAnswerProcess: async (pid) => {
      if (pid) throw new Error('Registration failed');
    },
    onEvent: (event) => {
      if (event.type === 'request')
        session.respond(event.request.id, { decision: 'accept' });
    },
  });

  t.onTestFinished(() => session.close());
  await assert.rejects(answer(session, f.cwd), /Registration failed/);
  assert.notEqual(f.children[1]!.exitCode ?? f.children[1]!.signalCode, null);
  assert.equal(f.children[0]!.exitCode, null);
  assert.equal((await session.send('normal afterward')).status, 'completed');
});

test('Codex owner shutdown collects its familiar after answer cleanup rejects', async () => {
  const binding = {
    directory: '/control/familiars',
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const run = randomUUID();
  const f = await controlledFixture('brews', undefined, binding);
  const { events } = f;

  const interrupted = vi
    .spyOn(AnswerTurn.prototype, 'interrupt')
    .mockRejectedValueOnce(new Error('Answer cleanup refused'));

  try {
    const params = { threadId: 'native-thread', turnId: 'reported-turn' };

    await f.emit(
      {
        method: 'item/started',
        params: {
          ...params,
          item: {
            id: 'review-command',
            type: 'commandExecution',
            processId: '42',
            command: 'review',
            cwd: f.cwd,
            source: 'unifiedExecStartup',
            status: 'inProgress',
            commandActions: [],
            aggregatedOutput: null,
            exitCode: null,
            durationMs: null,
          },
        },
      },
      {
        method: 'item/commandExecution/outputDelta',
        params: {
          ...params,
          itemId: 'review-command',
          delta: `WITCH_FAMILIAR ${JSON.stringify({ version: 1, conversation: binding.conversation, activation: binding.activation, run })}\r\n`,
        },
      },
    );

    const registration = await f.session.familiar!.report(
      {
        kind: 'familiar-register',
        run,
        name: 'cleanup check',
        runtime: 'claude',
      },
      Date.now() + 5000,
    );

    assert.equal(registration.kind, 'familiar-registered');

    await writeJson(join(f.cwd, 'list-reply-1.json'), {
      result: {
        data: [
          { itemId: 'review-command', processId: '42', command: 'review' },
        ],
        nextCursor: null,
      },
    });

    await assert.rejects(f.session.close(), /Answer cleanup refused/);

    assert.deepEqual(
      JSON.parse(await readFile(join(f.cwd, 'terminated.jsonl'), 'utf8')),
      {
        threadId: 'native-thread',
        processId: '42',
      },
    );

    assert.notEqual(f.child.exitCode ?? f.child.signalCode, null);

    assert.ok(
      !events.some(
        (event) =>
          event.type === 'notice' &&
          /could not confirm cleanup/.test(event.text),
      ),
    );

    assert.equal(
      events.filter((event) => event.type === 'subagent').at(-1)?.subagent
        .status,
      'stopped',
    );
  } finally {
    interrupted.mockRestore();
    await f.session.close().catch(() => {});
  }
});

test('Claude owner shutdown still closes its native process after answer cleanup rejects', async () => {
  const f = await claude();
  const session = await f.connect();

  const interrupt = vi
    .spyOn(AnswerTurn.prototype, 'interrupt')
    .mockRejectedValueOnce(new Error('Answer cleanup refused'));

  try {
    await assert.rejects(session.close(), /Answer cleanup refused/);
    assert.notEqual(f.children[0]!.exitCode ?? f.children[0]!.signalCode, null);
  } finally {
    interrupt.mockRestore();
    f.children[0]!.kill();
  }
});

for (const runtime of ['codex', 'claude'] as const) {
  for (const phase of ['closing', 'closed']) {
    test(`${runtime} rejects automatic answers through a ${phase} owner without spawning`, async () => {
      const processes: (number | undefined)[] = [];

      const onAnswerProcess = async (pid: number | undefined) => {
        processes.push(pid);
      };

      const f =
        runtime === 'codex'
          ? await codex(undefined, {
              onAnswerProcess,
              familiarBinding: await owner(),
            })
          : await claude();

      const session =
        'session' in f ? f.session : await f.connect({ onAnswerProcess });

      const batch = await input(f.cwd);
      const closing = session.close();

      if (phase === 'closed') await closing;

      const rejected = assert.rejects(
        session.send(answerInstruction, {
          context: '',
          purpose: 'peer-answer',
          answer: {
            outputSchema: peerAnswerOutputSchema,
            requestFile: batch.file,
          },
        }),
        /session is closed/,
      );

      await closing;
      await rejected;
      assert.deepEqual(processes, []);
    });
  }

  test(`${runtime} normalizes cancelled startup only after its answer process exits`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const registered = Promise.withResolvers<void>();
    let answerPid: number | undefined;

    const onAnswerProcess = async (pid: number | undefined) => {
      if (pid !== undefined) {
        answerPid = pid;
        entered.resolve();
        await registered.promise;
      }
    };

    const f =
      runtime === 'codex'
        ? await codex(undefined, {
            onAnswerProcess,
            familiarBinding: await owner(),
          })
        : await claude();

    const session =
      'session' in f ? f.session : await f.connect({ onAnswerProcess });

    t.onTestFinished(async () => {
      registered.resolve();
      await session.close();
    });

    const batch = await input(f.cwd);

    const sending = session.send(answerInstruction, {
      context: '',
      purpose: 'peer-answer',
      answer: {
        outputSchema: peerAnswerOutputSchema,
        requestFile: batch.file,
      },
    });

    await entered.promise;
    const stopping = session.interrupt();
    registered.resolve();
    await stopping;
    const result = await sending;
    assert.equal(result.status, 'interrupted');
    // the stop came before the answer's send, so its input never went out
    assert.equal(result.inputUnsent, true);
    assert.throws(() => process.kill(answerPid!, 0), { code: 'ESRCH' });
    assert.equal(session.closed, false);
    assert.ok((await session.skills()).length > 0);
  });
}
