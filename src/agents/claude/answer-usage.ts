import { z } from 'zod';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AnswerTokens } from '../types.js';

const count = z.number().nullish();

const usage = z.object({
  input_tokens: count,
  cache_creation_input_tokens: count,
  cache_read_input_tokens: count,
  output_tokens: count,
  output_tokens_details: z.object({ thinking_tokens: count }).nullish(),
});

type Usage = z.infer<typeof usage>;

/** `message_delta` carries the request's id only on the SDK wrapper, which its types leave out. */
const report = z.union([
  z.object({
    type: z.literal('stream_event'),
    event: z.object({
      type: z.literal('message_start'),
      message: z.object({ id: z.string(), model: z.string(), usage }),
    }),
  }),
  z.object({
    type: z.literal('stream_event'),
    api_message_id: z.string(),
    event: z.object({ type: z.literal('message_delta'), usage }),
  }),
  z.object({
    type: z.literal('assistant'),
    message: z.object({ id: z.string(), model: z.string(), usage }),
  }),
]);

interface Request {
  model?: string;
  uncached: number;
  write: number;
  read: number;
  output: number;
  thinking: number;
}

/**
 * a peer answer's spend from its streamed requests. a request's frames report provisional usage until its final
 * `message_delta`, so each frame's non-null fields replace earlier ones. calls the stream doesn't show, such as native
 * compaction, are left out, and so is the fork's history, which the result's `modelUsage` would include.
 */
export class AnswerUsage {
  private readonly requests = new Map<string, Request>();

  receive(message: SDKMessage): void {
    const parsed = report.safeParse(message);

    if (!parsed.success) return;

    const data = parsed.data;

    if (data.type === 'assistant')
      this.update(data.message.id, data.message.usage, data.message.model);
    else if ('api_message_id' in data)
      this.update(data.api_message_id, data.event.usage);
    else
      this.update(
        data.event.message.id,
        data.event.message.usage,
        data.event.message.model,
      );
  }

  tokens(): AnswerTokens[] {
    const models = new Map<string, AnswerTokens>();

    for (const { model, ...counts } of this.requests.values()) {
      if (!model || model === '<synthetic>') continue;

      const tokens = models.get(model) ?? {
        model,
        requests: 0,
        uncached: 0,
        write: 0,
        read: 0,
        output: 0,
        thinking: 0,
      };

      tokens.requests++;
      tokens.uncached += counts.uncached;
      tokens.write += counts.write;
      tokens.read += counts.read;
      tokens.output += counts.output;
      tokens.thinking += counts.thinking;
      models.set(model, tokens);
    }

    return [...models.values()];
  }

  private update(id: string, usage: Usage, model?: string): void {
    const request = this.requests.get(id) ?? {
      uncached: 0,
      write: 0,
      read: 0,
      output: 0,
      thinking: 0,
    };

    request.model = model ?? request.model;
    request.uncached = usage.input_tokens ?? request.uncached;
    request.write = usage.cache_creation_input_tokens ?? request.write;
    request.read = usage.cache_read_input_tokens ?? request.read;
    request.output = usage.output_tokens ?? request.output;

    request.thinking =
      usage.output_tokens_details?.thinking_tokens ?? request.thinking;

    this.requests.set(id, request);
  }
}
