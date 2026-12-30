import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, vi } from 'vitest';
import { CodexAdapter } from '../../../src/agents/codex/adapter.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import { StateStore } from '../../../src/persistence/store.js';
import { coordinatorFrames, turnFrame } from '../../fixtures/codex-adapter.js';
import { unitFixture } from '../../fixtures/coordinator.js';
import { EmptyMemory } from '../../fixtures/empty-memory.js';
import { scratch } from '../../fixtures/scratch.js';
import { eventLog, onChange, settled, within } from '../../fixtures/within.js';

async function codexCoordinator() {
  const cwd = await scratch('witch-model-background-');

  await writeFile(
    join(cwd, 'config.json'),
    JSON.stringify({ model_context_window: 1_000_000 }),
  );

  const { events: calls, record, received } = eventLog<RpcMessage>();

  const adapter = new CodexAdapter(
    (_, directory, signal) => {
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('../../fixtures/codex.mjs', import.meta.url)),
          'compaction',
        ],
        { cwd: directory, stdio: 'pipe', signal },
      );

      const write = child.stdin.write;

      child.stdin.write = (...args) => {
        record(JSON.parse(String(args[0])) as RpcMessage);

        return Reflect.apply(write, child.stdin, args) as boolean;
      };

      return child;
    },
    async () => ({
      models: [
        {
          slug: 'model-a',
          context_window: 500_000,
          max_context_window: 1_000_000,
          effective_context_window_percent: 100,
        },
        {
          slug: 'model-b',
          context_window: 256_000,
          max_context_window: 256_000,
          effective_context_window_percent: 100,
        },
      ],
    }),
  );

  const store = await StateStore.open(join(cwd, 'state'));

  const coordinator = new Coordinator(
    store,
    new EmptyMemory(join(cwd, 'memory')),
    [{ adapter, executable: 'scripted-codex' }],
  );

  await coordinator.initialize(cwd);
  const emit = coordinatorFrames(cwd, coordinator);

  return { coordinator, calls, emit, received };
}

const compacted = {
  method: 'item/completed',
  params: {
    threadId: 'native-thread',
    turnId: 'prior',
    item: { id: 'compact', type: 'contextCompaction' },
  },
};

for (const scenario of ['carried context', 'handoff', 'hold during rebuild'])
  test(`Codex compaction during model choice placement (${scenario})`, async (t) => {
    const { coordinator: c, calls, emit } = await codexCoordinator();
    t.onTestFinished(() => c.close());
    // the usage line alone would make a prompt-only turn inject context.
    vi.spyOn(c.accountUsage, 'context').mockReturnValue(undefined);
    await c.send('turn text');
    const conversation = c.snapshot.conversation!;
    const reference = conversation.sessions.codex!;
    assert.ok(reference.deliveredRevision);
    reference.nextTurnChoice = 'choice';
    const carried = scenario === 'carried context';

    if (carried) c['turns'].retain(conversation.id, ['prior shell output']);
    else
      conversation.handoff = {
        from: 'claude',
        to: 'codex',
        activated: true,
        balanced: true,
        awaitingInput: true,
        summary: 'resume the draft',
        contextSession: reference.id,
      };

    const move = conversation.handoff;

    if (scenario === 'hold during rebuild') {
      const memory = c['turns']['memory'];
      const snapshot = memory.snapshot.bind(memory);

      vi.spyOn(memory, 'snapshot').mockImplementationOnce(async (...args) => {
        c.holdPromptDelivery();

        return snapshot(...args);
      });
    }

    const send = vi.spyOn(c['link'].session!, 'send');
    const files = c['files']!;
    const stage = files.stageSubmission.bind(files);

    vi.spyOn(files, 'stageSubmission').mockImplementationOnce(async (save) => {
      await stage(save);
      await emit(compacted);
    });

    calls.length = 0;
    await c.send('turn text');
    const initial = send.mock.calls[0]![1]!.context;

    if (carried) assert.match(initial!, /prior shell output/);
    else assert.equal(initial, undefined);

    const writes = calls.filter(
      ({ method }) =>
        method === 'thread/inject_items' ||
        method === 'turn/start' ||
        method === 'turn/steer',
    );

    if (scenario === 'hold during rebuild') {
      assert.deepEqual(writes, []);
      assert.deepEqual(c.snapshot.queue, ['turn text']);
      assert.equal(reference.nextTurnChoice, 'choice');
      assert.equal(move!.submission, undefined);
      assert.equal(move!.contextSession, undefined);

      return;
    }

    assert.deepEqual(
      writes.map((call) => call.method),
      ['thread/inject_items', 'turn/start'],
    );

    const { items } = writes[0]!.params as {
      items: { content: { text: string }[] }[];
    };

    const text = items[0]!.content[0]!.text;
    assert.match(text, /Fixture memory snapshot/);
    assert.match(text, /You are running inside Witch/);
    assert.equal(text.includes('prior shell output'), carried);

    if (move) {
      assert.equal(
        items[1]!.content[0]!.text,
        'Pending task context from claude:\nresume the draft',
      );

      assert.equal(move.contextSession, reference.id);
    }

    assert.deepEqual((writes[1]!.params as { input: unknown }).input, [
      { type: 'text', text: 'turn text', text_elements: [] },
    ]);

    assert.equal(reference.nextTurnChoice, undefined);
    assert.ok(reference.deliveredRevision);
    assert.deepEqual(c.snapshot.queue, []);
  });

