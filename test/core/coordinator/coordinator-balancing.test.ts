import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import { transcriptLimit } from '../../../src/core/handoff.js';
import { refreshWait } from '../../../src/core/runtime/router.js';
import {
  ConversationStore,
  conversationsPath,
  historyPath,
  recordPath,
} from '../../../src/persistence/store.js';
import {
  TurnGate,
  holdConnect,
  type FixtureAgent,
} from '../../fixtures/agent.js';
import { readRecord, when } from '../../fixtures/coordinator.js';
import {
  setup,
  fromCodex,
  onConnection,
  weekly,
  account,
  availableClaude,
  pressure,
  fable,
  opus,
  astra,
} from '../../fixtures/coordinator-balancing.js';
import { png } from '../../fixtures/png.js';
import {
  claudeRoute,
  harness,
  reported,
  resolved,
  settled,
} from '../../fixtures/review-harness.js';

test('one direct choice protects a turn, then its own Fable window moves the next typed prompt with only the new image attached', async (t) => {
  const { coordinator: c, claude, codex, cwd, notices } = await setup(t);

  const image = async (name: string) => {
    const path = join(cwd, name + '.png');
    await writeFile(path, png(2, 2));

    return c.paste(path, '')!;
  };

  const first = 'Inspect ' + (await image('old'));
  await c.send(first);
  const second = 'Compare ' + (await image('new'));
  await c.send(second);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    [first],
  );

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    [second],
  );

  assert.equal(c.snapshot.native?.model, astra.id);
  const input = codex.inputs[0]!;
  assert.ok(input.typed);
  assert.equal(input.images?.length, 1);
  const old = claude.inputs[0]!.images![0]!;
  assert.notEqual(input.images![0], old);
  assert.ok(input.context!.includes(old));
  assert.ok(input.context!.includes(first));
  assert.ok(!input.context!.includes(second));

  assert.match(
    input.context!,
    /rebuilt context from the conversation transcript/,
  );

  assert.ok(
    notices().some((n) =>
      /Fable 5.2.*99%.*99.38 spent.*cap.*included usage allowed/.test(n),
    ),
  );

  assert.ok(notices().some((n) => /model choice applies to this turn/.test(n)));
  assert.deepEqual(c.snapshot.queue, []);
  assert.equal(c.snapshot.accounts.claude!.exhausted, undefined);
});

for (const batch of [
  ['Yes, proceed'],
  ['Yes', 'Run the checks too.'],
  ['Run the checks too.', 'Yes, proceed.'],
  ['Run the checks too.', 'Go ahead with that.'],
  ['Yes\nRun the checks too.'],
])
  test(`a pending approval reserves its whole question ahead of an oversized paste (${batch.join(' / ')})`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex } = h;
    const question = 'Deploy only to staging?';
    claude.reply = () => question;
    await c.send('logs\n' + 'x'.repeat(transcriptLimit + 128));
    const release = c.holdPromptDelivery();

    for (const prompt of batch) await c.send(prompt);

    release();
    await settled(h);
    assert.equal(codex.inputs.length, 1);
    const input = codex.inputs[0]!;
    assert.equal(input.prompt, batch.join('\n'));
    assert.equal(input.context!.split(question).length, 2);
    assert.ok(!input.context!.includes(input.prompt));
  });

for (const reply of [
  'Yes, proceed',
  'Yes; proceed.',
  'No; skip it.',
  'Yes: use staging.',
  'Go ahead with that.',
  'No - skip it.',
  'No leave it alone.',
  'Nope keep it.',
  'Yes\u2014use staging.',
  'No \u2013 skip it.',
])
  test(`a reply keeps its batch on the source when the question cannot fit (${reply})`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex, notices } = h;

    claude.reply = (prompt) =>
      prompt === 'Check staging'
        ? 'x'.repeat(transcriptLimit) + ' Deploy?'
        : 'Done.';

    await c.send('Check staging');
    const source = claude.sessions.at(-1)!.session;
    const release = c.holdPromptDelivery();
    await c.send('Run the checks too.');
    await c.send(reply);
    release();
    await settled(h);
    assert.equal(source.closed, false);
    assert.equal(claude.sessions.at(-1)!.session, source);
    assert.equal(codex.sessions.length, 0);
    assert.equal(codex.inputs.length, 0);

    assert.deepEqual(
      claude.inputs.map((i) => i.prompt),
      ['Check staging', 'Run the checks too.\n' + reply],
    );

    assert.ok(notices().some((text) => text.includes('cannot travel')));
  });

test('an oversized question rules out both Claude families with one explanation', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex, notices } = h;
  codex.reply = () => 'x'.repeat(transcriptLimit) + ' Deploy?';
  await fromCodex(h, 'Check staging');
  await c.send('Yes, proceed.');
  assert.equal(codex.inputs[1]?.prompt, 'Yes, proceed.');
  assert.deepEqual(claude.inputs, []);

  assert.deepEqual(
    notices().filter((n) => /cannot travel|comparable/.test(n)),
    ['The question this reply answers cannot travel with it.'],
  );
});

