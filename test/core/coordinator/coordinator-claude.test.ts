import { onlyMemoryArchive } from '../../fixtures/coordinator-memory.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentSession, TurnResult } from '../../../src/agents/types.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import { StateStore } from '../../../src/persistence/store.js';
import {
  content,
  frameWriter,
  jsonLines,
  launcher,
  stubClaudeSideQueries,
  typedSend,
} from '../../fixtures/claude-adapter.js';
import { runInit } from '../../fixtures/claude-background.js';
import {
  holdSettlement,
  notices,
  readRecord,
  when,
} from '../../fixtures/coordinator.js';
import { seededMemory } from '../../fixtures/seeded-memory.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { shellGate } from '../../fixtures/shell-gate.js';
import {
  onChange,
  unlessAborted,
  within,
  written,
} from '../../fixtures/within.js';

async function claudeCoordinator(mode: string) {
  const launched = await launcher(mode);
  const { adapter, cwd } = launched;
  stubClaudeSideQueries(adapter);
  const store = await StateStore.open(join(cwd, 'state'));
  const memory = await seededMemory(join(cwd, 'state', 'memory.git'));

  const coordinator = new Coordinator(store, memory, [
    { adapter, executable: '/fake/claude' },
  ]);

  return { ...launched, coordinator, memory };
}

/** `send` can return before the prompt launches, while the interrupted native run still reports running. */
async function finishedTurn(
  coordinator: Coordinator,
  send: () => Promise<void>,
) {
  const before = coordinator.snapshot.completedTurn;
  await send();

  await when(
    coordinator,
    () =>
      coordinator.snapshot.completedTurn !== undefined &&
      coordinator.snapshot.completedTurn !== before &&
      coordinator.snapshot.phase === 'idle',
  );
}

test('a prompt Claude Code never read before an interrupt runs next, ahead of the steer behind it', async () => {
  const { coordinator, cwd, children } =
    await claudeCoordinator('hold-initial');

  const file = join(cwd, 'held.json');
  const held = () => readFile(file, 'utf8');
  await writeFile(file, '');

  try {
    await coordinator.initialize(cwd);
    void coordinator.send('an ordinary prompt');

    await written(file, async () =>
      (await held()).includes('an ordinary prompt'),
    );

    await coordinator.send('a steer');
    await within(coordinator.interrupt(), 5000, 'interrupt');

    await written(
      file,
      async () =>
        children.length === 2 &&
        (await held()).includes('an ordinary prompt\\na steer'),
    );

    assert.deepEqual(
      coordinator.snapshot.items
        .filter(({ kind }) => kind === 'user')
        .slice(0, 2)
        .map(({ text, unread }) => [text, unread]),
      [
        ['an ordinary prompt', true],
        ['a steer', true],
      ],
    );
  } finally {
    await coordinator.close();
  }
});

test('a held ! command interrupted before Claude Code read it runs once', async () => {
  const { coordinator, cwd, children } =
    await claudeCoordinator('hold-initial');

  try {
    await coordinator.initialize(cwd);
    const file = join(cwd, 'held.json');
    await writeFile(file, '');
    const turn = coordinator.send("!printf 'once\\n' >> executions");

    await written(file, async () =>
      (await readFile(file, 'utf8')).includes('<bash-input>'),
    );

    await within(coordinator.interrupt(), 5000, 'interrupt');
    await within(turn, 5000, 'turn');
    await coordinator['delivery'].drained;
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.commandsPending, false);
    assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');
    assert.equal(children.length, 1);
    assert.deepEqual(coordinator.snapshot.queue, []);
    // the fixture holds this turn open, so it is never awaited
    void coordinator.send('next prompt');
    let next = '';

    await written(join(cwd, 'inputs.jsonl'), async () => {
      next = (await readFile(join(cwd, 'inputs.jsonl'), 'utf8'))
        .trimEnd()
        .split('\n')
        .slice(-2)
        .join('\n');

      return next.includes('next prompt');
    });

    // Claude Code never read the command's record, so it reaches Claude once, with the next prompt
    assert.equal(next.split("<bash-input>printf 'once").length, 2);
  } finally {
    await coordinator.close();
  }
});

