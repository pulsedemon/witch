import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { Coordinator } from '../../../src/core/coordinator.js';
import type { Refusal } from '../../../src/errors.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { ConversationStore } from '../../../src/persistence/store.js';
import { TurnGate, holdConnect } from '../../fixtures/agent.js';
import {
  unitFixture,
  holdSettlement,
  readRecord,
  savedModelNotices,
} from '../../fixtures/coordinator.js';
import { harness } from '../../fixtures/review-harness.js';
import { coordinationFixture } from '../../fixtures/coordination.js';
import { exhaustion } from '../../fixtures/coordinator-exhaustion.js';
import { png } from '../../fixtures/png.js';
import { until, within } from '../../fixtures/within.js';

test('a same-runtime model choice made while a finished turn settles waits and applies once', async () => {
  const { coordinator, a, store } = await unitFixture();
  const gate = new TurnGate();
  const { session } = a.sessions.at(-1)!;
  const settlement = holdSettlement(session);
  const sent: [string, string][] = [];
  const send = session.send.bind(session);

  session.send = (prompt, ...rest) => {
    sent.push([prompt, session.info.model]);

    return send(prompt, ...rest);
  };

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 'the gated turn');
    a.replied = true;
    // the picker opens while the familiar holds the reply open
    assert.equal(await coordinator.refreshModels(), true);
    const release = coordinator.holdPromptDelivery();
    const before = a.selections.length;
    gate.open();
    await within(settlement.entered, 'the post-turn save');
    assert.equal(coordinator.snapshot.phase, 'running');
    assert.equal(session.replied, false);

    const outcome = coordinator
      .selectModel({ agent: 'a', id: 'a-big', effort: 'high' })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await coordinator.send('/after');

    await until(
      'the model choice waiting',
      () => coordinator.snapshot.pendingModel !== undefined,
    );

    assert.deepEqual(a.selections.slice(before), []);
    assert.deepEqual(coordinator.snapshot.queue, ['/after']);
    settlement.release();
    assert.equal(await within(outcome, 'the model choice'), undefined);
    assert.deepEqual(a.selections.slice(before), [['a-big', 'high']]);
    assert.equal(coordinator.snapshot.conversation!.sessions.a!.model, 'a-big');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(coordinator.snapshot.queue, ['/after']);
    release();

    await until('the queued turn', () =>
      sent.some(([prompt]) => prompt === '/after'),
    );

    assert.deepEqual(
      sent.find(([prompt]) => prompt === '/after'),
      ['/after', 'a-big'],
    );

    await within(sending, 'the turn');
    const { id } = coordinator.snapshot.conversation!;
    await coordinator.close();

    assert.deepEqual(await savedModelNotices(store, id), [
      'Model choice: a · a-big high, waits for running work',
      'Model applied: a · a-big high',
    ]);
  } finally {
    settlement.restore();
    gate.open();
    await coordinator.close();
  }
});

