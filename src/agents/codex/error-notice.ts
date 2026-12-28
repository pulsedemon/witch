import { z } from 'zod';

const mcpStartup = z.object({
  name: z.string(),
  status: z.string(),
  error: z.string().nullish(),
});

/** posts a failed MCP server's notice once, until the server reports ready. */
export class McpFailures {
  private readonly posted = new Map<string, string>();

  constructor(private readonly post: (text: string) => void) {}

  receive(data: Record<string, unknown>): void {
    const { name, status, error } = mcpStartup.parse(data);

    if (status === 'ready') this.posted.delete(name);

    if (status !== 'failed') return;

    const text = `Codex could not start MCP server ${name}${error ? `: ${error}` : '.'}`;

    if (this.posted.get(name) === text) return;

    this.posted.set(name, text);
    this.post(text);
  }
}

const error = z.object({
  message: z.string(),
  additionalDetails: z.string().nullish(),
});

/** A retried error carries the reason behind a generic message such as "Reconnecting... 2/5"; the reason is raw error text, so it is flattened to keep the notice on one line. */
export function errorNoticeText(data: Record<string, unknown>): string {
  const { message, additionalDetails } = error.parse(data.error);

  const details = data.willRetry
    ? additionalDetails?.replace(/\s+/g, ' ').trim()
    : undefined;

  return details && details !== message ? `${message}: ${details}` : message;
}

/** posts each final error of a turn the active send doesn't own once, whether Codex reports it as an error or only on the failed completion. */
export class TurnErrors {
  private readonly posted = new Set<string>();
  private held: [turn: string, text: string][] = [];

  constructor(
    private readonly post: (text: string) => void,
    private readonly active: () =>
      { carries(id: string): boolean | undefined } | undefined,
  ) {}

  /** an `error` notification: a retry is always posted, a final one by the turn it names. */
  notification(data: Record<string, unknown>): void {
    const text = errorNoticeText(data);

    if (typeof data.turnId === 'string' && !data.willRetry)
      this.report(data.turnId, text);
    else if (data.willRetry || !this.active()) this.post(text);
  }

  /** a failed turn's completion, which may be the only place Codex reports its error. */
  report(turn: string, text: string): void {
    // an unknown owner holds the error until the dispatch reply names the send's turn
    const active = this.active();
    const own = active ? active.carries(turn) : false;

    if (own === undefined) this.held.push([turn, text]);
    else if (!own && !this.posted.has(turn)) {
      this.posted.add(turn);
      this.post(text);
    }
  }

  /** the reply named the send's turn, or the send ended without one. */
  settle(own: string | undefined): void {
    const held = this.held;
    this.held = [];

    for (const [turn, text] of held)
      if (turn !== own && !this.posted.has(turn)) {
        this.posted.add(turn);
        this.post(text);
      }
  }
}