for (const stage of ['usage', 'queued', 'arriving', 'fits'])
  test(`a late approval can steer only with its complete question (${stage})`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex, coordination } = h;
    const fits = stage === 'fits';
    const question = (fits ? '' : 'x'.repeat(transcriptLimit)) + 'Deploy?';
    const reply = 'Yes, proceed.';
    claude.reply = () => question;
    await c.send('Check staging');
    let follower: Promise<void> | undefined;

    if (stage === 'usage') {
      const read = coordination.routingDemand.bind(coordination);

      vi.spyOn(coordination, 'routingDemand').mockImplementationOnce(
        async (deadline) => {
          await c.send(reply);

          return read(deadline);
        },
      );
    } else
      onConnection(codex, (session) => {
        const send = session.send.bind(session);

        session.send = async (text, options) => {
          if (stage !== 'arriving') await c.send(reply);

          return send(text, {
            ...options,
            onWrite(kind) {
              if (stage === 'arriving') follower ??= c.send(reply);

              options!.onWrite!(kind);
            },
          });
        };
      });

    const owner = fits ? codex : claude;
    const gate = (owner.gate = new TurnGate());
    const sending = c.send('Run checks');

    try {
      await Promise.race([sending, gate.entered]);
      await follower;
      await c['delivery']['admitting'];
      assert.equal(owner.inputs.at(-1)?.prompt, 'Run checks');
      assert.deepEqual(owner.steers, [reply]);

      if (fits) assert.ok(codex.inputs[0]!.context!.includes(question));
      else {
        assert.deepEqual(codex.inputs, []);
        assert.deepEqual(codex.steers, []);
      }

      if (stage === 'usage') assert.equal(codex.sessions.length, 0);
    } finally {
      gate.open();
      await sending;
    }
  });

test('a question that outgrows the handoff during setup keeps the reply on the source', async (t) => {
  const { coordinator: c, claude, codex, cwd, notices } = await setup(t);
  claude.reply = () => 'Deploy?';
  await c.send('Check staging');

  codex.beforeConnect = async () => {
    c['output'].display({
      id: 'later-question',
      kind: 'assistant',
      text: 'x'.repeat(transcriptLimit) + ' Deploy?',
      cwd,
    });
  };

  await c.send('No leave it alone.');
  assert.equal(codex.sessions.length, 1);
  assert.deepEqual(codex.inputs, []);
  assert.equal(claude.inputs[1]!.prompt, 'No leave it alone.');
  assert.equal(claude.inputs[1]!.session, claude.inputs[0]!.session);
  assert.ok(notices().some((text) => text.includes('cannot travel')));
});

test('a later line in a single submission does not start a separate approval', async (t) => {
  const { coordinator: c, claude, codex } = await setup(t);
  claude.reply = () => 'x'.repeat(transcriptLimit) + ' Deploy?';
  await c.send('First');
  const prompt = 'Copy this sample:\nYes, proceed.';
  await c.send(prompt);

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    [prompt],
  );
});

test('an inherited model is movable immediately while the original choice survives reconnect and compaction', async (t) => {
  const { coordinator: c, claude, codex } = await setup(t);
  const id = c.snapshot.conversation!.id;
  await c.newConversation();
  await c.send('Inherited');

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Inherited'],
  );

  await c.selectConversation(id);
  assert.ok(await c.compact());
  await c.send('Protected');
  await c.send('Later');

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['Protected'],
  );

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Inherited', 'Later'],
  );
});

test('a newer choice applied mid-turn protects the following turn', async (t) => {
  const { coordinator: c, claude, codex } = await setup(t);
  claude.takesModel = true;
  const gate = (claude.gate = new TurnGate());
  const working = c.send('First');
  await gate.entered;

  try {
    await c.selectModel(opus);
    c.accountUsage.report('claude', { limits: [weekly(96)] });
  } finally {
    gate.open();
  }

  await working;
  await c.send('Second');
  await c.send('Third');

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['First', 'Second'],
  );

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Third'],
  );
});

test('a literal slash path anywhere in a batch keeps the combined prompt on the source', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  await c.send('Protected');
  const release = c.holdPromptDelivery();
  await c.send('Inspect');
  await c.send('/tmp/path');
  release();
  await settled(h);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['Protected', 'Inspect\n/tmp/path'],
  );

  assert.equal(codex.inputs.length, 0);
});

test('a shell command behind the next batch keeps both on the source', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  await c.send('Protected');
  const release = c.holdPromptDelivery();
  await c.send('Check the path');
  await c.send('!pwd');
  release();
  await settled(h);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['Protected', 'Check the path', '!pwd'],
  );

  assert.deepEqual(claude.shells, ['pwd']);
  assert.equal(codex.sessions.length, 0);
});

test('a slash follower arriving during the usage read keeps the whole queue on the source', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex, coordination } = h;
  await c.send('First');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const read = coordination.routingDemand.bind(coordination);

  vi.spyOn(coordination, 'routingDemand').mockImplementationOnce(
    async (deadline) => {
      entered.resolve();
      await resume.promise;

      return read(deadline);
    },
  );

  const sending = c.send('Second');
  await entered.promise;
  await c.send('/local');
  resume.resolve();
  await sending;
  await settled(h);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['First', 'Second', '/local'],
  );

  assert.equal(codex.sessions.length, 0);
});

