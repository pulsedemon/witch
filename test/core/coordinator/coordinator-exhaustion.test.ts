import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { AccountReading } from '../../../src/agents/types.js';
import { sessionStatus } from '../../../src/core/coordination/coordination-state.js';
import type { Coordinator } from '../../../src/core/coordinator.js';
import { callControl } from '../../../src/persistence/control.js';
import type { FixtureAgent } from '../../fixtures/agent.js';
import { holdConnect, TurnGate } from '../../fixtures/agent.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import {
  pauseDiscovery,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { passThrough } from '../../fixtures/git.js';
import { png } from '../../fixtures/png.js';
import { scratch } from '../../fixtures/scratch.js';
import { until, within } from '../../fixtures/within.js';
import { setup } from '../../fixtures/feedback-reviews.js';
import { notices } from '../../fixtures/coordinator.js';
import {
  continuation,
  exhaustion,
  models,
  reading,
} from '../../fixtures/coordinator-exhaustion.js';

/** sends `First`, which runs out of usage, with `Queued` waiting behind it. */
async function exhaustWithQueue(
  coordinator: Coordinator,
  claude: FixtureAgent,
) {
  const gate = new TurnGate();
  claude.gate = gate;
  claude.refuseSteer = true;
  claude.exhaust = (prompt) => prompt.includes('First');
  const sending = coordinator.send('First');
  await within(gate.entered, 2000, 'the exhausted turn');
  await coordinator.send('Queued');
  assert.deepEqual(coordinator.snapshot.queue, ['Queued']);

  return { gate, sending };
}

test('an exhausted turn continues in the same drain step on the newest comparable model of a runtime with room', async () => {
  const { coordinator, claude, codex, store } = await exhaustion();

  try {
    const id = coordinator.snapshot.conversation!.id;
    claude.exhaust = (prompt) => prompt.includes('Migrate the store');
    await coordinator.send('Migrate the store');
    assert.equal(claude.inputs.length, 1);

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation],
    );

    assert.match(codex.inputs[0]!.context!, /could not summarize/);
    assert.match(codex.inputs[0]!.context!, /User: Migrate the store/);
    const conversation = coordinator.snapshot.conversation!;
    assert.equal(conversation.agent, 'codex');
    assert.equal(conversation.sessions.codex!.model, 'gpt-6.1-astra');

    assert.ok(
      notices(coordinator).includes(
        'claude is out of usage. Continuing on codex · gpt-6.1-astra: codex 7D 40% has room',
      ),
    );

    assert.equal(conversation.id, id);
    await assert.rejects(store.claim(id), /open in another Witch instance/);
  } finally {
    await coordinator.close();
  }
});

/** a Claude labelled apart from its id, on Fable, whose exhausted turns report Fable's weekly limit without credits. */
function fableLimited(claude: FixtureAgent) {
  claude.label = 'Claude Code';
  claude.catalog.push(...models(['claude-fable-5-2']));

  claude.latest = async () => ({
    opus: 'claude-opus-5-5',
    sonnet: 'claude-sonnet-5-5',
    fable: 'claude-fable-5-2',
  });

  claude.exhaustLimit = {
    window: '7D',
    model: 'Fable',
    resetsAt: Math.floor(Date.now() / 1000) + 2 * 86_400 + 3 * 3600 + 1800,
    credits: 'out of credits',
  };
}

const fableUsedUp =
  "Claude Code's Fable 7D limit is used up (resets in 2d3h; credits unavailable: out of credits)";

test('a switch names the limit the source ran into', async () => {
  const { coordinator, claude } = await exhaustion(fableLimited);

  try {
    await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });
    claude.exhaust = (prompt) => prompt.includes('Migrate the store');
    await coordinator.send('Migrate the store');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');

    assert.ok(
      notices(coordinator).includes(
        `${fableUsedUp}. Continuing on codex · gpt-6.1-astra: codex 7D 40% has room`,
      ),
      notices(coordinator).join('\n'),
    );
  } finally {
    await coordinator.close();
  }
});

test('a blocked switch names the limit too', async () => {
  const { coordinator, claude } = await exhaustion((claude, codex) => {
    fableLimited(claude);
    codex.accountRead = reading(100);
  });

  try {
    await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });
    claude.exhaust = (prompt) => prompt.includes('Migrate the store');
    await coordinator.send('Migrate the store');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');

    assert.ok(
      notices(coordinator).includes(
        `${fableUsedUp} and no other runtime can continue: codex 7D 100% has no room. The conversation stays on Claude Code.`,
      ),
      notices(coordinator).join('\n'),
    );
  } finally {
    await coordinator.close();
  }
});