test('an unread ! command reply gives back the context it carried', async () => {
  const { coordinator, cwd } = await claudeCoordinator('hold-initial');
  const file = join(cwd, 'held.json');

  /** returns the command's reply frame as the fixture held it. */
  const interrupted = async (command: string) => {
    await writeFile(file, '');
    const turn = coordinator.send(`!${command}`);
    let held = '';

    await written(file, async () => {
      held = await readFile(file, 'utf8');

      return held.includes(`<bash-input>${command}`);
    });

    await within(coordinator.interrupt(), 5000, 'interrupt');
    await within(turn, 5000, 'turn');
    await coordinator['delivery'].drained;

    return held;
  };

  try {
    await coordinator.initialize(cwd);
    await interrupted('echo first-output');

    assert.ok(
      (await interrupted('echo second-output')).includes(
        '<bash-input>echo first-output',
      ),
    );

    // the fixture holds this turn open, so it is never awaited
    void coordinator.send('next prompt');
    const inputs = join(cwd, 'inputs.jsonl');

    await written(inputs, async () =>
      (await readFile(inputs, 'utf8')).includes('next prompt'),
    );

    const { context } = await typedSend(cwd);

    for (const output of ['first-output', 'second-output'])
      assert.equal(
        context.split(
          `<bash-input>echo ${output}</bash-input>\n<bash-stdout>${output}\n</bash-stdout>`,
        ).length,
        2,
      );
  } finally {
    await coordinator.close();
  }
});

