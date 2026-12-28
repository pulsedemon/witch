import {
  applyModel,
  PhaseSuperseded,
} from '../../../src/core/runtime/selection.js';
import {
  createConversation,
  clearConversationContext,
  conversationRecordSchema,
} from '../../../src/core/state.js';
import { dispatchCheck } from '../../../src/core/review/request-binding.js';
import * as github from '../../../src/core/review/github-reviews.js';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { Workspace } from '../../../src/memory/workspace.js';
import {
  fixture,
  readRecord,
  unitFixture,
} from '../../fixtures/coordinator.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  feedbackBatch,
  setupFeedback,
} from '../../fixtures/review-exhaustion.js';
import { setup as balancing } from '../../fixtures/coordinator-balancing.js';
import { within } from '../../fixtures/within.js';
import type { TurnResult } from '../../../src/agents/types.js';

test('manual compaction preserves the conversation and makes persisted resume receive full accepted memory', async () => {
  const f = await fixture();
  const c = f.coordinator;

  try {
    await c.send('remember-port');
    await c.send('latest revision');
    const before = c.snapshot;
    const native = f.a.sessions.at(-1)!;
    const compact = native.session.compact.bind(native.session);

    native.session.compact = async () => {
      await writeFile(
        join(f.workspace().root, await f.note()),
        'Use port 7777.',
      );

      return compact();
    };

    await c.compact();
    assert.equal(c.snapshot.conversation!.id, before.conversation!.id);
    assert.equal(c.snapshot.conversation!.title, 'remember-port');
    assert.equal(c.snapshot.completedTurn, before.completedTurn);

    assert.deepEqual(
      c.snapshot.items.slice(0, before.items.length),
      before.items,
    );

    assert.deepEqual(
      c.snapshot.items.slice(before.items.length).map((i) => [i.kind, i.text]),
      [['notice', 'Conversation compacted']],
    );

    assert.equal(f.a.inputs.length, 2);

    assert.equal(
      (await readRecord(f.root, before.conversation!.id)).sessions.a!
        .deliveredRevision,
      undefined,
    );

    assert.equal(await f.memory.read('main', await f.note()), 'Use port 7777.');
    await c.close();
    const reopened = await f.reopen();

    try {
      await reopened.send('continue');
      assert.match(f.a.inputs.at(-1)!.context!, /Use port 7777/);
      assert.match(f.a.inputs.at(-1)!.context!, /Accepted shared memory/);
      assert.match(f.a.inputs.at(-1)!.context!, /You are running inside Witch/);
      assert.equal(f.a.inputs.at(-1)!.session, native.session.info.id);
      await reopened.send('again');
      assert.equal(f.a.inputs.at(-1)!.context, undefined);
    } finally {
      await reopened.close();
    }
  } finally {
    await c.close();
  }
});

for (const moved of [false, true])
  test(
    moved
      ? 'a checkout change during a compaction rebuild prevents review dispatch'
      : 'compaction during the final review check restores memory before dispatch',
    async (t) => {
      const { coordinator, a, project } = await unitFixture();
      t.onTestFinished(() => coordinator.close());
      await coordinator.send('seed');
      const { options } = a.sessions.at(-1)!;
      const memory = coordinator['turns']['memory'];
      const snapshot = memory.snapshot.bind(memory);
      let compacted = false;
      let changed = false;
      let refusal: string | undefined;

      // the checkout moves only while the rebuilt context reads memory
      vi.spyOn(memory, 'snapshot').mockImplementation(async (...args) => {
        if (compacted && moved) changed = true;

        return snapshot(...args);
      });

      await coordinator['turns'].continueReview(
        {
          argument: 'file.ts',
          outcome: ['checked'],
          binding: { cwd: project },
        },
        {
          pending: () => false,
          inputWaiting: () => false,
          refused: (reason) => (refusal = reason),
          checkTip: async () => {
            if (compacted) return changed ? 'checkout changed' : undefined;

            compacted = true;
            options.onEvent({ type: 'compacted' });
          },
        },
      );

      if (moved) {
        assert.equal(refusal, 'checkout changed');
        assert.equal(a.inputs.length, 1);
      } else {
        assert.equal(a.inputs.length, 2);
        assert.equal(a.inputs[1]!.purpose, 'review-continuation');
        assert.match(a.inputs[1]!.context!, /Fixture memory snapshot/);
      }
    },
  );

test('an unread handoff summary rebuilt after compaction travels with the next prompt', async (t) => {
  const { coordinator, codex } = await balancing(t);
  await coordinator.send('First');
  codex.failNext = true;
  await coordinator.send('Moved');
  const { session, options } = codex.sessions.at(-1)!;
  const move = coordinator.snapshot.conversation!.handoff!;
  assert.equal(move.contextSession, session.info.id);
  const shell = session.shell.bind(session);

  session.shell = async (...args) => {
    const result = await shell(...args);
    options.onEvent({ type: 'compacted' });

    return result;
  };

  let rebuilt: string | undefined;

  vi.spyOn(session, 'send').mockImplementationOnce(async (_, input) => {
    assert.ok(await input!.canStart!());
    input!.onWrite!('context');
    rebuilt = input!.context;

    return {
      status: 'interrupted',
      text: '',
      inputUnsent: true,
      contextUnread: true,
    };
  });

  await coordinator.send('!pwd');
  assert.match(rebuilt!, /Pending task context from claude/);
  await coordinator.send('Resume');
  assert.deepEqual(codex.shells, ['pwd']);
  assert.equal(codex.inputs.at(-1)!.prompt, 'Resume');

  assert.match(
    codex.inputs.at(-1)!.context!,
    /Pending task context from claude/,
  );
});

