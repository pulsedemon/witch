import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import { CodexSchema } from '../fixtures/codex-schema.js';
import { CodexAdapter } from '../../src/agents/codex/adapter.js';
import { ClaudeAdapter } from '../../src/agents/claude/adapter.js';
import { nativeScenario } from '../../src/agents/native-check/native-scenario.js';
import type { NativeScenario } from '../../src/agents/native-check/native-scenario.js';
import {
  requireReloadReplyOnConnect,
  replayWire,
  observeWire,
} from '../fixtures/native-wire.js';
import { scratch } from '../fixtures/scratch.js';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { fixture, close } from '../fixtures/codex-adapter.js';
import { writeMarker } from '../fixtures/codex-markers.js';
import type { RpcMessage } from '../../src/agents/codex/json-rpc.js';
import type {
  AgentEvent,
  Limit,
  TurnResult,
  UserRequest,
  UserResponse,
} from '../../src/agents/types.js';
import { eventLog, within } from '../fixtures/within.js';
import { untimed } from '../fixtures/limits.js';
import {
  peerAnswerOutputSchema,
  preparePeerAnswers,
  parsePeerAnswers,
} from '../../src/core/coordination/peer-answers.js';
import {
  answerInstruction,
  requestContext,
} from '../../src/core/coordination/peer-requests.js';

const schema = JSON.parse(
  readFileSync(
    new URL('../fixtures/native/codex/protocol.schema.json', import.meta.url),
    'utf8',
  ),
);

const manifest = JSON.parse(
  readFileSync(
    new URL('../fixtures/native/manifest.json', import.meta.url),
    'utf8',
  ),
);

type Capture = (signal: AbortSignal) => Promise<RpcMessage[]>;

const captures: Capture[] = [];

/** a filtered contract check can run its own cases. a full run captures each case only once. */
function wireCase(
  name: string,
  exercise: (requests: RpcMessage[], signal: AbortSignal) => Promise<void>,
) {
  let evidence: Promise<RpcMessage[]> | undefined;

  const capture = (signal: AbortSignal) => {
    const requests: RpcMessage[] = [];

    return (evidence ??= exercise(requests, signal).then(() => requests));
  };

  captures.push(capture);

  test(name, async ({ signal }) => {
    await capture(signal);
  });

  return capture;
}

type Wire = ReturnType<typeof observeWire>;

