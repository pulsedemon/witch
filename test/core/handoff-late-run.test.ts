import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentSession } from '../../src/agents/types.js';
import { handoff, HandoffReplies } from '../../src/core/handoff.js';
import type { Memory } from '../../src/memory/memory.js';
import { initialSnapshot, type Snapshot } from '../../src/core/snapshot.js';
import type { DisplayItem } from '../../src/core/state.js';
import { record } from '../fixtures/store.js';

const selection = { agent: 'codex', id: 'm' };

const assistant = (id: string, text: string): DisplayItem => ({
  id,
  kind: 'assistant',
  title: 'claude',
  text,
  cwd: '/w',
});

/** a source that answers the summary request, then lets `connect` change the transcript. */
function lateHost(
  connect: (
    rows: DisplayItem[],
    conversation: ReturnType<typeof record>,
  ) => AgentSession | undefined | Promise<AgentSession | undefined>,
  seed: DisplayItem[] = [],
) {
  const rows: DisplayItem[] = [
    { id: 'u1', kind: 'user', text: 'migrate the store', cwd: '/w' },
    ...seed,
  ];

  const conversation = record('c', '/w', 'claude');

  const host = {
    conversation: () => conversation,
    snapshot: (): Snapshot => ({ ...initialSnapshot([]), items: rows }),
    memory: () => ({}) as Memory,
    coordination: () => undefined,
    cancelled: () => false,
    closed: () => false,
    session: (): AgentSession | undefined => undefined,
    send: () => {
      rows.push(assistant('summary', 'Pending staging check.'));

      return Promise.resolve({
        status: 'completed' as const,
        text: 'Pending staging check.',
      });
    },
    connect: () => Promise.resolve(connect(rows, conversation)),
    select: () =>
      Promise.resolve({ id: 'codex-session', model: 'm', hasHistory: false }),
    disconnect: () => Promise.resolve(),
    save: () => Promise.resolve(),
    publish: () => {},
    notice: () => {},
    activated: () => {},
  };

  return { host, conversation, rows };
}

test('a run the source completes while connect waits reaches the destination context', async () => {
  const { host, conversation } = lateHost((rows) => {
    rows.push(assistant('late', 'Ran the staging check.'));

    return {} as AgentSession;
  });

  await handoff(host, selection);
  const summary = conversation.handoff!.summary!;
  assert.match(summary, /Pending staging check\./);
  assert.match(summary, /Witch appended the conversation transcript/);
  assert.doesNotMatch(summary, /could not summarize/);
  assert.match(summary, /claude: Ran the staging check\./);
});

test('a row the source finishes in place counts as late work', async () => {
  const running: DisplayItem = {
    ...assistant('tool', 'running'),
    kind: 'tool',
    done: false,
  };

  const { host, conversation } = lateHost(
    (rows) => {
      rows[rows.findIndex(({ id }) => id === 'tool')] = {
        ...running,
        text: 'finished',
        done: true,
      };

      return {} as AgentSession;
    },
    [running],
  );

  await handoff(host, selection);
  assert.match(conversation.handoff!.summary!, /finished/);
});

test('a source connection wait keeps one summary and appends the late run', async () => {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  const { host, conversation, rows } = lateHost(async (items) => {
    entered.resolve();
    await released.promise;
    items.push(assistant('late', 'Ran the staging check.'));

    return {} as AgentSession;
  });

  const moving = handoff(host, selection);
  await entered.promise;
  released.resolve();
  await moving;
  assert.equal(rows.filter(({ id }) => id === 'summary').length, 1);
  const summary = conversation.handoff!.summary!;
  assert.match(summary, /Witch appended the conversation transcript/);
  assert.match(summary, /claude: Ran the staging check\./);
});

test('a phase handoff keeps its whole task, the late reply and text added at disconnect', async () => {
  const task = `Do the whole migration. ${'x'.repeat(60_000)} Final constraint: keep staging.`;

  const request: DisplayItem = {
    id: 'u1',
    kind: 'user',
    text: task,
    cwd: '/w',
  };

  const { host, conversation, rows } = lateHost((late, record) => {
    late.push(assistant('late', 'Ran the staging check.'));
    record.handoff!.summary += '\n\nInterrupted familiar abc.';

    return {} as AgentSession;
  });

  rows[0] = request;

  await handoff(host, selection, {
    phase: 'plan' as never,
    origin: 'u1',
    balancing: new HandoffReplies([], conversation),
  });

  const summary = conversation.handoff!.summary!;
  assert.match(summary, /Final constraint: keep staging\./);
  assert.match(summary, /Ran the staging check\./);
  assert.match(summary, /Interrupted familiar abc\./);
});