for (const outcome of [
  'interrupt',
  'queued interrupt',
  'close',
  'failure',
] as const)
  test(`a model choice waiting on a finished turn lapses after ${outcome}`, async () => {
    const { coordinator, a, root, store } = await unitFixture();
    const gate = new TurnGate();
    const { session } = a.sessions.at(-1)!;
    const settlement = holdSettlement(session);
    const sent: [string, string][] = [];
    const send = session.send.bind(session);

    session.send = (prompt, ...rest) => {
      sent.push([prompt, session.info.model]);

      return send(prompt, ...rest);
    };

    try {
      const id = coordinator.snapshot.conversation!.id;
      a.gate = gate;
      const sending = coordinator.send('Start');
      await within(gate.entered, 'the gated turn');

      const release =
        outcome === 'queued interrupt'
          ? coordinator.holdPromptDelivery()
          : undefined;

      const before = a.selections.length;
      gate.open();
      await within(settlement.entered, 'the post-turn save');
      assert.equal(coordinator.snapshot.phase, 'running');
      assert.equal(session.replied, false);
      let refusal: unknown;

      const lapsed = assert.rejects(
        coordinator
          .selectModel({ agent: 'a', id: 'a-big' })
          .catch((error: unknown) => {
            refusal = error;

            throw error;
          }),
        { message: 'Model change canceled' },
      );

      if (outcome === 'interrupt' || outcome === 'queued interrupt') {
        if (release) await coordinator.send('/queued');

        await coordinator.interrupt();
        // Escape releases the batch's hold after interrupting
        release?.();
        settlement.release();
      } else if (outcome === 'close') {
        const closing = coordinator.close();
        settlement.release();
        await closing;
      } else settlement.fail(new Error('disk full'));

      await within(lapsed, 'the lapsed choice');

      // the picker reports a rejected choice; the saved row already says why. an error phase or close reports nothing either way
      if (outcome === 'interrupt' || outcome === 'queued interrupt') {
        coordinator.report(refusal);

        assert.equal(
          coordinator.snapshot.items.some(
            ({ kind, text }) =>
              kind === 'notice' && text === 'Model change canceled',
          ),
          false,
        );
      }

      // close drops the saved row, so the refusal stays for the transient notice
      if (outcome === 'close')
        assert.equal((refusal as Refusal).reported, false);

      await within(sending, 'the turn');

      if (release)
        await until('the queued turn', () =>
          sent.some(([prompt]) => prompt === '/queued'),
        );

      assert.equal(a.selections.length, before);

      if (outcome === 'failure')
        assert.equal(coordinator.snapshot.error, 'disk full');

      if (release)
        assert.deepEqual(
          sent.find(([prompt]) => prompt === '/queued'),
          ['/queued', 'a-model'],
        );

      await coordinator.close();
      assert.equal((await readRecord(root, id)).sessions.a!.model, 'a-model');

      assert.deepEqual(await savedModelNotices(store, id), [
        'Model choice: a · a-big, waits for running work',
        ...(outcome === 'close'
          ? []
          : [
              outcome === 'failure'
                ? 'Model choice canceled: the work it waited for failed'
                : 'Model choice canceled: the work it waited for stopped',
            ]),
      ]);
    } finally {
      settlement.restore();
      gate.open();
      await coordinator.close();
    }
  });

for (const interrupted of [false, true])
  test(`a picker with no listed models ${interrupted ? 'lapses after a startup interrupt' : 'waits for startup and refreshes'}`, async () => {
    const f = await unitFixture();
    await f.coordinator.close();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.a.beforeConnect = holdConnect(entered, release);

    const coordinator = new Coordinator(f.store, f.memory, [
      { adapter: f.a, executable: 'a' },
      { adapter: f.b, executable: 'b' },
    ]);

    const starting = coordinator.initialize(f.project);

    try {
      await within(entered.promise, 2000, 'the held startup');
      assert.deepEqual(coordinator.snapshot.models, []);
      const refreshing = coordinator.refreshModels();

      if (interrupted) await coordinator.interrupt();

      release.resolve();
      await within(starting, 3000, 'startup settlement');

      assert.equal(
        await within(refreshing, 2000, 'the picker refresh'),
        !interrupted,
      );

      if (!interrupted)
        assert.ok(coordinator.snapshot.models.some(({ id }) => id === 'a-big'));
    } finally {
      release.resolve();
      await starting.catch(() => {});
      await coordinator.close();
    }
  });

test('a model choice made after a stop waits for its settlement and applies once', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();
  const session = a.sessions.at(-1)!.session;
  const settlement = holdSettlement(session);

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    await coordinator.interrupt();
    await within(settlement.entered, 2000, 'the stopped turn settlement');
    const before = a.selections.length;
    const choice = coordinator.selectModel({ agent: 'a', id: 'a-big' });

    assert.deepEqual(coordinator.snapshot.pendingModel, {
      agent: 'a',
      id: 'a-big',
    });

    assert.equal(a.selections.length, before);
    settlement.release();
    await within(choice, 2000, 'the model choice');
    assert.deepEqual(a.selections.slice(before), [['a-big', undefined]]);
    assert.equal(session.info.model, 'a-big');
    await within(sending, 2000, 'the stopped turn');
  } finally {
    settlement.restore();
    gate.open();
    await coordinator.close();
  }
});

