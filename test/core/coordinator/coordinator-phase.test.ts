import { coordinationFixture } from '../../fixtures/coordination.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { png } from '../../fixtures/png.js';
import { growth } from '../../fixtures/codex-compaction.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test, vi, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { notices } from '../../fixtures/coordinator.js';
import { until } from '../../fixtures/within.js';
import { harness } from '../../fixtures/review-harness.js';
import { callControl } from '../../../src/persistence/control.js';
import { models } from '../../fixtures/coordinator-exhaustion.js';
import { reportsModel } from '../../../src/core/runtime/models.js';
import { selectedModel } from '../../../src/core/runtime/selection.js';
import type { AgentSession } from '../../../src/agents/types.js';

async function setup(
  t: TestContext,
  startCodex = false,
  realMemory = false,
  /** `long` starts on a manual `[1m]` pick that the fixture reports bare, with the 1M window it runs on unless `window` says otherwise. */
  {
    long = false,
    on = 'executor',
    window = long ? 1_000_000 : 200000,
  }: { long?: boolean; on?: 'executor' | 'planner'; window?: number } = {},
) {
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
    { usage: { account, contextWindow: window } },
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

  const start = on === 'planner' ? planner : executor;
  await c.selectModel({ agent: agent.id, id: long ? start + '[1m]' : start });
  await c.send('setup');
  c.accountUsage.report('claude', account);
  c.accountUsage.report('codex', ca);

  return { h, c, claude, codex, agent, planner, executor, astra, sol };
}

for (const action of [
  'halt',
  'yield',
  'yield then halt',
  'yield then escape',
] as const)
  test(`Codex compaction recovery stops on ${action} without losing the submitted report`, async (t) => {
    const halts = action.endsWith('halt');
    const escapes = action === 'yield then escape';
    const { h, c, codex, planner, executor } = await setup(t, true);
    const { session, options } = codex.sessions.at(-1)!;
    const native = await growth({ hold: true });
    const seen: (string | undefined)[] = [];

    codex.onSend = async () => {
      seen.push(c.snapshot.native?.model);
    };

    const send = vi
      .spyOn(session, 'send')
      .mockImplementationOnce(async (prompt, input) => {
        seen.push(c.snapshot.native?.model);

        const running = native.session.send(prompt, {
          ...input,
          familiarReports: ['original report'],
        });

        await native.repeatCompaction(prompt);

        if (action !== 'halt') {
          const turn = input?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];
          assert.ok(turn);

          const result = await callControl(
            await h.binding(),
            { kind: 'phase', turn, phase: 'plan' },
            undefined,
            undefined,
            true,
          );

          assert.equal(result.kind, 'phase');
          assert.equal(result.decision, 'yield');
        }

        if (halts) {
          vi.spyOn(c['files']!, 'save').mockRejectedValueOnce(
            new Error('disk full'),
          );

          options.onEvent({ type: 'compacted' });
        }

        await writeMarker(native.cwd, 'allow-interrupt');

        if (!escapes) return running;

        const result = await running;
        void c.interrupt();

        return result;
      });

    try {
      await c.send('stalled');
      const result = await send.mock.results[0]!.value;
      assert.equal(result.familiarReportDelivery, 'consumed');
      assert.ok(!result.inputUnsent);
      assert.equal(result.status, halts ? 'failed' : 'completed');

      if (halts) assert.match(c.snapshot.error!, /disk full/);
      else if (escapes) {
        assert.equal(c['current']().lastTurn?.status, 'interrupted');
        assert.equal(c.snapshot.completedTurn, undefined);
      } else assert.match(codex.inputs.at(-1)!.prompt, /plan phase/);

      assert.equal(native.starts().length, 1);
      assert.equal(native.unsubscribed(), false);

      assert.deepEqual(
        seen,
        halts || escapes ? [executor] : [executor, planner],
      );
    } finally {
      await native.shutdown();
    }
  });