for (const stage of ['context', 'dispatch'])
  test(`a slash follower arriving during destination ${stage} returns both prompts to the source`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex } = h;
    await c.send('First');

    onConnection(codex, (session) => {
      if (stage === 'context')
        vi.spyOn(session, 'contextUsage').mockImplementationOnce(async () => {
          await c.send('/local');

          return 5;
        });
      else
        session.send = async (_, options) => {
          await c.send('/local');
          assert.equal(await options!.canStart!(), false);

          return { status: 'interrupted', text: '', inputUnsent: true };
        };
    });

    await c.send('Second');
    await settled(h);

    assert.deepEqual(
      claude.inputs.map((i) => i.prompt),
      ['First', 'Second', '/local'],
    );

    assert.deepEqual(codex.inputs, []);
    assert.deepEqual(codex.steers, []);
    assert.deepEqual(c.snapshot.queue, []);
  });

/** the native exit precedes confirmation that the session and its workers have shut down. */
function exitDestination(agent: FixtureAgent) {
  const { session, options } = agent.sessions.at(-1)!;
  vi.spyOn(session, 'closed', 'get').mockReturnValue(true);
  options.onEvent({ type: 'closed' });
}

for (const stage of ['usage read', 'prompt preparation', 'native setup'])
  test(`a destination closing during ${stage} returns the unsent prompt to its original session once`, async (t) => {
    const { coordinator: c, claude, codex, coordination } = await setup(t);
    await c.send('First');
    const order: string[] = [];

    claude.beforeConnect = async () => {
      order.push('retry');
    };

    onConnection(codex, (session) => {
      const close = session.close.bind(session);

      session.close = async () => {
        await close();
        order.push('closed');
      };

      if (stage === 'usage read')
        session.contextUsage = async () => {
          exitDestination(codex);

          return undefined;
        };
      else if (stage === 'prompt preparation') {
        const context = coordination.context.bind(coordination);

        vi.spyOn(coordination, 'context').mockImplementationOnce(
          async (project) => {
            exitDestination(codex);

            return context(project);
          },
        );
      } else
        session.send = async () => {
          exitDestination(codex);

          return {
            status: 'failed',
            text: '',
            error: 'Session closed',
            inputUnsent: true,
          };
        };
    });

    await c.send('Second');
    assert.deepEqual(order, ['closed', 'retry']);

    assert.deepEqual(
      claude.inputs.map((i) => i.prompt),
      ['First', 'Second'],
    );

    assert.equal(claude.inputs[1]!.session, claude.inputs[0]!.session);
    assert.deepEqual(codex.inputs, []);
    assert.deepEqual(c.snapshot.queue, []);
  });

for (const [when, owner] of [
  ['before', 'claude'],
  ['after', 'codex'],
] as const)
  test(`a delivery hold ${when} context injection leaves the unsent prompt on ${owner}`, async (t) => {
    const { coordinator: c, claude, codex } = await setup(t);
    await c.send('First');
    let held = false;

    onConnection(codex, (session) => {
      session.send = async (_, options) => {
        assert.ok(options?.context);

        if (when === 'after') {
          assert.equal(await options.canStart!(), true);
          options.onWrite!('context');
        }

        c.holdPromptDelivery();
        held = options.canDispatch!() === false;

        return { status: 'interrupted', text: '', inputUnsent: true };
      };
    });

    await c.send('Second');
    assert.ok(held);
    assert.equal(c.snapshot.conversation!.agent, owner);
    assert.deepEqual(c.snapshot.queue, ['Second']);
    assert.equal(claude.inputs.length, 1);
    assert.deepEqual(codex.inputs, []);
  });

test('a review requested during the usage read keeps the queued edit and its producer together', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, coordination } = h;
  await c.send('First');
  const read = coordination.routingDemand.bind(coordination);

  vi.spyOn(coordination, 'routingDemand').mockImplementationOnce(
    async (deadline) => {
      await coordination.requestReview!('plan.md');

      return read(deadline);
    },
  );

  await c.send('Queued edit');
  await settled(h);
  assert.equal(claude.inputs[1]?.prompt, 'Queued edit');

  assert.deepEqual(h.actions, [
    {
      kind: 'route',
      work: 'review',
      of: { runtime: 'claude', model: fable.id },
    },
  ]);
});

test('stopping a destination connection leaves its prompt queued without a retry', async (t) => {
  const { coordinator: c, claude, codex } = await setup(t);
  await c.send('First');
  const entered = Promise.withResolvers<void>();
  codex.beforeConnect = holdConnect(entered, undefined, { onAbort: 'resolve' });
  const sending = c.send('Second');
  await entered.promise;
  await c.interrupt();
  await sending;
  assert.deepEqual(c.snapshot.queue, ['Second']);
  assert.equal(claude.inputs.length, 1);
  assert.equal(codex.inputs.length, 0);
});