for (const [entry, route, failures] of [
  ['initial', 'reconnect', 1],
  ['initial', 'switch', 1],
  ['steered', 'reconnect', 1],
  ['steered', 'switch', 1],
  ['initial', 'reconnect', 2],
] as const) {
  test(
    failures === 2
      ? 'a recovered command record survives another proven-unsent dispatch'
      : `an unsent command record survives failed native dispatch (${entry}, ${route})`,
    async () => {
      const { coordinator, adapter, cwd, children, args } =
        await claudeCoordinator('coordinator-reporting');

      const command =
        'printf "once\\n" >> executions; printf "retained-output\\n"';

      const record = `<bash-input>${command}</bash-input>\n<bash-stdout>retained-output\n</bash-stdout><bash-stderr></bash-stderr>`;
      const connect = adapter.connect.bind(adapter);
      const results: TurnResult[] = [];
      const writes: SDKUserMessage[][] = [];

      adapter.connect = async (options) => {
        const index = children.length;

        const session = await connect({
          ...options,
          onShell: async (pid) => {
            await options.onShell?.(pid);

            if (entry === 'steered' && index === 0 && pid === undefined)
              assert.equal(children[index]!.kill('SIGTERM'), true);
          },
        });

        const child = children[index]!;
        const write = child.stdin.write.bind(child.stdin);
        writes[index] = [];

        child.stdin.write = (...args) => {
          const frame = JSON.parse(String(args[0])) as SDKUserMessage;

          if (frame.type === 'user') writes[index]!.push(frame);

          return Reflect.apply(write, child.stdin, args) as boolean;
        };

        const send = session.send.bind(session);

        session.send = async (...input) => {
          if (entry === 'initial' && index < failures)
            assert.equal(child.kill('SIGTERM'), true);

          const result = await send(...input);
          results.push(result);

          return result;
        };

        return session;
      };

      try {
        await coordinator.initialize(cwd);
        const original = coordinator.snapshot.conversation!.id;
        let native: string | undefined;
        let turn: Promise<void>;

        if (entry === 'steered') {
          turn = coordinator.send('reporting familiar');

          await when(
            coordinator,
            () => coordinator.snapshot.skills[0]?.name === 'result-1',
          );

          native = coordinator.snapshot.native!.id;
          await coordinator.send(`!${command}`);
        } else turn = coordinator.send(`!${command}`);

        await within(turn, 5000, 'the failed dispatch');

        const frames = [
          ...(await jsonLines(join(cwd, 'content.json'))),
          ...(await jsonLines(join(cwd, 'steered.jsonl'))),
        ];

        assert.equal(JSON.stringify(frames).includes('<bash-input>'), false);
        assert.equal(results[0]!.status, 'failed');
        assert.deepEqual(results[0]!.unreadContext, [record]);

        assert.equal(
          results[0]!.inputUnsent,
          entry === 'initial' ? true : undefined,
        );

        if (failures === 2) {
          await coordinator.send('first recovery');
          assert.equal(results[1]!.status, 'failed');
          assert.equal(results[1]!.inputUnsent, true);
          assert.equal(results[1]!.unreadContext, undefined);
          assert.deepEqual(coordinator.snapshot.queue, ['first recovery']);
        }

        assert.equal(
          writes
            .slice(0, failures)
            .flat()
            .filter((frame) =>
              JSON.stringify(frame.message.content).includes('<bash-input>'),
            ).length,
          0,
        );

        if (route === 'switch') {
          await coordinator.newConversation();
          await coordinator.send('other');
          assert.equal((await typedSend(cwd)).context.includes(record), false);
          await coordinator.selectConversation(original);
        }

        await coordinator.send('next');

        if (entry === 'steered')
          assert.ok(args.at(-1)!.includes(`--resume=${native}`));
        else
          assert.equal(
            args.at(-1)!.some((arg) => arg.startsWith('--resume=')),
            false,
          );

        const next = await typedSend(cwd);
        assert.equal(next.context.split(record).length - 1, 1);

        assert.equal(
          next.prompt,
          failures === 2 ? 'first recovery\nnext' : 'next',
        );

        assert.deepEqual(coordinator.snapshot.queue, []);

        assert.equal(
          coordinator.snapshot.items.filter(
            (item) => item.kind === 'user' && item.text === `!${command}`,
          ).length,
          1,
        );

        assert.equal(
          coordinator.snapshot.items.filter(
            (item) => item.kind === 'tool' && item.title === command,
          ).length,
          1,
        );

        await coordinator.send('again');
        assert.equal((await typedSend(cwd)).context.includes(record), false);
        assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');
      } finally {
        await coordinator.close();

        assert.ok(
          children.every(
            (child) => child.exitCode !== null || child.signalCode !== null,
          ),
        );
      }
    },
  );
}

for (const dispatch of [true, false])
  test(
    dispatch
      ? 'a Claude dispatch failure displays its transport cause once'
      : 'a Claude user interruption retains its result and notice',
    async () => {
      const { coordinator, adapter, cwd, children } = await claudeCoordinator(
        'coordinator-reporting',
      );

      const connect = adapter.connect.bind(adapter);
      let session: AgentSession | undefined;
      let result: TurnResult | undefined;

      adapter.connect = async (options) => {
        session = await connect(options);
        const send = session.send.bind(session);

        session.send = async (prompt, options) => {
          if (dispatch) assert.equal(children.at(-1)!.kill('SIGTERM'), true);

          result = await send(prompt, { skill: options?.skill });

          return result;
        };

        return session;
      };

      try {
        await coordinator.initialize(cwd);
        assert.equal(coordinator.snapshot.error, undefined);
        const turn = coordinator.send('reporting familiar');

        if (!dispatch) {
          await when(coordinator, () => session?.replied === true);
          await within(coordinator.interrupt(), 'interrupt');
        }

        await within(turn, 'turn');

        assert.deepEqual(
          result,
          dispatch
            ? {
                status: 'failed',
                text: '',
                error: 'Cannot write to terminated process',
                inputUnsent: true,
              }
            : { status: 'interrupted', text: 'Finished.' },
        );

        assert.deepEqual(notices(coordinator), [
          dispatch ? 'Cannot write to terminated process' : 'Turn interrupted',
        ]);

        assert.equal(coordinator.snapshot.phase, 'idle');
      } finally {
        await coordinator.close();

        assert.ok(
          children.every(
            (child) => child.exitCode !== null || child.signalCode !== null,
          ),
        );
      }
    },
  );