test('a Codex correction rechecks the target after rebuilding compacted context', async (t) => {
  const { coordinator: c, calls, emit } = await codexCoordinator();
  t.onTestFinished(() => c.close());
  await c.send('turn text');
  calls.length = 0;
  let checks = 0;

  await c['delivery'].reviewTurns.correction({
    instruction: 'turn text',
    report: 'finding',
    check: async () => {
      if (++checks > 1) return false;

      await emit(compacted);

      return true;
    },
  });

  assert.equal(checks, 2);

  assert.equal(
    calls.some(
      ({ method }) =>
        method === 'thread/inject_items' || method === 'turn/start',
    ),
    false,
  );
});

for (const duringTurn of [false, true])
  test(`a Codex model reload chosen ${duringTurn ? 'during a turn' : 'at idle'} waits for native background work before queued input`, async () => {
    const { coordinator: c, calls, emit, received } = await codexCoordinator();
    let sending: Promise<void> | undefined;

    try {
      if (duringTurn) {
        sending = c.send('hold');
        await received((call) => call.method === 'turn/start', 'the main turn');
      }

      await emit(turnFrame('child-run', 'inProgress', 'child-thread'));
      const release = c.holdPromptDelivery();
      const selection = { agent: 'codex', id: 'model-b' };
      const choosing = c.selectModel(selection);
      const complete = settled(choosing);
      await c.send('/queued-after-model');

      if (duringTurn) {
        await emit(turnFrame());
        await within(sending!, 3000, 'the main turn');
      }

      assert.equal(c.snapshot.phase, 'idle');
      assert.deepEqual(c.snapshot.pendingModel, selection);
      assert.equal(complete(), false);
      assert.equal(c.snapshot.native!.model, 'model-a');

      assert.equal(
        calls.some((call) => call.method === 'thread/settings/update'),
        false,
      );

      await emit(turnFrame('child-run', 'completed', 'child-thread'));
      await within(choosing, 3000, 'selection after background completion');
      assert.equal(c.snapshot.native!.model, 'model-b');
      assert.equal(c.snapshot.pendingModel, undefined);

      const changes = calls.filter(
        (call) => call.method === 'thread/settings/update',
      );

      assert.equal(changes.length, 1);
      assert.equal((changes[0]!.params as { model: string }).model, 'model-b');
      release();
      const starts = () => calls.filter((call) => call.method === 'turn/start');
      const expected = duringTurn ? 2 : 1;
      await received(() => starts().length >= expected, 'the queued turn');
      assert.equal(starts().length, expected);
      const next = starts().at(-1)!;
      assert.ok(calls.indexOf(changes[0]!) < calls.indexOf(next));

      assert.deepEqual((next.params as { input: unknown }).input, [
        { type: 'text', text: '/queued-after-model', text_elements: [] },
      ]);

      await emit(turnFrame('turn-1', 'completed', c.snapshot.native!.id));

      await onChange(
        c.subscribe,
        () => c.snapshot.phase === 'idle',
        'the completed queued turn',
      );

      assert.deepEqual(c.snapshot.queue, []);
    } finally {
      await c.close();
      await sending;
    }
  });