for (const stage of ['source', 'startup', 'destination', 'context read'])
  test(`unconfirmed shutdown during ${stage} cleanup leaves the prompt queued without reconnecting`, async (t) => {
    const {
      coordinator: c,
      claude,
      codex,
      coordination,
      binding,
    } = await setup(t);

    await c.send('First');
    const sessions = claude.sessions.length;

    if (stage === 'source') claude.failClose = true;
    else if (stage === 'startup')
      codex.beforeConnect = async () => {
        throw new NativeStopTimeout();
      };
    else {
      if (stage === 'destination') codex.connectUsage = undefined;
      else
        onConnection(codex, (session) => {
          session.contextUsage = async () => {
            exitDestination(codex);

            return undefined;
          };
        });

      codex.failClose = true;
    }

    await c.send('Second');

    assert.match(
      c.snapshot.error ?? '',
      stage === 'startup' ? /shutdown timed out/ : /Close failed/,
    );

    assert.deepEqual(c.snapshot.queue, ['Second']);
    assert.equal(claude.sessions.length, sessions);
    assert.equal(claude.inputs.length, 1);
    assert.deepEqual(codex.inputs, []);

    if (stage === 'context read') {
      assert.equal(c.snapshot.conversation!.agent, 'codex');

      assert.equal(
        coordination.familiarBinding().activation,
        (await binding()).activation,
      );
    }
  });

test('the move notice explains the reading confirmed after startup', async (t) => {
  const { coordinator: c, codex, notices } = await setup(t);
  await c.send('First');
  const funding = pressure().funding!;
  assert.equal(funding.kind, 'extra-usage');

  codex.beforeConnect = async () => {
    c.accountUsage.report('claude', {
      limits: [weekly(69)],
      modelLimits: [{ ...weekly(93), model: 'Fable' }],
      funding: { ...funding, enabled: false, observedAt: Date.now() },
    });
  };

  await c.send('Second');

  const moved = notices().filter((text) =>
    text.startsWith('Moving the coordinator'),
  );

  assert.equal(moved.length, 1);
  assert.match(moved[0]!, /Fable 93%.*90% reserve/);
  assert.equal(codex.inputs[0]?.prompt, 'Second');
});

for (const failure of ['connect', 'account change', 'missing reading'] as const)
  test(`a failed move (${failure}) resumes the original session with the exact input once`, async (t) => {
    const { coordinator: c, claude, codex, notices } = await setup(t);
    await c.send('First');

    if (failure === 'connect') codex.failConnect = true;
    else if (failure === 'account change')
      codex.modelsUsage = { account: { ...account(5), identity: 'different' } };
    else codex.connectUsage = undefined;

    await c.send('Retry here');

    assert.deepEqual(
      claude.inputs.map((i) => i.prompt),
      ['First', 'Retry here'],
    );

    assert.equal(claude.inputs[0]!.session, claude.inputs[1]!.session);
    assert.equal(codex.inputs.length, 0);
    assert.ok(notices().some((n) => n.includes('Could not move this turn')));
    assert.equal(c.snapshot.conversation!.agent, 'claude');
    assert.deepEqual(c.snapshot.queue, []);
  });

