import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentSession } from '../../src/agents/types.js';
import { handoff, type PreparedSummary } from '../../src/core/handoff.js';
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
    prepared: () => PreparedSummary,
  ) => AgentSession | undefined,
) {
  const rows: DisplayItem[] = [
    { id: 'u1', kind: 'user', text: 'migrate the store', cwd: '/w' },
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
    connect: (
      _selection: unknown,
      _ready: unknown,
      prepared: () => PreparedSummary,
    ) => Promise.resolve(connect(rows, conversation, prepared)),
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
  const { host, conversation } = lateHost((rows) => {
    rows.push({ ...assistant('tool', 'running'), kind: 'tool', done: false });
    const row = rows.at(-1)!;
    rows[rows.length - 1] = { ...row, text: 'finished', done: true };

    return {} as AgentSession;
  });

  await handoff(host, selection);
  assert.match(conversation.handoff!.summary!, /finished/);
});

test('a retry after memory recovery keeps the late run and the supplemental heading', async () => {
  let captured: PreparedSummary | undefined;

  const { host, conversation } = lateHost((rows, _conversation, prepared) => {
    rows.push(assistant('late', 'Ran the staging check.'));
    captured = prepared();

    return undefined;
  });

  await handoff(host, selection);
  assert.equal(captured?.fallback, true);
  assert.equal(captured?.supplemental, true);
  host.connect = () => Promise.resolve({} as AgentSession);
  await handoff(host, selection, { prepared: captured });
  const summary = conversation.handoff!.summary!;
  assert.match(summary, /Witch appended the conversation transcript/);
  assert.doesNotMatch(summary, /could not summarize/);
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
  });

  const summary = conversation.handoff!.summary!;
  assert.match(summary, /Final constraint: keep staging\./);
  assert.match(summary, /Ran the staging check\./);
  assert.match(summary, /Interrupted familiar abc\./);
});