for (const runtime of ['codex', 'claude'] as const) {
  const scenarios = Object.keys(
    manifest[runtime].scenarios,
  ) as NativeScenario[];

  // under load Claude's approval request reaches the scenario well after its tool start
  const cases = scenarios.flatMap((scenario) =>
    runtime === 'claude' && scenario === 'control'
      ? [
          { scenario, late: false },
          { scenario, late: true },
        ]
      : [{ scenario, late: false }],
  );

  for (const { scenario, late } of cases) {
    const name = `${runtime} replays native ${scenario}${late ? ' with late approval requests' : ''} through its production adapter`;

    const exercise = async (requests: RpcMessage[], signal: AbortSignal) => {
      const cwd = await scratch('witch-native-protocol-');
      const files: string[] = manifest[runtime].scenarios[scenario].files;

      const paths = files.map((file) =>
        fileURLToPath(
          new URL(`../fixtures/native/${runtime}/${file}`, import.meta.url),
        ),
      );

      const approvals = late
        ? readFileSync(paths[0]!, 'utf8')
            .trim()
            .split('\n')
            .flatMap((line, index) =>
              JSON.parse(line).message?.request?.subtype === 'can_use_tool'
                ? [index]
                : [],
            )
        : [];

      if (late) assert.equal(approvals.length, 2);

      const replay = replayWire(paths, cwd, { gates: [approvals] });
      const starts = approvals.map(() => Promise.withResolvers<void>());
      let answered = 0;

      const releases = approvals.map(async (frame, index) => {
        await Promise.all([replay.paused(0, frame), starts[index]!.promise]);
        replay.release(0);
      });

      const captures: Wire[] = [];

      const launch = (args?: readonly string[]) => {
        const child = replay.launch(args);
        captures.push(observeWire(child));

        return child;
      };

      const adapter =
        runtime === 'codex'
          ? new CodexAdapter(() => launch())
          : new ClaudeAdapter((options) => launch(options.args));

      if (adapter instanceof ClaudeAdapter)
        requireReloadReplyOnConnect(adapter, captures);

      const events = await nativeScenario(
        adapter,
        {
          cwd,
          executable: '/native/absent',
          model: manifest[runtime].model,
          effort: 'low',
          memoryDirectories: [],
          signal,
        },
        scenario,
        (event) => {
          if (event.type === 'tool' && !event.done) starts[answered]?.resolve();

          if (event.type === 'request') answered++;
        },
      );

      await replay.finished();
      await Promise.all(releases);

      if (late) assert.equal(answered, approvals.length);

      if (scenario === 'basic') {
        const limits = events
          .filter((event) => event.type === 'usage')
          .map((event) => untimed(event.usage.account?.limits))
          .filter((value) => value !== undefined);

        const expected: Omit<Limit, 'observedAt'>[] =
          runtime === 'codex'
            ? [
                {
                  slot: 'primary',
                  window: '7D',
                  percent: 100,
                  resetsAt: 1797033567,
                },
              ]
            : [{ window: '7D', percent: 100, resetsAt: 1797112799.758 }];

        assert.deepEqual(limits[0], expected);

        if (runtime === 'claude') {
          // a fresh reply's reset time moves by a fraction of a second either way of the hour.
          const seconds = (
            reading: readonly Omit<Limit, 'observedAt'>[] | undefined,
          ) =>
            reading?.map((limit) => ({
              ...limit,
              resetsAt: Math.round(limit.resetsAt!),
            }));

          assert.ok(limits.length > 1);

          for (const reading of limits.slice(1))
            assert.deepEqual(seconds(reading), seconds(expected));
        }
      }

      if (runtime === 'claude' && scenario === 'basic') {
        // only the recorded reload marks `security-review` bundled; the turn's init names `batch` instead
        const [reloaded] = events.flatMap((event) =>
          event.type === 'skills' && event.skills.some((s) => s.bundled)
            ? [new Map(event.skills.map((s) => [s.name, s]))]
            : [],
        );

        assert.ok(reloaded);
        assert.equal(reloaded.get('security-review')?.bundled, true);
        assert.equal(reloaded.get('simplify')?.bundled, true);
        assert.equal(reloaded.get('batch')?.bundled, undefined);
        assert.equal(reloaded.get('compact')?.builtin, true);
        assert.equal(reloaded.get('compact')?.bundled, undefined);
      }

      if (runtime === 'codex') {
        const contract = new CodexSchema(schema);

        for (const capture of captures) {
          await capture.finished();
          const approvals = new Map<string | number, string>();

          for (const frame of capture.frames) {
            const message = frame.message as RpcMessage;

            if (
              frame.direction === 'server' &&
              message.method &&
              message.id !== undefined
            )
              approvals.set(message.id, message.method);

            if (frame.direction === 'client' && message.method) {
              contract.client(frame.message);
              requests.push(message);
            } else if (
              frame.direction === 'client' &&
              message.id !== undefined &&
              approvals.has(message.id) &&
              message.result !== undefined
            ) {
              contract.response(approvals.get(message.id)!, message.result);
            }
          }
        }
      }
    };

    if (runtime === 'codex') wireCase(name, exercise);
    else test(name, ({ signal }) => exercise([], signal));
  }
}

