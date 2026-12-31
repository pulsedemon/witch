import { coordinationFixture } from '../../fixtures/coordination.js';
import { harness } from '../../fixtures/review-harness.js';
import { models } from '../../fixtures/coordinator-exhaustion.js';
import { callControl } from '../../../src/persistence/control.js';
import assert from 'node:assert/strict';
import type { TestContext } from 'vitest';

export async function setup(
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

export const request = async (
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