test('an unread shell result survives reconnect as context without rerunning its command', async () => {
  const { coordinator, cwd, args } = await claudeCoordinator(
    'coordinator-reporting',
  );

  const command = 'printf "once\\n" >> executions; printf "retained-output\\n"';
  const record = `<bash-input>${command}</bash-input>\n<bash-stdout>retained-output\n</bash-stdout><bash-stderr></bash-stderr>`;

  try {
    await coordinator.initialize(cwd);
    const turn = coordinator.send('reporting familiar');

    await when(
      coordinator,
      () => coordinator.snapshot.skills[0]?.name === 'result-1',
    );

    const native = coordinator.snapshot.native!.id;
    const steered = join(cwd, 'steered.jsonl');
    await writeFile(steered, '');
    await coordinator.send(`!${command}`);
    await written(steered, async () => (await jsonLines(steered)).length === 1);
    const original = await content(cwd);
    await within(coordinator.interrupt(), 'interrupt');
    await within(turn, 'the interrupted turn');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(coordinator.snapshot.queue, []);
    assert.equal(args.length, 1);
    assert.equal(await content(cwd), original);
    assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');

    await finishedTurn(coordinator, () =>
      coordinator.send('What did the command print?'),
    );

    assert.equal(args.length, 2);
    assert.ok(args[1]!.includes(`--resume=${native}`));
    const received = await typedSend(cwd);
    assert.equal(received.context.split(record).length - 1, 1);
    assert.equal(received.prompt, 'What did the command print?');
    assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');

    assert.equal(
      coordinator.snapshot.items.filter(
        (item) => item.kind === 'user' && item.text === `!${command}`,
      ).length,
      1,
    );

    assert.equal(
      coordinator.snapshot.items.filter(
        (item) => item.kind === 'tool' && item.title === command,
      ).length,
      1,
    );

    assert.equal(
      coordinator.snapshot.items.filter((item) => item.kind === 'user').length,
      3,
    );

    await finishedTurn(coordinator, () => coordinator.send('again'));
    assert.equal((await typedSend(cwd)).context.includes(record), false);
    assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');
  } finally {
    await coordinator.close();
  }
});