test('reopening during the destination context read restores both original sessions and keeps the prompt queued', async (t) => {
  const { coordinator: c, f, claude, codex } = await setup(t);
  await c.selectModel({ agent: 'codex', id: 'gpt-6-astra' });
  await c.send('On Codex');
  await c.selectModel(fable);
  await c.send('On Claude');
  const id = c.snapshot.conversation!.id;
  const directory = join(conversationsPath(f.store.root), id);
  const previous = await readRecord(f.root, id);
  let saved: typeof previous | undefined;
  let rows = '';

  onConnection(codex, (session) => {
    session.contextUsage = async () => {
      saved = await readRecord(f.root, id);
      rows = readFileSync(historyPath(directory), 'utf8');

      return 5;
    };
  });

  await c.send('Resume here');
  assert.ok(saved);
  assert.equal(saved.sessions.codex!.model, astra.id);
  assert.equal(previous.sessions.codex!.model, 'gpt-6-astra');
  await c.close();
  await writeFile(recordPath(directory), JSON.stringify(saved));
  await writeFile(historyPath(directory), rows);

  const { coordinator: reopened } = await f.start(
    'A',
    { conversation: id },
    [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
  );

  assert.equal(reopened.snapshot.native?.id, previous.sessions.claude!.id);
  assert.deepEqual(reopened.snapshot.queue, ['Resume here']);
  const restored = await readRecord(f.root, id);
  assert.deepEqual(restored.sessions, previous.sessions);
  assert.equal(restored.handoff, undefined);
});

test('reopening recovers the displayed batch before its request and ignores a stale receipt', async (t) => {
  const h = await setup(t);
  const { coordinator: c, f, claude, codex } = h;
  await c.send('On Claude');
  const source = c.snapshot.native!.id;
  const id = c.snapshot.conversation!.id;
  const directory = join(conversationsPath(f.store.root), id);
  const file = recordPath(directory);
  const history = historyPath(directory);
  const append = ConversationStore.prototype.append;
  const batch = ['Part one', 'Part two'];
  const prompt = batch.join('\n');
  let before = '';
  let after = '';
  let rows = '';

  vi.spyOn(ConversationStore.prototype, 'append').mockImplementation(
    async function (this: ConversationStore, update) {
      await append.call(this, update);

      if (update.kind === 'user' && update.text === prompt) {
        before = readFileSync(file, 'utf8');
        rows = readFileSync(history, 'utf8');
      }
    },
  );

  onConnection(codex, (session) => {
    const send = session.send.bind(session);

    session.send = async (text, options) => {
      assert.equal(await options!.canStart!(), true);
      after = readFileSync(file, 'utf8');

      return send(text, { ...options, canStart: undefined });
    };
  });

  const release = c.holdPromptDelivery();

  for (const part of batch) await c.send(part);

  release();
  await settled(h);
  assert.equal(codex.inputs[0]?.prompt, prompt);
  await c.close();

  for (const committed of [false, true]) {
    await writeFile(file, committed ? after : before);
    await writeFile(history, rows);

    const { coordinator: reopened } = await f.start(
      'A',
      { conversation: id },
      [claude, codex].map((adapter) => ({ adapter, executable: adapter.id })),
    );

    const { conversation, native, queue, items } = reopened.snapshot;
    assert.equal(native?.id, committed ? codex.inputs[0]!.session : source);
    assert.equal(!!conversation!.sessions.codex, committed);
    assert.deepEqual(queue, committed ? [] : batch);

    assert.equal(
      items.filter((item) => item.kind === 'user' && item.text === prompt)
        .length,
      committed ? 1 : 0,
    );

    await reopened.close();
  }
});

for (const stage of ['before input', 'failed shutdown', 'after compact'])
  test(`image preparation failure keeps the original error and queue (${stage})`, async (t) => {
    const { coordinator: c, claude, codex, cwd, notices } = await setup(t);
    await c.send('First');
    const source = c.snapshot.native!.id;
    const connections = claude.sessions.length;
    const file = join(cwd, 'image.png');
    await writeFile(file, png(2, 2));
    const prompt = 'Inspect ' + c.paste(file, '')!;

    vi.spyOn(ConversationStore.prototype, 'saveImage').mockRejectedValueOnce(
      new Error('image failed'),
    );

    if (stage === 'failed shutdown') codex.failClose = true;

    if (stage === 'after compact')
      codex.connectUsage = { account: account(6), context: 93 };

    await c.send(prompt);
    assert.equal(c.snapshot.error, 'image failed');
    assert.deepEqual(c.snapshot.queue, [prompt]);
    assert.equal(claude.inputs.length, 1);
    assert.deepEqual(codex.inputs, []);

    if (stage === 'before input') {
      assert.equal(codex.sessions.at(-1)!.session.closed, true);
      assert.equal(c.snapshot.native?.id, source);
      assert.equal(c.snapshot.conversation!.agent, 'claude');
    } else {
      assert.equal(c.snapshot.conversation!.agent, 'codex');
      assert.equal(claude.sessions.length, connections);

      if (stage === 'failed shutdown')
        assert.ok(notices().some((text) => text.includes('Close failed')));
      else {
        assert.equal(codex.compactions.length, 1);
        assert.equal(c.snapshot.conversation!.handoff?.activated, true);
      }
    }
  });

for (const failure of ['unsent result', 'send throws', 'compact throws'])
  test(`failed setup holds delivery but reconnects the source (${failure})`, async (t) => {
    const { coordinator: c, codex, claude, notices } = await setup(t);
    await c.send('First');
    const source = c.snapshot.native!.id;

    if (failure === 'compact throws')
      codex.connectUsage = { account: account(6), context: 93 };

    onConnection(codex, (session) => {
      const reject = async () => {
        throw new Error('setup failed');
      };

      if (failure === 'compact throws') session.compact = reject;
      else if (failure === 'send throws') session.send = reject;
      else
        session.send = async () => ({
          status: 'failed',
          error: 'setup failed',
          text: '',
          inputUnsent: true,
        });
    });

    await c.send('Unsent');
    assert.ok(notices().includes('setup failed'));
    assert.deepEqual(c.snapshot.queue, ['Unsent']);
    assert.deepEqual(codex.inputs, []);
    assert.equal(claude.inputs.length, 1);
    assert.equal(c.snapshot.native?.id, source);
  });

test('a veto during the placement save sends the prompt once on the source', async (t) => {
  const { coordinator: c, claude, codex } = await setup(t);
  await c.send('First');
  const stage = ConversationStore.prototype.stageSubmission;
  let withdrawn = false;

  vi.spyOn(ConversationStore.prototype, 'stageSubmission').mockImplementation(
    async function (this: ConversationStore, write) {
      await stage.call(this, write);
      const { record } = this;

      if (
        !withdrawn &&
        record.handoff?.submission &&
        !record.handoff.activated
      ) {
        withdrawn = true;
        c.accountUsage.report('codex', account(6, false));
      }
    },
  );

  onConnection(codex, (session) => {
    session.send = async (_, options) => {
      assert.equal(await options!.canStart!(), false);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  await c.send('Next');
  assert.ok(withdrawn);

  assert.deepEqual(
    claude.inputs.map((input) => input.prompt),
    ['First', 'Next'],
  );

  assert.deepEqual(c.snapshot.queue, []);
});

test('Escape during rollback restores the saved destination and the source control binding without a retry', async (t) => {
  const {
    coordinator: c,
    claude,
    codex,
    coordination,
    binding,
  } = await setup(t);

  const older = codex.catalog.find((model) => model.id === 'gpt-6-astra')!;
  older.efforts.push('high');
  assert.ok(await c.refreshModels());
  await c.selectModel({ agent: 'codex', id: older.id, effort: 'high' });
  await c.selectModel(fable);
  await c.send('First');
  const previous = structuredClone(c.snapshot.conversation!.sessions.codex);
  assert.equal(previous?.model, older.id);
  assert.equal(previous.effort, 'high');

  onConnection(codex, (session) => {
    const close = session.close.bind(session);

    session.close = async () => {
      await c.interrupt();
      await close();
    };

    session.send = async (_, options) => {
      assert.equal(session.info.model, astra.id);
      assert.equal(session.info.effort, undefined);
      c.accountUsage.report('codex', account(6, false));
      assert.equal(await options!.canStart!(), false);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  await c.send('Second');
  assert.equal(c.snapshot.conversation!.agent, 'claude');
  assert.deepEqual(c.snapshot.conversation!.sessions.codex, previous);
  assert.equal(c.snapshot.conversation!.handoff, undefined);

  assert.equal(
    coordination.familiarBinding().activation,
    (await binding()).activation,
  );

  assert.deepEqual(c.snapshot.queue, ['Second']);
  assert.equal(claude.inputs.length, 1);
  assert.deepEqual(codex.inputs, []);
});

test('approval withdrawn immediately before submission tries the other family on the destination once', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  const prompt = 'Check again';
  await fromCodex(h, prompt);
  const first = c.snapshot.items.find((item) => item.kind === 'user')!;
  const attempts: string[] = [];

  onConnection(claude, (session) => {
    const send = session.send.bind(session);

    session.send = async (prompt, options) => {
      attempts.push(session.info.model);

      if (session.info.model === opus.id) {
        c.accountUsage.report('claude', {
          limits: [weekly(5)],
          modelLimits: [{ ...weekly(100), model: 'Opus' }],
        });

        assert.equal(await options!.canStart!(), false);

        return { status: 'interrupted', text: '', inputUnsent: true };
      }

      return send(prompt, options);
    };
  });

  await c.send(prompt);
  assert.deepEqual(attempts, [opus.id, fable.id]);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    [prompt],
  );

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    [prompt],
  );

  assert.deepEqual(
    c.snapshot.items
      .filter((item) => item.kind === 'user')
      .map(({ id, text, unread }) => [id === first.id, text, unread]),
    [
      [true, prompt, undefined],
      [false, prompt, undefined],
    ],
  );

  assert.equal(c.snapshot.native?.model, fable.id);
  assert.deepEqual(c.snapshot.queue, []);
});

test('a veto saves both queue entries before retracting their combined row', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  await c.send('First');
  const append = ConversationStore.prototype.append;
  const saved: unknown[] = [];

  vi.spyOn(ConversationStore.prototype, 'append').mockImplementation(
    async function (this: ConversationStore, update) {
      await append.call(this, update);

      if (update.kind === 'user' && update.retracted) {
        // read before the next queued save can hide a gap in crash recovery.
        const state = readFileSync(recordPath(this.directory), 'utf8');
        saved.push(JSON.parse(state).queue);
      }
    },
  );

  onConnection(codex, (session) => {
    session.send = async (_, options) => {
      c.accountUsage.report('codex', account(6, false));
      assert.equal(await options!.canStart!(), false);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  const release = c.holdPromptDelivery();
  await c.send('Line one');
  await c.send('Line two');
  release();
  await settled(h);
  assert.deepEqual(saved, [['Line one', 'Line two']]);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['First', 'Line one\nLine two'],
  );

  assert.deepEqual(c.snapshot.queue, []);
});

test('a hold after native compaction keeps the destination and resends its cleared context on release', async (t) => {
  const h = await setup(t);
  const { coordinator: c, codex } = h;
  await c.selectModel(astra);
  await c.send('On Codex');
  await c.selectModel(fable);
  await c.send('On Claude');
  const previous = c.snapshot.conversation!.sessions.codex!;
  assert.ok(previous.deliveredRevision);
  assert.ok(previous.deliveredInstructionsRevision);
  codex.connectUsage = { account: account(6), context: 93 };
  let release: (() => void) | undefined;

  onConnection(codex, (session) => {
    const compact = session.compact.bind(session);

    session.compact = async (canStart, onWrite) => {
      assert.equal(await canStart!(), true);
      onWrite!('compact');
      release = c.holdPromptDelivery();
      c.accountUsage.report('codex', account(6, false));
      session.usage.context = 5;

      return compact();
    };
  });

  await c.send('Held');
  const current = c.snapshot.conversation!;
  assert.deepEqual(codex.compactions, [previous.id]);
  assert.equal(current.agent, 'codex');
  assert.equal(current.sessions.codex!.deliveredRevision, undefined);

  assert.equal(
    current.sessions.codex!.deliveredInstructionsRevision,
    undefined,
  );

  assert.deepEqual(c.snapshot.queue, ['Held']);
  assert.ok(release);
  c.accountUsage.report('codex', account(6));
  release();
  await settled(h);
  const delivered = codex.inputs.filter((i) => i.prompt === 'Held');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.session, previous.id);
  assert.match(delivered[0]!.context!, /Fixture memory snapshot/);
  assert.deepEqual(c.snapshot.queue, []);
});

test('a manual compact joining a vetoed pre-turn compact completes on the source before delivery', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex } = h;
  await c.send('Protected');
  codex.connectUsage = { account: account(6), context: 93 };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onConnection(codex, (session) => {
    session.compact = async (canStart) => {
      entered.resolve();
      await release.promise;
      c.accountUsage.report('codex', account(6, false));
      assert.equal(await canStart!(), false);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };
  });

  const sending = c.send('Next');
  await entered.promise;
  const compacting = c.compact();
  release.resolve();
  await sending;
  assert.equal(await compacting, true);
  await settled(h);
  assert.equal(claude.compactions.length, 1);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['Protected', 'Next'],
  );

  assert.equal(codex.inputs.length, 0);
  assert.deepEqual(c.snapshot.queue, []);
});

test('a requested review that stops without edits reports every numbered blocker and its declines', async (t) => {
  const h = await harness(t);
  h.state.routes = () => [claudeRoute];

  h.state.outcome = () => ({
    findings: [
      { line: 5, blocking: true },
      { line: 7, blocking: true },
    ],
  });

  h.claude.onSend = async (prompt) => {
    if (prompt === 'Work') await h.coordination.requestReview!('plan.md');
  };

  h.claude.reply = (prompt) =>
    prompt.startsWith('Witch review:')
      ? '```json\n{"declined":[{"blocker":2,"reason":"line 7 is covered"}]}\n```'
      : undefined;

  await h.coordinator.send('Work');
  await settled(h);
  const report = reported(h);
  assert.match(report, /blockers were not applied/);
  assert.match(report, /1\. plan\.md:5: issue on line 5/);

  assert.match(
    report,
    /2\. plan\.md:7: issue on line 7\n {2}Correction: fix line 7\n {2}Declined: line 7 is covered/,
  );
});

test('queued work keeps its requester, a moved correction becomes the producer, and verification has one follow-up report', async (t) => {
  const h = await setup(t);
  const { coordinator: c, coordination, claude, codex } = h;
  const request = 'Open the PR';
  const handoffs: (string | undefined)[] = [];

  onConnection(codex, (session) => {
    const send = session.send.bind(session);

    vi.spyOn(session, 'send').mockImplementation((prompt, options) => {
      const range = options?.handoffRange?.();
      handoffs.push(range && options?.context?.slice(range.start, range.end));

      return send(prompt, options);
    });
  });

  const gate = (claude.gate = new TurnGate());
  claude.refuseSteer = true;

  claude.onSend = async (prompt) => {
    if (prompt === request) await coordination.requestReview!('plan.md');
  };

  h.state.outcome = (round, { runtime }) =>
    round === 1
      ? runtime === 'claude'
        ? { findings: [{ line: 5, blocking: true }] }
        : {}
      : resolved('corrected line five');

  codex.onSend = async (prompt) => {
    if (prompt.startsWith('Witch review:'))
      await h.setLines({ 5: 'corrected' });
  };

  const sending = c.send(request);
  await gate.entered;
  await c.send('Queued question');
  gate.open();
  await sending;
  await settled(h);

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    [request, 'Queued question'],
  );

  assert.deepEqual(
    h.actions.map((action) => (action as { of: unknown }).of),
    [
      { runtime: 'claude', model: fable.id },
      { runtime: 'codex', model: astra.id },
    ],
  );

  assert.deepEqual(
    codex.inputs.map((i) => i.purpose),
    ['review-correction', 'review-continuation'],
  );

  const [correction, followUp] = codex.inputs;

  assert.deepEqual(handoffs, [
    [
      'Pending task context from claude:\nWitch moved this turn for capacity and rebuilt context from the conversation transcript.',
      `User: ${request}`,
      'claude: Done.',
      'User: Queued question',
      'claude: Done.',
      'claude asked Witch to run: /review plan.md',
    ].join('\n\n'),
    undefined,
  ]);

  assert.match(correction!.familiarReports!.join(''), /issue on line 5/);
  assert.equal(followUp!.familiarReports!.length, 1);
  assert.match(followUp!.familiarReports![0]!, /settled: round 2/);
  assert.ok(!followUp!.context?.includes('User: Queued question'));
});