test('automatic native replacement cannot be undone by successful ordinary-turn finalization', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('remember-port');
    await f.coordinator.send('latest revision');
    const native = f.a.sessions.at(-1)!;
    const send = native.session.send.bind(native.session);

    native.session.send = async (...args) => {
      native.options.onEvent({ type: 'compacted' });

      return send(...args);
    };

    await f.coordinator.send('normal turn');

    assert.equal(
      (await readRecord(f.root, f.coordinator.snapshot.conversation!.id))
        .sessions.a!.deliveredRevision,
      undefined,
    );

    native.session.send = send;
    await f.coordinator.send('after replacement');
    assert.match(f.a.inputs.at(-1)!.context!, /Use port 4567/);
    assert.match(f.a.inputs.at(-1)!.context!, /Accepted shared memory/);
    assert.match(f.a.inputs.at(-1)!.context!, /You are running inside Witch/);
  } finally {
    await f.coordinator.close();
  }
});

test('a native compaction hook receives full context before replacement notification and is released after the turn', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('remember-port');
    await f.coordinator.send('latest revision');
    const native = f.a.sessions.at(-1)!;
    let reader: (() => Promise<string | undefined>) | undefined;
    let retained: typeof reader;

    native.session.restoreCompactionContext = (read) => {
      reader = retained = read;

      return () => {
        reader = undefined;
      };
    };

    const send = native.session.send.bind(native.session);

    native.session.send = async (...args) => {
      assert.ok(reader);
      const restored = await reader();
      assert.match(restored!, /You are running inside Witch/);
      assert.match(restored!, /Accepted shared memory/);
      assert.match(restored!, /Use port 4567/);
      native.options.onEvent({ type: 'compacted' });

      return send(...args);
    };

    await f.coordinator.send('continue after native compaction');
    assert.equal(reader, undefined);
    assert.equal(await retained!(), undefined);
    assert.deepEqual(f.a.contextSteers, []);
  } finally {
    await f.coordinator.close();
  }
});

test('a compaction inside a turn steers memory and the fixed instructions back into it', async () => {
  const f = await fixture(),
    c = f.coordinator,
    gate = new TurnGate();

  try {
    await c.send('remember-port');
    await c.send('latest revision');
    f.a.gate = gate;
    const turn = c.send('long turn');
    await within(gate.entered, 3000, 'turn start');
    assert.equal(f.a.inputs.at(-1)!.context, undefined);
    f.a.sessions.at(-1)!.options.onEvent({ type: 'compacted' });
    await c['turns'].contextResent;
    assert.equal(f.a.contextSteers.length, 1);
    const [resent] = f.a.contextSteers;
    assert.match(resent!, /^Witch context, sent again after/);
    assert.match(resent!, /You are running inside Witch/);
    assert.match(resent!, /Accepted shared memory/);
    assert.match(resent!, /Use port 4567/);
    gate.open();
    await turn;
    const record = await readRecord(f.root, c.snapshot.conversation!.id);
    assert.equal(record.lastTurn?.status, 'completed');
  } finally {
    gate.open();
    await c.close();
  }
});

/** holds the first git command run after the call, which the post-compaction resend's context build makes, and passes the rest. */
function holdNextGit(f: Awaited<ReturnType<typeof fixture>>) {
  const caught = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;

  f.hook.current = async (_, run) => {
    if (held) return run();

    held = true;
    caught.resolve();
    await release.promise;

    return run();
  };

  return { caught: caught.promise, release: () => release.resolve() };
}

test('a prompt sent while the compaction resend builds its context steers after that context', async () => {
  const f = await fixture(),
    c = f.coordinator,
    gate = new TurnGate();

  try {
    await c.send('remember-port');
    f.a.gate = gate;
    const turn = c.send('long turn');
    await within(gate.entered, 3000, 'turn start');
    const native = f.a.sessions.at(-1)!;
    const steer = native.session.steer.bind(native.session);
    const order: string[] = [];

    native.session.steer = async (prompt, options) => {
      const taken = await steer(prompt, options);

      if (taken) order.push(options?.contextOnly ? 'context' : prompt);

      return taken;
    };

    const build = holdNextGit(f);
    native.options.onEvent({ type: 'compacted' });
    await within(build.caught, 3000, 'resend context build');
    const steered = c.send('steered during the resend');
    build.release();
    await within(steered, 3000, 'steered prompt');
    assert.deepEqual(order, ['context', 'steered during the resend']);
    gate.open();
    await turn;
  } finally {
    gate.open();
    await c.close();
  }
});

test('a turn that ends while the compaction resend builds its context releases the waiting prompt to the next turn', async () => {
  const f = await fixture(),
    c = f.coordinator,
    gate = new TurnGate();

  let held: ReturnType<typeof holdNextGit> | undefined;

  try {
    await c.send('remember-port');
    f.a.gate = gate;
    const turn = c.send('long turn');
    await within(gate.entered, 3000, 'turn start');
    held = holdNextGit(f);
    f.a.sessions.at(-1)!.options.onEvent({ type: 'compacted' });
    await within(held.caught, 3000, 'resend context build');
    const steered = c.send('sent while the context builds');
    gate.open();
    await turn;
    await within(steered, 10000, 'queued prompt');
    assert.equal(f.a.inputs.at(-1)!.prompt, 'sent while the context builds');
    assert.match(f.a.inputs.at(-1)!.context!, /Accepted shared memory/);
  } finally {
    held?.release();
    gate.open();
    await c.close();
  }
});

