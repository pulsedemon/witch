import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { beforeEach, test, vi, type TestContext } from 'vitest';
import { fileURLToPath } from 'node:url';
import { ClaudeAdapter } from '../../../src/agents/claude/adapter.js';
import type { TurnResult } from '../../../src/agents/types.js';
import { CodexAdapter } from '../../../src/agents/codex/adapter.js';
import { unreportedContextCatalog } from '../../fixtures/codex-adapter.js';
import { boundCommandTitle } from '../../../src/agents/tool-title.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { callControl } from '../../../src/persistence/control.js';
import { holdConnect, TurnGate } from '../../fixtures/agent.js';
import {
  frameWriter,
  stubClaudeSideQueries,
  typedSend,
} from '../../fixtures/claude-adapter.js';
import {
  driveTransfer,
  git,
  pauseDiscovery,
  coordinationFixture,
  serveControlRequests,
  transferExpiry,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { record } from '../../fixtures/store.js';
import { harness } from '../../fixtures/review-harness.js';
import { eventLog, onChange, within } from '../../fixtures/within.js';

beforeEach(() => serveControlRequests());

const claimsRequired =
  /^Witch coordination update:\nClaim coordination is required/;

const resent = 'Witch context, sent again after';

test('a peer joining and leaving updates ongoing work without adding user input', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Inspect current exports');

  try {
    await within(gate.entered, 5000, 'solo turn');
    const b = await start('B');
    await a.query();
    assert.equal(a.a.contextSteers.length, 1);
    assert.match(a.a.contextSteers[0]!, /--claim/);

    assert.match(
      a.a.contextSteers[0]!,
      /Claim any unclaimed task already underway/,
    );

    const summary = 'Peer summary 291';
    assert.equal((await b.claim('task:peer', summary)).kind, 'claimed');
    assert.equal((await a.query()).peers[0]?.claim?.summary, summary);
    assert.equal(a.a.contextSteers.length, 1);
    assert.ok(!a.a.contextSteers[0]!.includes(summary));
    assert.equal((await a.claim('task:exports')).kind, 'claimed');
    await b.coordinator.close();
    await a.query();
    assert.equal(a.a.contextSteers.length, 2);
    assert.match(a.a.contextSteers[1]!, /New work needs no claim/);
    assert.match(a.a.contextSteers[1]!, /--release/);
    assert.deepEqual(a.a.steers, []);
    assert.deepEqual(a.coordinator.snapshot.queue, []);
    assert.equal(a.a.inputs.length, 1);

    assert.deepEqual(
      a.coordinator.snapshot.items
        .filter(({ kind }) => kind === 'user')
        .map(({ text }) => text),
      ['Inspect current exports'],
    );
  } finally {
    gate.open();
    await sending;
  }
});

test('policy changes replace the command section and retry it after a failed turn', async (t) => {
  const { start, memory } = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
  );

  const a = await start();

  a.a.sessions[0]!.session.familiar = {
    report: async () => ({ kind: 'familiar-registered' }),
  };

  const { control, familiar } = a.coordination.commandPrefixes();

  const send = async (prompt: string) => {
    await a.coordinator.send(prompt);

    return a.a.inputs.at(-1)!.context!;
  };

  const section =
    /^Begin Witch session commands\n([\s\S]*?)\nEnd Witch session commands$/m;

  const initial = await send('Start alone');
  const first = section.exec(initial);
  assert.ok(first);

  assert.match(
    initial.slice(0, first.index),
    /Omit --outgoing if any committed file contains a secret/,
  );

  const checkCommands = (commands: string) => {
    assert.match(
      commands,
      /replaces all earlier “Witch session commands” sections/,
    );

    assert.match(
      commands,
      /supersedes .*earlier Witch coordination updates and older unlabeled Witch prompts/,
    );

    assert.match(
      commands,
      /Standing rules, including push and secret screening requirements, remain in force/,
    );

    assert.match(commands, /Later Witch coordination updates apply/);
    assert.ok(commands.includes(control));
    assert.ok(commands.includes(familiar));
  };

  checkCommands(first[1]!);
  assert.doesNotMatch(initial, /Use --peers --json to inspect sessions/);
  const b = await start('B');
  await a.query();
  a.a.failNext = true;

  for (const prompt of ['Join', 'Retry']) {
    const update = await send(prompt);
    assert.doesNotMatch(update, /Before every push to a remote/);
    const commands = section.exec(update)?.[1];
    assert.ok(commands);
    assert.match(commands, /Use --peers --json to inspect sessions/);
    checkCommands(commands);
  }

  assert.doesNotMatch(await send('Continue'), /Control command:/);
  await b.coordinator.close();
  await a.query();
  const previous = a.coordinator.snapshot.conversation!.sessions.a!;
  delete previous.deliveredRevision;
  const snapshot = memory.snapshot.bind(memory);
  const native = a.a.sessions[0]!;

  vi.spyOn(memory, 'snapshot').mockImplementationOnce(async (...args) => {
    native.options.onEvent({ type: 'info', info: native.session.info });
    assert.notEqual(a.coordinator.snapshot.conversation!.sessions.a, previous);

    return snapshot(...args);
  });

  a.a.failNext = true;
  const solo = await send('Work alone again');
  assert.match(solo, /Accepted shared memory/);
  assert.match(solo, /New work needs no claim/);
  assert.ok(solo.includes(control));

  assert.doesNotMatch(
    solo,
    /Use --peers --json to inspect sessions|--ask <claim-id>|Before every push to a remote/,
  );

  await start('B');
  await a.query();
  const restored = await send('Peer returned before retry');
  assert.match(restored, /--ask <claim-id>/);
  assert.ok(restored.includes(control));
  assert.doesNotMatch(restored, /Before every push to a remote/);
  assert.doesNotMatch(await send('Continue together'), /Control command:/);
});