test('an idle same-runtime model choice keeps its applied row when the settlement after it fails', async () => {
  const { coordinator, root, store } = await unitFixture();
  const { id } = coordinator.snapshot.conversation!;
  const flush = ConversationStore.prototype.flush;
  let failed = false;

  // only settlement flushes once the choice is saved; the apply's own save doesn't
  ConversationStore.prototype.flush = function () {
    if (
      failed ||
      coordinator.snapshot.conversation?.sessions.a?.model !== 'a-big'
    )
      return flush.call(this);

    failed = true;

    return Promise.reject(new Error('disk full'));
  };

  try {
    await assert.rejects(coordinator.selectModel({ agent: 'a', id: 'a-big' }), {
      message: 'Restart Witch: disk full',
    });

    assert.equal(coordinator.snapshot.error, 'Restart Witch: disk full');
    await coordinator.close();
    assert.equal((await readRecord(root, id)).sessions.a!.model, 'a-big');

    assert.deepEqual(await savedModelNotices(store, id), [
      'Model choice: a · a-big',
      'Model applied: a · a-big',
    ]);
  } finally {
    ConversationStore.prototype.flush = flush;
    await coordinator.close();
  }
});

/** replaces the conversation's record file with a directory, so every later record save fails as a full disk would. */
async function breakRecordSaves(root: string, id: string): Promise<string> {
  const file = join(root, 'state', 'conversations', id, 'state.json');
  await rm(file);
  await mkdir(join(file, 'blocked'), { recursive: true });

  return file;
}

function modelNotices(coordinator: Coordinator): string[] {
  return coordinator.snapshot.items.flatMap((item) =>
    item.kind === 'notice' && item.text.startsWith('Model') ? [item.text] : [],
  );
}

test('a live session that takes a model choice shows it applied when saving it fails', async () => {
  const { coordinator, a, root } = await unitFixture();
  const { id } = coordinator.snapshot.conversation!;
  const { session } = a.sessions.at(-1)!;
  const file = await breakRecordSaves(root, id);

  try {
    await assert.rejects(coordinator.selectModel({ agent: 'a', id: 'a-big' }));
    assert.equal(session.info.model, 'a-big');
    assert.equal(coordinator.snapshot.native?.model, 'a-big');
    assert.equal(coordinator.snapshot.conversation!.sessions.a!.model, 'a-big');
    assert.equal(coordinator.snapshot.phase, 'error');

    assert.deepEqual(modelNotices(coordinator), [
      'Model choice: a · a-big',
      'Model applied: a · a-big',
    ]);
  } finally {
    await rm(file, { recursive: true });
    await coordinator.close().catch(() => {});
  }
});

test('a session started for a model choice rolls it back when saving it fails', async () => {
  const { coordinator, a } = await unitFixture();
  const original = a.sessions.at(-1)!.session;
  await original.close();
  const before = coordinator.snapshot.conversation!.sessions.a!.model;
  const failure = new Error('cannot save applied model');
  const files = coordinator['files']!;
  const save = files.save.bind(files);

  files.save = async (record) => {
    if (
      a.selections.at(-1)?.[0] === 'a-big' &&
      record.sessions.a?.model === 'a-big'
    )
      throw failure;

    await save(record);
  };

  try {
    await assert.rejects(
      coordinator.selectModel({ agent: 'a', id: 'a-big' }),
      (error) => error === failure,
    );

    const replacement = a.sessions.at(-1)!.session;
    assert.notEqual(replacement, original);
    assert.equal(replacement.info.model, 'a-big');
    assert.equal(replacement.closed, true);
    assert.notEqual(before, 'a-big');
    assert.equal(coordinator.snapshot.conversation!.sessions.a!.model, before);

    assert.deepEqual(modelNotices(coordinator), [
      'Model choice: a · a-big',
      `Model choice canceled: ${failure.message}`,
    ]);
  } finally {
    files.save = save;
    await coordinator.close();
  }
});