for (const mode of [
  'separate',
  'exhaust',
  'credits',
  'stop',
  'new prompt',
  'pressure',
  'replan',
  'codex',
  '1m',
])
  test(`automatic phase transition with ${mode}`, async (t) => {
    const { h, c, claude, codex, agent, planner, executor, astra } =
      await setup(t, mode === 'codex', false, { long: mode === '1m' });

    const seen: (string | undefined)[] = [],
      decisions: string[] = [],
      saved: (string | undefined)[] = [];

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
      saved.push(c.snapshot.conversation?.sessions.claude?.automatic?.model);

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

    // a 1M switch that Claude reports by its bare id still continues, and a reconnect still asks for the 1M id
    if (mode === '1m') {
      assert.deepEqual(claude.selections.slice(-2), [
        [planner + '[1m]', 'high'],
        [executor + '[1m]', 'medium'],
      ]);

      assert.deepEqual(saved, [undefined, planner + '[1m]', executor + '[1m]']);
    }
  });

test('a plan phase refused on a model limit resends its prompt on another model of the session', async (t) => {
  const { h, c, claude, codex, planner, executor } = await setup(t);
  const seen: (string | undefined)[] = [];
  const observedAt = Date.now();

  const spent = {
    limits: [{ window: '7D', percent: 100, observedAt }],
    ordinaryUsage: { allowed: false, observedAt },
  };

  codex.accountReading = spent;
  codex.connectUsage = { account: spent };
  c.accountUsage.report('codex', spent);
  let refused = false;

  claude.exhaust = (prompt) =>
    prompt.includes('plan phase') && !refused && (refused = true);

  claude.exhaustLimit = {
    window: '7D',
    model: 'Fable',
    resetsAt: Math.floor(Date.now() / 1000) + 86_400,
  };

  claude.onSend = async () => {
    seen.push(c.snapshot.native?.model);

    if (seen.length > 1) return;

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

  const sessions = claude.sessions.length;
  await c.send('plan and implement');
  assert.deepEqual(seen, [executor, planner, executor]);
  assert.equal(claude.sessions.length, sessions);
  assert.equal(codex.inputs.length, 0);

  assert.equal(
    claude.inputs.filter(({ prompt }) => prompt.includes('plan phase')).length,
    2,
  );

  assert.ok(
    notices(c).some((text) => text.includes('Continuing on claude · Sonnet 5')),
    notices(c).join('\n'),
  );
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

const request = async (
  h: Awaited<ReturnType<typeof setup>>['h'],
  agent: Awaited<ReturnType<typeof setup>>['claude'],
  phase: 'plan' | 'execute',
) => {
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

  return reply.decision;
};

/** a launched `[1m]` session reports the suffix until a write switches it, after which Claude reports the bare id. */
const reportSuffixUntilWrite = (session: AgentSession, model: string) => {
  const info = Object.getOwnPropertyDescriptor(session, 'info')!.get!;
  const selectModel = session.selectModel.bind(session);
  let written = false;

  session.selectModel = async (...args) => {
    await selectModel(...args);
    written = true;
  };

  Object.defineProperty(session, 'info', {
    get: () => ({
      ...info.call(session),
      ...(!written && { model: model + '[1m]' }),
    }),
  });
};

for (const form of ['bare', 'suffixed'] as const)
  test(`an effort-only plan phase on a 1M session reported ${form} keeps its single [1m] id and continues`, async (t) => {
    const { h, c, claude, codex, planner } = await setup(t, false, false, {
      long: true,
      on: 'planner',
    });

    claude.onSend = async (prompt) => {
      if (prompt.includes('plan phase')) return;

      const { session } = claude.sessions.at(-1)!;

      if (form === 'suffixed') reportSuffixUntilWrite(session, planner);

      // the live reading alone is exhausted once the selection applies, as an expired window would be
      const selectModel = session.selectModel.bind(session);

      session.selectModel = async (...args) => {
        await selectModel(...args);
        const usage = session.usage;

        Object.defineProperty(session, 'usage', {
          get: () => ({
            ...usage,
            account: {
              limits: [{ window: '7D', percent: 100, observedAt: Date.now() }],
            },
          }),
        });
      };

      assert.equal(await request(h, claude, 'plan'), 'yield');
    };

    await c.send('plan only');
    assert.deepEqual(claude.selections.at(-1), [planner + '[1m]', 'high']);
    assert.match(claude.inputs.at(-1)!.prompt, /plan phase/);
    assert.equal(codex.inputs.length, 0);
    assert.equal(c.snapshot.phase, 'idle');
  });

for (const [where, smaller] of [
  ['selection', false],
  ['save', false],
  ['save of a target that Claude reports on a smaller window', true],
] as const)
  test(`new input during a 1M phase ${where} puts the 1M id back`, async (t) => {
    const { h, c, claude, planner, executor } = await setup(t, false, false, {
      long: true,
    });

    let sending: Promise<void> | undefined;
    let interrupted = false;

    const interrupt = () => {
      if (interrupted) return;

      interrupted = true;
      sending = c.send('new direction');
    };

    claude.onSend = async (prompt) => {
      if (prompt.includes('Continue') || prompt === 'new direction') return;

      const { session } = claude.sessions.at(-1)!;
      const selectModel = session.selectModel.bind(session);

      if (smaller)
        session.selectModel = async (model, ...rest) => {
          await selectModel(model, ...rest);
          const usage = session.usage;

          if (model === planner + '[1m]')
            Object.defineProperty(session, 'usage', {
              get: () => ({ ...usage, contextWindow: 200000 }),
            });
        };

      if (where === 'selection')
        session.selectModel = async (model, ...rest) => {
          await selectModel(model, ...rest);

          if (model === planner + '[1m]') interrupt();
        };
      else {
        const internal = c as unknown as { save(): Promise<void> };
        const save = internal.save.bind(c);

        internal.save = async () => {
          if (
            c.snapshot.conversation?.sessions.claude?.automatic?.model ===
            planner + '[1m]'
          )
            interrupt();

          await save();
        };
      }

      assert.equal(await request(h, claude, 'plan'), 'yield');
    };

    await c.send('plan and implement');
    await sending;
    const models = claude.selections.map(([model]) => model);
    assert.deepEqual(models.slice(-2), [planner + '[1m]', executor + '[1m]']);

    // a rollback leaves no automatic choice behind, and a restore saves the 1M id the reconnect asks for
    assert.equal(
      c.snapshot.conversation?.sessions.claude?.automatic?.model,
      where === 'selection' ? undefined : executor + '[1m]',
    );

    assert.ok(!claude.inputs.some(({ prompt }) => /plan phase/.test(prompt)));
  });

test.for(['switch', 'reroute'] as const)(
  'a prompt arriving during a phase save keeps growth after a %s',
  async (mode, t) => {
    const rerouted = mode === 'reroute';

    const { h, c, codex, executor, planner } = await setup(t, true, false, {
      on: rerouted ? 'planner' : 'executor',
    });

    const configured = rerouted ? planner : executor;
    const { session, options } = codex.sessions.at(-1)!;
    const target = c.snapshot.models.find((m) => m.id === planner)!;

    if (!rerouted) target.contextWindows = { default: 900000, maximum: 950000 };

    const select = session.selectModel.bind(session);

    const report = (grownFor?: string) => {
      session.info.grownFor = grownFor;

      const windows = c.snapshot.models.find(
        (m) => m.id === session.info.model,
      )!.contextWindows!;

      session.usage.contextWindow =
        session.info.model === grownFor ? windows.maximum : windows.default;

      options.onEvent({ type: 'info', info: session.info });
      options.onEvent({ type: 'usage', usage: session.usage });
    };

    session.info.contextWindow = 'default';
    session.info.model = executor;
    report(configured);

    session.selectModel = async (model, effort, window, growth) => {
      await select(model, effort, window);

      if (model === executor) assert.equal(window, 'default');

      const retained = window === undefined && model === session.info.grownFor;
      report(growth || retained ? model : undefined);
    };

    const save = c['save'].bind(c);
    let queued: Promise<void> | undefined;
    let observed: [string, number | undefined] | undefined;

    c['save'] = async () => {
      if (
        c.snapshot.conversation?.sessions.codex?.automatic?.model === planner
      ) {
        c['save'] = save;
        queued = c.send('new direction');
      }

      await save();
    };

    codex.onSend = async (prompt) => {
      if (prompt === 'new direction')
        observed = [session.info.model, session.usage.contextWindow];
      else if (prompt === 'plan this')
        assert.equal(await request(h, codex, 'plan'), 'yield');
    };

    await c.send('plan this');
    await queued;
    assert.deepEqual(observed, [configured, 828400]);
    assert.equal(c.snapshot.conversation?.sessions.codex?.grownFor, configured);

    assert.equal(
      c.snapshot.conversation?.sessions.codex?.contextWindow,
      'default',
    );

    assert.ok(
      !codex.inputs.some(({ prompt }) => prompt.includes('plan phase')),
    );
  },
);

test('a [1m] phase target that Claude reports on a smaller window does not continue', async (t) => {
  const { h, c, claude, planner } = await setup(t, false, false, {
    long: true,
  });

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    const { session } = claude.sessions.at(-1)!;
    const selectModel = session.selectModel.bind(session);

    session.selectModel = async (...args) => {
      await selectModel(...args);
      const usage = session.usage;

      Object.defineProperty(session, 'usage', {
        get: () => ({ ...usage, contextWindow: 200000 }),
      });
    };

    assert.equal(await request(h, claude, 'plan'), 'yield');
  };

  await c.send('plan only');
  assert.deepEqual(claude.selections.at(-1)![0], planner + '[1m]');
  assert.ok(!claude.inputs.some(({ prompt }) => /plan phase/.test(prompt)));
});

test('a 1M pick on a window capped below 1M keeps the [1m] id through a phase and continues', async (t) => {
  const { h, c, claude, planner } = await setup(t, false, false, {
    long: true,
    window: 900000,
  });

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    assert.equal(await request(h, claude, 'plan'), 'yield');
  };

  await c.send('plan only');
  assert.equal(claude.selections.at(-1)![0], planner + '[1m]');
  assert.match(claude.inputs.at(-1)!.prompt, /plan phase/);
});

test('a phase whose window stays unread after the switch still continues', async (t) => {
  const { h, c, claude, planner } = await setup(t, false, false, {
    long: true,
  });

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    const { session } = claude.sessions.at(-1)!;
    const selectModel = session.selectModel.bind(session);

    // the switch clears the reading and the read that follows fails
    session.selectModel = async (...args) => {
      await selectModel(...args);
      const usage = session.usage;

      Object.defineProperty(session, 'usage', {
        get: () => ({ ...usage, contextWindow: undefined }),
      });
    };

    assert.equal(await request(h, claude, 'plan'), 'yield');
  };

  await c.send('plan only');
  assert.equal(claude.selections.at(-1)![0], planner + '[1m]');
  assert.match(claude.inputs.at(-1)!.prompt, /plan phase/);
});