test('a compaction inside a turn resends once a refused steer is admitted after the compaction completes', async () => {
  const f = await fixture(),
    c = f.coordinator,
    gate = new TurnGate(),
    completed = Promise.withResolvers<TurnResult>();

  try {
    await c.send('remember-port');
    f.a.gate = gate;
    const parent = c.send('parent result');
    await within(gate.entered, 3000, 'turn start');
    f.a.replied = true;
    const native = f.a.sessions.at(-1)!;
    const refused = Promise.withResolvers<void>();
    native.session.compactDuringTurn = () => completed.promise;
    const steer = native.session.steer.bind(native.session);

    native.session.steer = async (prompt, options) => {
      const accepted = await steer(prompt, options);

      if (!accepted && options?.contextOnly) refused.resolve();

      return accepted;
    };

    // Claude refuses steering while its manual compaction runs
    f.a.refuseSteer = true;
    const compact = c.compact();
    native.options.onEvent({ type: 'compacted' });
    await within(refused.promise, 3000, 'refused context resend');
    assert.deepEqual(f.a.contextSteers, []);
    f.a.refuseSteer = false;
    completed.resolve({ status: 'completed', text: '' });
    assert.equal(await within(compact, 3000, 'busy compact'), true);
    await c['turns'].contextResent;
    assert.equal(f.a.contextSteers.length, 1);
    assert.match(f.a.contextSteers[0]!, /You are running inside Witch/);
    assert.match(f.a.contextSteers[0]!, /Use port 4567/);
    gate.open();
    await parent;
  } finally {
    completed.resolve({ status: 'interrupted', text: '' });
    gate.open();
    await c.close();
  }
});

for (const outcome of [
  'cancelled',
  'failed',
  'replaced then cancelled',
] as const) {
  test(`manual compaction ${outcome} holds queued input until explicit user action`, async () => {
    const f = await fixture();
    const gate = new TurnGate();

    try {
      await f.coordinator.send('remember-port');
      await f.coordinator.send('latest revision');
      const native = f.a.sessions.at(-1)!;

      if (outcome === 'replaced then cancelled') {
        const compact = native.session.compact.bind(native.session);

        native.session.compact = () => {
          native.options.onEvent({ type: 'compacted' });

          return compact();
        };
      }

      f.a.gate = gate;
      const compacting = f.coordinator.compact();
      await within(gate.entered, 3000, 'native compaction');
      assert.equal(f.coordinator.snapshot.phase, 'compacting');
      await f.coordinator.send('distinct queued input');

      if (outcome === 'failed') {
        f.a.failNext = true;
        gate.open();
      } else await f.coordinator.interrupt();

      await compacting;
      assert.equal(f.coordinator.snapshot.phase, 'idle');
      assert.deepEqual(f.coordinator.snapshot.queue, ['distinct queued input']);
      assert.equal(f.a.inputs.length, 2);
      assert.deepEqual(f.a.steers, []);

      if (outcome === 'replaced then cancelled')
        assert.equal(
          (await readRecord(f.root, f.coordinator.snapshot.conversation!.id))
            .sessions.a!.deliveredRevision,
          undefined,
        );

      f.a.gate = undefined;

      assert.deepEqual(
        f.coordinator.unqueue(f.coordinator.snapshot.conversation!.id, ''),
        ['distinct queued input'],
      );

      await f.coordinator.send('distinct queued input');
      assert.equal(f.a.inputs.length, 3);

      if (outcome === 'replaced then cancelled')
        assert.match(f.a.inputs.at(-1)!.context!, /Use port 4567/);

      assert.equal(
        f.a.inputs.at(-1)!.context?.includes('You are running inside Witch') ??
          false,
        outcome === 'replaced then cancelled',
      );
    } finally {
      gate.open();
      await f.coordinator.close();
    }
  });
}

for (const outcome of ['cancelled', 'failed'] as const) {
  test(`a ${outcome} compaction keeps hook memory pending for recovery`, async () => {
    const f = await fixture();
    const gate = new TurnGate();

    try {
      await f.coordinator.send('seed');
      const native = f.a.sessions.at(-1)!.session;
      const compact = native.compact.bind(native);

      native.compact = async () => {
        await writeFile(
          join(f.workspace().root, await f.note()),
          'Pending hook memory.',
        );

        return compact();
      };

      f.a.gate = gate;
      const compacting = f.coordinator.compact();
      await within(gate.entered, 3000, 'hook write');

      if (outcome === 'cancelled') await f.coordinator.interrupt();
      else {
        f.a.failNext = true;
        gate.open();
      }

      await compacting;
      assert.equal(f.coordinator.snapshot.recovery?.kind, 'pending');

      assert.match(
        f.coordinator.snapshot.recovery!.diff,
        /Pending hook memory/,
      );

      await f.coordinator.send('wait for recovery');
      assert.equal(f.a.inputs.length, 1);
      assert.deepEqual(f.coordinator.snapshot.queue, ['wait for recovery']);
      await assert.rejects(f.coordinator.compact(), /Resolve pending memory/);
    } finally {
      gate.open();
      await f.coordinator.close();
    }
  });
}

test('a successful compaction whose hook conflicts with accepted memory holds later input', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('remember:initial');
    const other = await f.outsider();
    const native = f.a.sessions.at(-1)!.session;
    const compact = native.compact.bind(native);

    native.compact = async () => {
      await writeFile(join(f.workspace().root, await f.notes()), 'hook edit');
      await writeFile(join(other.root, await f.notes()), 'accepted outside');
      await other.commit('outside edit');
      await other.publish();

      return compact();
    };

    await f.coordinator.compact();
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'conflict');
    await f.coordinator.send('held after conflict');
    assert.equal(f.a.inputs.length, 1);
    assert.deepEqual(f.coordinator.snapshot.queue, ['held after conflict']);
  } finally {
    await f.coordinator.close();
  }
});