test('a failed turn on a different origin requires the original instructions on return', async (t) => {
  const { start, root } = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
  );

  const { coordinator, a } = await start();
  const cwd = join(root, 'A');
  const origin = await git('-C', cwd, 'remote', 'get-url', 'origin');
  await coordinator.send('Start');
  const initial = a.inputs.at(-1)!;
  const project = a.sessions[0]!.options.memoryDirectories[1]!;
  assert.ok(initial.context!.includes(project));

  await git(
    '-C',
    cwd,
    'remote',
    'set-url',
    'origin',
    'https://example.com/witch/second.git',
  );

  a.failNext = true;
  await coordinator.send('Change projects');
  const moved = a.inputs.at(-1)!;
  assert.equal(moved.session, initial.session);
  assert.match(moved.context!, /Shared memory directories:/);
  assert.ok(!moved.context!.includes(project));
  await git('-C', cwd, 'remote', 'set-url', 'origin', origin.stdout.trim());
  await coordinator.send('Resume original project');
  const restored = a.inputs.at(-1)!;
  assert.equal(restored.session, initial.session);
  assert.match(restored.context!, /Before every push to a remote/);
  assert.ok(restored.context!.includes(project));
});

test('a peer arriving during prompt construction reaches the newly started turn', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start, memory } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const snapshot = memory.snapshot.bind(memory);

  vi.spyOn(memory, 'snapshot').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;

    return snapshot(...args);
  });

  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Original request');

  try {
    await within(entered.promise, 5000, 'prompt construction');
    await start('B');
    await a.query();
    release.resolve();
    await within(gate.entered, 5000, 'native send');
    assert.equal(a.a.contextSteers.length, 1);
    assert.match(a.a.inputs[0]!.context!, /New work needs no claim/);
    assert.match(a.a.contextSteers[0]!, /Claim coordination is required/);
    assert.equal(a.a.inputs[0]!.prompt, 'Original request');
  } finally {
    release.resolve();
    gate.open();
    await sending;
  }
});

test('a refused policy steer waits for fresh context on the next user turn', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  a.a.refuseSteer = true;
  const steer = vi.spyOn(a.a.sessions[0]!.session, 'steer');
  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Current task');

  try {
    await within(gate.entered, 5000, 'solo turn');
    const b = await start('B');
    await a.query();
    assert.equal(steer.mock.calls.length, 1);
    const summary = 'Changed summary';
    assert.equal((await b.claim('task:peer', summary)).kind, 'claimed');
    assert.equal((await a.query()).peers[0]?.claim?.summary, summary);
    assert.equal(steer.mock.calls.length, 1);
    assert.deepEqual(a.a.contextSteers, []);
    assert.deepEqual(a.coordinator.snapshot.queue, []);
  } finally {
    gate.open();
    await sending;
  }

  assert.equal(a.a.inputs.length, 1);
  a.a.refuseSteer = false;
  await a.coordinator.send('Next user request');

  assert.deepEqual(
    a.a.inputs.map(({ prompt }) => prompt),
    ['Current task', 'Next user request'],
  );

  assert.match(a.a.inputs[1]!.context!, /Claim coordination is required/);
  assert.match(a.a.inputs[1]!.context!, /--claim/);
});

test('a claim policy change during a /review correction turn is steered into it', async (t) => {
  pauseDiscovery(vi.spyOn);
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true }] }
      : {};

  const gate = new TurnGate();
  h.claude.gate = gate;
  const reviewing = h.coordinator.review('plan.md');

  try {
    await within(gate.entered, 5000, 'the correction turn');
    await h.f.start('B');
    await h.coordination.context();
    assert.equal(h.claude.contextSteers.length, 1);
    assert.match(h.claude.contextSteers[0]!, claimsRequired);
    assert.match(h.claude.contextSteers[0]!, /--claim/);
  } finally {
    gate.open();
    await reviewing;
  }
});