test('an exhausted turn whose source process died continues on another runtime', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    claude.exhaust = (prompt) => {
      if (!prompt.includes('Migrate the store')) return false;

      void claude.sessions.at(-1)!.session.close();

      return true;
    };

    await coordinator.send('Migrate the store');
    assert.equal(claude.sessions.at(-1)!.session.closed, true);

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation],
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(coordinator.snapshot.error, undefined);
  } finally {
    await coordinator.close();
  }
});

test("the continuation after an exhausted turn sends the saved images of that turn's prompt and accepted steers, not of earlier turns or unread steers", async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const gate = new TurnGate();

  try {
    const directory = await scratch('witch-exhaustion-image-');

    const paste = async (name: string) => {
      const path = join(directory, `${name}.png`);
      await writeFile(path, png(2, 2));

      return coordinator.paste(path, '')!;
    };

    await coordinator.send(`Earlier ${await paste('earlier')}`);
    const { session } = claude.sessions.at(-1)!;
    const send = session.send.bind(session);
    const unread = await paste('unread');

    vi.spyOn(session, 'send').mockImplementation(async (...args) => {
      const result = await send(...args);

      return result.exhausted
        ? { ...result, unread: [`Unread ${unread}`] }
        : result;
    });

    claude.gate = gate;
    claude.exhaust = (prompt) => prompt.includes('Describe');
    const sending = coordinator.send(`Describe ${await paste('prompt')}`);
    await within(gate.entered, 2000, 'the exhausted turn');
    await coordinator.send('Text only');
    await coordinator.send(`Also ${await paste('steer')}`);
    await coordinator.send(`Unread ${unread}`);
    gate.open();
    await sending;
    const prompt = claude.inputs.at(-1)!.images!;
    const [, steer] = claude.steerImages;
    assert.equal(prompt.length, 1);
    assert.equal(steer!.length, 1);

    assert.deepEqual(codex.inputs[0], {
      ...codex.inputs[0],
      prompt: continuation,
      images: [...prompt, ...steer!],
    });
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a prompt queued behind an exhausted turn runs on the destination after the continuation, never shown idle with its queue', async () => {
  const { coordinator, claude, codex } = await exhaustion((_, codex) => {
    // a macrotask in the forced read, so an await before the switching phase would be sampled
    codex.accountRead = async () => {
      await new Promise(setImmediate);

      return reading(40)();
    };
  });

  const samples: { phase: string; queued: number }[] = [];

  coordinator.subscribe(() =>
    setImmediate(() =>
      samples.push({
        phase: coordinator.snapshot.phase,
        queued: coordinator.snapshot.queue.length,
      }),
    ),
  );

  const { gate, sending } = await exhaustWithQueue(coordinator, claude);

  try {
    gate.open();
    await sending;

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'Queued'],
    );

    assert.ok(samples.some(({ phase }) => phase === 'switching'));

    assert.deepEqual(
      samples.filter(({ phase, queued }) => phase === 'idle' && queued),
      [],
    );
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('the status shows switching until the destination resumes the task, running while it does and idle once it settles', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const refreshing = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  const gate = new TurnGate();

  codex.accountRead = async () => {
    refreshing.resolve();
    await refreshed.promise;

    return reading(40)();
  };

  codex.gate = gate;

  try {
    claude.exhaust = (prompt) => prompt.includes('Migrate the store');
    const sending = coordinator.send('Migrate the store');
    await within(refreshing.promise, 2000, 'the forced refresh');
    assert.equal(sessionStatus(coordinator.snapshot), 'switching');
    refreshed.resolve();
    await within(gate.entered, 2000, 'the continuation');
    assert.equal(sessionStatus(coordinator.snapshot), 'running');
    gate.open();
    await sending;
    assert.equal(sessionStatus(coordinator.snapshot), 'idle');
  } finally {
    refreshed.resolve();
    gate.open();
    await coordinator.close();
  }
});

test('a continuation that fails without exhaustion keeps the queued prompt held', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const { gate, sending } = await exhaustWithQueue(coordinator, claude);

  try {
    codex.failNext = true;
    gate.open();
    await sending;
    assert.equal(codex.inputs.length, 1);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a prompt whose pre-turn compaction runs out of usage continues on the destination and reaches it once', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    claude.turnUsage = { context: 80 };
    await coordinator.send('Seed');
    claude.exhaustCompaction = true;
    await coordinator.send('Migrate the store');
    assert.equal(claude.compactions.length, 1);

    assert.deepEqual(
      claude.inputs.map(({ prompt }) => prompt),
      ['Seed'],
    );

    // Seed completed, so the handoff sends no continuation and the held prompt carries its context
    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      ['Migrate the store'],
    );

    assert.match(codex.inputs[0]!.context!, /could not summarize/);
    assert.match(codex.inputs[0]!.context!, /User: Seed/);
    assert.doesNotMatch(codex.inputs[0]!.context!, /User: Migrate the store/);
    assert.deepEqual(codex.compactions, []);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.deepEqual(coordinator.snapshot.queue, []);
    assert.ok(notices(coordinator).includes('Usage limit reached'));

    assert.ok(
      notices(coordinator).includes(
        'claude is out of usage. Continuing on codex · gpt-6.1-astra: codex 7D 40% has room',
      ),
    );
  } finally {
    await coordinator.close();
  }
});