test('a model choice after Escape waits for the interrupt response even after the turn settled', async () => {
  const { coordinator, a } = await unitFixture();
  const session = a.sessions[0]!.session;
  const gate = new TurnGate();
  const stopGate = Promise.withResolvers<void>();
  const modelGate = Promise.withResolvers<void>();
  const modelEntered = Promise.withResolvers<void>();
  const interrupt = session.interrupt.bind(session);
  const select = session.selectModel.bind(session);
  let entered = false;
  let sending: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let selecting: Promise<void> | undefined;

  session.interrupt = async (...args) => {
    await interrupt(...args);
    await stopGate.promise;
  };

  session.selectModel = async (...args) => {
    entered = true;
    modelEntered.resolve();
    await modelGate.promise;
    await select(...args);
  };

  try {
    a.gate = gate;
    sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    stopping = coordinator.interrupt();

    await within(
      sending,
      2000,
      'turn settlement before the interrupt response',
    );

    assert.equal(coordinator.snapshot.phase, 'idle');
    selecting = coordinator.selectModel({ agent: 'a', id: 'a-big' });

    assert.deepEqual(coordinator.snapshot.pendingModel, {
      agent: 'a',
      id: 'a-big',
    });

    assert.equal(entered, false);
    stopGate.resolve();
    await within(stopping, 2000, 'the interrupt response');
    await within(modelEntered.promise, 2000, 'model application');
    assert.equal(session.closed, false);
    modelGate.resolve();
    await within(selecting, 2000, 'the model selection');
    assert.equal(session.closed, false);
    assert.equal(coordinator.snapshot.native!.model, 'a-big');
  } finally {
    stopGate.resolve();
    modelGate.resolve();
    gate.open();
    await Promise.allSettled([sending, stopping, selecting]);
    await coordinator.close();
  }
});

test('a close that starts while a finished turn settles keeps the closing phase', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();
  const settlement = holdSettlement(a.sessions.at(-1)!.session);
  const save = ConversationStore.prototype.save;
  const settling = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 'the gated turn');
    gate.open();
    await within(settlement.entered, 'the post-turn save');
    // the save after the turn runner's is settlement's own, past its closed check
    const holding = ConversationStore.prototype.save;

    ConversationStore.prototype.save = function (record) {
      ConversationStore.prototype.save = holding;
      settling.resolve();

      return held.promise.then(() => holding.call(this, record));
    };

    settlement.release();
    await within(settling.promise, 'the settlement save');
    const closing = coordinator.close();
    held.resolve();
    await closing;
    await within(sending, 'the turn');
    assert.equal(coordinator.snapshot.phase, 'closing');
  } finally {
    held.resolve();
    settlement.restore();
    ConversationStore.prototype.save = save;
    gate.open();
    await coordinator.close();
  }
});

test('a destination refusal survives a rollback write failure during settlement', async () => {
  const { coordinator, b, root } = await unitFixture();
  const refusal = new Error('Selection refused');
  const connect = b.connect.bind(b);

  try {
    b.connect = async (options) => {
      const session = await connect(options);

      session.selectModel = async () => {
        await breakRecordSaves(root, coordinator.snapshot.conversation!.id);

        throw refusal;
      };

      return session;
    };

    await assert.rejects(
      coordinator.selectModel({ agent: 'b', id: 'b-big', effort: 'high' }),
      (error) => error === refusal,
    );

    assert.equal(coordinator.snapshot.phase, 'error');
    assert.match(coordinator.snapshot.error!, /Restart Witch:/);

    assert.ok(
      coordinator.snapshot.items.some((row) =>
        row.text.includes(
          'Saving the conversation after the failed runtime switch also failed',
        ),
      ),
    );
  } finally {
    await coordinator.close().catch(() => {});
  }
});

