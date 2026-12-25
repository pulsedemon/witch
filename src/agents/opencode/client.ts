import { isAbsolute } from 'node:path';
import { z } from 'zod';

function sessionEvent<T extends string, S extends z.ZodRawShape>(
  type: T,
  shape: S,
) {
  return z.object({
    type: z.literal(type),
    data: z.object(shape),
  });
}

/** opencode emits other events that the familiar ignores. */
const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('server.connected') }),
  sessionEvent('session.model.selected', {
    sessionID: z.string(),
    model: z.object({
      id: z.string(),
      providerID: z.string(),
      variant: z.string().optional(),
    }),
  }),
  sessionEvent('session.tool.input.started', {
    id: z.string(),
    name: z.string(),
  }),
  sessionEvent('session.tool.called', { id: z.string(), input: z.unknown() }),
  sessionEvent('session.tool.success', {
    id: z.string(),
    content: z.array(z.record(z.string(), z.unknown())),
  }),
  sessionEvent('session.text.ended', {
    assistantMessageID: z.string(),
    text: z.string(),
  }),
  sessionEvent('session.reasoning.ended', { assistantMessageID: z.string() }),
  sessionEvent('session.execution.succeeded', {}),
  sessionEvent('session.execution.failed', {
    error: z.object({
      /** opencode's classification, such as `provider.quota` or `provider.rate-limit`. */
      type: z.string(),
      message: z.string(),
      /** the provider's HTTP status, when the failure came from a response. */
      status: z.number().optional(),
    }),
  }),
  sessionEvent('session.execution.interrupted', { reason: z.string() }),
]);

export type OpencodeEvent = z.infer<typeof eventSchema>;

const read = new Set<string>(
  eventSchema.options.map((option) => option.shape.type.value),
);

const createdSchema = z.object({ data: z.object({ id: z.string() }) });
/** a relative or empty name can't be compared with the control directory. */
const absolutePath = z.string().refine(isAbsolute);

const locationSchema = z.object({
  directory: absolutePath,
  project: z.object({ directory: absolutePath }),
});

/** one opencode server's HTTP API, behind its Basic auth. */
export class OpencodeClient {
  private readonly authorization: string;

  constructor(
    private readonly url: string,
    password: string,
    private readonly agent: string,
    /** opencode's id for the provider every model is selected from. */
    private readonly provider: string,
  ) {
    this.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  }

  /** the working directory and project directory the server resolved, which bound what its file tools read by path name. */
  async location(
    signal: AbortSignal,
  ): Promise<{ directory: string; project: string }> {
    const path = '/api/location';

    const response = await fetch(`${this.url}${path}`, {
      headers: { authorization: this.authorization },
      signal,
    });

    const text = await response.text();

    if (response.status !== 200)
      throw new Error(
        `opencode answered ${path} with ${response.status}: ${text}`,
      );

    const { directory, project } = locationSchema.parse(JSON.parse(text));

    return { directory, project: project.directory };
  }

  /** leave the model unset here. opencode skips the selection event for an unchanged model. */
  async createSession(signal: AbortSignal): Promise<string> {
    return createdSchema.parse(
      await this.post('/api/session', { agent: this.agent }, signal),
    ).data.id;
  }

  async setModel(
    session: string,
    model: string,
    variant: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    await this.post(
      `/api/session/${session}/model`,
      {
        model: {
          id: model,
          providerID: this.provider,
          ...(variant && { variant }),
        },
      },
      signal,
    );
  }

  async prompt(session: string, text: string, signal: AbortSignal) {
    await this.post(`/api/session/${session}/prompt`, { text }, signal);
  }

  /** reads the event stream until it ends or `signal` aborts, passing step end and failure payloads to `onStep` and each other event a familiar reads to `receive`. */
  async listen(
    receive: (event: OpencodeEvent) => void,
    signal: AbortSignal,
    onStep?: (data: unknown) => void,
  ): Promise<void> {
    const response = await fetch(`${this.url}/api/event`, {
      headers: { authorization: this.authorization },
      signal,
    });

    if (!response.ok || !response.body)
      throw new Error(
        `opencode refused its event stream: ${response.status} ${await response.text()}`,
      );

    let pending = '';
    let data: string[] = [];

    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();

    for (;;) {
      const { done, value: chunk } = await reader.read();

      if (done) return;

      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;

      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;

        if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        else if (!line && data.length) {
          const event = JSON.parse(data.join('\n')) as {
            type?: unknown;
            data?: unknown;
          };

          data = [];

          if (
            event.type === 'session.step.ended' ||
            event.type === 'session.step.failed'
          )
            onStep?.(event.data);
          else if (typeof event.type === 'string' && read.has(event.type))
            receive(eventSchema.parse(event));
        }
      }
    }
  }

  private async post(
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await fetch(`${this.url}${path}`, {
      method: 'POST',
      headers: {
        authorization: this.authorization,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });

    const text = await response.text();

    if (!response.ok)
      throw new Error(
        `opencode answered ${path} with ${response.status}: ${text}`,
      );

    return text ? JSON.parse(text) : undefined;
  }
}