test('an effort-only phase on a natively 1M session with a bare selection writes the bare id', async (t) => {
  const { h, c, claude, planner } = await setup(t, false, false, {
    on: 'planner',
    window: 1_000_000,
  });

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    assert.equal(await request(h, claude, 'plan'), 'yield');
  };

  await c.send('plan only');
  assert.deepEqual(claude.selections.at(-1), [planner, 'high']);
  assert.match(claude.inputs.at(-1)!.prompt, /plan phase/);
});

test('a native 1M window carries to the phase model of a bare selection as its [1m] id', async (t) => {
  const { h, c, claude, planner } = await setup(t, false, false, {
    window: 1_000_000,
  });

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    assert.equal(await request(h, claude, 'plan'), 'yield');
  };

  await c.send('plan only');
  assert.equal(claude.selections.at(-1)![0], planner + '[1m]');
  assert.match(claude.inputs.at(-1)!.prompt, /plan phase/);
});

test('a phase that Claude reports on another model is not announced or continued', async (t) => {
  const { h, c, claude } = await setup(t);

  claude.onSend = async (prompt) => {
    if (prompt.includes('plan phase')) return;

    const { session } = claude.sessions.at(-1)!;
    const info = Object.getOwnPropertyDescriptor(session, 'info')!.get!;
    const selectModel = session.selectModel.bind(session);

    session.selectModel = async (...args) => {
      await selectModel(...args);

      Object.defineProperty(session, 'info', {
        get: () => ({ ...info.call(session), model: 'claude-other' }),
      });
    };

    assert.equal(await request(h, claude, 'plan'), 'yield');
  };

  await c.send('plan only');

  assert.ok(
    !c.snapshot.items.some(
      ({ kind, text }) => kind === 'notice' && text.startsWith('Changed '),
    ),
  );

  assert.ok(!claude.inputs.some(({ prompt }) => /plan phase/.test(prompt)));
});