for (const mode of [
  'held reply',
  'completed command',
  'interrupted shell',
  'native reconnect',
]) {
  test(
    mode === 'native reconnect'
      ? 'an unsent command record survives native reconnect'
      : `an unsent command record survives conversation replacement (${mode})`,
    async () => {
      const { coordinator, adapter, cwd, args, children } =
        await claudeCoordinator('coordinator-reporting');

      const connect = adapter.connect.bind(adapter);
      let session: AgentSession;

      adapter.connect = async (options) => {
        session = await connect(options);

        if (mode === 'completed command') {
          const shell = session.shell.bind(session);

          session.shell = async (...args) => {
            const result = await shell(...args);
            await coordinator.interrupt();

            return result;
          };
        }

        return session;
      };

      const held = mode === 'held reply' || mode === 'native reconnect';
      const interrupted = mode === 'interrupted shell';
      const gate = held || interrupted ? await shellGate(cwd) : undefined;

      const command =
        'printf "once\\n" >> executions; ' +
        (held ? 'read -r answer < go; ' : '') +
        'printf "retained-output\\n"' +
        (interrupted ? '; read -r answer < go' : '');

      const record =
        `<bash-input>${command}</bash-input>\n` +
        (interrupted
          ? '<bash-stdout></bash-stdout><bash-stderr>retained-output\n[Request interrupted by user]</bash-stderr>'
          : '<bash-stdout>retained-output\n</bash-stdout><bash-stderr></bash-stderr>');

      try {
        await coordinator.initialize(cwd);
        const original = coordinator.snapshot.conversation!.id;
        let turn: Promise<void>;

        if (held) {
          turn = coordinator.send('reporting familiar');

          await when(
            coordinator,
            () => coordinator.snapshot.skills[0]?.name === 'result-1',
          );

          const executions = join(cwd, 'executions');
          await writeFile(executions, '');
          await coordinator.send(`!${command}`);

          await written(
            executions,
            async () => (await readFile(executions, 'utf8')) === 'once\n',
          );

          await writeMarker(cwd, 'allow-report');

          await when(coordinator, () =>
            coordinator.snapshot.subagents.some(
              ({ status }) => status === 'completed',
            ),
          );

          gate!.release();

          await when(coordinator, () =>
            coordinator.snapshot.items.some(
              (item) =>
                item.kind === 'tool' && item.title === command && item.done,
            ),
          );

          assert.deepEqual(await jsonLines(join(cwd, 'steered.jsonl')), []);
          assert.deepEqual(await jsonLines(join(cwd, 'early.jsonl')), []);
          await within(coordinator.interrupt(), 'interrupt');
        } else {
          turn = coordinator.send(`!${command}`);

          if (interrupted) {
            await when(coordinator, () =>
              coordinator.snapshot.items.some(
                (item) =>
                  item.kind === 'tool' && item.text.includes('retained-output'),
              ),
            );

            await within(coordinator.interrupt(), 'interrupt');
          }
        }

        await within(turn, 'the interrupted turn');
        assert.equal(coordinator.snapshot.phase, 'idle');
        assert.deepEqual(coordinator.snapshot.queue, []);
        const native = coordinator.snapshot.native!.id;

        if (mode === 'native reconnect') await session!.close();
        else {
          await coordinator.newConversation();
          await coordinator.send('other');
          assert.equal((await typedSend(cwd)).context.includes(record), false);
          await coordinator.selectConversation(original);
        }

        await coordinator.send('next');

        if (mode === 'native reconnect') {
          assert.equal(args.length, 2);
          assert.ok(args[1]!.includes(`--resume=${native}`));
        }

        const received = await typedSend(cwd);
        assert.equal(received.context.split(record).length - 1, 1);
        assert.equal(received.prompt, 'next');
        assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');
        assert.deepEqual(coordinator.snapshot.queue, []);
        await coordinator.send('again');
        assert.equal((await typedSend(cwd)).context.includes(record), false);
        assert.equal(await readFile(join(cwd, 'executions'), 'utf8'), 'once\n');
      } finally {
        gate?.release();

        try {
          await coordinator.close();
        } finally {
          gate?.close();
        }

        await Promise.all(children.map((child) => child.finished));

        for (const child of children)
          assert.equal(child.exitCode, 0, child.signalCode ?? undefined);
      }
    },
  );
}