test('a correction stopped before its input leaves its findings out of the report inbox', async (t) => {
  const h = await harness(t);

  h.state.outcome = (round, { runtime }) =>
    round === 1 && runtime === 'claude'
      ? { findings: [{ line: 5, blocking: true, summary: 'unsent finding' }] }
      : {};

  const context = h.coordination.context.bind(h.coordination);
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  t.onTestFinished(() => held.resolve());
  let armed = true;

  // the correction turn reads the coordination context before it sends
  vi.spyOn(h.coordination, 'context').mockImplementation(async (...args) => {
    if (armed && h.rounds.length === 1) {
      armed = false;
      reached.resolve();
      await held.promise;
    }

    return context(...args);
  });

  const reviewing = h.coordinator.review('plan.md');

  try {
    const outcome = await within(
      Promise.race([reached.promise, reviewing]),
      5000,
      'correction context read',
    );

    assert.equal(
      outcome,
      undefined,
      `Review ended before the correction context read.\n${h.notices().join('\n')}`,
    );
  } finally {
    const stopping = h.coordinator.interrupt();
    held.resolve();
    await stopping;
  }

  await reviewing;
  assert.equal(h.correctionInputs().length, 0);
  await h.coordinator.send('after');
  assert.equal(h.claude.inputs.at(-1)!.familiarReports, undefined);
});

for (const finishFirst of [false, true]) {
  test(`a policy change during a pending reply ${finishFirst ? 'returns in the next turn after the current turn ends' : 'follows the accepted update'}`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const { start } = await unitCoordinationFixture(cleanup);
    const a = await start();
    const session = a.a.sessions[0]!.session;
    const steer = session.steer.bind(session);
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    let first = true;

    session.steer = async (...args) => {
      const accepted = await steer(...args);

      if (args[1]?.contextOnly && first) {
        first = false;
        entered.resolve();
        await reply.promise;
      }

      return accepted;
    };

    a.a.gate = new TurnGate();
    let sending = a.coordinator.send('Solo request');

    try {
      await within(a.a.gate.entered, 5000, 'solo turn');
      const b = await start('B');
      await a.query();
      await within(entered.promise, 5000, 'pending policy reply');
      await b.coordinator.close();
      await a.query();
      assert.equal(a.a.contextSteers.length, 1);

      if (finishFirst) {
        a.a.gate.open();
        await sending;
        a.a.gate = new TurnGate();
        sending = a.coordinator.send('Later solo request');
        await within(a.a.gate.entered, 5000, 'later solo turn');
        assert.match(a.a.inputs[1]!.context!, /New work needs no claim/);
        assert.doesNotMatch(a.a.inputs[1]!.context!, /Control command:/);
        reply.resolve();
        await nextTick();
        assert.equal(a.a.contextSteers.length, 1);
        assert.equal(a.a.inputs.length, 2);
      } else {
        reply.resolve();
        await nextTick();
        assert.equal(a.a.contextSteers.length, 2);
        assert.match(a.a.contextSteers[1]!, /New work needs no claim/);
      }

      assert.deepEqual(a.coordinator.snapshot.queue, []);
    } finally {
      reply.resolve();
      a.a.gate.open();
      await sending;
    }
  });
}

test('unread coordination context never becomes queued user work', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  a.a.unreadOnInterrupt = true;
  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Current task');

  try {
    await within(gate.entered, 5000, 'solo turn');
    await start('B');
    await a.query();
    assert.equal(a.a.contextSteers.length, 1);
    await a.coordinator.send('Real user follow-up');
    a.a.gate = undefined;
    await a.coordinator.interrupt();
    await sending;

    assert.deepEqual(
      a.a.inputs.map(({ prompt }) => prompt),
      ['Current task', 'Real user follow-up'],
    );

    assert.deepEqual(a.coordinator.snapshot.queue, []);
  } finally {
    gate.open();
    await sending;
  }
});

async function waitForResend(coordinator: Coordinator) {
  const pending = coordinator['turns'].contextResent;

  if (pending) await within(pending, 3000, 'post-compaction context resend');
}

test('a compaction inside a turn keeps claim policy current', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Current task');

  const compact = async () => {
    const before = a.a.contextSteers.length;
    a.a.sessions[0]!.options.onEvent({ type: 'compacted' });
    await waitForResend(a.coordinator);
    assert.ok(a.a.contextSteers.length > before);
    const context = a.a.contextSteers.at(-1)!;
    assert.ok(context.startsWith(resent));

    return context;
  };

  try {
    await within(gate.entered, 5000, 'solo turn');
    assert.doesNotMatch(await compact(), /Claim coordination is required/);
    await start('B');
    await a.query();
    assert.match(a.a.contextSteers.at(-1)!, claimsRequired);
    assert.match(await compact(), /Claim coordination is required/);
    assert.deepEqual(a.coordinator.snapshot.queue, []);
  } finally {
    gate.open();
    await sending;
  }

  await a.coordinator.send('After compaction');
  assert.match(a.a.inputs[1]!.context!, /Control command:/);
  assert.match(a.a.inputs[1]!.context!, /Claim coordination is required/);
});

type CoordinationFixture = Awaited<ReturnType<typeof unitCoordinationFixture>>;

/** hold restoration of the solo policy until the peer's policy change reaches the session. */
async function joinDuringRestoration(
  { memory, start }: CoordinationFixture,
  a: Awaited<ReturnType<CoordinationFixture['start']>>,
  build: () => void,
  updated: () => boolean,
) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const snapshot = memory.snapshot.bind(memory);

  vi.spyOn(memory, 'snapshot').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;

    return snapshot(...args);
  });

  try {
    build();
    await within(entered.promise, 5000, 'restored context');
    await start('B');
    await a.query();
    assert.ok(updated(), 'policy update during restoration');
  } finally {
    release.resolve();
  }
}