for (const form of ['bare', 'suffixed'] as const)
  test(`an effort-only phase whose window shrinks as the turn starts does not continue, reported ${form}`, async (t) => {
    const { h, c, claude, planner } = await setup(t, false, false, {
      long: true,
      on: 'planner',
    });

    claude.onSend = async (prompt) => {
      if (prompt.includes('plan phase')) return;

      const { session } = claude.sessions.at(-1)!;

      if (form === 'suffixed') reportSuffixUntilWrite(session, planner);

      // the turn reads the window again before it starts, and finds it smaller
      const contextUsage = session.contextUsage.bind(session);

      session.contextUsage = async () => {
        const usage = session.usage;

        Object.defineProperty(session, 'usage', {
          get: () => ({ ...usage, contextWindow: 200000 }),
        });

        return contextUsage();
      };

      assert.equal(await request(h, claude, 'plan'), 'yield');
    };

    await c.send('plan only');
    assert.deepEqual(claude.selections.at(-1), [planner + '[1m]', 'high']);
    assert.ok(!claude.inputs.some(({ prompt }) => /plan phase/.test(prompt)));
  });

test('a bare Claude report names the model and its [1m] id', () => {
  assert.equal(reportsModel('m', 'm'), true);
  assert.equal(reportsModel('m[1m]', 'm[1m]'), true);
  assert.equal(reportsModel('m', 'm[1m]'), true);
  assert.equal(reportsModel('m[1m]', 'm'), false);
  assert.equal(reportsModel('m', 'other[1m]'), false);
});