test('a pre-turn compaction that fails without exhaustion stays on the source and returns the prompt to the composer', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    claude.turnUsage = { context: 80 };
    await coordinator.send('Seed');
    claude.failNext = true;
    await coordinator.send('Migrate the store');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.deepEqual(codex.inputs, []);

    assert.deepEqual(
      claude.inputs.map(({ prompt }) => prompt),
      ['Seed'],
    );

    assert.deepEqual(coordinator.snapshot.queue, ['Migrate the store']);
  } finally {
    await coordinator.close();
  }
});

test('a steered prompt the exhausted turn left unread reaches the destination once', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const gate = new TurnGate();

  try {
    const { session } = claude.sessions.at(-1)!;
    const send = session.send.bind(session);

    vi.spyOn(session, 'send').mockImplementation(async (...args) => {
      const result = await send(...args);

      return result.exhausted ? { ...result, unread: ['Steered'] } : result;
    });

    claude.gate = gate;
    claude.exhaust = (prompt) => prompt.includes('First');
    const sending = coordinator.send('First');
    await within(gate.entered, 2000, 'the exhausted turn');
    await coordinator.send('Steered');
    assert.deepEqual(claude.steers, ['Steered']);
    gate.open();
    await sending;

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'Steered'],
    );

    const sent = codex.inputs
      .flatMap(({ prompt, context }) => [prompt, context ?? ''])
      .join('\n');

    assert.equal(sent.split('Steered').length - 1, 1);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a /model switch whose summary fails leaves out a steered prompt the failed turn left unread', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const gate = new TurnGate();

  try {
    const { session } = claude.sessions.at(-1)!;
    const send = session.send.bind(session);

    vi.spyOn(session, 'send').mockImplementationOnce(async (...args) => ({
      ...(await send(...args)),
      status: 'failed',
      error: 'connection lost',
      unread: ['Steered'],
    }));

    claude.gate = gate;
    const sending = coordinator.send('First');
    await within(gate.entered, 2000, 'the failing turn');
    await coordinator.send('Steered');
    assert.deepEqual(claude.steers, ['Steered']);
    gate.open();
    await sending;
    assert.deepEqual(coordinator.snapshot.queue, ['Steered']);
    claude.exhaust = (prompt) => prompt.includes('handoff summary');
    await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    await until('the steered prompt on codex', () => codex.inputs.length === 2);

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'Steered'],
    );

    assert.match(codex.inputs[0]!.context!, /User: First/);

    const sent = codex.inputs
      .flatMap(({ prompt, context }) => [prompt, context ?? ''])
      .join('\n');

    assert.equal(sent.split('Steered').length - 1, 1);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a /model switch whose summary fails leaves out a queued prompt whose input was never written', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    await coordinator.send('Zero');
    const { session } = claude.sessions.at(-1)!;

    vi.spyOn(session, 'send').mockResolvedValueOnce({
      status: 'failed',
      text: '',
      error: 'write failed',
      inputUnsent: true,
    });

    await coordinator.send('First');
    assert.deepEqual(coordinator.snapshot.queue, ['First']);
    claude.exhaust = (prompt) => prompt.includes('handoff summary');
    await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    await until('the queued prompt on codex', () => codex.inputs.length === 2);

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'First'],
    );

    assert.match(codex.inputs[0]!.context!, /User: Zero/);
    assert.doesNotMatch(codex.inputs[0]!.context!, /User: First/);
  } finally {
    await coordinator.close();
  }
});

test('a destination at 100% with verified credits qualifies once a forced refresh renews its due reading', async () => {
  let funded = false;

  const { coordinator, claude, codex } = await exhaustion((_, codex) => {
    codex.accountRead = async () => {
      const observedAt = Date.now();

      return {
        limits: [{ window: '7D', percent: 100, observedAt }],
        ...(funded
          ? {
              funding: {
                kind: 'credits' as const,
                balance: '27',
                unlimited: false,
                available: true,
                observedAt,
              },
              creditAccess: { state: 'available' as const, observedAt },
            }
          : {}),
      };
    };
  });

  try {
    // the connect read left a due reading whose attempt is under 10 minutes old
    funded = true;
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(codex.accountReads.length, 2);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');

    assert.ok(
      notices(coordinator).includes(
        'claude is out of usage. Continuing on codex · gpt-6.1-astra: codex 7D 100%, 27 credits has usable credits',
      ),
    );

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation],
    );
  } finally {
    await coordinator.close();
  }
});