test('manual compaction without native history sends nothing', async () => {
  const f = await unitFixture();

  try {
    f.a.sessions[0]!.session.info.hasHistory = false;
    await f.coordinator.compact();
    assert.deepEqual(f.a.compactions, []);
    assert.deepEqual(f.a.inputs, []);
    assert.equal(f.coordinator.snapshot.phase, 'idle');
    assert.equal(f.coordinator.snapshot.completedTurn, undefined);
  } finally {
    await f.coordinator.close();
  }
});

test('an interrupt from the no-history notice keeps hook memory pending for recovery', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('seed');
    f.a.sessions.at(-1)!.session.info.hasHistory = false;
    const begin = Workspace.prototype.begin;

    vi.spyOn(Workspace.prototype, 'begin').mockImplementation(async function (
      this: Workspace,
      ...args: Parameters<Workspace['begin']>
    ) {
      const result = await begin.apply(this, args);

      await writeFile(
        join(f.workspace().root, await f.note()),
        'Pending hook memory.',
      );

      return result;
    });

    const unsubscribe = f.coordinator.subscribe(() => {
      if (
        f.coordinator.snapshot.items.some(
          ({ text }) => text === 'No conversation history to compact',
        )
      ) {
        unsubscribe();
        void f.coordinator.interrupt();
      }
    });

    await f.coordinator.compact();
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'pending');
    assert.match(f.coordinator.snapshot.recovery!.diff, /Pending hook memory/);
  } finally {
    await f.coordinator.close();
  }
});

test('an interrupt before compaction delivery sends nothing', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('seed');
    const begin = Workspace.prototype.begin;

    vi.spyOn(Workspace.prototype, 'begin').mockImplementation(async function (
      this: Workspace,
      ...args: Parameters<Workspace['begin']>
    ) {
      const result = await begin.apply(this, args);
      await f.coordinator.interrupt();

      return result;
    });

    await f.coordinator.compact();
    assert.deepEqual(f.a.compactions, []);
    assert.equal(f.a.inputs.length, 1);
    assert.equal(f.coordinator.snapshot.phase, 'idle');
  } finally {
    await f.coordinator.close();
  }
});

test('compaction preserves the last ordinary-turn outcome', async () => {
  const f = await unitFixture();

  try {
    f.a.interruptNext = true;
    await f.coordinator.send('unfinished task');
    const id = f.coordinator.snapshot.conversation!.id;
    const previous = (await readRecord(f.root, id)).lastTurn;
    assert.equal(previous?.status, 'interrupted');
    await f.coordinator.compact();
    assert.equal(f.a.compactions.length, 1);
    assert.equal(f.a.inputs.length, 1);
    assert.deepEqual((await readRecord(f.root, id)).lastTurn, previous);
  } finally {
    await f.coordinator.close();
  }
});

test('compaction preserves active background records and pending handoff context', async () => {
  const f = await unitFixture();

  try {
    await f.coordinator.send('seed');
    await f.coordinator.selectModel({ agent: 'b', id: 'b-model' });
    const handoff = f.coordinator.snapshot.conversation!.handoff;
    assert.ok(handoff?.summary);
    const native = f.b.sessions.at(-1)!;

    native.options.onEvent({
      type: 'command',
      command: {
        id: 'brew',
        description: 'background',
        status: 'running',
        startedAt: 0,
      },
    });

    native.options.onEvent({
      type: 'subagent',
      subagent: {
        id: 'helper',
        name: 'helper',
        kind: 'worker',
        status: 'running',
      },
    });

    await f.coordinator.compact();
    assert.deepEqual(f.coordinator.snapshot.conversation!.handoff, handoff);
    assert.equal(f.coordinator.snapshot.backgroundCommands[0]!.id, 'brew');
    assert.equal(f.coordinator.snapshot.subagents[0]!.id, 'helper');
    await f.coordinator.send('continue handoff');
    assert.ok(f.b.inputs.at(-1)!.context!.includes(handoff.summary));
    assert.equal(f.coordinator.snapshot.conversation!.handoff, undefined);
  } finally {
    await f.coordinator.close();
  }
});

for (const [window, usage, compacted] of [
  [undefined, 79, false],
  [undefined, 80, true],
  [undefined, undefined, false],
  [200_000, 79, false],
  [200_000, 80, true],
  [200_000, 81, true],
  [1_000_000, 39.9, false],
  [1_000_000, 40, true],
  [1_000_000, 41, true],
  [1_000_000, undefined, false],
] as const) {
  test(`queued work at ${usage ?? 'unknown'} percent of ${window ?? 'unknown'} tokens makes one scheduling decision before delivery`, async () => {
    const f = await unitFixture();

    try {
      await f.coordinator.send('seed');
      const session = f.a.sessions[0]!.session;
      session.usage.contextWindow = window;
      session.contextUsage = async () => usage;
      const order: string[] = [];

      const compact = session.compact.bind(session),
        send = session.send.bind(session);

      session.compact = () => {
        order.push('compact');

        return compact();
      };

      session.send = (...args) => {
        order.push('send');

        return send(...args);
      };

      await f.coordinator.refreshModels();
      assert.deepEqual(order, []);
      await f.coordinator.send('next');
      assert.deepEqual(order, compacted ? ['compact', 'send'] : ['send']);
      assert.equal(f.a.inputs.length, 2);
      assert.equal(f.a.inputs[1]!.prompt, 'next');
    } finally {
      await f.coordinator.close();
    }
  });
}