for (const stale of ['before context', 'after context', 'never'])
  test(`a report-only move to Codex checks freshness before each write (stale: ${stale})`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, codex, notices } = h;
    await c.send('First');
    const source = c.snapshot.native!.id;
    const writes: string[] = [];

    onConnection(codex, (session) => {
      const send = session.send.bind(session);

      session.send = (prompt, options) =>
        send(prompt, {
          ...options,
          onWrite(kind) {
            options!.onWrite!(kind);
            writes.push(kind);
          },
        });
    });

    await c['delivery'].familiarReport(
      c.snapshot.conversation!,
      'reader',
      'Review result',
      new AbortController().signal,
      {
        reportFile: 'review.md',
        checkTargets: async () =>
          stale === 'before context' ||
          (stale === 'after context' && writes.includes('context'))
            ? 'has a changed target'
            : undefined,
      },
    );

    await settled(h);
    assert.equal(codex.sessions.length, 1);

    if (stale === 'before context') {
      assert.deepEqual(writes, []);
      assert.equal(c.snapshot.native?.id, source);
      assert.equal(c.snapshot.conversation!.handoff, undefined);
    } else {
      assert.deepEqual(
        writes,
        stale === 'never' ? ['context', 'input'] : ['context'],
      );

      assert.equal(c.snapshot.conversation!.agent, 'codex');
    }

    assert.deepEqual(
      codex.inputs.map((input) => input.familiarReports),
      stale === 'never' ? [['File review from reader:\nReview result']] : [],
    );

    assert.equal(
      notices().filter((text) => text.includes('has a changed target')).length,
      stale === 'never' ? 0 : 1,
    );
  });