test('interrupting an idle model wait cancels it before background work completes', async () => {
  const { coordinator: c, calls, emit } = await codexCoordinator();

  try {
    await emit(turnFrame('child-run', 'inProgress', 'child-thread'));
    const release = c.holdPromptDelivery();

    const choosing = assert.rejects(
      c.selectModel({ agent: 'codex', id: 'model-b' }),
      { message: 'Model change canceled' },
    );

    await c.interrupt();
    await within(choosing, 2000, 'the canceled selection');
    assert.equal(c.snapshot.pendingModel, undefined);
    await emit(turnFrame('child-run', 'completed', 'child-thread'));
    assert.equal(c.snapshot.native!.model, 'model-a');

    assert.equal(
      calls.some((call) => call.method === 'thread/settings/update'),
      false,
    );

    release();
  } finally {
    await c.close();
  }
});

for (const nativeRunning of [false, true])
  test(`a handoff waits for ${nativeRunning ? 'native execution after its ordinary turn' : 'adapter-owned background work before it appears in the snapshot'}`, async () => {
    const { coordinator: c, a, b } = await unitFixture();
    const source = a.sessions[0]!;
    let active = !nativeRunning;

    Object.defineProperty(source.session, 'backgroundActive', {
      get: () => active,
    });

    try {
      if (nativeRunning)
        source.options.onEvent({ type: 'running', running: true });

      const release = c.holdPromptDelivery();
      const selection = { agent: 'b', id: 'b-big' };
      const choosing = c.selectModel(selection);

      await onChange(
        c.subscribe,
        () => c.snapshot.pendingModel !== undefined,
        'the pending handoff',
      );

      assert.deepEqual(c.snapshot.backgroundCommands, []);
      assert.deepEqual(c.snapshot.subagents, []);
      assert.equal(source.session.closed, false);
      assert.deepEqual(a.inputs, []);
      assert.equal(b.sessions.length, 0);
      active = false;
      source.options.onEvent({ type: 'running', running: false });
      await within(choosing, 3000, 'the released handoff');
      assert.equal(c.snapshot.conversation!.agent, 'b');
      assert.equal(c.snapshot.native!.model, 'b-big');
      release();
    } finally {
      await c.close();
    }
  });

test('a closed source with stale native familiar state hands off and delivers queued input', async () => {
  const { coordinator: c, a, b } = await unitFixture();
  const source = a.sessions[0]!;
  Object.defineProperty(source.session, 'backgroundActive', { value: true });

  try {
    source.options.onEvent({
      type: 'subagent',
      subagent: { id: 'child', name: 'child', kind: 'task', status: 'running' },
    });

    await source.session.close();
    source.options.onEvent({ type: 'closed' });
    assert.equal(c.snapshot.subagents[0]!.status, 'stopped');
    const release = c.holdPromptDelivery();
    const choosing = c.selectModel({ agent: 'b', id: 'b-big' });
    await c.send('/after');
    await within(choosing, 3000, 'the closed-source handoff');
    const sent = Promise.withResolvers<void>();
    b.onSend = async () => sent.resolve();
    release();
    await within(sent.promise, 3000, 'the queued destination turn');
    assert.equal(c.snapshot.native!.model, 'b-big');

    assert.equal(
      b.inputs.filter(({ prompt }) => prompt === '/after').length,
      1,
    );

    assert.equal(c.snapshot.pendingModel, undefined);
  } finally {
    await c.close();
  }
});
