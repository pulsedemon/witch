import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { AnswerUsage } from '../../../src/agents/claude/answer-usage.js';

const start = (id: string, model: string, output: number) =>
  ({
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: {
        id,
        model,
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 419,
          cache_read_input_tokens: 1311,
          output_tokens: output,
        },
      },
    },
  }) as unknown as SDKMessage;

const frame = (id: string, model: string, output: number) =>
  ({
    type: 'assistant',
    message: {
      id,
      model,
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 419,
        cache_read_input_tokens: 1311,
        output_tokens: output,
      },
    },
  }) as unknown as SDKMessage;

// the shapes Claude Code 2.1.332 streamed for a forked answer, where the final delta can omit input counts
const delta = (id: string, output: number, thinking: number) =>
  ({
    type: 'stream_event',
    api_message_id: id,
    event: {
      type: 'message_delta',
      usage: {
        input_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        output_tokens: output,
        output_tokens_details: { thinking_tokens: thinking },
      },
    },
  }) as unknown as SDKMessage;

test('each request counts once with its last reported fields, by the model that served it', () => {
  const usage = new AnswerUsage();

  for (const message of [
    start('a', 'claude-haiku-5-5', 2),
    frame('a', 'claude-haiku-5-5', 2),
    frame('a', 'claude-haiku-5-5', 2),
    delta('a', 159, 72),
    start('b', 'claude-sonnet-5-5', 3),
    frame('b', 'claude-sonnet-5-5', 3),
    delta('b', 50, 46),
  ])
    usage.receive(message);

  assert.deepEqual(usage.tokens(), [
    {
      model: 'claude-haiku-5-5',
      requests: 1,
      uncached: 2,
      write: 419,
      read: 1311,
      output: 159,
      thinking: 72,
    },
    {
      model: 'claude-sonnet-5-5',
      requests: 1,
      uncached: 2,
      write: 419,
      read: 1311,
      output: 50,
      thinking: 46,
    },
  ]);
});

test('a request cut before its final delta keeps what it streamed', () => {
  const usage = new AnswerUsage();
  usage.receive(start('a', 'claude-haiku-5-5', 8));

  assert.deepEqual(usage.tokens(), [
    {
      model: 'claude-haiku-5-5',
      requests: 1,
      uncached: 2,
      write: 419,
      read: 1311,
      output: 8,
      thinking: 0,
    },
  ]);
});

test('synthetic messages and frames without usage count nothing', () => {
  const usage = new AnswerUsage();
  usage.receive(frame('a', '<synthetic>', 5));
  usage.receive({ type: 'result', subtype: 'success' } as SDKMessage);
  assert.deepEqual(usage.tokens(), []);
});