test('a Claude model choice made as a familiar-held turn settles applies once', async (t) => {
  const { coordinator, adapter, cwd } = await claudeCoordinator(
    'coordinator-reporting',
  );

  const connect = adapter.connect.bind(adapter);
  let session: AgentSession | undefined;
  adapter.connect = async (options) => (session = await connect(options));
  let settlement: ReturnType<typeof holdSettlement> | undefined;
  // bounded waits reach the finally block, which restores the save mock
  const reached = <T>(pending: Promise<T>) => unlessAborted(pending, t.signal);

  try {
    await coordinator.initialize(cwd);
    settlement = holdSettlement(session!);

    const { query } = session as unknown as {
      query: { setModel(model?: string): Promise<void> };
    };

    const setModel = vi.spyOn(query, 'setModel');
    const turn = coordinator.send('reporting familiar');

    await onChange(
      coordinator.subscribe,
      () => session?.replied === true,
      t.signal,
    );

    assert.equal(await coordinator.refreshModels(), true);
    await writeMarker(cwd, 'allow-report');

    await onChange(
      coordinator.subscribe,
      () =>
        coordinator.snapshot.subagents.some(
          ({ status }) => status === 'completed',
        ),
      t.signal,
    );

    await coordinator.selectModel({ agent: 'claude', id: 'claude-b' });
    assert.equal(session!.info.model, 'claude-b');
    await writeMarker(cwd, 'allow-idle');
    await reached(settlement.entered);
    assert.equal(coordinator.snapshot.phase, 'running');
    assert.equal(session!.replied, false);
    const choice = coordinator.selectModel({ agent: 'claude', id: 'claude-c' });
    settlement.release();
    await reached(choice);
    await reached(turn);
    assert.equal(session!.info.model, 'claude-c');

    assert.deepEqual(
      setModel.mock.calls.map(([model]) => model),
      ['claude-b', 'claude-c'],
    );

    const record = await readRecord(cwd, coordinator.snapshot.conversation!.id);
    assert.equal(record.sessions.claude!.model, 'claude-c');
  } finally {
    settlement?.restore();
    await coordinator.close();
  }
});

async function backgroundCoordinator() {
  const { coordinator, memory, cwd, children } =
    await claudeCoordinator('background');

  await coordinator.initialize(cwd);
  const completed: (string | undefined)[] = [];

  const unsubscribe = coordinator.subscribe(() => {
    const marker = coordinator.snapshot.completedTurn;

    if (completed.at(-1) !== marker) completed.push(marker);
  });

  const turn = coordinator.send('initial');

  await when(
    coordinator,
    () => coordinator.snapshot.skills[0]?.name === 'result-1',
  );

  const emit = frameWriter(
    cwd,
    (name) => coordinator.snapshot.skills[0]?.name === name,
    children[0]!,
  );

  const id = coordinator.snapshot.conversation!.id;
  const record = () => readRecord(cwd, id);

  const inputs = async () =>
    (await jsonLines(join(cwd, 'inputs.jsonl'))) as SDKUserMessage[];

  const steer = async (prompt: string) => {
    await coordinator.send(prompt);
    let uuid = '';

    await written(join(cwd, 'inputs.jsonl'), async () => {
      uuid =
        (await inputs()).find((input) => input.message.content === prompt)
          ?.uuid ?? '';

      return !!uuid;
    });

    return uuid;
  };

  return {
    coordinator,
    memory,
    cwd,
    id,
    emit,
    turn,
    record,
    inputs,
    steer,
    completed,
    unsubscribe,
  };
}