test('automatic compaction awaits fresh usage and preserves original input when interrupted during the read', async () => {
  const f = await unitFixture();
  const read = Promise.withResolvers<number>();
  const entered = Promise.withResolvers<void>();

  try {
    await f.coordinator.send('seed');

    f.a.sessions[0]!.session.contextUsage = () => {
      entered.resolve();

      return read.promise;
    };

    const sending = f.coordinator.send('original');
    await within(entered.promise, 3000, 'fresh usage read');
    assert.equal(f.a.inputs.length, 1);
    assert.deepEqual(f.a.compactions, []);
    await f.coordinator.send('later');
    await f.coordinator.interrupt();
    read.resolve(80);
    await sending;
    assert.deepEqual(f.coordinator.snapshot.queue, ['original', 'later']);
    assert.equal(f.a.inputs.length, 1);
    assert.deepEqual(f.a.compactions, []);
  } finally {
    read.resolve(80);
    await f.coordinator.close();
  }
});

for (const outcome of ['cancelled', 'failed', 'completed'] as const) {
  test(`automatic compaction ${outcome} preserves delivery order for input received meanwhile`, async () => {
    const f = await unitFixture();
    const gate = new TurnGate();

    try {
      await f.coordinator.send('seed');
      f.a.sessions[0]!.session.contextUsage = async () => 80;
      f.a.gate = gate;
      const sending = f.coordinator.send('original');
      await within(gate.entered, 3000, 'automatic compaction');
      await f.coordinator.send('later');

      if (outcome === 'cancelled') await f.coordinator.interrupt();
      else {
        f.a.failNext = outcome === 'failed';
        gate.open();
      }

      await sending;

      if (outcome === 'completed') {
        assert.deepEqual(f.a.steers, ['later']);

        assert.deepEqual(
          f.a.inputs.slice(1).map((i) => i.prompt),
          ['original'],
        );

        assert.deepEqual(f.coordinator.snapshot.queue, []);
        assert.equal(f.a.compactions.length, 1);
      } else {
        assert.equal(f.a.inputs.length, 1);
        assert.deepEqual(f.coordinator.snapshot.queue, ['original', 'later']);
        assert.equal(f.a.compactions.length, 1);
        assert.deepEqual(f.a.steers, []);
      }
    } finally {
      gate.open();
      await f.coordinator.close();
    }
  });
}

test('automatic compaction does not deliver its batch over a memory publication conflict', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('remember:initial');

    const other = await f.outsider(),
      native = f.a.sessions[0]!.session;

    native.contextUsage = async () => 80;
    const compact = native.compact.bind(native);

    native.compact = async () => {
      await writeFile(join(f.workspace().root, await f.notes()), 'hook edit');
      await writeFile(join(other.root, await f.notes()), 'accepted outside');
      await other.commit('outside edit');
      await other.publish();

      return compact();
    };

    await f.coordinator.send('blocked batch');
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'conflict');
    assert.equal(f.a.inputs.length, 1);
    assert.deepEqual(f.coordinator.snapshot.queue, ['blocked batch']);
  } finally {
    await f.coordinator.close();
  }
});

for (const prompt of ['/review exact target', '!printf exact-command']) {
  test(`${prompt} compacts before its native delivery`, async () => {
    const f = await unitFixture(undefined, (a) => {
      a.skills = [{ name: 'review', description: 'Review' }];
    });

    try {
      await f.coordinator.send('seed');
      const native = f.a.sessions[0]!.session;
      native.contextUsage = async () => 80;

      const compact = native.compact.bind(native),
        shell = native.shell.bind(native),
        send = native.send.bind(native);

      const order: string[] = [];

      native.compact = () => {
        order.push('compact');

        return compact();
      };

      native.shell = (...args) => {
        order.push('shell');

        return shell(...args);
      };

      native.send = (...args) => {
        order.push('send');

        return send(...args);
      };

      await f.coordinator.send(prompt);

      assert.deepEqual(
        order,
        prompt.startsWith('!')
          ? ['compact', 'shell', 'send']
          : ['compact', 'send'],
      );

      assert.equal(f.a.inputs.length, 2);

      if (prompt.startsWith('!'))
        assert.deepEqual(f.a.shells, ['printf exact-command']);
      else
        assert.deepEqual(f.a.inputs.at(-1)!.skill, {
          name: 'review',
          args: 'exact target',
        });
    } finally {
      await f.coordinator.close();
    }
  });
}

