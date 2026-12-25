import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { UserRequest } from '../../../src/agents/types.js';
import { ranCommand } from '../../../src/core/prompts.js';
import { untitled } from '../../../src/core/state.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  awaitedModelChange,
  notices,
  readRecord,
  savedModelNotices,
  turns,
  unitFixture,
} from '../../fixtures/coordinator.js';
import {
  astra,
  onConnection,
  setup,
} from '../../fixtures/coordinator-balancing.js';
import { fixture as codexFixture } from '../../fixtures/codex-adapter.js';
import { settled } from '../../fixtures/review-harness.js';
import { within } from '../../fixtures/within.js';

test('an unsent follow-up prompt never reruns an executed command', async () => {
  const { coordinator, a } = await unitFixture();
  const session = a.sessions[0]!.session;
  const send = session.send.bind(session);

  session.send = async () => ({
    status: 'failed',
    text: '',
    error: 'Input delivery failed',
    inputUnsent: true,
  });

  try {
    await coordinator.send('!echo once');
    assert.deepEqual(a.shells, ['echo once']);
    assert.deepEqual(coordinator.snapshot.queue, []);
    session.send = send;
    await coordinator.send('followup 29');
    assert.deepEqual(a.shells, ['echo once']);

    assert.deepEqual(
      a.inputs.map(({ prompt }) => prompt),
      ['followup 29'],
    );
  } finally {
    await coordinator.close();
  }
});

test('a ! prompt runs its command, then a turn that sends the prompt as typed and says it ran, and its open row survives a reopen', async () => {
  const { coordinator, a, reopen } = await unitFixture();

  try {
    await coordinator.send('!git status');
    assert.deepEqual(a.shells, ['git status']);
    assert.equal(a.inputs.length, 1);
    assert.equal(a.inputs[0]!.prompt, '!git status');
    assert.equal(a.inputs[0]!.typed, undefined);
    assert.ok(a.inputs[0]!.context!.includes(ranCommand));
    const { items } = coordinator.snapshot;

    assert.deepEqual(
      items.map(({ kind }) => kind),
      ['user', 'tool', 'assistant'],
    );

    assert.equal(items[0]!.text, '!git status');
    assert.equal(items[1]!.title, 'git status');
    assert.equal(items[1]!.shell, true);
  } finally {
    await coordinator.close();
  }

  const reopened = await reopen();

  try {
    assert.equal(reopened.snapshot.items[0]?.text, '!git status');
    const row = reopened.snapshot.items.find(({ kind }) => kind === 'tool');
    assert.equal(row?.shell, true);
  } finally {
    await reopened.close();
  }
});

test('a ! prompt sent during a turn waits in the queue and runs alone before the prompts after it', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const first = coordinator.send('first');
    await within(gate.entered, 2000, 'the gated turn');
    await coordinator.send('!ls');
    await coordinator.send('after');
    assert.deepEqual(coordinator.snapshot.queue, ['!ls', 'after']);
    assert.deepEqual(a.steers, []);
    gate.open();
    await within(first, 5000, 'the queue');
    const prompts = a.inputs.map(({ prompt }) => prompt);
    assert.deepEqual(prompts, ['first', '!ls', 'after']);
    assert.deepEqual(a.shells, ['ls']);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a ! command that fails posts its error and sends no turn', async () => {
  const { coordinator, a } = await unitFixture();

  try {
    a.failNext = true;
    await coordinator.send('!x');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(a.inputs, []);
    const last = coordinator.snapshot.items.at(-1);
    assert.equal(last?.kind, 'notice');
    assert.equal(last?.text, 'Overloaded');
  } finally {
    await coordinator.close();
  }
});