for (const refusals of [0, 1])
  test(
    refusals
      ? 'a resend admitted on its second attempt with an older policy is followed by the current one'
      : 'a peer that joins while resent context is being built still leaves claims required',
    async (t) => {
      const cleanup = orderedCleanup(t.onTestFinished);
      const f = await unitCoordinationFixture(cleanup);
      const a = await f.start();
      const native = a.a.sessions[0]!;
      const steer = native.session.steer.bind(native.session);
      let attempts = 0;

      native.session.steer = async (prompt, options) =>
        prompt.startsWith(resent) && attempts++ < refusals
          ? false
          : steer(prompt, options);

      const gate = new TurnGate();
      a.a.gate = gate;
      const sending = a.coordinator.send('Current task');

      try {
        await within(gate.entered, 5000, 'solo turn');

        await joinDuringRestoration(
          f,
          a,
          () => native.options.onEvent({ type: 'compacted' }),
          () => a.a.contextSteers.some((text) => claimsRequired.test(text)),
        );

        await waitForResend(a.coordinator);

        const stale = a.a.contextSteers.findIndex((text) =>
          text.startsWith(resent),
        );

        assert.equal(attempts, refusals + 1);
        assert.ok(stale >= 0);
        assert.match(a.a.contextSteers[stale]!, /New work needs no claim/);
        assert.ok(a.a.contextSteers.length > stale + 1);
        assert.match(a.a.contextSteers.at(-1)!, claimsRequired);
      } finally {
        gate.open();
        await sending;
      }
    },
  );

test('a peer that joins while a compaction hook reads context still leaves claims required', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const native = a.a.sessions[0]!;
  let reader: (() => Promise<string | undefined>) | undefined;

  native.session.restoreCompactionContext = (read) => {
    reader = read;

    return () => undefined;
  };

  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Current task');

  try {
    await within(gate.entered, 5000, 'solo turn');
    let restored: Promise<string | undefined> | undefined;

    await joinDuringRestoration(
      f,
      a,
      () => (restored = reader!()),
      () => a.a.contextSteers.some((text) => claimsRequired.test(text)),
    );

    assert.match((await restored)!, /New work needs no claim/);
    const before = a.a.contextSteers.length;
    native.options.onEvent({ type: 'compacted' });
    await nextTick();
    assert.ok(a.a.contextSteers.length > before);
    assert.match(a.a.contextSteers.at(-1)!, claimsRequired);
    assert.ok(!a.a.contextSteers.some((text) => text.startsWith(resent)));
  } finally {
    gate.open();
    await sending;
  }
});

test("a compaction hook's older policy is corrected once a manual compaction admits steers", async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const a = await f.start();
  const native = a.a.sessions[0]!;
  const completed = Promise.withResolvers<TurnResult>();
  const steer = native.session.steer.bind(native.session);
  let reader: (() => Promise<string | undefined>) | undefined;
  let refused = 0;

  native.session.restoreCompactionContext = (read) => {
    reader = read;

    return () => undefined;
  };

  native.session.compactDuringTurn = () => completed.promise;

  native.session.steer = async (prompt, options) => {
    if (a.a.refuseSteer && options?.contextOnly) refused++;

    return steer(prompt, options);
  };

  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Current task');
  let compacting: Promise<boolean> | undefined;

  try {
    await within(gate.entered, 5000, 'solo turn');
    a.a.replied = true;
    // Claude refuses steering while its manual compaction runs
    a.a.refuseSteer = true;
    compacting = a.coordinator.compact();
    let restored: Promise<string | undefined> | undefined;

    await joinDuringRestoration(
      f,
      a,
      () => (restored = reader!()),
      () => refused > 0,
    );

    assert.match((await restored)!, /New work needs no claim/);
    const attempts = refused;
    native.options.onEvent({ type: 'compacted' });
    await nextTick();
    assert.equal(refused, attempts);
    a.a.refuseSteer = false;
    completed.resolve({ status: 'completed', text: '' });
    assert.equal(await within(compacting, 3000, 'manual compaction'), true);
    assert.match(a.a.contextSteers.at(-1)!, claimsRequired);
    assert.ok(!a.a.contextSteers.some((text) => text.startsWith(resent)));
  } finally {
    completed.resolve({ status: 'completed', text: '' });
    gate.open();
    await sending;
    await compacting;
  }
});