test('a resumed native context sample schedules compaction and a model with no sample does not', async () => {
  const f = await unitFixture();

  try {
    await f.coordinator.send('seed');
    const id = f.a.sessions[0]!.session.info.id;
    await f.coordinator.close();
    f.a.connectUsage = { context: 80 };
    const reopened = await f.reopen();

    try {
      const reads = vi.spyOn(f.memory, 'scopePaths');
      await reopened.send('resumed');
      assert.deepEqual(f.a.compactions, [id]);
      // the compaction begins from the scope its turn read
      assert.equal(reads.mock.calls.length, 1);
      assert.equal(f.a.inputs.at(-1)!.session, id);
      const native = f.a.sessions.at(-1)!.session;
      const select = native.selectModel.bind(native);

      native.selectModel = async (...args) => {
        await select(...args);
        native.contextUsage = async () => undefined;
      };

      await reopened.selectModel({ agent: 'a', id: 'a-big' });
      await reopened.send('different model');
      assert.deepEqual(f.a.compactions, [id]);
      assert.equal(f.a.inputs.length, 3);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.coordinator.close();
  }
});

for (const interrupted of [false, true]) {
  test(`a command whose native history changes refreshes memory before its reply${interrupted ? ' and still honors interruption' : ''}`, async () => {
    const f = await fixture();

    try {
      await f.coordinator.send('remember-port');
      await f.coordinator.send('latest revision');

      const entry = f.a.sessions.at(-1)!,
        shell = entry.session.shell.bind(entry.session);

      entry.session.shell = async (...args) => {
        entry.options.onEvent({ type: 'compacted' });

        return shell(...args);
      };

      if (interrupted) {
        const snapshot = f.memory.snapshot.bind(f.memory);

        f.memory.snapshot = async (...args) => {
          await f.coordinator.interrupt();

          return snapshot(...args);
        };
      }

      await f.coordinator.send('!printf distinct-command');
      assert.deepEqual(f.a.shells, ['printf distinct-command']);
      assert.equal(f.a.inputs.length, interrupted ? 2 : 3);

      if (!interrupted) {
        assert.match(f.a.inputs.at(-1)!.context!, /Use port 4567/);

        assert.match(
          f.a.inputs.at(-1)!.context!,
          /You are running inside Witch/,
        );
      }

      assert.equal(f.coordinator.snapshot.phase, 'idle');
    } finally {
      await f.coordinator.close();
    }
  });
}

test('a delayed context resend and the prompt waiting for it cannot steer into a Codex continuation', async (t) => {
  const { coordinator: c, codex, f } = await balancing(t);
  await c.selectModel({ agent: 'codex', id: 'gpt-6.2-astra' });
  await c.send('first');
  const { session, options } = codex.sessions.at(-1)!;
  const gate = (codex.gate = new TurnGate());
  const send = vi.spyOn(session, 'send');
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const snapshot = f.memory.snapshot.bind(f.memory);

  try {
    const parent = c.send('long task');
    await gate.entered;
    const input = send.mock.calls[0]![1]!;
    await input.refreshContext!();

    vi.spyOn(f.memory, 'snapshot').mockImplementationOnce(async (...args) => {
      blocked.resolve();
      await release.promise;

      return snapshot(...args);
    });

    options.onEvent({ type: 'compacted' });
    await blocked.promise;
    const follow = c.send('next prompt');
    Object.assign(session, { steerGeneration: 1 });
    const recovery = input.recoverCompaction!();
    assert.equal(recovery.current(), true);
    const context = await recovery.build();
    assert.match(context!.text, /You are running inside Witch/);
    assert.doesNotMatch(context!.text, /Pending task context from|long task/);
    context!.written();
    await follow;
    assert.deepEqual(c.snapshot.queue, ['next prompt']);
    release.resolve();
    options.onEvent({ type: 'compacted' });
    await c['turns'].contextResent;
    assert.equal(codex.contextSteers.length, 1);
    gate.open();
    await parent;
    assert.deepEqual(codex.steers, []);

    assert.equal(
      codex.inputs.filter((i) => i.prompt === 'next prompt').length,
      1,
    );
  } finally {
    release.resolve();
    gate.open();
  }
});

test('an effort rollback preserves growth on this thread while fresh conversations keep the manual window', async (t) => {
  const { coordinator: c, codex } = await balancing(t);
  const choice = { agent: 'codex', id: 'gpt-6.2-astra' };
  await c.selectModel(choice);
  await c.send('first');
  const { session, options } = codex.sessions.at(-1)!;
  session.info.grownFor = choice.id;
  session.info.contextWindow = 'default';
  options.onEvent({ type: 'info', info: session.info });
  const host = c['runtimes']['host'];
  const saved = conversationRecordSchema.parse(host.conversation());
  assert.equal(saved.sessions.codex?.grownFor, choice.id);
  const change = vi.spyOn(session, 'selectModel');

  await assert.rejects(
    applyModel(
      host,
      session,
      { ...choice, automatic: true, effort: 'high' },
      false,
      () => !change.mock.calls.length,
    ),
    PhaseSuperseded,
  );

  assert.equal(change.mock.calls.length, 2);
  assert.deepEqual(change.mock.calls[1]!.slice(2), ['default', true]);
  const fresh = createConversation(saved.cwd, 'codex', saved);
  clearConversationContext(saved, session.info);

  for (const { sessions } of [fresh, saved]) {
    assert.equal(sessions.codex?.grownFor, undefined);
    assert.equal(sessions.codex?.contextWindow, 'default');
  }
});

test('a review retry checks its checkout after growth without parking the submitted report behind a shell command', async (t) => {
  const { coordinator: c, codex } = await balancing(t);
  await c.selectModel({ agent: 'codex', id: 'gpt-6.2-astra' });
  await c.send('seed');
  const { session } = codex.sessions.at(-1)!;
  let waiting = false;
  let checkedAfterSubmission = false;
  let checkedQueueAfterSubmission = false;
  const send = session.send.bind(session);

  vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, input) => {
    const result = await send(prompt, input);
    waiting = true;
    const recovery = input!.recoverCompaction!();
    assert.ok(recovery.current());
    const rebuilt = await recovery.build();
    assert.ok(rebuilt);
    assert.doesNotMatch(rebuilt.text, /unique review evidence/);
    rebuilt.written();

    return { ...result, status: 'interrupted' };
  });

  const attempt = await c['turns'].continueReview(
    {
      argument: 'file.ts',
      outcome: ['unique review evidence'],
      handoff: { kind: 'retry' },
    },
    {
      pending: () => false,
      inputWaiting: () => {
        if (waiting) checkedQueueAfterSubmission = true;

        return waiting;
      },
      refused: (reason) => assert.fail(reason),
      checkTip: async () => {
        if (waiting) checkedAfterSubmission = true;

        return undefined;
      },
    },
  );

  assert.equal(checkedAfterSubmission, true);
  assert.equal(checkedQueueAfterSubmission, false);
  assert.equal(attempt.recompose, undefined);

  assert.equal(
    codex.inputs.filter((i) =>
      i.familiarReports?.some((s) => s.includes('unique review evidence')),
    ).length,
    1,
  );
});