test('an interrupt that lands as a ! command finishes sends no turn', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    a.finishShellOnInterrupt = true;
    const sending = coordinator.send('!x');
    await within(gate.entered, 2000, 'the gated command');
    await coordinator.interrupt();
    await within(sending, 3000, 'the turn');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.deepEqual(a.inputs, []);
    const last = coordinator.snapshot.items.at(-1);
    assert.equal(last?.kind, 'notice');
    assert.equal(last?.text, 'Turn interrupted');
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('after the reply, while a familiar holds the turn, a ! prompt runs at once and steers its reply, shown after the prompt', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    await coordinator.send('!git status');
    assert.deepEqual(a.shells, ['git status']);

    assert.deepEqual(a.steers, [
      '!git status\n\nThe user ran this command themselves, and its output is above. Reply to it without running it again.',
    ]);

    assert.deepEqual(coordinator.snapshot.queue, []);
    const [prompt, row] = coordinator.snapshot.items.slice(-2);
    assert.equal(prompt?.kind, 'user');
    assert.equal(prompt?.text, '!git status');
    assert.equal(row?.kind, 'tool');
    assert.equal(row?.title, 'git status');
    assert.equal(row?.shell, true);
    gate.open();
    await within(sending, 2000, 'the turn');
    assert.deepEqual(turns(a), [['Start', undefined]]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a refused ! steer leaves no row, and its queued turn shows the prompt once', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  const rows = () =>
    coordinator.snapshot.items
      .filter(({ kind }) => kind === 'user')
      .map(({ text }) => text);

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    a.refuseSteer = true;
    await coordinator.send('!git status');
    assert.deepEqual(a.shells, []);
    assert.deepEqual(coordinator.snapshot.queue, ['!git status']);
    assert.deepEqual(rows(), ['Start']);
    a.gate = undefined;
    gate.open();
    await within(sending, 2000, 'the queued turn');
    assert.deepEqual(a.shells, ['git status']);
    assert.deepEqual(rows(), ['Start', '!git status']);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a delivery hold taken as a steered ! row appears runs no shell and leaves the command queued', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();
  let holding = false;
  let release = () => {};

  const shown = () =>
    coordinator.snapshot.items.some(({ text }) => text === '!git status');

  const unsubscribe = coordinator.subscribe(() => {
    if (!holding && shown()) {
      // the hold publishes, which calls this listener again
      holding = true;
      release = coordinator.holdPromptDelivery();
    }
  });

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    await coordinator.send('!git status');
    assert.ok(holding);
    assert.deepEqual(a.shells, []);
    assert.deepEqual(a.steers, []);
    assert.deepEqual(coordinator.snapshot.queue, ['!git status']);
    assert.ok(!shown(), 'the unsent command row is taken back');
    release();
    a.gate = undefined;
    gate.open();
    await within(sending, 2000, 'the queued turn');
    assert.deepEqual(a.shells, ['git status']);
    assert.deepEqual(a.steers, []);
    assert.deepEqual(coordinator.snapshot.queue, []);
  } finally {
    unsubscribe();
    gate.open();
    await coordinator.close();
  }
});