for (const [blocker, prepare, reason] of [
  [
    'a destination at 100% without credits',
    (codex: FixtureAgent) => (codex.accountRead = reading(100)),
    'codex 7D 100% has no room',
  ],
  [
    'a destination whose comparable model has spent its own window beside a weekly window with room',
    (codex: FixtureAgent) =>
      (codex.accountRead = async () => ({
        limits: [{ window: '7D', percent: 40, observedAt: Date.now() }],
        modelLimits: [
          {
            window: '7D',
            model: 'Astra',
            percent: 100,
            observedAt: Date.now(),
          },
        ],
      })),
    'codex 7D 40%, 7D Astra 100% has no room',
  ],
  [
    'an empty destination catalog',
    (codex: FixtureAgent) => codex.catalog.splice(0),
    'codex lists no models',
  ],
] as const)
  test(`${blocker} gets the blocker, returns the queue and delivers nothing to the source`, async () => {
    const { coordinator, claude, codex } = await exhaustion((_, codex) =>
      prepare(codex),
    );

    const { gate, sending } = await exhaustWithQueue(coordinator, claude);

    try {
      gate.open();
      await sending;

      assert.ok(
        notices(coordinator).includes(
          `claude is out of usage and no other runtime can continue: ${reason}. The conversation stays on claude.`,
        ),
      );

      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      assert.equal(coordinator.snapshot.phase, 'idle');
      assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
      assert.equal(claude.inputs.length, 1);
      assert.equal(codex.sessions.length, 0);
    } finally {
      gate.open();
      await coordinator.close();
    }
  });

test('a reading from before a runtime ran out does not qualify it', async () => {
  const before = Date.now() - 1000;

  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => ({
      limits: [{ window: '7D', percent: 10, observedAt: before }],
    });
  });

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).includes(
        'codex is out of usage and no other runtime can continue: claude has no reading since it ran out. The conversation stays on codex.',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(claude.inputs.length, 1);
  } finally {
    await coordinator.close();
  }
});

test('a runtime that ran out does not qualify on later readings that keep its credit balance', async () => {
  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => {
      const observedAt = Date.now();

      return {
        limits: [{ window: '7D', percent: 100, observedAt }],
        funding: {
          kind: 'credits',
          balance: '20.58',
          unlimited: false,
          available: true,
          observedAt,
        },
        creditAccess: { state: 'available', observedAt },
      };
    };
  });

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).some((text) =>
        /no other runtime can continue: claude .* has no room since it ran out\./.test(
          text,
        ),
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(claude.inputs.length, 1);
  } finally {
    await coordinator.close();
  }
});