test('a coordination failure and its recovery inside a solo turn send no policy update', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start, store } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const id = randomUUID();

  const held = await store.create(
    record(id, a.coordinator.snapshot.conversation!.cwd),
  );

  cleanup(() => held.close());
  const state = join(store.root, 'conversations', id, 'state.json');
  const saved = await readFile(state);
  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Current task');

  try {
    await within(gate.entered, 5000, 'solo turn');
    await writeFile(state, '{broken');
    const failed = (await a.coordination.context()).snapshot;
    assert.ok(failed.error);
    assert.deepEqual(failed.peers, []);
    assert.deepEqual(failed.reservations, []);
    assert.deepEqual(failed.unregistered, []);
    await writeFile(state, saved);
    await a.query();
    assert.equal(a.a.contextSteers.length, 0);
    const b = await start('B');
    await a.query();
    assert.equal(a.a.contextSteers.length, 1);
    assert.match(a.a.contextSteers[0]!, claimsRequired);

    assert.ok(
      a.a.contextSteers[0]!.includes(b.coordinator.snapshot.conversation!.id),
    );
  } finally {
    gate.open();
    await sending;
  }
});

async function claimedPair(t: TestContext, reference: string) {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(cleanup);
  const owner = await f.start('A');
  const peer = await f.start('B');
  assert.equal((await owner.claim(reference)).kind, 'claimed');
  const before = (await owner.query()).ownClaim;
  assert.ok(before);
  const registry = peer.coordination['registry'];
  const request = registry.requestTransfer.bind(registry);
  const transfer = vi.spyOn(registry, 'requestTransfer');

  const attempt = async () => {
    let response: { refusal?: string } | { error: unknown } | undefined;

    // let the owner answer the persisted request before the peer's first simulated poll.
    transfer.mockImplementationOnce(async (...args) => {
      const pending = await request(...args);

      try {
        await owner.coordination.context();
        await owner.coordination['transfers']['handing'];
        const { ownClaim } = owner.coordination.snapshot;
        response = { refusal: ownClaim?.automaticTransfer?.refusal };
      } catch (error) {
        response = { error };
      }

      return pending;
    });

    const result = await driveTransfer(
      () => peer.claim(reference),
      () => transferExpiry(f.registry),
    );

    if (response && 'error' in response) throw response.error;
    if (result.kind === 'error') throw new Error(result.message);

    assert.ok(response?.refusal, 'missing automatic transfer refusal');

    return result;
  };

  return { owner, before, attempt };
}

test('clear preserves the same exclusive claim while the native runtime reconnects', async (t) => {
  const { owner, before, attempt } = await claimedPair(t, 'task:clear');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  owner.a.beforeConnect = holdConnect(entered, release);
  const clearing = owner.coordinator.clear();

  try {
    await within(entered.promise, 3000, 'the clear reconnect');
    assert.equal((await attempt()).kind, 'conflict');
    assert.deepEqual((await owner.query()).ownClaim, before);
  } finally {
    release.resolve();
    await clearing;
  }

  assert.equal((await attempt()).kind, 'conflict');
  assert.deepEqual((await owner.query()).ownClaim, before);
});

test('a model refused while disconnected keeps the exclusive claim', async (t) => {
  const { owner, before, attempt } = await claimedPair(t, 'task:model');
  await owner.a.sessions.at(-1)!.session.close();
  owner.a.invalidModel = 'a-typo';

  await assert.rejects(
    owner.coordinator.selectModel({ agent: 'a', id: 'a-typo' }),
    /Unknown model/,
  );

  assert.equal((await attempt()).kind, 'conflict');
  assert.deepEqual((await owner.query()).ownClaim, before);
});

test('a reconnect that fails before activating keeps the activation and claim', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);
  const owner = await f.start('A');
  assert.equal((await owner.claim('task:reconnect')).kind, 'claimed');
  const binding = await owner.binding();
  const claim = (await owner.query()).ownClaim;
  assert.ok(claim);
  await owner.a.sessions.at(-1)!.session.close();

  vi.spyOn(Workspace.prototype, 'ensureWorktree').mockRejectedValueOnce(
    new Error('Worktree unavailable'),
  );

  await assert.rejects(
    owner.coordinator.selectModel({ agent: 'a', id: 'a-big' }),
    /Worktree unavailable/,
  );

  assert.deepEqual(await owner.binding(), binding);
  assert.deepEqual((await owner.query()).ownClaim, claim);
});

for (const stage of ['close', 'reconnect'] as const) {
  test(`a clear whose ${stage} fails keeps the claim under a new activation`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await coordinationFixture(cleanup);
    const owner = await f.start('A');
    assert.equal((await owner.claim('task:clear')).kind, 'claimed');
    const bound = await owner.binding();
    const claim = (await owner.query()).ownClaim;
    assert.ok(claim);

    if (stage === 'close') owner.a.failClose = true;
    else
      vi.spyOn(Workspace.prototype, 'ensureWorktree').mockRejectedValueOnce(
        new Error('Worktree unavailable'),
      );

    await assert.rejects(
      owner.coordinator.clear(),
      stage === 'close' ? /Close failed/ : /Worktree unavailable/,
    );

    owner.a.failClose = false;
    const current = await owner.binding();
    assert.notEqual(current.activation, bound.activation);

    assert.equal(
      (await callControl(bound, { kind: 'release', claim: claim.id })).kind,
      'error',
    );

    assert.deepEqual((await owner.query()).ownClaim, claim);
    await owner.coordinator.clear();
    assert.notEqual((await owner.binding()).activation, current.activation);
    assert.deepEqual((await owner.query()).ownClaim, claim);
  });
}

