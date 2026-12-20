import assert from 'node:assert/strict';
import { vi, type TestContext } from 'vitest';
import type { AccountReading, AgentSession } from '../../src/agents/types.js';
import type { FixtureAgent } from './agent.js';
import { models } from './coordinator-exhaustion.js';
import { fixture as codexFixture } from './codex-adapter.js';
import { harness } from './review-harness.js';

export const fable = { agent: 'claude', id: 'claude-fable-5-2' };
export const opus = { agent: 'claude', id: 'claude-opus-5-5' };
export const astra = { agent: 'codex', id: 'gpt-6.2-astra' };

export const weekly = (percent: number) => ({
  window: '7D',
  percent,
  observedAt: Date.now(),
  resetsAt: Math.floor(Date.now() / 1000) + 86400,
});

export const account = (percent: number, allowed = true): AccountReading => ({
  limits: [weekly(percent)],
  ordinaryUsage: { allowed, observedAt: Date.now() },
});

export const availableClaude = (): AccountReading => ({
  limits: [weekly(5)],
  modelLimits: [],
  modelLimitsObservedAt: Date.now(),
});

export const pressure = (): AccountReading => ({
  limits: [weekly(69)],
  modelLimits: [{ ...weekly(99), model: 'Fable' }],
  funding: {
    kind: 'extra-usage',
    enabled: true,
    used: 9938,
    limit: 10000,
    decimalPlaces: 2,
    currency: 'USD',
    observedAt: Date.now(),
  },
});

export async function setup(
  t: TestContext,
  createFixture?: Parameters<typeof harness>[2],
) {
  const h = await harness(t, {}, createFixture);
  const { claude, codex, coordinator: c } = h;
  claude.reportProcess = codex.reportProcess = false;
  claude.catalog.splice(0, Infinity, ...models([opus.id, fable.id]));
  claude.latest = async () => ({ opus: opus.id, fable: fable.id });
  codex.catalog.splice(0, Infinity, ...models(['gpt-6-astra', astra.id]));
  assert.ok(await c.refreshModels());
  await c.selectModel(fable);
  const available = account(6);
  codex.connectUsage = { account: available };
  c.accountUsage.report('claude', pressure());
  c.accountUsage.report('codex', available);

  return h;
}

export async function fromCodex(
  { coordinator, claude }: Awaited<ReturnType<typeof setup>>,
  prompt: string,
) {
  await coordinator.selectModel(astra);
  await coordinator.send(prompt);
  const available = availableClaude();
  coordinator.accountUsage.report('claude', available);
  coordinator.accountUsage.report('codex', account(98));
  claude.connectUsage = { account: available };
}

export function onConnection(
  agent: FixtureAgent,
  arrange: (session: AgentSession) => void,
) {
  const connect = agent.connect.bind(agent);

  vi.spyOn(agent, 'connect').mockImplementation(async (options) => {
    const session = await connect(options);
    arrange(session);

    return session;
  });
}

export async function vetoCommittedCompaction(
  t: TestContext,
  immediate = false,
) {
  const h = await setup(t);
  const { coordinator: c, codex } = h;
  await c.send('Protected');

  onConnection(codex, (session) => {
    vi.spyOn(session, 'send').mockImplementationOnce(async (_, opts) => {
      assert.ok(await opts!.canStart!());
      opts!.onWrite!('context');

      return { status: 'interrupted', text: '', inputUnsent: true };
    });
  });

  await c.send('Moved');
  assert.equal(c.snapshot.conversation!.handoff?.activated, true);
  const { session, options } = codex.sessions.at(-1)!;

  const permit = (allowed: boolean) => {
    session.usage.account = account(7, allowed);
    options.onEvent({ type: 'usage', usage: session.usage });
  };

  vi.spyOn(session, 'contextUsage').mockResolvedValueOnce(93);
  const sent: string[] = [];

  const { session: native } = await codexFixture(undefined, {
    onClient({ method }) {
      if (method) sent.push(method);
    },
  });

  t.onTestFinished(() => native.close());
  let veto = false;

  vi.spyOn(session, 'compact').mockImplementationOnce((start, write) =>
    native.compact(start, (kind) => {
      permit(false);
      veto = true;

      try {
        write!(kind);
      } finally {
        if (immediate) permit(true);
      }
    }),
  );

  await c.send('Next');
  assert.ok(veto);
  assert.equal(sent.includes('thread/compact/start'), false);

  return { h, permit };
}