test('a /model summary that runs out of usage also requires a later reading before switching back', async () => {
  const before = Date.now() - 1000;

  const { coordinator, claude, codex } = await exhaustion((claude) => {
    claude.accountRead = async () => ({
      limits: [{ window: '7D', percent: 10, observedAt: before }],
    });
  });

  try {
    await coordinator.send('First');
    claude.exhaust = (prompt) => prompt.includes('handoff summary');
    await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    codex.exhaust = (prompt) => prompt.includes('Second');
    await coordinator.send('Second');

    assert.ok(
      notices(coordinator).includes(
        'codex is out of usage and no other runtime can continue: claude has no reading since it ran out. The conversation stays on codex.',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
  } finally {
    await coordinator.close();
  }
});

async function conflictingRefusal(prepare?: Parameters<typeof exhaustion>[0]) {
  const f = await exhaustion(prepare);
  const other = f.memory.workspace(await scratch('witch-conflict-'), 'other');
  await other.ensureWorktree();
  const scope = await other.scope(f.coordinator.snapshot.conversation!.cwd);
  const file = join(other.root, scope.project, 'notes.md');
  await writeFile(file, 'base');
  await other.commit('base');
  await other.publish();
  f.claude.exhaust = (prompt) => prompt === 'remember:mine';

  f.claude.onSend = async (prompt) => {
    if (prompt !== 'remember:mine') return;

    await writeFile(file, 'theirs');
    await other.commit('theirs');
    await other.publish();
  };

  return f;
}

for (const alternate of [false, true]) {
  test(`a refused turn saves notes exactly once for the ${alternate ? 'destination' : 'resumed source'}`, async () => {
    const { coordinator, memory, claude, codex, store } = await exhaustion(
      (claude) => {
        claude.accountRead = reading(alternate ? 20 : 100);
      },
    );

    try {
      await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
      const { id, cwd } = coordinator.snapshot.conversation!;

      const record = async () =>
        (await store.records()).records.find((entry) => entry.id === id)!;

      let activity: string | undefined;

      codex.onSend = async (prompt) => {
        if (prompt === 'remember-port')
          activity = (await record()).activity!.id;
      };

      codex.exhaust = (prompt) => prompt === 'remember-port';
      await coordinator.send('remember-port');
      assert.equal(coordinator.snapshot.phase, 'idle');

      if (!alternate) {
        assert.equal((await record()).lastTurn!.status, 'failed');
        await coordinator.send('Continue');
      }

      assert.match(
        (alternate ? claude : codex).inputs.at(-1)!.context!,
        /Use port 4567/,
      );

      const scope = await memory.scopePaths(cwd);
      const path = `${scope.project}/MEMORY.md`;
      assert.equal(await memory.read('main', path), 'Use port 4567.');
      assert.equal((await memory.history('main', path)).length, 1);

      const body = await memory.git(memory.root, [
        'log',
        '-1',
        '--format=%B',
        'main',
        '--',
        path,
      ]);

      assert.equal(
        body.trim(),
        `chore(memory): save codex notes\n\nconversation: ${id}\nturn: ${activity}`,
      );
    } finally {
      await coordinator.close();
    }
  });
}

test('with conflicting memory, the switch runs once recovery settles, and a prompt sent during it reaches the destination', async () => {
  const { coordinator, claude, codex } = await conflictingRefusal();
  const gate = new TurnGate();

  try {
    await coordinator.send('remember:mine');
    assert.equal(coordinator.snapshot.recovery?.kind, 'conflict');
    assert.equal(codex.sessions.length, 0);
    codex.gate = gate;
    const recovering = coordinator.recoverMemory('discard');
    await within(gate.entered, 2000, 'the continuation');
    await coordinator.send('During');
    assert.deepEqual(coordinator.snapshot.queue, ['During']);
    gate.open();
    await recovering;

    await until('the prompt sent during the switch', () =>
      codex.inputs.some(({ prompt }) => prompt === 'During'),
    );

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation, 'During'],
    );

    assert.deepEqual(codex.steers, []);
    assert.equal(claude.inputs.length, 1);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a blocker after recovery returns the queue without delivering to the source', async () => {
  const { coordinator, claude, codex } = await conflictingRefusal(
    (_, codex) => {
      codex.accountRead = reading(100);
    },
  );

  try {
    await coordinator.send('remember:mine');
    await coordinator.send('Queued');
    await coordinator.recoverMemory('discard');

    assert.ok(
      notices(coordinator).includes(
        'claude is out of usage and no other runtime can continue: codex 7D 100% has no room. The conversation stays on claude.',
      ),
    );

    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
    assert.equal(claude.inputs.length, 1);
    assert.equal(codex.sessions.length, 0);
  } finally {
    await coordinator.close();
  }
});

test('a recovery that fails and stays in recovery does not switch, and the next one that settles does', async () => {
  const { coordinator, codex } = await conflictingRefusal();

  try {
    await coordinator.send('remember:mine');

    await assert.rejects(
      coordinator.recoverMemory('accept'),
      /Keep your memory changes/,
    );

    assert.equal(coordinator.snapshot.recovery?.kind, 'conflict');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.sessions.length, 0);
    await coordinator.recoverMemory('discard');
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation],
    );
  } finally {
    await coordinator.close();
  }
});

test('Escape while recovery applies stops the switch it was holding', async () => {
  const { coordinator, codex, hook } = await conflictingRefusal();

  try {
    await coordinator.send('remember:mine');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    hook.current = async (_, run) => {
      hook.current = passThrough;
      entered.resolve();
      await release.promise;

      return run();
    };

    const recovering = coordinator.recoverMemory('discard');
    await within(entered.promise, 2000, 'the recovery');
    await coordinator.interrupt();
    release.resolve();
    await recovering;
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.recovery, undefined);
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.sessions.length, 0);
  } finally {
    await coordinator.close();
  }
});

test('pending commands make the switch yield with a notice', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const gate = new TurnGate();

  try {
    claude.gate = gate;
    claude.exhaust = (prompt) => prompt.includes('First');
    const sending = coordinator.send('First');
    await within(gate.entered, 2000, 'the exhausted turn');
    const release = coordinator.holdPromptDelivery();
    gate.open();
    await sending;
    release();

    assert.ok(
      notices(coordinator).includes(
        "claude is out of usage. Witch won't switch while commands are pending.",
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.sessions.length, 0);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a settlement error stays shown and nothing switches', async () => {
  const { coordinator, claude, codex, memory, hook } = await exhaustion();

  try {
    claude.exhaust = (prompt) => {
      if (!prompt.includes('First')) return false;

      let unpublished = false;

      hook.current = async (command, run, { cwd }) => {
        // a commit the failed turn leaves behind gives settlement something to publish
        if (command[0] === 'status' && !unpublished) {
          unpublished = true;
          await memory.git(cwd, ['commit', '--allow-empty', '-qm', 'mine']);
        }

        if (command[0] !== 'merge-base') return run();

        hook.current = passThrough;

        throw new Error('memory is unreadable');
      };

      return true;
    };

    await coordinator.send('First');
    assert.match(coordinator.snapshot.error ?? '', /memory is unreadable/);
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.sessions.length, 0);
  } finally {
    await coordinator.close();
  }
});

