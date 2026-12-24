import { coordinationFixture } from '../../fixtures/coordination.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { png } from '../../fixtures/png.js';
import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { harness } from '../../fixtures/review-harness.js';
import { callControl } from '../../../src/persistence/control.js';
import { models } from '../../fixtures/coordinator-exhaustion.js';

async function setup(t: TestContext, startCodex = false, realMemory = false) {
  const listed = (ids: string[]) =>
    models(ids).map((m) => ({
      ...m,
      efforts: ['medium', 'high'],
      // a Codex phase switch needs a verified window at least as large as the current one
      contextWindows: { default: 258400, maximum: 828400 },
    }));

  const account = {
    limits: [{ window: '7D', percent: 10, observedAt: Date.now() }],
  };

  const h = await harness(
    t,
    { usage: { account, contextWindow: 200000 } },
    realMemory ? coordinationFixture : undefined,
  );

  const { coordinator: c, claude, codex } = h;

  const sonnet = 'claude-sonnet-5',
    fable = 'claude-fable-5-2',
    astra = 'gpt-6.2-astra',
    sol = 'gpt-6.2-sol';

  claude.catalog.splice(0, Infinity, ...listed([sonnet, fable]));
  claude.latest = async () => ({ sonnet, fable });
  codex.catalog.splice(0, Infinity, ...listed([astra, sol]));

  const ca = {
    ...account,
    ordinaryUsage: { allowed: true, observedAt: Date.now() },
  };

  claude.accountReading = account;
  codex.accountReading = ca;
  codex.connectUsage = { account: ca, contextWindow: 258400 };
  await c.refreshModels();
  const agent = startCodex ? codex : claude;

  const planner = agent === codex ? astra : fable,
    executor = agent === codex ? sol : sonnet;

  await c.selectModel({ agent: agent.id, id: executor });
  await c.send('setup');
  c.accountUsage.report('claude', account);
  c.accountUsage.report('codex', ca);

  return { h, c, claude, codex, agent, planner, executor, astra, sol };
}