test('Codex wire validation rejects an optional field the generated schema does not name', () => {
  const contract = new CodexSchema(schema);

  assert.throws(
    () =>
      contract.client({
        id: 1,
        method: 'thread/start',
        params: { runtimeWorkspaceRotts: ['/project'] },
      }),
    /params\/runtimeWorkspaceRotts/,
  );
});

test('Codex wire validation follows input variants while retaining native maps and raw context', () => {
  const contract = new CodexSchema(schema);

  contract.client({
    id: 2,
    method: 'thread/start',
    params: {
      config: { 'shell_environment_policy.set.FIXTURE': 'yes' },
      runtimeWorkspaceRoots: ['/project'],
    },
  });

  contract.client({
    id: 3,
    method: 'thread/inject_items',
    params: {
      threadId: 'thread',
      items: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'context' }],
        },
      ],
    },
  });

  contract.client({
    id: 4,
    method: 'turn/start',
    params: {
      threadId: 'thread',
      input: [
        { type: 'skill', name: 'probe', path: '/project/SKILL.md' },
        { type: 'text', text: 'hello', text_elements: [] },
      ],
    },
  });

  assert.throws(
    () =>
      contract.client({
        id: 5,
        method: 'turn/start',
        params: {
          threadId: 'thread',
          input: [{ type: 'text', text: 'hello', text_elementz: [] }],
        },
      }),
    /input\/0\/text_elementz/,
  );

  assert.throws(
    () =>
      contract.client({
        id: 6,
        method: 'turn/start',
        params: { threadId: 'thread', input: [{ type: 'text', text: 4 }] },
      }),
    /turn\/start/,
  );
});

test('Codex wire validation rejects unknown methods and validates approval answers against their request', () => {
  const contract = new CodexSchema(schema);

  assert.throws(
    () => contract.client({ id: 7, method: 'thread/missing', params: {} }),
    /thread\/missing/,
  );

  contract.response('item/tool/requestUserInput', {
    answers: { question: { answers: ['one'] } },
  });

  assert.throws(
    () =>
      contract.response('item/tool/requestUserInput', {
        answers: { question: { answers: 'one' } },
      }),
    /answers/,
  );
});

const skillRequests = wireCase(
  'selected skills and child reads send native-shaped requests and consume their replies',
  async (requests, signal) => {
    const contract = new CodexSchema(schema);

    const f = await fixture(undefined, {
      onClient(message) {
        if (message.method) {
          contract.client(message);
          requests.push(message);
        }
      },
    });

    try {
      await f.session.skills();

      assert.equal(
        (
          await f.session.send('familiars', {
            skill: { name: 'review', args: '' },
          })
        ).text,
        'Parent text.',
      );

      await f.received(
        (event) =>
          event.type === 'subagent' && event.subagent.name === 'inspect config',
        signal,
      );

      const selected = requests
        .filter(({ method }) => method === 'turn/start')
        .at(-1)!;

      assert.deepEqual((selected.params as { input: unknown[] }).input[1], {
        type: 'skill',
        name: 'review',
        path: '/skills/review/SKILL.md',
      });
    } finally {
      await close(f.session, f.cwd);
    }
  },
);