test('after the reply, a listed spell steers trimmed with its call, and an unlisted slash command steers as a prompt', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [{ name: 'review', description: 'Review changes' }];
  });

  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    await coordinator.send(' /review now');
    await coordinator.send('/unlisted-command');
    assert.deepEqual(a.steers, ['/review now', '/unlisted-command']);
    assert.deepEqual(a.skillSteers, [{ name: 'review', args: 'now' }]);
    assert.deepEqual(coordinator.snapshot.queue, []);
    gate.open();
    await within(sending, 2000, 'the turn');
    assert.deepEqual(turns(a), [['Start', undefined]]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a queued turn and the prompts and spells steered into it are typed, and a steered ! command is not', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [{ name: 'review', description: 'Review changes' }];
  });

  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    await coordinator.send('more');
    await coordinator.send(' /review now');
    await coordinator.send('!git status');
    assert.equal(a.steers.length, 3);
    assert.deepEqual(a.typedSteers, ['more', '/review now']);
    gate.open();
    await within(sending, 2000, 'the turn');
    assert.equal(a.inputs[0]!.typed, true);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a native alias has a call on initial and steered input while a text alias has none', async () => {
  const { coordinator, a } = await unitFixture(undefined, (a) => {
    a.skills = [
      { name: 'usage', description: 'Usage', builtin: true, aliases: ['cost'] },
      {
        name: 'config',
        description: 'Settings',
        builtin: true,
        aliases: ['settings'],
        sendAsText: true,
      },
    ];
  });

  const gate = new TurnGate();

  try {
    await coordinator.send('/cost initial');
    await coordinator.send('/settings initial');
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    await coordinator.send('/cost later');
    await coordinator.send('/settings later');
    assert.deepEqual(a.steers, ['/cost later', '/settings later']);

    assert.deepEqual(a.skillSteers, [
      { name: 'cost', args: 'later', builtin: true },
    ]);

    assert.deepEqual(coordinator.snapshot.queue, []);
    gate.open();
    await within(sending, 2000, 'the turn');

    assert.deepEqual(turns(a), [
      ['/cost initial', { name: 'cost', args: 'initial', builtin: true }],
      ['/settings initial', undefined],
      ['Start', undefined],
    ]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a turn that takes model changes applies a same-runtime choice before its reply', async () => {
  const { coordinator, a, store } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    a.takesModel = true;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    assert.equal(a.sessions.at(-1)!.session.replied, false);
    await coordinator.selectModel({ agent: 'a', id: 'a-big', effort: 'high' });
    assert.equal(coordinator.snapshot.phase, 'running');
    assert.deepEqual(a.selections.at(-1), ['a-big', 'high']);
    assert.equal(coordinator.snapshot.conversation!.sessions.a!.model, 'a-big');
    gate.open();
    await within(sending, 2000, 'the turn');
    const { id } = coordinator.snapshot.conversation!;
    await coordinator.close();

    // it never waits, so its acceptance is saved with its outcome
    assert.deepEqual(await savedModelNotices(store, id), [
      'Model choice: a · a-big high',
      'Model applied: a · a-big high',
    ]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('during a turn that takes model changes, a choice that needs a reload waits for the turn', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    a.takesModel = true;
    a.reloads.add('a-big');
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const before = a.selections.length;
    const selection = { agent: 'a', id: 'a-big', effort: 'high' };
    const waiting = coordinator.selectModel(selection);
    assert.deepEqual(coordinator.snapshot.pendingModel, selection);
    assert.equal(a.selections.length, before);
    gate.open();
    await within(sending, 2000, 'the turn');
    await within(waiting, 2000, 'the waiting choice');
    assert.deepEqual(a.selections.at(-1), ['a-big', 'high']);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a choice made before the turn can take it is pending at once, and a stop cancels it', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const before = a.selections.length;
    const selection = { agent: 'a', id: 'a-model', effort: 'high' };

    const canceled = assert.rejects(coordinator.selectModel(selection), {
      message: 'Model change canceled',
    });

    assert.deepEqual(coordinator.snapshot.pendingModel, selection);
    // the session learning it can take choices, as Codex does when its feature read lands, doesn't revive this one
    a.takesModel = true;
    await coordinator.interrupt();
    await within(canceled, 2000, 'the canceled choice');
    await within(sending, 2000, 'the turn');
    assert.equal(a.selections.length, before);
    assert.equal(coordinator.snapshot.pendingModel, undefined);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a model choice waits for a turn that cannot take it and applies before queued input', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();
  const session = a.sessions.at(-1)!.session;
  const send = session.send.bind(session);
  const sent: [string, string][] = [];

  session.send = (prompt, ...rest) => {
    sent.push([prompt, session.info.model]);

    return send(prompt, ...rest);
  };

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const releaseSelection = coordinator.holdPromptDelivery();
    const selection = { agent: 'a', id: 'a-big', effort: 'high' };
    const before = a.selections.length;

    const choosing = coordinator.selectModel(selection).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert.deepEqual(coordinator.snapshot.pendingModel, selection);
    assert.equal(a.selections.length, before);
    await coordinator.send('/after');
    gate.open();
    assert.equal(await within(choosing, 2000, 'the model choice'), undefined);
    assert.equal(coordinator.snapshot.pendingModel, undefined);
    assert.deepEqual(a.selections.slice(before), [['a-big', 'high']]);
    assert.deepEqual(coordinator.snapshot.queue, ['/after']);
    releaseSelection();
    await within(sending, 2000, 'the turn');
    await coordinator['delivery'].drained;

    assert.deepEqual(sent, [
      ['Start', 'a-model'],
      ['/after', 'a-big'],
    ]);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

const approval: UserRequest = {
  id: 'r1',
  kind: 'approval',
  title: 'rm -rf build',
  detail: '{}',
};

test('another runtime chosen during a turn interrupts it, settles its approval unanswered and continues on the destination', async () => {
  const { coordinator, a, b } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const source = a.sessions.at(-1)!;
    source.options.onEvent({ type: 'request', request: approval });
    const selection = { agent: 'b', id: 'b-big' };
    await within(coordinator.selectModel(selection), 3000, 'the handoff');
    assert.equal(source.session.closed, true);
    assert.deepEqual(a.responses, []);
    assert.deepEqual(coordinator.snapshot.requests, []);
    assert.equal(coordinator.snapshot.conversation!.agent, 'b');
    assert.equal(coordinator.snapshot.native!.model, 'b-big');
    await within(sending, 2000, 'the turn');
    assert.equal(turns(b).length, 1);
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('another runtime chosen while an agent-launched familiar runs waits and leaves the approval answerable', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  const familiar = (status: 'running' | 'completed') => ({
    type: 'subagent' as const,
    subagent: { id: 'native', name: 'native review', kind: 'review', status },
  });

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const source = a.sessions.at(-1)!;
    source.options.onEvent(familiar('running'));
    source.options.onEvent({ type: 'request', request: approval });
    const selection = { agent: 'b', id: 'b-big' };

    const choosing = coordinator.selectModel(selection).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert.deepEqual(coordinator.snapshot.pendingModel, selection);
    assert.equal(source.session.closed, false);
    assert.deepEqual(coordinator.snapshot.requests, [approval]);
    await coordinator.respond(approval.id, { decision: 'accept' });
    assert.deepEqual(a.responses, [[approval.id, { decision: 'accept' }]]);
    source.options.onEvent(familiar('completed'));
    gate.open();
    assert.equal(await within(choosing, 3000, 'the handoff'), undefined);
    assert.equal(coordinator.snapshot.conversation!.agent, 'b');
    await within(sending, 2000, 'the turn');
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('another runtime chosen at idle with a surviving approval hands off without answering it', async () => {
  const { coordinator, a } = await unitFixture();

  try {
    await coordinator.send('Start');
    const source = a.sessions.at(-1)!;

    source.options.onEvent({
      type: 'request',
      request: { ...approval, survivesTurn: true },
    });

    await coordinator.selectModel({ agent: 'b', id: 'b-big' });
    assert.equal(source.session.closed, true);
    assert.deepEqual(a.responses, []);
    assert.deepEqual(coordinator.snapshot.requests, []);
    assert.equal(coordinator.snapshot.conversation!.agent, 'b');
  } finally {
    await coordinator.close();
  }
});

test('a model change during a replied turn refuses another until it finishes, and the refusal reports as a notice', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first: Promise<void> | undefined;
  let duplicate: Promise<void> | undefined;

  try {
    const { session } = a.sessions.at(-1)!;
    const select = session.selectModel.bind(session);

    session.selectModel = async (...args) => {
      entered.resolve();
      await release.promise;
      await select(...args);
    };

    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    a.replied = true;
    const before = a.selections.length;

    first = coordinator.selectModel({
      agent: 'a',
      id: 'a-big',
      effort: 'high',
    });

    await within(entered.promise, 2000, 'the model change');
    duplicate = coordinator.selectModel({ agent: 'a', id: 'a-model' });

    const refusal = await within(
      duplicate.catch((error: unknown) => error),
      2000,
      'the overlapping model change refusal',
    );

    assert.ok(refusal instanceof Error);
    assert.equal(refusal.message, 'Stop the current operation first');
    coordinator.report(refusal);
    assert.equal(coordinator.snapshot.error, undefined);
    const notice = coordinator.snapshot.items.at(-1);

    assert.deepEqual(
      [notice?.kind, notice?.text],
      ['notice', 'Stop the current operation first'],
    );

    release.resolve();
    await first;
    assert.deepEqual(a.selections.slice(before), [['a-big', 'high']]);
    assert.equal(coordinator.snapshot.conversation!.sessions.a!.model, 'a-big');
    await coordinator.selectModel({ agent: 'a', id: 'a-model' });

    assert.equal(
      coordinator.snapshot.conversation!.sessions.a!.model,
      'a-model',
    );

    gate.open();
    await within(sending, 2000, 'the turn');
  } finally {
    release.resolve();
    await Promise.allSettled([first, duplicate]);
    gate.open();
    await coordinator.close();
  }
});

for (const rejected of [false, true])
  test(
    rejected
      ? 'a rejected replied model change leaves queued prompts unsent'
      : 'a replied model change finishes before the next queued turn starts',
    async () => {
      const { coordinator, a, root } = await unitFixture();
      const gate = new TurnGate();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const atNextSend: { model: string; effort?: string }[] = [];
      const order: string[] = [];
      let selecting: Promise<void> | undefined;
      let sending: Promise<void> | undefined;

      try {
        const { session } = a.sessions.at(-1)!;
        const select = session.selectModel.bind(session);

        session.selectModel = async (...args) => {
          entered.resolve();
          await release.promise;

          if (rejected) throw new Error('Model rejected');

          await select(...args);
          order.push('selection completed');
        };

        const send = session.send.bind(session);

        session.send = async (prompt, options) => {
          if (prompt === '/queued') {
            atNextSend.push({
              model: session.info.model,
              effort: session.info.effort,
            });

            order.push('queued send');
          }

          return send(prompt, options);
        };

        a.gate = gate;
        sending = coordinator.send('Start');
        await within(gate.entered, 2000, 'the first turn');
        a.replied = true;

        const change = coordinator.selectModel({
          agent: 'a',
          id: 'a-big',
          effort: 'high',
        });

        selecting = rejected
          ? assert.rejects(change, { message: 'Model rejected' })
          : change;

        await within(entered.promise, 2000, 'the model change');
        const awaited = awaitedModelChange(coordinator);
        a.refuseSteer = true;
        await coordinator.send('/queued');
        gate.open();
        await within(gate.result, 2000, 'the native turn');
        await within(awaited, 2000, 'the turn to wait on the model change');
        assert.deepEqual(atNextSend, []);
        assert.deepEqual(coordinator.snapshot.queue, ['/queued']);
        release.resolve();

        await within(
          Promise.all([selecting, sending]),
          3000,
          'the settled model change',
        );

        if (rejected) {
          assert.equal(coordinator.snapshot.error, 'Model rejected');
          assert.deepEqual(coordinator.snapshot.queue, ['/queued']);
          assert.equal(a.inputs.length, 1);

          assert.equal(
            coordinator.snapshot.conversation!.sessions.a!.model,
            'a-model',
          );
        } else {
          assert.deepEqual(atNextSend, [{ model: 'a-big', effort: 'high' }]);
          assert.deepEqual(order, ['selection completed', 'queued send']);

          const saved = await readRecord(
            root,
            coordinator.snapshot.conversation!.id,
          );

          assert.equal(saved.sessions.a!.model, 'a-big');
          assert.equal(saved.sessions.a!.effort, 'high');
          assert.deepEqual(coordinator.snapshot.queue, []);

          assert.deepEqual(turns(a), [
            ['Start', undefined],
            ['/queued', undefined],
          ]);
        }
      } finally {
        release.resolve();
        gate.open();
        await Promise.allSettled([selecting]);
        await coordinator.close();
        await sending;
      }
    },
  );

test('a running turn opens the model list from its connect without refreshing', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');
    const { models } = coordinator.snapshot;
    a.failModels = true;
    assert.equal(await coordinator.refreshModels(), true);
    assert.equal(coordinator.snapshot.models, models);
    assert.equal(a.failModels, true);
    gate.open();
    await within(sending, 2000, 'the turn');
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('commands that need idle say familiars or workflows hold the turn, and the usual refusal otherwise', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();

  try {
    a.gate = gate;
    const sending = coordinator.send('Start');
    await within(gate.entered, 2000, 'the gated turn');

    await assert.rejects(coordinator.newConversation(), {
      message: 'Stop the current operation first',
    });

    a.replied = true;

    await assert.rejects(coordinator.newConversation(), {
      message:
        'Wait for the running familiars or workflows to report, or press Escape to stop them',
    });

    gate.open();
    await within(sending, 2000, 'the turn');
  } finally {
    gate.open();
    await coordinator.close();
  }
});

test('a ! command whose shell ran gets its reply when a delivery hold arrived meanwhile', async () => {
  const f = await unitFixture();
  const gate = new TurnGate();

  try {
    f.a.gate = gate;
    const sending = f.coordinator.send('!pnpm test');
    await within(gate.entered, 2000, 'the gated shell');
    const release = f.coordinator.holdPromptDelivery();
    gate.open();
    await within(sending, 2000, 'the command turn');
    assert.deepEqual(f.a.shells, ['pnpm test']);
    assert.deepEqual(turns(f.a), [['!pnpm test', undefined]]);
    assert.deepEqual(notices(f.coordinator), []);
    assert.ok(f.coordinator.snapshot.completedTurn);
    release();
    await f.coordinator.send('after');

    assert.deepEqual(turns(f.a), [
      ['!pnpm test', undefined],
      ['after', undefined],
    ]);

    assert.deepEqual(f.a.shells, ['pnpm test']);
  } finally {
    gate.open();
    await f.coordinator.close();
  }
});

for (const action of ['hold', 'stop', 'handoff hold'])
  test(`a ${action} during Codex shell setup preserves one queued command`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, codex } = h;

    if (action === 'handoff hold') {
      await c.send('First');
      codex.failNext = true;
      await c.send('Moved');
      assert.ok(c.snapshot.conversation!.handoff?.activated);
    } else await c.selectModel(astra);

    const writes: unknown[] = [];

    const { session: native } = await codexFixture(undefined, {
      onClient({ method, params }) {
        if (method === 'thread/shellCommand') writes.push(params);
      },
    });

    t.onTestFinished(() => native.close());
    const { session } = codex.sessions.at(-1)!;
    const before = codex.inputs.length;
    const prior = notices(c).length;
    let release: (() => void) | undefined;
    let stopping: Promise<void> | undefined;
    session.interrupt = native.interrupt.bind(native);

    session.shell = (...args) => {
      session.shell = native.shell.bind(native);
      const result = native.shell(...args);

      if (action === 'stop') stopping = c.interrupt();
      else release = c.holdPromptDelivery();

      return result;
    };

    await c.send('!echo hi');
    await stopping;
    assert.deepEqual(writes, []);
    assert.deepEqual(c.snapshot.queue, ['!echo hi']);
    assert.equal(codex.inputs.length, before);
    assert.ok(!c.snapshot.items.some(({ text }) => text === '!echo hi'));

    assert.equal(
      notices(c).slice(prior).includes('Turn interrupted'),
      action === 'stop',
    );

    if (release) release();
    else await c.send('Resume');

    await settled(h);

    assert.deepEqual(writes, [
      { threadId: native.info.id, command: 'echo hi' },
    ]);

    assert.deepEqual(c.snapshot.queue, []);

    assert.deepEqual(
      codex.inputs.slice(before).map(({ prompt }) => prompt),
      action === 'stop' ? ['!echo hi', 'Resume'] : ['!echo hi'],
    );
  });

test('a held shell command on an activated handoff stays queued without an interruption notice', async (t) => {
  const { coordinator: c, codex, f } = await setup(t);
  await c.send('First');

  onConnection(codex, (session) => {
    session.send = async (_, options) => {
      assert.ok(await options!.canStart!());
      options!.onWrite!('context');

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  await c.send('Moved');
  const { id, handoff } = c.snapshot.conversation!;
  assert.ok(handoff?.balanced && handoff.activated);
  assert.deepEqual(c.unqueue(id, ''), ['Moved']);
  const before = notices(c).length;

  const unsubscribe = c.subscribe(() => {
    if (!c.snapshot.items.some(({ text }) => text === '!ls')) return;

    unsubscribe();
    c.holdPromptDelivery();
  });

  t.onTestFinished(unsubscribe);
  await c.send('!ls');
  assert.deepEqual(codex.shells, []);
  assert.deepEqual(c.snapshot.queue, ['!ls']);
  assert.equal((await readRecord(f.root, id)).activity, undefined);
  assert.ok(!notices(c).slice(before).includes('Turn interrupted'));
});

test('a delivery hold taken as a queued ! row appears runs no shell and leaves the command queued', async () => {
  const { coordinator, a } = await unitFixture();
  const gate = new TurnGate();
  let holding = false;
  let release = () => {};

  const unsubscribe = coordinator.subscribe(() => {
    if (
      !holding &&
      coordinator.snapshot.items.some(({ text }) => text === '!ls')
    ) {
      // the hold publishes, which calls this listener again
      holding = true;
      release = coordinator.holdPromptDelivery();
    }
  });

  try {
    a.gate = gate;
    const first = coordinator.send('first');
    await within(gate.entered, 2000, 'the gated turn');
    await coordinator.send('!ls');
    a.gate = undefined;
    gate.open();
    await within(first, 2000, 'the first turn');
    assert.ok(holding);
    assert.deepEqual(a.shells, []);
    assert.deepEqual(coordinator.snapshot.queue, ['!ls']);

    assert.ok(
      !coordinator.snapshot.items.some(({ text }) => text === '!ls'),
      'the unsent command row is taken back',
    );

    assert.deepEqual(notices(coordinator), []);
    unsubscribe();
    release();
    await coordinator['delivery'].drained;
    assert.deepEqual(a.shells, ['ls']);

    assert.deepEqual(turns(a), [
      ['first', undefined],
      ['!ls', undefined],
    ]);

    assert.deepEqual(coordinator.snapshot.queue, []);
  } finally {
    unsubscribe();
    gate.open();
    await coordinator.close();
  }
});

test("the first prompt's row publishes with the title it gives the conversation", async () => {
  const { coordinator } = await unitFixture();
  let shownTitle: string | undefined;

  const unsubscribe = coordinator.subscribe(() => {
    if (coordinator.snapshot.items.some(({ text }) => text === 'hello'))
      shownTitle ??= coordinator.snapshot.conversation?.title;
  });

  try {
    await coordinator.send('hello');
    assert.equal(shownTitle, 'hello');
  } finally {
    unsubscribe();
    await coordinator.close();
  }
});

test('a stop taken as the first ! row appears runs no shell, takes the row back and leaves the conversation untitled', async () => {
  const { coordinator, a, store } = await unitFixture();
  let stopped = false;
  let stopping = Promise.resolve();

  const unsubscribe = coordinator.subscribe(() => {
    if (
      !stopped &&
      coordinator.snapshot.items.some(({ text }) => text === '!ls')
    ) {
      // the stop publishes, which calls this listener again
      stopped = true;
      stopping = coordinator.interrupt();
    }
  });

  try {
    await within(coordinator.send('!ls'), 2000, 'the command turn');
    assert.ok(stopped);
    await within(stopping, 2000, 'the stop');
    assert.deepEqual(a.shells, []);

    assert.ok(
      !coordinator.snapshot.items.some(({ text }) => text === '!ls'),
      'the unrun command row is taken back',
    );

    const { id, title } = coordinator.snapshot.conversation!;
    assert.equal(title, untitled);
    assert.deepEqual(coordinator.unqueue(id, ''), ['!ls']);
  } finally {
    unsubscribe();
    await coordinator.close();
  }

  assert.deepEqual(await store.conversations(), []);
});

test("a /compact requested while a ! command runs waits for the command's reply", async () => {
  const f = await unitFixture();
  const gate = new TurnGate();

  try {
    await f.coordinator.send('seed');
    const native = f.a.sessions[0]!.session;

    const compact = native.compact.bind(native),
      send = native.send.bind(native);

    const order: string[] = [];

    native.compact = () => {
      order.push('compact');

      return compact();
    };

    native.send = (...args) => {
      order.push('send');

      return send(...args);
    };

    f.a.gate = gate;
    const sending = f.coordinator.send('!pnpm test');
    await within(gate.entered, 2000, 'the gated shell');
    const compacting = f.coordinator.compact();
    gate.open();
    await within(sending, 2000, 'the command turn');
    assert.equal(await within(compacting, 2000, 'the compaction'), true);
    assert.deepEqual(order, ['send', 'compact']);

    assert.deepEqual(turns(f.a), [
      ['seed', undefined],
      ['!pnpm test', undefined],
    ]);

    assert.deepEqual(notices(f.coordinator), ['Conversation compacted']);
  } finally {
    gate.open();
    await f.coordinator.close();
  }
});

test('a prompt queued behind a ! command stays queued when a hold releases into its open turn', async () => {
  const { coordinator, a } = await unitFixture();
  const shell = new TurnGate();
  const reply = new TurnGate();

  try {
    a.gate = shell;
    const sending = coordinator.send('!ls');
    await within(shell.entered, 2000, 'the gated shell');
    await coordinator.send('C');
    a.gate = reply;
    // the reply's turn has replied and a familiar holds it open
    a.replied = true;
    shell.open();
    await within(reply.entered, 2000, 'the gated reply');
    coordinator.holdPromptDelivery()();
    // admitted after the release's steering attempt, so that attempt is over
    await coordinator.send('D');
    assert.deepEqual(a.steers, []);
    assert.deepEqual(coordinator.snapshot.queue, ['C', 'D']);
    reply.open();
    await within(sending, 5000, 'the queued turns');

    assert.deepEqual(turns(a), [
      ['!ls', undefined],
      ['C\nD', undefined],
    ]);
  } finally {
    shell.open();
    reply.open();
    await coordinator.close();
  }
});