test.each([
  ['no saved selection', {}, 'm'],
  ['a saved 1M pick', { requestedModel: 'm[1m]' }, 'm[1m]'],
  [
    'a saved manual maximum alone, which does not select [1m]',
    { contextWindow: 'maximum', requestedModel: 'm' },
    'm',
  ],
  [
    'a bare automatic selection that kept an older 1M pick',
    { requestedModel: 'm[1m]', automatic: { priorModel: 'm', model: 'm' } },
    'm',
  ],
  [
    'a 1M automatic selection',
    { requestedModel: 'm', automatic: { priorModel: 'm', model: 'm[1m]' } },
    'm[1m]',
  ],
  [
    'an automatic record without a model, which reconnect resumes by the stored one',
    { model: 'm', requestedModel: 'm[1m]', automatic: { priorModel: 'm' } },
    'm',
  ],
  [
    'a fallback over a saved 1M pick',
    { requestedModel: 'm[1m]', modelBeforeFallback: 'x' },
    'm',
  ],
])(
  'the id that reselects a bare Claude session with %s',
  (_name, saved, expected) => {
    const session = {
      info: { agent: 'claude', model: 'm' },
    } as unknown as AgentSession;

    assert.equal(
      selectedModel(session, saved as Parameters<typeof selectedModel>[1]),
      expected,
    );
  },
);