for (const interrupted of [false, true]) {
  test(
    interrupted
      ? 'interrupting that follow-up keeps its memory pending'
      : 'a steered follow-up retains memory ownership across native idle',
    async () => {
      const f = await backgroundCoordinator();

      try {
        const uuid = await f.steer('memory follow-up');
        const initial = await f.record();
        assert.ok(initial.activity);
        const activity = initial.activity.id;
        const native = f.coordinator.snapshot.native!.id;
        const priorCompleted = f.coordinator.snapshot.completedTurn;

        const accepted = () =>
          f.memory.git(f.memory.root, ['rev-parse', 'refs/heads/main']);

        const priorMain = await accepted();

        const workspace = f.memory.workspace(
          join(f.cwd, 'state', 'conversations', f.id),
          f.id,
        );

        const note = `${(await f.memory.scopePaths(f.cwd)).project}/follow-up.md`;

        await writeFile(
          join(workspace.root, note),
          'Distinct follow-up memory.\n',
        );

        const idle = {
          type: 'system',
          subtype: 'session_state_changed',
          state: 'idle',
        };

        const running = { ...idle, state: 'running' };

        const lifecycle = {
          type: 'command_lifecycle',
          command_uuid: uuid,
          state: 'started',
        };

        for (const frames of [
          interrupted
            ? [idle]
            : [idle, await runInit(randomUUID(), [randomUUID()])],
          [running, lifecycle, await runInit(native, [uuid])],
        ]) {
          await f.emit(...frames);

          // the adapter decides completion while it handles the frames, before `emit` returns
          assert.ok(
            (f.coordinator['link'].session as unknown as { turn?: object })
              .turn,
            'outstanding input must keep the native turn open',
          );

          assert.equal(
            await accepted(),
            priorMain,
            'outstanding input must not publish its activity',
          );

          assert.equal(
            (
              await f.memory.git(f.memory.root, [
                'ls-tree',
                'refs/heads/main',
                '--',
                note,
              ])
            ).trim(),
            '',
          );

          assert.equal((await f.record()).activity?.id, activity);
          assert.equal(f.coordinator.snapshot.phase, 'running');
          assert.equal(f.coordinator.snapshot.completedTurn, priorCompleted);
          assert.equal(f.coordinator.snapshot.native!.id, native);
          assert.deepEqual(f.coordinator.snapshot.queue, []);
        }

        if (interrupted)
          await within(f.coordinator.interrupt(), 2000, 'follow-up interrupt');
        else
          await f.emit(
            {
              type: 'result',
              result: 'Follow-up completed.',
              user_message_uuids: [uuid],
            },
            { ...lifecycle, state: 'completed' },
            idle,
          );

        await within(f.turn, 3000, 'coordinator completion');
        assert.deepEqual(f.coordinator.snapshot.queue, []);
        assert.equal(f.coordinator.snapshot.native!.id, native);

        assert.equal(
          f.coordinator.snapshot.items.filter(
            (item) => item.kind === 'user' && item.text === 'memory follow-up',
          ).length,
          1,
        );

        assert.equal((await f.inputs()).length, 3);

        if (interrupted) {
          assert.equal(f.coordinator.snapshot.phase, 'idle');
          assert.equal((await f.record()).activity, undefined);
          assert.equal(await accepted(), priorMain);

          assert.equal(
            await readFile(
              join(await onlyMemoryArchive(workspace), note),
              'utf8',
            ),
            'Distinct follow-up memory.\n',
          );

          assert.equal(f.coordinator.snapshot.completedTurn, priorCompleted);
          assert.deepEqual(f.completed, []);
        } else {
          assert.equal(f.coordinator.snapshot.phase, 'idle');
          assert.equal((await f.record()).activity, undefined);

          assert.equal(
            await f.memory.read('refs/heads/main', note),
            'Distinct follow-up memory.\n',
          );

          assert.equal(f.coordinator.snapshot.completedTurn, activity);
          assert.deepEqual(f.completed, [activity]);
        }
      } finally {
        f.unsubscribe();
        await f.coordinator.close();
      }
    },
  );
}

test('a refused steered prompt remains in the transcript', async () => {
  const f = await backgroundCoordinator();

  try {
    const uuid = await f.steer('refused follow-up');

    await f.emit(
      { type: 'command_lifecycle', command_uuid: uuid, state: 'refused' },
      { type: 'system', subtype: 'session_state_changed', state: 'idle' },
    );

    await within(f.turn, 3000, 'refused input');
    assert.deepEqual(f.coordinator.snapshot.queue, []);

    assert.equal(
      f.coordinator.snapshot.items.filter(
        (item) => item.kind === 'user' && item.text === 'refused follow-up',
      ).length,
      1,
    );

    assert.equal((await f.inputs()).length, 3);
    assert.deepEqual(f.completed, []);
  } finally {
    f.unsubscribe();
    await f.coordinator.close();
  }
});