test('a clear whose close and reactivation both fail reports both', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const owner = await f.start('A');
  owner.a.failClose = true;

  vi.spyOn(owner.coordination, 'activate').mockRejectedValueOnce(
    new Error('Activation unavailable'),
  );

  await assert.rejects(
    owner.coordinator.clear(),
    /Close failed\n\nActivation unavailable/,
  );
});

test('bound tool titles use the delivered prefixes, refresh on reconnect and survive results and reopening', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const client = await f.start();
  const native = client.a.sessions[0]!;

  native.session.familiar = {
    report: async () => ({ kind: 'familiar-registered' }),
  };

  await client.coordinator.send('Read the current bindings');
  const context = client.a.inputs.at(-1)!.context!;
  const control = /^Control command: (.+)$/m.exec(context)?.[1];
  const familiar = /using this familiar prefix: ([^\n]+)/.exec(context)?.[1];
  assert.ok(control);
  assert.ok(familiar);
  const { commandPrefixes } = native.options;

  // the agent's familiars detach, which the session's own prefix leaves to them
  assert.deepEqual(
    { control, familiar },
    {
      ...commandPrefixes,
      familiar: `${commandPrefixes!.familiar} --familiar-detach`,
    },
  );

  const command = `${control} --claim task:render-title --summary inspect`;
  const title = boundCommandTitle(command, commandPrefixes);
  assert.equal(title?.title, 'claim task:render-title');
  assert.ok(title);

  native.options.onEvent({
    type: 'tool',
    id: 'bound',
    ...title,
    text: 'input',
    done: false,
  });

  native.options.onEvent({
    type: 'tool',
    id: 'bound',
    title: '',
    text: 'claimed',
    done: true,
  });

  await native.session.close();
  await client.coordinator.send('Use the refreshed binding');
  const current = client.a.sessions.at(-1)!.options.commandPrefixes;
  assert.ok(current);
  assert.notEqual(current.control, control);
  assert.equal(boundCommandTitle(command, current), undefined);
  const nextContext = client.a.inputs.at(-1)!.context!;
  assert.doesNotMatch(nextContext, /Before every push to a remote/);
  assert.ok(!nextContext.includes(control));
  assert.ok(!nextContext.includes(familiar));

  assert.equal(
    /^Control command: (.+)$/m.exec(nextContext)?.[1],
    current.control,
  );

  assert.equal(
    boundCommandTitle(`${current.control} --peers --json`, current)?.title,
    'peers',
  );

  await client.coordinator.close();
  const reopened = await f.start('A', { continue: true });

  const row = reopened.coordinator.snapshot.items.find(
    (item) => item.title === 'claim task:render-title',
  );

  assert.equal(row?.expandedTitle, command);
  assert.equal(row?.singleLine, true);
  assert.equal(row?.text, 'claimed');
  assert.equal(row?.done, true);
});

test('only the task mailbox prefix sets the control protocol', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  const client = await f.start();
  await client.coordinator.send('Read the current bindings');
  const { commandPrefixes } = client.a.sessions[0]!.options;
  assert.ok(commandPrefixes);
  assert.match(commandPrefixes.control, /WITCH_CONTROL_PROTOCOL=2/);
  assert.doesNotMatch(commandPrefixes.familiar, /WITCH_CONTROL_PROTOCOL/);
});