for (const phased of [false, true])
  test(`/clear after a manual 1M pick${phased ? ' and a phase change' : ''} selects the [1m] id`, async (t) => {
    const { h, c, claude, executor } = await setup(t, false, false, {
      long: true,
    });

    if (phased)
      claude.onSend = async (prompt) => {
        if (prompt.includes('plan phase')) return;

        assert.equal(await request(h, claude, 'plan'), 'yield');
      };

    if (phased) {
      await c.send('plan only');

      assert.equal(
        c.snapshot.conversation?.sessions.claude?.automatic?.priorModel,
        executor + '[1m]',
      );
    }

    await c.clear();
    assert.equal(claude.selections.at(-1)![0], executor + '[1m]');
  });

/** more than a phase transcript carries. */
const longAnswer = 'x'.repeat(120_000);

const leftOut =
  /Agent replies and tool output from the oldest exchanges did not fit and are omitted/;

test('a plan phase moved for capacity leaves out an earlier answer that does not fit', async (t) => {
  const { h, c, claude, codex } = await setup(t);
  codex.catalog.splice(1);
  await c.refreshModels();

  claude.reply = (prompt) =>
    prompt === 'Explain the cache' ? longAnswer : undefined;

  await c.send('Explain the cache');

  claude.onSend = async (prompt) => {
    if (prompt !== 'plan and implement') return;

    assert.equal(await request(h, claude, 'plan'), 'yield');

    c.accountUsage.report('claude', {
      limits: [{ window: '7D', percent: 100, observedAt: Date.now() }],
    });
  };

  await c.send('plan and implement');
  assert.equal(codex.inputs.length, 1);
  assert.match(codex.inputs[0]!.prompt, /plan phase/);
  const context = codex.inputs[0]!.context ?? '';
  assert.match(context, leftOut);
  assert.match(context, /User: Explain the cache\n\nUser: plan and implement/);
  assert.ok(!context.includes(longAnswer));
});

type Phase = 'plan' | 'execute';

/**
 * each turn's agent asks for `phases` in order, across the turn and its continuations, and the `long` turn's answers
 * overflow a phase transcript. `planner` is the planning model's own usage from that turn on, which at 100 keeps a
 * phase on the model it was requested on. the last phase runs out of usage, which leaves recovery to move it.
 */
const recoveries: Record<
  string,
  {
    turns: {
      prompt: string;
      long?: true;
      planner?: number;
      phases?: Phase[];
    }[];
    decisions: string[];
    moved: boolean;
  }
> = {
  'an approved plan': {
    turns: [
      { prompt: 'Explain the cache', long: true },
      { prompt: 'plan only', phases: ['plan'] },
      { prompt: 'approved', phases: ['execute'] },
    ],
    decisions: ['yield', 'yield'],
    moved: true,
  },
  'an execution planned in place': {
    turns: [
      { prompt: 'Explain the cache', long: true },
      { prompt: 'plan only', phases: ['plan'] },
      { prompt: 'Rename the logger' },
      { prompt: 'plan and implement', phases: ['plan', 'execute'] },
    ],
    decisions: ['yield', 'continue', 'yield'],
    moved: true,
  },
  'a plan made after an execution that ran in place': {
    turns: [
      { prompt: 'Implement the cache', phases: ['execute'] },
      { prompt: 'plan only', planner: 100, phases: ['plan'] },
      { prompt: 'approved', long: true, phases: ['execute'] },
      {
        prompt: 'plan and implement',
        planner: 10,
        phases: ['plan', 'execute'],
      },
    ],
    decisions: ['yield', 'continue', 'continue', 'yield', 'yield'],
    moved: true,
  },
  'a plan made after an execution that followed its plan in one turn': {
    turns: [
      { prompt: 'plan only', phases: ['plan'] },
      { prompt: 'plan and implement', long: true, phases: ['plan', 'execute'] },
      { prompt: 'plan and implement the logs', phases: ['plan', 'execute'] },
    ],
    decisions: ['yield', 'continue', 'yield', 'yield', 'yield'],
    moved: true,
  },
  'an approval after an unrelated request': {
    turns: [
      { prompt: 'Explain the cache', long: true },
      { prompt: 'plan only', phases: ['plan'] },
      { prompt: 'Rename the logger' },
      { prompt: 'approved', phases: ['execute'] },
    ],
    decisions: ['yield', 'yield'],
    moved: false,
  },
  'a request to implement a plan': {
    turns: [
      { prompt: 'Explain the cache', long: true },
      { prompt: 'plan only', phases: ['plan'] },
      { prompt: 'Implement the approved plan', phases: ['execute'] },
    ],
    decisions: ['yield', 'yield'],
    moved: false,
  },
  'an approval of a long plan revised in a later turn': {
    turns: [
      { prompt: 'plan only', long: true, phases: ['plan'] },
      { prompt: 'plan the logs too', phases: ['plan'] },
      { prompt: 'approved', phases: ['execute'] },
    ],
    decisions: ['yield', 'continue', 'yield'],
    moved: false,
  },
  'a long plan made again before implementing': {
    turns: [
      { prompt: 'plan only', long: true, phases: ['plan'] },
      { prompt: 'Implement the approved plan', phases: ['plan', 'execute'] },
    ],
    decisions: ['yield', 'continue', 'yield'],
    moved: false,
  },
};