for (const mode of [
  'separate',
  'exhaust',
  'credits',
  'stop',
  'new prompt',
  'pressure',
  'replan',
  'codex',
])
  test(`automatic phase transition with ${mode}`, async (t) => {
    const { h, c, claude, codex, agent, planner, executor, astra } =
      await setup(t, mode === 'codex');

    const seen: (string | undefined)[] = [],
      decisions: string[] = [];

    if (mode === 'pressure') {
      codex.catalog.splice(1);
      await c.refreshModels();
    }

    if (mode === 'credits') {
      const observedAt = Date.now();

      const account = {
        limits: [{ window: '7D', percent: 100, observedAt }],
        ordinaryUsage: { allowed: false, observedAt },
        funding: {
          kind: 'credits' as const,
          unlimited: false,
          available: true,
          observedAt,
        },
        creditBalance: { amount: '20.58', observedAt },
        creditAccess: { state: 'available' as const, observedAt },
      };

      codex.accountReading = account;
      codex.connectUsage = { account };
      c.accountUsage.report('codex', account);
    }

    if (mode === 'exhaust' || mode === 'credits')
      claude.exhaust = (p) => p.includes('execute phase');

    agent.onSend = async () => {
      seen.push(c.snapshot.native?.model);

      const phase =
        seen.length === 1 || (mode === 'replan' && seen.length === 3)
          ? 'plan'
          : 'execute';

      if (
        (mode === 'new prompt' && seen.length > 1) ||
        (mode === 'separate' && seen.length === 2) ||
        seen.length > (mode === 'replan' ? 4 : mode === 'separate' ? 3 : 2)
      )
        return;

      const turn = agent.inputs
        .at(-1)
        ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

      assert.ok(turn);

      const request = async () =>
        callControl(
          await h.binding(),
          { kind: 'phase', turn, phase },
          undefined,
          undefined,
          true,
        );

      const session = agent.sessions.at(-1)!.session;

      // the native command stays open until the control reply arrives.
      if (mode === 'codex') Object.assign(session, { backgroundActive: true });

      const outcome = await request();

      if (mode === 'codex') Object.assign(session, { backgroundActive: false });

      assert.equal(outcome.kind, 'phase');
      decisions.push(outcome.decision);
      const repeated = await request();
      assert.deepEqual(repeated, { ...outcome, id: repeated.id });

      if (mode === 'stop') void c.interrupt();

      if (mode === 'new prompt' && seen.length === 1)
        await c.send('new direction');

      if (mode === 'pressure')
        c.accountUsage.report('claude', {
          limits: [{ window: '7D', percent: 100, observedAt: Date.now() }],
        });
    };

    await c.send(mode === 'separate' ? 'plan only' : 'plan and implement');

    if (mode === 'separate') {
      assert.deepEqual(seen, [executor, planner]);
      await c.send('approved');
    }

    assert.equal(decisions[0], 'yield');

    assert.equal(
      c.snapshot.items.filter(
        (i) => i.kind === 'user' && i.text === 'plan and implement',
      ).length,
      mode === 'separate' ? 0 : 1,
    );

    if (mode === 'exhaust' || mode === 'credits') {
      assert.equal(codex.inputs.length, 1);
      assert.match(codex.inputs[0]!.prompt, /execute phase/);
    }

    if (mode === 'new prompt')
      assert.deepEqual(
        agent.inputs.slice(-2).map((i) => i.prompt),
        ['plan and implement', 'new direction'],
      );
    else if (mode === 'stop') assert.deepEqual(seen, [executor]);
    else if (mode === 'pressure') {
      assert.equal(c.snapshot.native?.model, astra);
      assert.equal(codex.inputs.length, 1);
      assert.match(codex.inputs[0]!.prompt, /plan phase/);
      assert.match(codex.inputs[0]!.context ?? '', /plan and implement/);
    } else if (mode === 'separate')
      assert.deepEqual(seen, [executor, planner, planner, executor]);
    else if (mode === 'replan')
      assert.deepEqual(seen, [executor, planner, executor, planner, executor]);
    else assert.deepEqual(seen, [executor, planner, executor]);
  });

test('a new design decision under Claude pressure uses Astra then Sol with the execution effort', async (t) => {
  const { h, c, claude, codex, planner, executor, astra, sol } = await setup(t);
  const seen: unknown[] = [];

  for (const agent of [claude, codex])
    agent.onSend = async (prompt) => {
      const { native, usage } = c.snapshot;

      seen.push([
        native?.model,
        native?.effort,
        usage.contextWindow,
        prompt.split(' phase')[0]!.split(' ').at(-1),
      ]);

      const phase = (['plan', 'execute', 'plan', 'execute'] as const)[
        seen.length - 1
      ];

      if (!phase) return;

      const turn = agent.inputs
        .at(-1)
        ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

      assert.ok(turn);

      const reply = await callControl(
        await h.binding(),
        { kind: 'phase', turn, phase },
        undefined,
        undefined,
        true,
      );

      assert.equal(reply.kind, 'phase');
      assert.equal(reply.decision, 'yield');

      if (seen.length === 3)
        c.accountUsage.report('claude', {
          limits: [{ window: '7D', percent: 95, observedAt: Date.now() }],
        });
    };

  const path = join(h.cwd, 'plan.png');
  await writeFile(path, png(2, 2));
  await c.send(c.paste(path, '')! + ' plan, review and implement');
  assert.equal(claude.inputs[1]!.images?.length, 1);
  assert.deepEqual(codex.inputs[0]!.images, claude.inputs[1]!.images);

  assert.deepEqual(seen, [
    [executor, undefined, 200000, 'implement'],
    [planner, 'high', 200000, 'plan'],
    [executor, 'medium', 200000, 'execute'],
    [astra, 'high', 258400, 'plan'],
    [sol, 'medium', 258400, 'execute'],
  ]);

  assert.match(codex.inputs[0]!.context ?? '', /plan, review and implement/);
});