test('Escape during an exhaustion activation save holds queued input for manual submission', async () => {
  const { coordinator, claude, codex } = await exhaustion();
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const files = coordinator['files']!;
  const save = files.save.bind(files);

  files.save = async (record) => {
    if (record.handoff?.activated && record.agent === 'codex') {
      saving.resolve();
      await release.promise;
    }

    await save(record);
  };

  claude.exhaust = (prompt) => prompt.includes('First');
  const sending = coordinator.send('First');

  try {
    await within(saving.promise, 2000, 'destination activation');
    await coordinator.send('Queued');
    const stopping = coordinator.interrupt();
    release.resolve();
    await stopping;
    await sending;
    assert.deepEqual(codex.inputs, []);
    assert.equal(coordinator.snapshot.conversation!.agent, 'codex');
    assert.ok(coordinator.snapshot.conversation!.handoff?.summary);
    assert.deepEqual(coordinator.snapshot.queue, ['Queued']);
    await coordinator.send('Resume');
    assert.ok(codex.inputs.length > 0);
  } finally {
    release.resolve();
    await sending.catch(() => {});
    files.save = save;
    await coordinator.close();
  }
});

test('a native info update during the applied model save preserves the outcome notice', async () => {
  const { coordinator, a } = await unitFixture();
  const files = coordinator['files']!;
  const save = files.save.bind(files);
  let emitted = false;

  files.save = async (record) => {
    if (!emitted && record.sessions.a?.requestedModel === 'a-big') {
      emitted = true;
      const { session, options } = a.sessions.at(-1)!;
      options.onEvent({ type: 'info', info: session.info });
    }

    await save(record);
  };

  try {
    await coordinator.selectModel({ agent: 'a', id: 'a-big' });
    assert.ok(emitted);

    assert.deepEqual(modelNotices(coordinator), [
      'Model choice: a · a-big',
      'Model applied: a · a-big',
    ]);
  } finally {
    files.save = save;
    await coordinator.close();
  }
});

for (const stage of ['startup', 'recovery'])
  test(`Escape cancels a review switch during ${stage}`, async (t) => {
    const h = await harness(t, undefined, coordinationFixture);
    const held = Promise.withResolvers<void>();
    const connecting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.state.hold = held.promise;
    const reviewing = h.coordinator.review('plan.md');

    try {
      await until('review dispatched', () => h.rounds.length === 1);

      if (stage === 'startup')
        h.codex.beforeConnect = holdConnect(connecting, undefined, {
          onAbort: 'resolve',
        });
      else {
        const { session, options } = h.claude.sessions.at(-1)!;
        const close = session.close.bind(session);

        vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
          await writeFile(
            join(options.memoryDirectories[1]!, 'late.md'),
            'late',
          );

          await close(stop);
        });

        const status = Workspace.prototype.status;

        vi.spyOn(Workspace.prototype, 'status').mockImplementation(
          async function (this: Workspace) {
            const result = await status.call(this);

            if (result.dirty) {
              connecting.resolve();
              await release.promise;
            }

            return result;
          },
        );
      }

      const switching = h.coordinator
        .selectModel({ agent: 'codex', id: 'codex-model' })
        .catch(() => {});

      await within(connecting.promise, 2000, stage);
      const stopping = h.coordinator.interrupt();
      release.resolve();
      await stopping;
      await switching;
      assert.equal(h.coordinator.snapshot.conversation?.agent, 'claude');
      assert.equal(h.coordinator.snapshot.pendingModel, undefined);
      assert.deepEqual(h.codex.inputs, []);

      if (stage === 'recovery') assert.equal(h.codex.sessions.length, 0);
    } finally {
      release.resolve();
      held.resolve();
      await reviewing;
    }
  });

test('the generated destination continuation is recorded as a notice', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    claude.exhaust = (prompt) => prompt.includes('First');
    await coordinator.send('First');
    const prompt = codex.inputs[0]!.prompt;

    assert.equal(
      coordinator.snapshot.items.find((row) => row.text === prompt)?.kind,
      'notice',
    );

    assert.equal(
      coordinator.snapshot.items.find((row) => row.text === 'First')?.kind,
      'user',
    );
  } finally {
    await coordinator.close();
  }
});