for (const [name, { turns, decisions, moved }] of Object.entries(recoveries))
  test(`usage recovery of ${name} ${moved ? 'moves it without the earlier answer' : 'keeps every answer or refuses'}`, async (t) => {
    const { h, c, claude, codex } = await setup(t);
    const decided: string[] = [];

    for (const [
      index,
      { prompt, long, planner, phases = [] },
    ] of turns.entries()) {
      const rest = [...phases];
      let spent = false;

      if (planner !== undefined) {
        const week = (percent: number) => ({
          window: '7D',
          percent,
          observedAt: Date.now(),
        });

        c.accountUsage.report('claude', {
          limits: [week(10)],
          modelLimits: [{ ...week(planner), model: 'Fable' }],
        });
      }

      claude.reply = () => (long ? longAnswer : undefined);
      claude.exhaust = () => spent;

      claude.onSend = async (sent) => {
        // a phase the agent is told to continue in place lets the same turn ask for the next
        for (let phase = rest.shift(); phase; phase = rest.shift()) {
          const decision = await request(h, claude, phase);
          decided.push(decision);

          if (decision === 'yield') return;
        }

        spent = index === turns.length - 1 && sent !== prompt;
      };

      await c.send(prompt);
    }

    assert.deepEqual(decided, decisions);
    const context = codex.inputs[0]?.context ?? '';

    if (moved) {
      assert.equal(codex.inputs.length, 1);
      assert.match(codex.inputs[0]!.prompt, /execute phase/);
      assert.match(context, leftOut);
      assert.match(context, new RegExp(`User: ${turns.at(-1)!.prompt}`));
      assert.ok(!context.includes(longAnswer));
    } else {
      assert.equal(codex.inputs.length, 0);

      assert.ok(
        c.snapshot.items.some(
          ({ kind, text }) =>
            kind === 'notice' &&
            text ===
              'The phase handoff cannot retain the task directions and approvals.',
        ),
      );
    }
  });

/** plans on the planner model and returns startRun, which opens the agent's own run the way a reviewer's report starts one after the turn. */
async function afterPlanning(t: TestContext) {
  const f = await setup(t);
  const { h, c, claude, planner, executor } = f;
  const seen: (string | undefined)[] = [];
  let planTurn: string | undefined;

  const request = async (turn: string | undefined, phase: 'plan' | 'execute') =>
    callControl(
      await h.binding(),
      { kind: 'phase', turn: turn!, phase },
      undefined,
      undefined,
      true,
    );

  claude.onSend = async (prompt) => {
    seen.push(c.snapshot.native?.model);

    const turn = claude.inputs
      .at(-1)
      ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

    if (prompt === 'plan only') {
      const reply = await request(turn, 'plan');
      assert.equal(reply.kind === 'phase' && reply.decision, 'yield');
    } else if (prompt.includes('plan phase')) planTurn = turn;
  };

  await c.send('plan only');
  assert.deepEqual(seen, [executor, planner]);
  assert.ok(planTurn);
  const { options } = claude.sessions.at(-1)!;

  const startRun = async () => {
    options.onEvent({ type: 'running', running: true });
    await until('the run', () => c.snapshot.nativeRunning === true);
  };

  return {
    ...f,
    seen,
    planTurn,
    sent: claude.inputs.length,
    request,
    options,
    startRun,
  };
}