test('a planner resumed after memory recovery can yield to execution', async (t) => {
  const { h, c, claude, codex, sol } = await setup(t, false, true);
  const { session, options } = claude.sessions.at(-1)!;
  const close = session.close.bind(session);

  session.close = async (stop) => {
    await writeFile(
      join(options.memoryDirectories[1]!, 'late.md'),
      'late note',
    );

    await close(stop);
  };

  claude.exhaust = (p) => p.includes('plan phase');

  for (const agent of [claude, codex])
    agent.onSend = async (prompt) => {
      if (
        prompt.includes('execute phase') ||
        (agent === claude && prompt.includes('plan phase'))
      )
        return;

      const turn = agent.inputs
        .at(-1)
        ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

      assert.ok(turn);

      const reply = await callControl(
        await h.binding(),
        { kind: 'phase', turn, phase: agent === claude ? 'plan' : 'execute' },
        undefined,
        undefined,
        true,
      );

      assert.equal(reply.kind, 'phase');
      assert.equal(reply.decision, 'yield');
    };

  await c.send('plan and implement');
  assert.equal(c.snapshot.phase, 'recovery');
  await c.recoverMemory('accept');
  assert.equal(codex.inputs.length, 2);
  assert.match(codex.inputs[0]!.prompt, /plan phase/);
  assert.match(codex.inputs[1]!.prompt, /execute phase/);
  assert.equal(c.snapshot.native?.model, sol);
});

for (const between of ['nothing', '/clear', 'an unrelated request'] as const)
  test(`execution after separate approval and ${between} carries only its own images`, async (t) => {
    const { h, c, claude, codex } = await setup(t);
    let n = 0;

    claude.onSend = async (prompt) => {
      n++;

      // the planning continuation and the unrelated request ask for no phase
      if (n === 2 || prompt.includes('Rename')) return;

      const turn = claude.inputs
        .at(-1)
        ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

      assert.ok(turn);
      const phase = n === 1 ? 'plan' : 'execute';

      const reply = await callControl(
        await h.binding(),
        { kind: 'phase', turn, phase },
        undefined,
        undefined,
        true,
      );

      assert.equal(reply.kind, 'phase');
      assert.equal(reply.decision, 'yield');

      if (phase === 'execute')
        c.accountUsage.report('claude', {
          limits: [{ window: '7D', percent: 100, observedAt: Date.now() }],
        });
    };

    const path = join(h.cwd, 'diagram.png');
    await writeFile(path, png(2, 2));
    await c.send(c.paste(path, '')! + ' plan only');
    assert.equal(claude.inputs[1]!.images?.length, 1);

    if (between === '/clear') await c.clear();
    else if (between === 'an unrelated request')
      await c.send('Rename the logger');

    await c.send('Implement the approved plan');
    assert.equal(codex.inputs.length, 1);

    assert.deepEqual(
      codex.inputs[0]!.images ?? [],
      between === 'nothing' ? claude.inputs[1]!.images : [],
    );
  });

test('a phase effort is never saved as the user pin, and /clear returns to the earlier model', async (t) => {
  const { h, c, claude, executor } = await setup(t);

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    const turn = claude.inputs
      .at(-1)
      ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

    assert.ok(turn);

    await callControl(
      await h.binding(),
      { kind: 'phase', turn, phase: 'plan' },
      undefined,
      undefined,
      true,
    );
  };

  await c.send('plan only');
  const stored = () => c.snapshot.conversation?.sessions.claude;
  assert.equal(c.snapshot.native?.effort, 'high');
  assert.equal(stored()?.effort, undefined);
  assert.equal(stored()?.automatic?.effort, 'high');
  await c.clear();
  assert.equal(stored()?.model, executor);
  assert.equal(stored()?.effort, undefined);
});
