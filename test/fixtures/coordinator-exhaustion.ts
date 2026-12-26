import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AccountReading } from '../../src/agents/types.js';
import { Coordinator } from '../../src/core/coordinator.js';
import { StateStore } from '../../src/persistence/store.js';
import { FixtureAgent } from './agent.js';
import type { TurnGate } from './agent.js';
import { hookedGit, passThrough } from './git.js';
import { scratch } from './scratch.js';
import { seededMemory } from './seeded-memory.js';
import { onChange, within } from './within.js';

export const continuation =
  'Continue the task described by the handoff context. Check the working files before relying on statements about their state.';

/** a fresh reading of one weekly window at `percent`, stamped when it is read. */
export const reading =
  (percent: number) => async (): Promise<AccountReading> => ({
    limits: [{ window: '7D', percent, observedAt: Date.now() }],
  });

/** a reading from the live session, as Claude's usage helper reports one. */
export function liveReading(claude: FixtureAgent, percent: number) {
  claude.sessions.at(-1)!.options.onEvent({
    type: 'usage',
    usage: {
      account: { limits: [{ window: '7D', percent, observedAt: Date.now() }] },
    },
  });
}

/** the live Claude session's account read, as ClaudeUsage gives it: the read gives up at its bound with the request still running, and the switch joins it. */
export function slowRead(claude: FixtureAgent) {
  const waiting = Promise.withResolvers<void>();
  const landed = Promise.withResolvers<void>();
  let joins = 0;
  let polls = 0;
  const { session } = claude.sessions.at(-1)!;

  session.readAccountUsage = async () => {
    polls++;
  };

  session.joinAccountUsage = () => {
    joins++;
    waiting.resolve();

    return landed.promise;
  };

  return {
    waiting: waiting.promise,
    landed,
    get joins() {
      return joins;
    },
    get polls() {
      return polls;
    },
    /** delivers the reading, then ends the read the switch joined. */
    land(percent: number) {
      liveReading(claude, percent);
      landed.resolve();
    },
  };
}

export const models = (ids: string[]) =>
  ids.map((id) => ({ id, label: id, efforts: [] }));

/** a Claude labelled apart from its id, on Fable, whose exhausted turns report Fable's weekly limit without credits. */
export function fableLimited(claude: FixtureAgent) {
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

export const fableUsedUp =
  "Claude Code's Fable 7D limit is used up (resets in 2d3h; credits unavailable: out of credits)";

/** sends `First`, which runs out of usage, with `Queued` waiting behind it. */
export async function exhaustWithQueue(
  coordinator: Coordinator,
  claude: FixtureAgent,
  gate: TurnGate,
) {
  claude.gate = gate;
  claude.refuseSteer = true;
  claude.exhaust = (prompt) => prompt.includes('First');
  const sending = coordinator.send('First');
  await within(gate.entered, 2000, 'the exhausted turn');
  await coordinator.send('Queued');
  assert.deepEqual(coordinator.snapshot.queue, ['Queued']);

  return { sending };
}

/** a conversation on Claude's opus, whose CLI reports family aliases, beside a Codex with room that lists two astra versions. */
export async function exhaustion(
  prepare?: (claude: FixtureAgent, codex: FixtureAgent) => void,
) {
  const root = await scratch('witch-exhaustion-');
  const project = join(root, 'project');
  await mkdir(project);
  const store = await StateStore.open(join(root, 'state'));
  const hook = { current: passThrough };

  const memory = await seededMemory(
    join(root, 'state', 'memory.git'),
    hookedGit(hook),
  );

  const claude = new FixtureAgent('claude');
  const codex = new FixtureAgent('codex');

  claude.catalog.splice(
    0,
    Infinity,
    ...models(['claude-opus-5-5', 'claude-sonnet-5-5']),
  );

  claude.latest = async () => ({
    opus: 'claude-opus-5-5',
    sonnet: 'claude-sonnet-5-5',
  });

  codex.catalog.splice(
    0,
    Infinity,
    ...models(['gpt-6-astra', 'gpt-6.1-astra', 'gpt-6.1-sol']),
  );

  claude.accountRead = reading(10);
  codex.accountRead = reading(40);
  prepare?.(claude, codex);

  const agents = [claude, codex].map((adapter) => ({
    adapter,
    executable: adapter.id,
  }));

  const open = async (resume: boolean) => {
    const coordinator = new Coordinator(store, memory, agents);

    try {
      await coordinator.initialize(project, { continue: resume });

      if (!resume) {
        await coordinator.selectModel({
          agent: 'claude',
          id: 'claude-opus-5-5',
        });

        await onChange(
          coordinator.subscribe,
          () => Boolean(coordinator.snapshot.accounts.codex),
          'the connect read of codex',
        );
      }

      return coordinator;
    } catch (error) {
      try {
        await coordinator.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'Coordinator setup and cleanup failed',
          { cause: cleanup },
        );
      }

      throw error;
    }
  };

  const coordinator = await open(false);

  return {
    coordinator,
    claude,
    codex,
    store,
    memory,
    hook,
    reopen: () => open(true),
  };
}