test('an execute request from a run the agent starts after the planning turn switches once that run completes', async (t) => {
  const { claude, executor, seen, sent, planTurn, request, options, startRun } =
    await afterPlanning(t);

  await startRun();
  const reply = await request(planTurn, 'execute');
  assert.equal(reply.kind === 'phase' && reply.decision, 'yield');
  assert.equal(claude.inputs.length, sent);
  options.onEvent({ type: 'running', running: false, run: 'completed' });

  await until('the execute continuation', () =>
    claude.inputs.at(-1)!.prompt.includes('execute phase'),
  );

  assert.equal(seen.at(-1), executor);
  assert.equal(claude.inputs.length, sent + 1);
});

test('an execute request from a run that ends unfinished is canceled', async (t) => {
  const { c, claude, planner, sent, request, planTurn, options, startRun } =
    await afterPlanning(t);

  await startRun();
  const reply = await request(planTurn, 'execute');
  assert.equal(reply.kind === 'phase' && reply.decision, 'yield');
  options.onEvent({ type: 'running', running: false, run: 'unfinished' });

  await until('the cancellation', () =>
    notices(c).includes('Canceled pending execute switch.'),
  );

  assert.equal(claude.inputs.length, sent);
  assert.equal(c.snapshot.native?.model, planner);
});

test('a phase request is refused with no run open and after another turn begins', async (t) => {
  const { c, claude, request, planTurn, startRun, options } =
    await afterPlanning(t);

  const idle = await request(planTurn, 'execute');
  assert.equal(idle.kind, 'error');

  assert.match(
    idle.kind === 'error' ? idle.message : '',
    /This turn can no longer change phase\./,
  );

  await startRun();
  options.onEvent({ type: 'running', running: false, run: 'completed' });
  await until('the run end', () => c.snapshot.nativeRunning === false);
  await c.send('unrelated request');

  // send returns once the prompt is queued behind a running drain, before its turn begins
  await until(
    'the unrelated turn',
    () => claude.inputs.at(-1)!.prompt === 'unrelated request',
  );

  const later = await request(planTurn, 'execute');
  assert.equal(later.kind, 'error');

  assert.match(
    later.kind === 'error' ? later.message : '',
    /A phase change requires the current user turn\./,
  );
});

test('a continue decision from a run the agent starts leaves the next turn free to switch', async (t) => {
  const { c, claude, executor, planTurn, request, options, startRun } =
    await afterPlanning(t);

  await startRun();
  await c.send('next task');
  assert.equal(c.snapshot.queue.length, 1);
  const reply = await request(planTurn, 'execute');
  assert.equal(reply.kind === 'phase' && reply.decision, 'continue');
  let next: string | undefined;

  claude.onSend = async (prompt) => {
    if (prompt !== 'next task') return;

    const turn = claude.inputs
      .at(-1)
      ?.context?.match(/--phase-turn ([a-f0-9-]+)/)?.[1];

    const asked = await request(turn, 'execute');
    next = asked.kind === 'phase' ? asked.decision : asked.kind;
  };

  options.onEvent({ type: 'running', running: false, run: 'completed' });

  await until('the execute continuation', () =>
    claude.inputs.at(-1)!.prompt.includes('execute phase'),
  );

  assert.equal(next, 'yield');
  assert.equal(c.snapshot.native?.model, executor);
});