test('a superseded model switch restores the growth it cleared', async (t) => {
  const { coordinator: c, codex } = await balancing(t);
  await c.selectModel({ agent: 'codex', id: 'gpt-6.2-astra' });
  await c.send('seed');
  const { session } = codex.sessions.at(-1)!;
  session.info.grownFor = session.info.model;
  session.info.contextWindow = 'default';
  const select = session.selectModel.bind(session);

  const change = vi
    .spyOn(session, 'selectModel')
    .mockImplementationOnce(async (...args) => {
      await select(...args);
      session.info.grownFor = undefined;
    });

  await assert.rejects(
    applyModel(
      c['runtimes']['host'],
      session,
      { agent: 'codex', id: 'gpt-6-astra', automatic: true },
      false,
      () => !change.mock.calls.length,
    ),
    PhaseSuperseded,
  );

  assert.equal(change.mock.calls[0]![0], 'gpt-6-astra');
  assert.deepEqual(change.mock.calls[1]!.slice(2), ['default', true]);
  assert.equal(session.info.model, 'gpt-6.2-astra');
});

for (const kind of [
  'initial',
  'continuation',
  'retry',
  'typed through hold',
  'a receipt written during checkout',
] as const)
  test(`compaction recovery checks the feedback receipt for ${kind}`, async (t) => {
    const {
      coordinator: c,
      codex,
      cwd,
      claim,
      source,
    } = await setupFeedback(t);

    await c.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    await c.send('seed');
    const { session } = codex.sessions.at(-1)!;

    const review = {
      ...feedbackBatch(),
      owner: c.snapshot.conversation!.id,
      claim: claim.id,
      pullRequest: source.pullRequest,
      result: join(cwd, 'receipt.json'),
    };

    const send = session.send.bind(session);
    const typed = kind === 'typed through hold';
    const late = kind === 'a receipt written during checkout';
    const receipt = JSON.stringify({ batch: review.id, items: [] });
    let checked = false;

    vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, input) => {
      const result = await send(prompt, input);
      const recovery = input!.recoverCompaction!();
      assert.equal(await recovery.hasResult!(), false);

      if (!typed && !late) await writeFile(review.result, receipt);

      assert.equal(recovery.current(), true);
      assert.equal(await recovery.hasResult!(), !typed && !late);
      assert.equal(!!(await recovery.build()), typed);
      checked = true;

      return { ...result, status: 'failed' };
    });

    if (kind === 'initial') {
      const result = await c['turns'].handleFeedback(review);
      assert.equal(result?.status, 'failed');
      assert.equal(result?.inputUnsent, undefined);
    } else {
      if (typed) c['turns'].reports.hold(true);

      const attempt = await c['turns'].continueReview(
        {
          argument: 'file.ts',
          outcome: ['submitted evidence'],
          ...(kind === 'retry' && { handoff: { kind: 'retry' as const } }),
          ...(typed && { typed: true as const }),
        },
        {
          review,
          ...(typed && { throughHold: true as const }),
          checkTip: async (recovery) => {
            if (late && recovery) await writeFile(review.result, receipt);

            return undefined;
          },
          pending: () => false,
          inputWaiting: () => false,
          refused: (reason) => assert.fail(reason),
        },
      );

      assert.equal(attempt.recompose, undefined);
      assert.equal(attempt.result?.familiarReportDelivery, 'consumed');
    }

    assert.equal(checked, true);
  });

test('compaction recovery restores the task named only in the handoff', async (t) => {
  const { coordinator: c, codex } = await balancing(t);
  const task = 'Check the totals without changing the ledger.';
  await c.send(task);
  codex.failNext = true;
  await c.send('Moved');
  const { session, options } = codex.sessions.at(-1)!;
  const move = c.snapshot.conversation!.handoff!;
  assert.equal(move.contextSession, session.info.id);
  assert.ok(move.summary?.includes(task));
  const prompt = 'Continue the task described in the handoff.';
  const send = session.send.bind(session);
  let restored: string | undefined;

  vi.spyOn(session, 'send').mockImplementationOnce(async (text, input) => {
    const result = await send(text, input);
    options.onEvent({ type: 'compacted' });
    assert.equal(move.contextSession, undefined);
    const context = await input!.recoverCompaction!().build();
    restored = context?.text;
    context?.written();

    return result;
  });

  await c.send(prompt);
  assert.ok(restored);
  assert.equal(restored.split(task).length, 2);
  assert.ok(!restored.includes(prompt));
  assert.equal(codex.inputs.filter((i) => i.prompt === prompt).length, 1);
  assert.equal(c.snapshot.conversation!.handoff, undefined);
});