for (const compacted of [false, true])
  test(`discarding the last stale report keeps the runtime that owns native history (compacted: ${compacted})`, async (t) => {
    const h = await setup(t);
    const { coordinator: c, claude, codex, coordination, binding } = h;
    await c.send('First');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.state.routes = () => [claudeRoute];
    h.state.during = async () => entered.resolve();
    h.state.hold = release.promise;
    const reviewing = c.review('plan.md');

    try {
      await entered.promise;
      codex.skills = [{ name: 'inspect', description: 'Inspect the change' }];
      await c.selectModel(astra);
      assert.equal(await reviewing, false);
      await c.send('On Codex');
      const saved = structuredClone(c.snapshot.conversation!.sessions);
      const before = [claude.inputs.length, codex.inputs.length];
      const closing: string[] = [];
      const available = availableClaude();
      c.accountUsage.report('claude', available);
      c.accountUsage.report('codex', account(98));
      claude.connectUsage = { account: available, context: compacted ? 93 : 5 };

      onConnection(claude, (session) => {
        const close = session.close.bind(session);

        session.close = async () => {
          closing.push(c.snapshot.conversation!.agent);
          await close();
        };
      });

      await h.setLines({ 1: 'Changed after review' });
      release.resolve();

      await when(c, () =>
        h.notices().some((n) => n.includes('before the targets changed')),
      );

      await settled(h);
      assert.deepEqual([claude.inputs.length, codex.inputs.length], before);
      const current = c.snapshot.conversation!;
      assert.equal(current.agent, compacted ? 'claude' : 'codex');
      assert.deepEqual(closing, compacted ? [] : ['claude']);

      if (compacted) {
        assert.ok(saved.claude!.deliveredRevision);
        assert.deepEqual(claude.compactions, [saved.claude!.id]);
        assert.equal(current.sessions.claude!.deliveredRevision, undefined);
      } else {
        assert.deepEqual(current.sessions, saved);
        assert.equal(current.handoff, undefined);
        assert.equal(c.snapshot.native?.id, saved.codex!.id);
        assert.deepEqual(c.snapshot.skills, codex.skills);

        assert.equal(
          coordination.familiarBinding().activation,
          (await binding()).activation,
        );

        c.accountUsage.report('codex', account(5));
        await c.send('Continue');
        assert.equal(codex.inputs.at(-1)!.prompt, 'Continue');
        assert.equal(codex.inputs.at(-1)!.session, saved.codex!.id);
        assert.equal(codex.inputs.at(-1)!.familiarReports, undefined);
      }
    } finally {
      release.resolve();
      await reviewing;
    }
  });

