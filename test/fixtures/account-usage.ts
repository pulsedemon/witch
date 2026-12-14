import type {
  AccountReading,
  AgentSession,
  Limit,
} from '../../src/agents/types.js';
import { AccountUsage } from '../../src/core/runtime/usage.js';
import { FixtureAgent } from './agent.js';

/** the time the usage tests' windows are observed relative to. */
export const now = Date.now();

export const window = (
  name: string,
  percent: number,
  fields: Partial<Limit> = {},
): Limit => ({
  window: name,
  percent,
  observedAt: now - 1000,
  ...fields,
});

/** an `AccountUsage` over one fixture runtime, and every account map it publishes. */
export function readings(runtime = 'b') {
  const b = new FixtureAgent(runtime);
  const published: Record<string, AccountReading>[] = [];

  const usage = new AccountUsage(
    [{ adapter: b, executable: runtime }],
    (limits) => published.push(limits),
  );

  return { b, usage, published };
}

/** a live session for `agent` that reads its account through `readAccountUsage`, when given. */
export const live = (agent: string, readAccountUsage?: () => Promise<void>) =>
  ({
    info: { agent },
    closed: false,
    readAccountUsage,
  }) as unknown as AgentSession;