test('an unread continuation preserves an identical delivered user request', async () => {
  const { coordinator, a, b } = await unitFixture();

  const prompt =
    'Continue the task described by the handoff context. Check the working files before relying on statements about their state.';

  const connect = b.connect.bind(b);

  b.connect = async (options) => {
    const session = await connect(options);

    vi.spyOn(session, 'send').mockResolvedValueOnce({
      status: 'failed',
      text: '',
      inputUnread: true,
    });

    return session;
  };

  try {
    a.failNext = true;
    await coordinator.send(prompt);

    const original = coordinator.snapshot.items.find(
      (row) => row.kind === 'user' && row.text === prompt,
    )!;

    assert.ok(original);
    await coordinator.selectModel({ agent: 'b', id: 'b-model' });

    assert.deepEqual(
      coordinator.snapshot.items.find((row) => row.id === original.id),
      original,
    );

    assert.ok(
      coordinator.snapshot.items.some(
        (row) => row.kind === 'notice' && row.text === prompt,
      ),
    );
  } finally {
    await coordinator.close();
  }
});

test("a steered image whose reply lands after the turn's result joins the turn a handoff resends", async () => {
  const { coordinator, a, root } = await unitFixture();
  const gate = new TurnGate();

  try {
    const path = join(root, 'late.png');
    await writeFile(path, png(2, 2));
    const marker = coordinator.paste(path, '')!;
    const { session } = a.sessions.at(-1)!;
    const steer = session.steer!.bind(session);
    const send = session.send.bind(session);
    const reply = Promise.withResolvers<void>();

    vi.spyOn(session, 'steer').mockImplementationOnce(async (...args) => {
      const taken = await steer(...args);
      await reply.promise;

      return taken;
    });

    // the reply arrives once the turn's result has been handled up to its next I/O, as Codex's can
    vi.spyOn(session, 'send').mockImplementationOnce(async (...args) => {
      const result = await send(...args);
      setImmediate(() => reply.resolve());

      return result;
    });

    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const steering = coordinator.send(`look ${marker}`);
    await until('the held steer', () => a.steers.length === 1);
    gate.open();
    await within(sending, 2000, 'the turn');
    await within(steering, 2000, 'the steer');

    const { lastTurn } = await readRecord(
      root,
      coordinator.snapshot.conversation!.id,
    );

    assert.deepEqual(lastTurn?.images, a.steerImages[0]);
    assert.equal(lastTurn?.images?.length, 1);
  } finally {
    gate.open();
    vi.restoreAllMocks();
    await coordinator.close();
  }
});

test('Escape cancels a /model switch during automatic archival', async () => {
  const { coordinator, claude, codex } = await exhaustion();

  try {
    await coordinator.send('first');
    const { session, options } = claude.sessions.at(-1)!;
    const close = session.close.bind(session);

    vi.spyOn(session, 'close').mockImplementationOnce(async (stop) => {
      await writeFile(join(options.memoryDirectories[1]!, 'late.md'), 'late');
      await close(stop);
    });

    const status = Workspace.prototype.status;
    let stopping: Promise<void> | undefined;

    vi.spyOn(Workspace.prototype, 'status').mockImplementation(async function (
      this: Workspace,
    ) {
      const result = await status.call(this);

      if (result.dirty) stopping ??= coordinator.interrupt();

      return result;
    });

    await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
    assert.ok(stopping);
    await stopping;
    assert.equal(coordinator.snapshot.pendingModel, undefined);

    assert.ok(
      coordinator.snapshot.items.some(({ text }) =>
        text.includes('Using accepted memory.'),
      ),
    );

    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(coordinator.snapshot.conversation!.agent, 'claude');
    assert.equal(codex.sessions.length, 0);
  } finally {
    vi.restoreAllMocks();
    await coordinator.close();
  }
});