for (const name of ['claude', 'codex'] as const) {
  test(
    name === 'claude'
      ? 'Claude exit stops native activity and permits task release'
      : 'Codex exit after its reply stops its familiar and permits task release',
    async (t) => {
      const cleanup = orderedCleanup(t.onTestFinished);
      const { root, start, registry } = await unitCoordinationFixture(cleanup);
      const cwd = join(root, 'A');

      const executable = fileURLToPath(
        new URL(`../../fixtures/${name}.mjs`, import.meta.url),
      );

      const files = eventLog<string>();
      let child: ChildProcessWithoutNullStreams | undefined;

      const launch = (signal?: AbortSignal) => {
        const spawned = spawn(
          process.execPath,
          [executable, name === 'claude' ? 'background' : 'brews'],
          { cwd, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], signal },
        ) as ChildProcessWithoutNullStreams;

        spawned.on('message', files.record);
        child ??= spawned;

        return spawned;
      };

      const adapter =
        name === 'claude'
          ? new ClaudeAdapter((options) => launch(options.signal))
          : new CodexAdapter(
              (_, __, signal) => launch(signal),
              unreportedContextCatalog,
            );

      if (adapter instanceof ClaudeAdapter) stubClaudeSideQueries(adapter);

      const { coordinator, claim } = await start('A', {}, [
        { adapter, executable },
      ]);

      let turn: Promise<void> | undefined;

      try {
        assert.equal((await claim('task:native-exit')).kind, 'claimed');
        turn = coordinator.send('initial');

        if (name === 'claude') {
          await onChange(
            coordinator.subscribe,
            () => coordinator.snapshot.skills[0]?.name === 'result-1',
            'initial Claude reply',
          );

          const emit = frameWriter(
            cwd,
            (name) => coordinator.snapshot.skills[0]?.name === name,
            child!,
          );

          await emit(
            {
              type: 'system',
              subtype: 'task_started',
              task_id: 'helper',
              task_type: 'local_agent',
              description: 'Exit helper',
            },
            {
              type: 'system',
              subtype: 'background_tasks_changed',
              tasks: [
                {
                  task_id: 'helper',
                  task_type: 'local_agent',
                  description: 'Exit helper',
                },
                {
                  task_id: 'brew',
                  task_type: 'local_bash',
                  description: 'Exit brew',
                },
              ],
            },
          );

          assert.equal(coordinator.snapshot.backgroundCommands.length, 1);
        } else {
          await files.received(
            (file) => file === 'turn-1.json',
            'Codex turn marker',
          );

          await writeMarker(cwd, 'events-1.json', [
            {
              method: 'turn/started',
              params: {
                threadId: 'child-thread',
                turn: { id: 'child-turn', status: 'inProgress' },
              },
            },
            {
              method: 'turn/completed',
              params: {
                threadId: 'native-thread',
                turn: { id: 'turn-1', status: 'completed', error: null },
              },
            },
          ]);

          await within(turn, 5000, 'Codex main reply');
          assert.ok(coordinator.snapshot.completedTurn);
        }

        await onChange(
          coordinator.subscribe,
          () =>
            coordinator.snapshot.subagents.some(
              ({ status }) => status === 'running',
            ),
          'running familiar',
        );

        assert.equal(coordinator.pentacle.active, true);
        const closed = once(child!, 'close');
        assert.equal(child!.kill('SIGKILL'), true);
        await within(closed, 3000, 'fixture exit');
        await within(turn, 5000, 'settled Witch turn');
        assert.equal(coordinator.snapshot.phase, 'idle');
        assert.equal(coordinator.snapshot.recovery, undefined);

        assert.deepEqual(
          coordinator.snapshot.subagents.map(({ status }) => status),
          ['stopped'],
        );

        assert.deepEqual(coordinator.snapshot.backgroundCommands, []);
        assert.equal(coordinator.pentacle.active, false);

        assert.equal(
          coordinator.snapshot.items.filter(({ title }) =>
            title?.startsWith('Familiar stopped'),
          ).length,
          1,
        );

        assert.equal(
          coordinator.snapshot.items.filter(({ title }) =>
            title?.startsWith('Brew stopped'),
          ).length,
          name === 'claude' ? 1 : 0,
        );

        assert.equal((await registry.claims()).length, 1);
        await coordinator.releaseTask();
        assert.deepEqual(await registry.claims(), []);
      } finally {
        if (child?.exitCode === null && child.signalCode === null) {
          const closed = once(child, 'close');
          child.kill('SIGKILL');
          await within(closed, 3000, 'fixture exit');
        }

        await coordinator.close();
        await Promise.allSettled([turn]);
        assert.ok(child);
        assert.ok(child.exitCode !== null || child.signalCode !== null);
      }
    },
  );
}

test('native closure preserves finished work and ends running activity once', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const { coordinator, a } = await start();
  const native = a.sessions[0]!;

  for (const [id, status, tools, report] of [
    ['running', 'running', 2, 'Halfway.'],
    ['finished', 'running', 0, ''],
    ['finished', 'completed', 3, 'Done.'],
  ] as const)
    native.options.onEvent({
      type: 'subagent',
      subagent: { id, name: id, kind: 'Explore', status, tools, report },
    });

  native.options.onEvent({
    type: 'command',
    command: {
      id: 'brew',
      description: 'Fixture brew',
      status: 'running',
      startedAt: 0,
    },
  });

  await native.session.close();
  native.options.onEvent({ type: 'closed' });

  assert.deepEqual(
    coordinator.snapshot.subagents.map(({ id, status, tools, report }) => [
      id,
      status,
      tools,
      report,
    ]),
    [
      ['running', 'stopped', 2, 'Halfway.'],
      ['finished', 'completed', 3, 'Done.'],
    ],
  );

  assert.deepEqual(coordinator.snapshot.backgroundCommands, []);

  const endings = () =>
    coordinator.snapshot.items
      .filter(
        ({ title }) =>
          title?.startsWith('Familiar stopped') ||
          title?.startsWith('Brew stopped'),
      )
      .map(({ title, text }) => [title, text]);

  const expected = [
    ['Familiar stopped  running  2 tools', 'Halfway.'],
    ['Brew stopped  Fixture brew', ''],
  ];

  assert.deepEqual(endings(), expected);
  native.options.onEvent({ type: 'closed' });
  assert.deepEqual(endings(), expected);
  await coordinator.send('reconnect');
  assert.equal(a.sessions.length, 2);
  assert.deepEqual(endings(), expected);
});