test('a submitted expansion recovers after committing fixes on its bound branch', async (t) => {
  const {
    coordinator: c,
    codex,
    cwd,
    claim,
    source,
    commit,
    at,
  } = await setupFeedback(t);

  await c.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
  await c.send('seed');
  const { session } = codex.sessions.at(-1)!;
  const { pullRequest } = source;

  const review = {
    ...feedbackBatch(),
    owner: c.snapshot.conversation!.id,
    claim: claim.id,
    pullRequest,
    result: join(cwd, 'receipt.json'),
  };

  await writeFile(join(cwd, 'file.ts'), 'corrected');

  const continuation = {
    argument: 'file.ts',
    outcome: ['expand the verification'],
    binding: { cwd, head: 'refs/heads/' + pullRequest.branch },
    expansion: {
      root: cwd,
      tip: pullRequest.commit,
      corrected: { 'file.ts': 'corrected' },
      discovery: {
        texts: { 'file.ts': 'original' },
        blockers: [],
        declined: [],
      },
    },
  };

  const send = session.send.bind(session);
  let restored: string | undefined;
  vi.spyOn(c.feedback, 'reviewBinding').mockReturnValue(review);

  vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, input) => {
    const result = await send(prompt, input);
    await commit('expanded correction');
    const context = await input!.recoverCompaction!().build();
    restored = context?.text;
    context?.written();

    return result;
  });

  const delivery = c['delivery'];
  delivery.parkReview(continuation);
  await delivery['continueReview'](continuation);
  assert.ok(restored);
  const check = dispatchCheck(continuation, cwd)!;
  assert.equal(await check(t.signal), 'the prepared review commit changed');
  await at('switch', '-c', 'elsewhere');
  assert.match((await check(t.signal, {}))!, /checkout left/);
  const unrelated = await at('commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
  await at('update-ref', continuation.binding.head, unrelated);
  await at('switch', pullRequest.branch);
  assert.equal(await check(t.signal, {}), 'the prepared review commit changed');
});

test('recovery accepts only checked final corrections with the same published refs', async (t) => {
  const { cwd, source, commit, at } = await setupFeedback(t);
  const { pullRequest } = source;
  const file = join(cwd, 'file.ts');
  await writeFile(file, 'original');
  const tip = await commit('verified');
  const base = pullRequest.commit;
  const batch = { ...feedbackBatch(), pullRequest };

  const continuation = {
    argument: 'file.ts',
    outcome: ['verified'],
    binding: { cwd, head: 'refs/heads/' + pullRequest.branch },
    verification: { tip, base, batch },
    correctionDigests: {
      'file.ts': createHash('sha256').update('checked').digest('hex'),
    },
  };

  const refs = vi
    .spyOn(github, 'readPublishedRefs')
    .mockResolvedValue({ pullRequest, baseCommit: base });

  const check = dispatchCheck(continuation, cwd)!;
  const recover = () => check(t.signal, {});
  await writeFile(file, 'checked');
  assert.equal(await check(t.signal), undefined);
  await commit('final correction');
  assert.equal(await check(t.signal), 'the prepared review commit changed');
  assert.equal(await recover(), undefined);
  assert.ok(!('handoff' in continuation));
  refs.mockResolvedValueOnce({ pullRequest, baseCommit: tip });
  assert.match((await recover())!, /published base changed/);

  refs.mockResolvedValueOnce({
    pullRequest: { ...pullRequest, commit: tip },
    baseCommit: base,
  });

  assert.match((await recover())!, /published pull request head changed/);
  await writeFile(file, 'unchecked');
  assert.match((await recover())!, /checked correction changed/);
  await writeFile(file, 'checked');
  await at('switch', '-c', 'other');
  assert.match((await recover())!, /checkout left/);
  await at('switch', pullRequest.branch);
  await writeFile(join(cwd, 'outside.ts'), 'unrelated change');
  await commit('outside the correction');
  assert.match((await recover())!, /outside the checked final correction/);
});

test('recovery restores merge notices and peer answer IDs after compaction', async (t) => {
  const { coordinator: c, codex, coordination } = await balancing(t);
  const { events } = coordination;
  await c.selectModel({ agent: 'codex', id: 'gpt-6.2-astra' });
  const from = c.snapshot.conversation!.id;
  const project = 'projects/fixture';
  const id = randomUUID();
  const observedAt = new Date().toISOString();

  vi.spyOn(events, 'mergeEvents').mockReturnValue([
    {
      id: 'merged-event',
      project,
      source: 'other',
      observedAt,
      recipients: [from],
      pullRequest: {
        ...feedbackBatch().pullRequest,
        state: 'MERGED',
        mergedAt: observedAt,
      },
    },
  ]);

  vi.spyOn(events, 'peerRequests').mockReturnValue([
    {
      id,
      project,
      from,
      to: 'other',
      claim: randomUUID(),
      reference: 'task:fixture',
      message: 'What changed?',
      askedAt: observedAt,
      answer: { message: 'peer answer body', answeredAt: observedAt },
    },
  ]);

  await c.send('seed');
  const { session, options } = codex.sessions.at(-1)!;
  const send = session.send.bind(session);
  let restored: string | undefined;

  vi.spyOn(session, 'send').mockImplementationOnce(async (prompt, input) => {
    const result = await send(prompt, input);
    assert.ok(!input?.context?.includes(id));
    assert.ok(!input?.context?.includes('merged-event'));
    options.onEvent({ type: 'compacted' });
    const context = await input!.recoverCompaction!().build();
    restored = context?.text;
    context?.written();

    return result;
  });

  await c.send('Resume this job');
  assert.ok(restored);
  assert.ok(restored.includes(id));
  assert.match(restored, /merged-event/);
  assert.doesNotMatch(restored, /peer answer body|Resume this job/);
});
