import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AnswerUsage } from '../../../src/agents/codex/answer.js';

const info = { id: 'answer-thread', model: 'gpt-6-luna' };

const update = (
  turnId: string,
  total: number,
  last: Record<string, number>,
  threadId = 'answer-thread',
) => ({
  threadId,
  turnId,
  tokenUsage: {
    total: {
      totalTokens: total,
      inputTokens: total,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    },
    last: {
      totalTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      ...last,
    },
    modelContextWindow: 828400,
  },
});

// totals from Codex 0.172.0: a fork starts at its parent's cumulative total and replays none of it
test('an answer counts each of its own responses, not the total it inherited', () => {
  const usage = new AnswerUsage();

  const responses = [
    update('own', 111518, {
      inputTokens: 22994,
      cachedInputTokens: 22784,
      outputTokens: 100,
      reasoningOutputTokens: 49,
    }),
    update('own', 134654, {
      inputTokens: 23119,
      cachedInputTokens: 22784,
      cacheWriteInputTokens: 10,
      outputTokens: 17,
      reasoningOutputTokens: 10,
    }),
  ];

  for (const data of responses) usage.receive(data, info, 'own');

  assert.deepEqual(usage.tokens(), [
    {
      model: 'gpt-6-luna',
      requests: 2,
      uncached: 210 + 325,
      write: 10,
      read: 45568,
      output: 117,
      thinking: 59,
    },
  ]);
});

test('replays, updates that add no spend and other threads count nothing', () => {
  const usage = new AnswerUsage();
  const spend = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 5 };
  // a replayed older turn sets the total the next update must pass
  usage.receive(update('older', 5000, spend), info, 'own');
  usage.receive(update('own', 5000, spend), info, 'own');
  // a context reading after compaction: total unchanged
  usage.receive(update('own', 4000, spend), info, 'own');
  usage.receive(update('own', 9000, {}), info, 'own');
  usage.receive(update('own', 99000, spend, 'subagent-thread'), info, 'own');
  usage.receive(update('own', 9500, spend), info, undefined);
  assert.deepEqual(usage.tokens(), []);
});

test('a reroute moves later responses to the new model', () => {
  const usage = new AnswerUsage();
  const spend = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 5 };
  usage.receive(update('own', 100, spend), info, 'own');

  usage.receive(
    update('own', 200, spend),
    { ...info, model: 'gpt-6.2-sol' },
    'own',
  );

  assert.deepEqual(
    usage.tokens().map(({ model, requests }) => [model, requests]),
    [
      ['gpt-6-luna', 1],
      ['gpt-6.2-sol', 1],
    ],
  );
});