test('coordination context stays before the exact user request and raw steered spells', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { root, start } = await unitCoordinationFixture(cleanup);

  const a = await start(),
    b = await start('B');

  await b.claim('task:peer', 'Distinct peer task');
  const input = '  /review alpha\n  beta with spaces';
  await a.coordinator.send(input);
  const captured = a.a.inputs[0]!;
  assert.ok(captured.context!.includes('Distinct peer task'));
  assert.ok(captured.context!.includes(join(root, 'B')));
  assert.ok(captured.context!.includes((await a.binding()).activation));
  assert.equal(captured.prompt, input);
  assert.ok(!captured.context!.includes(input));

  assert.deepEqual(captured.skill, {
    name: 'review',
    args: 'alpha\n  beta with spaces',
  });

  const gate = new TurnGate();
  a.a.gate = gate;
  const sending = a.coordinator.send('Start');

  try {
    await within(gate.entered, 5000, 'held turn');
    a.a.replied = true;
    await a.coordinator.send(input);
    assert.deepEqual(a.a.steers, ['/review alpha\n  beta with spaces']);
    assert.deepEqual(a.coordinator.snapshot.queue, []);
  } finally {
    gate.open();
    await sending;
  }
});

for (const name of ['claude', 'codex'] as const) {
  for (const coordinated of [true, false])
    test(`${name} preserves spells across instruction delivery with coordination ${coordinated}`, async (t) => {
      const cleanup = orderedCleanup(t.onTestFinished);

      const { root, start, store, memory } =
        await unitCoordinationFixture(cleanup);

      const script = fileURLToPath(
        new URL(`../../fixtures/${name}.mjs`, import.meta.url),
      );

      const adapter =
        name === 'claude'
          ? new ClaudeAdapter((options) =>
              spawn(process.execPath, [script], {
                cwd: join(root, 'A'),
                stdio: 'pipe',
                signal: options.signal,
              }),
            )
          : new CodexAdapter(
              (_, cwd, signal) =>
                spawn(process.execPath, [script], {
                  cwd,
                  stdio: 'pipe',
                  signal,
                }),
              unreportedContextCatalog,
            );

      if (adapter instanceof ClaudeAdapter) stubClaudeSideQueries(adapter);

      const agents = [{ adapter, executable: name }];
      const a = coordinated ? await start('A', {}, agents) : undefined;

      const coordinator =
        a?.coordinator ?? new Coordinator(store, memory, agents);

      if (!a) {
        cleanup(() => coordinator.close());
        await coordinator.initialize(join(root, 'A'));
      }

      const b = coordinated ? await start('B') : undefined;
      await writeFile(join(root, 'A', 'release'), 'yes');
      let previousTurn: string | undefined;

      for (const [index, summary] of [
        'Peer task 17',
        'Peer task 29',
      ].entries()) {
        await b?.claim('task:peer', summary);
        const prompt = `/review request ${index}\n  exact input`;
        const sending = coordinator.send(prompt);

        if (name === 'codex') {
          await onChange(
            coordinator.subscribe,
            () => coordinator.snapshot.requests.length > 0,
            'fixture approval',
          );

          await coordinator.respond(coordinator.snapshot.requests[0]!.id, {
            decision: 'accept',
          });
        }

        await sending;

        const json = JSON.parse(
          await readFile(
            join(root, 'A', name === 'claude' ? 'content.json' : 'prompt.json'),
            'utf8',
          ),
        );

        const input = name === 'claude' ? json : json.params.input;

        // Claude gets the typed spell alone, as its command
        if (name === 'claude') assert.equal(input, prompt);
        else assert.equal(input[0].type, 'text');

        if (index === 0 || a) {
          const context: string =
            name === 'claude'
              ? (await typedSend(join(root, 'A'))).context
              : JSON.parse(
                  await readFile(join(root, 'A', 'context.json'), 'utf8'),
                ).items[0].content[0].text;

          for (const fixed of [
            'You are running inside Witch',
            'Witch rule conflict:',
            'Shared memory directories:',
            'Save only new lasting preferences',
            'Record a temporary execution hold',
            'Put scratch files under',
            ...(a
              ? [
                  'Control command:',
                  'Use --peers',
                  'When asked to choose',
                  'After position 1',
                  'Keep the suggestion reserved',
                  'Before starting a new task',
                  'Delegate work only through Witch',
                ]
              : []),
          ])
            assert.equal(context.includes(fixed), index === 0, fixed);

          if (a) {
            assert.ok(context.includes(summary));
            const turn = /^Selection turn: (.+)$/m.exec(context)?.[1];
            assert.ok(turn);
            assert.notEqual(turn, previousTurn);
            previousTurn = turn;

            if (index === 0)
              assert.ok(context.includes((await a.binding()).activation));
          }
        } else {
          // the account usage line goes with every turn, coordinated or not
          const usage =
            name === 'claude'
              ? (await typedSend(join(root, 'A'))).context
              : JSON.parse(
                  await readFile(join(root, 'A', 'context.json'), 'utf8'),
                ).items[0].content[0].text;

          assert.match(usage, /^Account usage: [^\n]+\.$/);
          assert.ok(!usage.includes('You are running inside Witch'));
        }

        if (name === 'codex') {
          assert.equal(input[0].text, prompt);

          assert.deepEqual(input.slice(1), [
            { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' },
          ]);
        }

        if (name === 'codex' && !a && index === 0)
          await rename(
            join(root, 'A', 'context.json'),
            join(root, 'A', 'context-first.json'),
          );
      }
    });
}