test('images go to Codex as native localImage items after the text and selected skill of turn/start, and after the text of turn/steer', async () => {
  const contract = new CodexSchema(schema);
  const sent: RpcMessage[] = [];

  const f = await fixture(undefined, {
    onClient(message) {
      if (message.method) {
        contract.client(message);
        sent.push(message);
      }
    },
  });

  const input = (method: string) =>
    (
      sent.find((message) => message.method === method)?.params as {
        input: unknown[];
      }
    )?.input;

  try {
    await f.session.skills();

    const turn = f.session.send('hold', {
      skill: { name: 'review', args: '' },
      images: ['/images/a.png', '/images/b.jpg'],
    });

    await f.written('prompt.json');

    assert.equal(
      await f.session.steer('also this', { images: ['/images/c.jpg'] }),
      true,
    );

    assert.deepEqual(input('turn/start'), [
      { type: 'text', text: 'hold', text_elements: [] },
      { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' },
      { type: 'localImage', path: '/images/a.png' },
      { type: 'localImage', path: '/images/b.jpg' },
    ]);

    assert.deepEqual(input('turn/steer'), [
      { type: 'text', text: 'also this', text_elements: [] },
      { type: 'localImage', path: '/images/c.jpg' },
    ]);

    await writeMarker(f.cwd, 'release');
    await within(f.session.interrupt(), 2000, 'interrupt');
    assert.equal((await turn).status, 'interrupted');
  } finally {
    await close(f.session, f.cwd);
  }
});

for (const [prompt, method, response] of [
  [
    'question',
    'item/tool/requestUserInput',
    { decision: 'accept', answers: { value: ['fixture answer'] } },
  ],
  ['permissions', 'item/permissions/requestApproval', { decision: 'accept' }],
  ['file change', 'item/fileChange/requestApproval', { decision: 'decline' }],
  [
    'elicitation',
    'mcpServer/elicitation/request',
    { decision: 'accept', content: { label: 'fixture label' } },
  ],
] satisfies [string, string, UserResponse][]) {
  test(`the adapter's ${method} response satisfies the generated native contract`, async () => {
    const pending = Promise.withResolvers<UserRequest>();
    const contract = new CodexSchema(schema);
    const replies: unknown[] = [];

    const f = await fixture(
      (event) => {
        if (event.type === 'request') pending.resolve(event.request);
      },
      {
        onClient(message) {
          if (message.method) contract.client(message);
          else if (message.result !== undefined) {
            contract.response(method, message.result);
            replies.push(message.result);
          }
        },
      },
    );

    try {
      const sending = f.session.send(prompt);
      const request = await pending.promise;
      f.session.respond(request.id, response);
      assert.equal((await sending).status, 'completed');
      assert.equal(replies.length, 1);
    } finally {
      await close(f.session, f.cwd);
    }
  });
}

wireCase(
  'a restricted Codex fork and its structured reply use the generated native contract',
  async (requests) => {
    const contract = new CodexSchema(schema);

    const f = await fixture(undefined, {
      resume: 'native-thread',
      // a Codex answer denies the control directory its owner's binding names
      familiarBinding: {
        directory: join(await scratch('witch-control-'), 'familiars'),
        conversation: 'owner',
        activation: randomUUID(),
      },
      onClient(message) {
        if (message.method) {
          contract.client(message);
          requests.push(message);
        }
      },
    });

    try {
      const request = {
        id: randomUUID(),
        claim: randomUUID(),
        project: 'project',
        from: 'asker',
        to: 'owner',
        reference: 'task:contract',
        message: 'Private contract question',
        askedAt: '2026-10-30T00:00:00Z',
      };

      const batch = await preparePeerAnswers([request], f.cwd);

      const result = await f.session.send(answerInstruction, {
        context: requestContext(batch),
        purpose: 'peer-answer',
        answer: {
          outputSchema: peerAnswerOutputSchema,
          requestFile: batch.file,
        },
      });

      assert.equal(result.status, 'completed');

      assert.deepEqual(parsePeerAnswers(result.text, [request]), [
        { id: request.id, message: 'Read: Private contract question' },
      ]);
    } finally {
      await close(f.session, f.cwd);
    }
  },
);

wireCase(
  'a compaction window change unsubscribes and resumes through the generated native contract',
  async (requests) => {
    const contract = new CodexSchema(schema);
    const sent: string[] = [];

    const f = await fixture(undefined, {
      model: 'model-a',
      resume: 'native-thread',
      automaticCompaction: true,
      configuration: { model_context_window: 1_000_000 },
      contextCatalog: async () => ({
        models: [
          {
            slug: 'model-a',
            context_window: 500_000,
            max_context_window: 1_000_000,
            effective_context_window_percent: 100,
          },
        ],
      }),
      onClient(message) {
        if (!message.method) return;

        contract.client(message);
        requests.push(message);
        sent.push(message.method);
      },
    });

    try {
      sent.length = 0;
      await f.session.selectModel('model-b');

      assert.deepEqual(sent, [
        'thread/settings/update',
        'thread/unsubscribe',
        'thread/resume',
      ]);
    } finally {
      await close(f.session, f.cwd);
    }
  },
);

wireCase(
  'an owned thread asks for automatic review through the generated native contract',
  async (requests) => {
    const contract = new CodexSchema(schema);
    const sent: RpcMessage[] = [];

    const f = await fixture(undefined, {
      autoReview: true,
      onClient(message) {
        if (!message.method) return;

        contract.client(message);
        requests.push(message);
        sent.push(message);
      },
    });

    try {
      const methods = sent.map(({ method }) => method);

      for (const method of [
        'config/read',
        'permissionProfile/list',
        'configRequirements/read',
      ])
        assert.ok(
          methods.indexOf(method) !== -1 &&
            methods.indexOf(method) < methods.indexOf('thread/start'),
          `${method} was not sent before the thread opened`,
        );

      const opened = sent.find(({ method }) => method === 'thread/start');

      assert.partialDeepStrictEqual(opened?.params, {
        permissions: ':workspace',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
      });

      assert.equal(f.session.info.permissions?.inForce, true);
    } finally {
      await close(f.session, f.cwd);
    }
  },
);

wireCase(
  'a choice during a Codex turn reads the feature and updates the turn through the generated native contract',
  async (requests, signal) => {
    const contract = new CodexSchema(schema);
    const sent: string[] = [];

    const f = await fixture(undefined, {
      mode: 'brews',
      onClient(message) {
        if (!message.method) return;

        contract.client(message);
        requests.push(message);
        sent.push(message.method);
      },
    });

    try {
      await writeFile(join(f.cwd, 'step-switching'), 'yes');
      void f.session.send('turn');
      await f.written('turn-1.json', signal);
      await f.emit();
      assert.equal(f.session.takesModel, true);
      sent.length = 0;
      await f.session.selectModel('model-b', 'high');

      assert.deepEqual(sent, [
        'turn/settings/update',
        'thread/settings/update',
      ]);
    } finally {
      await close(f.session, f.cwd);
    }
  },
);

test('every Codex request method in production is covered by the native schema and an exercised call', async ({
  signal,
}) => {
  const methods = new CodexSchema(schema).methods();
  const exercised = new Set<string>();

  for (const capture of captures)
    for (const { method } of await capture(signal))
      if (method) exercised.add(method);

  const agents = new URL('../../src/agents/codex/', import.meta.url);
  const files = readdirSync(agents).filter((name) => name.endsWith('.ts'));

  assert.ok(
    files.length > 0,
    'the contract scan must inspect production files',
  );

  for (const file of files) {
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, agents), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );

    const names = (expression: ts.Expression): string[] => {
      if (ts.isStringLiteral(expression)) return [expression.text];

      if (ts.isConditionalExpression(expression))
        return [...names(expression.whenTrue), ...names(expression.whenFalse)];

      assert.fail(
        `Uncovered dynamic RPC method in ${file}:${source.getLineAndCharacterOfPosition(expression.pos).line + 1}`,
      );
    };

    const visit = (node: ts.Node) => {
      // `pages(rpc, method, …)` sends `method` once per page
      const method = !ts.isCallExpression(node)
        ? undefined
        : ts.isPropertyAccessExpression(node.expression) &&
            ['request', 'notify'].includes(node.expression.name.text)
          ? node.arguments[0]
          : ts.isIdentifier(node.expression) && node.expression.text === 'pages'
            ? node.arguments[1]
            : undefined;

      // only the forwarding call in pages takes its method from the caller.
      if (
        method &&
        !(
          file === 'json-rpc.ts' &&
          ts.isIdentifier(method) &&
          method.text === 'method' &&
          ts.findAncestor(
            method,
            (node) =>
              ts.isFunctionDeclaration(node) && node.name?.text === 'pages',
          )
        )
      ) {
        for (const name of names(method)) {
          assert.ok(methods.has(name), `Schema lacks ${name}`);

          assert.ok(
            exercised.has(name),
            `Contract cases do not exercise ${name}`,
          );
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(source);
  }
});

test('removing an optional native field rejects the production request that sends it', async ({
  signal,
}) => {
  const requests = await skillRequests(signal);
  const changed = structuredClone(schema);

  delete changed.definitions.v2.ThreadStartParams.properties
    .runtimeWorkspaceRoots;

  const request = requests.find(({ method }) => method === 'thread/start');
  assert.ok(request);

  assert.throws(
    () => new CodexSchema(changed).client(request),
    /params\/runtimeWorkspaceRoots/,
  );

  const turn = requests.find(({ method }) => method === 'turn/start');
  assert.ok(turn);

  const input = changed.definitions.v2.UserInput.oneOf.find(
    (branch: { title: string }) => branch.title === 'TextUserInput',
  );

  delete input.properties.text_elements;

  assert.throws(
    () => new CodexSchema(changed).client(turn),
    /input\/0\/text_elements/,
  );
});

test('a recorded Claude result stays pending until its recorded native idle arrives', async () => {
  const cwd = await scratch('witch-native-idle-');

  const files: string[] = manifest.claude.scenarios.basic.files.map(
    (file: string) =>
      fileURLToPath(
        new URL(`../fixtures/native/claude/${file}`, import.meta.url),
      ),
  );

  const frames = readFileSync(files[0]!, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));

  const idle = frames.findIndex(
    ({ message }) =>
      message.type === 'system' &&
      message.subtype === 'session_state_changed' &&
      message.state === 'idle',
  );

  assert.ok(idle > 0);
  const replay = replayWire(files, cwd, { gates: [[idle]], fragmentBytes: 7 });
  const captures: Wire[] = [];
  const result = Promise.withResolvers<void>();

  const adapter = new ClaudeAdapter((options) => {
    const child = replay.launch(options.args);
    const session = captures.length === 0;

    captures.push(
      observeWire(child, ({ direction, message }) => {
        if (
          session &&
          direction === 'server' &&
          (message as { type?: string }).type === 'result'
        )
          result.resolve();
      }),
    );

    return child;
  });

  requireReloadReplyOnConnect(adapter, captures);
  const connect = adapter.connect.bind(adapter);
  let first: Promise<TurnResult> | undefined;
  let completed = false;

  adapter.connect = async (options) => {
    const session = await connect(options);
    const send = session.send.bind(session);

    session.send = (...args) => {
      const result = send(...args);

      if (!first) {
        first = result;

        void result.then(() => {
          completed = true;
        });
      }

      return result;
    };

    return session;
  };

  const events = eventLog<AgentEvent>();

  const running = nativeScenario(
    adapter,
    {
      cwd,
      executable: '/native/absent',
      model: manifest.claude.model,
      effort: 'low',
      memoryDirectories: [],
    },
    'basic',
    events.record,
  );

  void running.catch(() => {});

  try {
    await within(replay.paused(0, idle), 5000, 'recorded idle gate');
    await within(result.promise, 3000, 'recorded result at the SDK transport');

    await events.received(
      (event) =>
        event.type === 'text' && event.text.includes('WITCH_CONTEXT_309'),
      'recorded reply text',
    );

    assert.ok(first);

    assert.equal(
      completed,
      false,
      'result alone must not complete the native turn',
    );
  } finally {
    replay.release(0);
    await running.catch(() => {});
  }

  await running;
  assert.equal(completed, true);
  await replay.finished();
});