test('a destination connect failure ends without activating, and the send resolves', async () => {
  const { coordinator, claude, codex } = await exhaustion((_, codex) => {
    codex.failConnect = true;
  });

  const { gate, sending } = await exhaustWithQueue(coordinator, claude);

  try {
    gate.open();
    await sending;
    assert.equal(coordinator.snapshot.error, 'Destination unavailable');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
    assert.equal(claude.inputs.length, 1);
    assert.equal(codex.inputs.length, 0);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('Escape during the forced refresh settles at once, returns the queue and does not switch', async () => {
  let armed = false;
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<AccountReading>();

  const { coordinator, claude, codex } = await exhaustion((_, codex) => {
    codex.accountRead = async () => {
      if (!armed) return reading(40)();

      entered.resolve();

      return held.promise;
    };
  });

  const { gate, sending } = await exhaustWithQueue(coordinator, claude);

  try {
    armed = true;
    gate.open();
    await within(entered.promise, 2000, 'the forced refresh');
    await coordinator.interrupt();
    await within(sending, 2000, 'the interrupted switch');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
    assert.equal(codex.sessions.length, 0);
  } finally {
    held.resolve({ limits: [] });
    gate.open();
    await coordinator.close();
  }
});

test('after a restart before activation, the next exhausted prompt switches once', async () => {
  const { coordinator, claude, codex, reopen } = await exhaustion();
  const connecting = Promise.withResolvers<void>();
  let restarted: Coordinator | undefined;

  try {
    codex.beforeConnect = holdConnect(connecting, undefined, {
      onAbort: 'resolve',
    });

    claude.exhaust = (prompt) => /First|Second/.test(prompt);
    const sending = coordinator.send('First');
    await within(connecting.promise, 2000, 'the destination connect');
    await coordinator.close();
    await sending;
    codex.beforeConnect = undefined;
    restarted = await reopen();
    assert.equal(restarted.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.inputs.length, 0);
    await restarted.send('Second');
    assert.equal(restarted.snapshot.conversation!.agent, 'codex');

    assert.deepEqual(
      codex.inputs.map(({ prompt }) => prompt),
      [continuation],
    );

    assert.equal(
      notices(restarted).filter((text) => text.includes('Continuing on'))
        .length,
      1,
    );
  } finally {
    await coordinator.close();
    await restarted?.close();
  }
});

test('the destination running out during the continuation stops at one hop, and a later send can switch again', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    codex.exhaust = (prompt) => /Continue the task|Later/.test(prompt);
    await coordinator.send('First');

    assert.ok(
      notices(coordinator).includes(
        'codex is also out of usage. The conversation stays on codex.',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(claude.inputs.length, 1);
    await coordinator.send('Later');

    assert.ok(
      notices(coordinator).includes(
        'codex is out of usage. Continuing on claude · Opus 5.5: claude 7D 10% has room',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(claude.inputs.at(-1)!.prompt, continuation);
  } finally {
    await coordinator.close();
  }
});

test('the destination running out during a continuation started by recovery stops at one hop', async () => {
  const { coordinator, claude, codex } = await conflictingRefusal();

  try {
    codex.exhaust = (prompt) => prompt.includes('Continue the task');
    await coordinator.send('remember:mine');
    await coordinator.recoverMemory('keep');

    assert.ok(
      notices(coordinator).includes(
        'codex is also out of usage. The conversation stays on codex.',
      ),
    );

    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.equal(claude.inputs.length, 1);
  } finally {
    await coordinator.close();
  }
});

const outOfUsage = (coordinator: Coordinator) =>
  notices(coordinator).filter((text) => text.includes('out of usage'));

test('an exhausted answer turn does not switch', async (t) => {
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const asker = await f.start('A');
  const owner = await f.start('B');
  const claimed = await owner.claim('task:b-work', 'b work');

  if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

  owner.a.exhaust = () => true;

  await callControl(await asker.binding(), {
    kind: 'ask',
    claim: claimed.claim.id,
    message: 'Which port?',
  });

  await owner.coordination.context();

  await until(
    'the answer turn',
    () =>
      owner.a.inputs.some(({ author }) => author === 'witch') &&
      owner.coordinator.snapshot.phase === 'idle' &&
      !owner.coordinator.snapshot.answering,
  );

  assert.deepEqual(outOfUsage(owner.coordinator), []);
  assert.equal(owner.coordinator.snapshot.conversation!.agent, 'a');
  assert.equal(owner.b.sessions.length, 0);
});

test('an exhausted review-feedback turn does not switch', async (t) => {
  const { a: client, source } = await setup(t);
  const { coordinator, a, b } = client;
  a.exhaust = () => true;
  await coordinator.feedback.observe(structuredClone(source));

  await until(
    'the review turn',
    () =>
      a.inputs.some(({ author }) => author === 'witch') &&
      coordinator.snapshot.phase === 'idle' &&
      !coordinator.snapshot.reviewing,
  );

  assert.deepEqual(outOfUsage(coordinator), []);
  assert.equal(coordinator.snapshot.conversation!.agent, 'a');
  assert.equal(b.sessions.length, 0);
});

test('a later native writer leaves mixed refusal notes manual after reopening', async () => {
  const { coordinator, claude, memory, hook, reopen } = await exhaustion();
  const { onEvent, memoryDirectories } = claude.sessions.at(-1)!.options;
  let restarted: Coordinator | undefined;

  try {
    claude.exhaust = (prompt) => prompt === 'remember-port';

    hook.current = async (args, run) => {
      const result = await run();

      if (args[0] === 'add') {
        hook.current = passThrough;
        onEvent({ type: 'running', running: true });

        await writeFile(
          join(memoryDirectories[1]!, 'later.md'),
          'a separate writer',
        );

        onEvent({ type: 'running', running: false });
      }

      return result;
    };

    await coordinator.send('remember-port');
    assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
    await coordinator.close();
    restarted = await reopen();
    assert.match(restarted.snapshot.recovery!.diff, /a separate writer/);

    const path = (await memory.scopePaths(restarted.snapshot.conversation!.cwd))
      .project;

    assert.match(restarted.snapshot.recovery!.diff, /Use port 4567/);
    assert.equal((await memory.history('main', `${path}/MEMORY.md`)).length, 0);
    await restarted.recoverMemory('accept');

    assert.equal(
      await memory.read('main', `${path}/MEMORY.md`),
      'Use port 4567.',
    );

    assert.equal(
      await memory.read('main', `${path}/later.md`),
      'a separate writer',
    );

    const body = await memory.git(memory.root, [
      'log',
      '-1',
      '--format=%B',
      'main',
    ]);

    assert.match(
      body,
      /recover manual changes\n\nconversation: manual\nturn: manual/,
    );
  } finally {
    await (restarted ?? coordinator).close();
  }
});

test('a handoff continuation keeps its refused notes pending', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    claude.exhaust = (prompt) => prompt === 'First';

    codex.onSend = async (prompt) => {
      if (prompt !== continuation) return;

      await writeFile(
        join(codex.sessions.at(-1)!.options.memoryDirectories[1]!, 'later.md'),
        'continuation only',
      );
    };

    codex.exhaust = (prompt) => prompt === continuation;
    await coordinator.send('First');
    assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
    assert.match(coordinator.snapshot.recovery!.diff, /continuation only/);
  } finally {
    await coordinator.close();
  }
});

for (const laterWriter of ['none', 'live', 'after crash'] as const)
  test(`accepting a vetoed refusal attributes it to ${laterWriter === 'none' ? 'the original turn' : `manual (${laterWriter})`}`, async () => {
    const { coordinator, claude, memory, hook, reopen, store } =
      await exhaustion();

    const { onEvent, memoryDirectories } = claude.sessions.at(-1)!.options;
    let current = coordinator;

    try {
      const { id, cwd } = coordinator.snapshot.conversation!;
      const path = (await memory.scopePaths(cwd)).project;
      let original: string | undefined;

      claude.onSend = async () => {
        original = (await store.records()).records.find(
          (record) => record.id === id,
        )!.activity!.id;
      };

      claude.exhaust = (prompt) => prompt === 'remember-port';

      hook.current = async (args, run) => {
        const result = await run();

        if (args[0] === 'add') {
          hook.current = passThrough;
          await coordinator.interrupt();
        }

        return result;
      };

      await coordinator.send('remember-port');
      assert.equal(coordinator.snapshot.recovery?.kind, 'pending');

      if (laterWriter === 'after crash') {
        await coordinator.close();

        // the writer changed the worktree before its attribution invalidation reached disk
        await writeFile(
          join(memoryDirectories[1]!, 'later.md'),
          'unrecorded writer',
        );

        current = await reopen();
      } else if (laterWriter === 'live') {
        onEvent({ type: 'running', running: true });

        await writeFile(
          join(memoryDirectories[1]!, 'later.md'),
          'a separate writer',
        );

        onEvent({ type: 'running', running: false });
      }

      if (laterWriter === 'none') {
        await coordinator.close();
        current = await reopen();
      }

      await current.recoverMemory('accept');

      assert.equal(
        await memory.read('main', `${path}/MEMORY.md`),
        'Use port 4567.',
      );

      if (laterWriter !== 'none')
        assert.equal(
          await memory.read('main', `${path}/later.md`),
          laterWriter === 'live' ? 'a separate writer' : 'unrecorded writer',
        );

      assert.equal(current.snapshot.phase, 'idle');

      const body = await memory.git(memory.root, [
        'log',
        '-1',
        '--format=%B',
        'main',
      ]);

      if (laterWriter !== 'none')
        assert.match(
          body,
          /recover manual changes\n\nconversation: manual\nturn: manual/,
        );
      else
        assert.equal(
          body.trim(),
          `chore(memory): recover claude changes\n\nconversation: ${id}\nturn: ${original}`,
        );
    } finally {
      await current.close();
    }
  });

for (const moment of [
  'captured tree',
  'source disconnect',
  'clean refusal disconnect',
] as const)
  test(`a write during ${moment} resumes once after recovery`, async () => {
    const { coordinator, claude, codex, memory, hook } = await exhaustion();
    const { onEvent, memoryDirectories } = claude.sessions.at(-1)!.options;

    const later = async () => {
      onEvent({ type: 'running', running: true });
      await writeFile(join(memoryDirectories[1]!, 'later.md'), 'late writer');
      onEvent({ type: 'running', running: false });
    };

    try {
      claude.exhaust = () => true;

      if (moment === 'captured tree') {
        hook.current = async (args, run) => {
          const result = await run();

          if (args[0] === 'write-tree') {
            hook.current = passThrough;
            await later();
          }

          return result;
        };
      } else {
        const session = claude.sessions.at(-1)!.session;
        const close = session.close.bind(session);

        vi.spyOn(session, 'close').mockImplementationOnce(async (opts) => {
          await later();
          await close(opts);
        });
      }

      await coordinator.send(
        moment === 'clean refusal disconnect' ? 'no edits' : 'remember-port',
      );

      assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
      assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
      assert.match(coordinator.snapshot.recovery!.diff, /late writer/);
      assert.doesNotMatch(coordinator.snapshot.recovery!.diff, /Use port 4567/);
      assert.equal(codex.inputs.length, 0);
      await coordinator.recoverMemory('accept');

      assert.deepEqual(
        codex.inputs.map((input) => input.prompt),
        [continuation],
      );

      if (moment === 'clean refusal disconnect') return;

      assert.match(codex.inputs[0]!.context!, /Use port 4567/);

      const log = await memory.git(memory.root, [
        'log',
        '-2',
        '--format=%s',
        'main',
      ]);

      assert.equal(
        log.trim(),
        'chore(memory): recover manual changes\nchore(memory): save claude notes',
      );
    } finally {
      await coordinator.close();
    }
  });

for (const cause of [
  'earlier brew',
  'reported brew',
  'unread input',
  'mixed memory',
] as const)
  test(`${cause} leaves notes pending on a refused user turn`, async () => {
    const { coordinator, claude } = await exhaustion();

    try {
      const { session, options } = claude.sessions.at(-1)!;

      if (cause === 'earlier brew')
        Object.defineProperty(session, 'backgroundActive', { value: true });

      if (cause === 'reported brew')
        options.onEvent({
          type: 'command',
          command: {
            id: 'earlier',
            status: 'running',
            description: 'background write',
          },
        });

      vi.spyOn(session, 'send').mockImplementationOnce(async () => {
        await writeFile(
          join(options.memoryDirectories[1]!, 'later.md'),
          'unowned',
        );

        return {
          status: 'failed',
          text: '',
          exhausted: true,
          ...(cause === 'unread input' && { inputUnread: true }),
          ...(cause === 'mixed memory' && { mixedMemory: true }),
        };
      });

      await coordinator.send('first');
      assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
      assert.match(coordinator.snapshot.recovery!.diff, /unowned/);
    } finally {
      await coordinator.close();
    }
  });

test('a snapshot failure retains the refused turn as the unfinished task', async () => {
  const { coordinator, claude, store, hook } = await exhaustion();

  try {
    await coordinator.send('Earlier success');
    const id = coordinator.snapshot.conversation!.id;

    const record = async () =>
      (await store.records()).records.find((entry) => entry.id === id)!;

    const previous = (await record()).lastTurn!.id;
    claude.exhaust = (prompt) => prompt === 'remember-port';

    hook.current = async (args, run) => {
      if (args[0] === 'write-tree') {
        hook.current = passThrough;

        throw new Error('capture failed');
      }

      return run();
    };

    await coordinator.send('remember-port');
    assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
    const last = (await record()).lastTurn!;
    assert.equal(last.status, 'failed');
    assert.notEqual(last.id, previous);
  } finally {
    await coordinator.close();
  }
});