test('cached permission cannot authorize a destination whose initial usage read times out', async (t) => {
  const { coordinator: c, claude, codex, notices } = await setup(t);
  await c.send('First');
  const joining = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();

  onConnection(codex, (session) => {
    Object.defineProperty(session, 'initialUsage', {
      get() {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        joining.resolve();

        return reading.promise;
      },
    });
  });

  const sending = c.send('Second');
  await joining.promise;
  vi.advanceTimersByTime(refreshWait);
  vi.useRealTimers();
  await sending;
  reading.resolve();
  assert.ok(notices().some((text) => text.includes('usage read timed out')));

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['First', 'Second'],
  );

  assert.equal(codex.inputs.length, 0);
});

test('a veto at review continuation dispatch leaves one untrusted report with the source', async (t) => {
  const h = await setup(t);
  const { coordinator: c, claude, codex, coordination } = h;

  claude.onSend = async (prompt) => {
    if (prompt === 'Review') await coordination.requestReview!('plan.md');
  };

  let vetoes = 0;

  onConnection(codex, (session) => {
    session.send = async (_, options) => {
      assert.equal(options?.purpose, 'review-continuation');
      c.accountUsage.report('codex', account(6, false));
      assert.equal(await options!.canStart!(), false);
      vetoes++;

      return {
        status: 'interrupted',
        text: '',
        inputUnsent: true,
        familiarReportDelivery: 'unread',
      };
    };
  });

  await c.send('Review');
  await settled(h);
  assert.equal(vetoes, 1);
  assert.equal(h.rounds.length, 1);
  assert.equal(claude.inputs[1]!.purpose, 'review-continuation');
  const report = claude.inputs[1]!.familiarReports!;
  assert.equal(report.length, 1);
  assert.match(report[0]!, /Outcome of \/review plan\.md/);
  await c.send('Last');
  assert.equal(claude.inputs.length, 3);
  assert.equal(claude.inputs[2]!.familiarReports, undefined);
});

test('an unread protected turn keeps the choice until a delivered prompt consumes it', async (t) => {
  const { coordinator: c, claude, codex } = await setup(t);
  const source = claude.sessions.at(-1)!.session;

  vi.spyOn(source, 'send').mockResolvedValueOnce({
    status: 'interrupted',
    text: '',
    inputUnread: true,
  });

  await c.send('Protected');
  await c.send('Later');

  assert.deepEqual(
    claude.inputs.map((i) => i.prompt),
    ['Protected'],
  );

  assert.deepEqual(
    codex.inputs.map((i) => i.prompt),
    ['Later'],
  );
});
