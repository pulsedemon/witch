import type { AgentEvent, UserRequest } from '../agents/types.js';

type Delivered = Exclude<AgentEvent, { type: 'exhausted' }>;

/** Codex replays pending requests during thread startup, and an answer only reaches an installed session. */
export class StartupRequests {
  /** applies a retirement and ownership update to the queue of requests shown. */
  static change(
    requests: readonly UserRequest[],
    { resolved, updated }: { resolved: string[]; updated: UserRequest[] },
  ): UserRequest[] {
    const changed = new Map(updated.map((request) => [request.id, request]));

    return requests
      .filter(({ id }) => !resolved.includes(id))
      .map((request) => changed.get(request.id) ?? request);
  }

  /** whether the request asks for a native turn no Witch turn owns. */
  static replayed(
    host: { snapshot(): { requests: readonly UserRequest[] } },
    id: string,
  ): boolean {
    return host
      .snapshot()
      .requests.some((request) => request.id === id && request.replayed);
  }

  private readonly held = new Map<string, UserRequest>();
  private holding = true;

  constructor(private readonly deliver: (event: Delivered) => void) {}

  /** holds the requests that arrive before the session is installed, and settles the held ones their retirements reach. */
  receive(event: Delivered): void {
    // a question answered as a prompt needs no session, and it survives a failed connect
    if (
      this.holding &&
      event.type === 'request' &&
      !event.request.replyAsPrompt
    )
      this.held.set(event.request.id, event.request);
    else if (event.type === 'request-resolved' && this.held.delete(event.id))
      return;
    else if (event.type === 'requests-changed') {
      const resolved = event.resolved.filter((id) => !this.held.delete(id));
      const updated = [];

      for (const request of event.updated) {
        if (this.held.has(request.id)) this.held.set(request.id, request);
        else updated.push(request);
      }

      if (resolved.length > 0 || updated.length > 0)
        this.deliver({ type: 'requests-changed', resolved, updated });
    } else this.deliver(event);
  }

  /** a listener can stop the session while one is published, and the stop's resolutions must still cancel the rest. */
  release(): void {
    this.holding = false;

    for (const [id, request] of this.held) {
      this.held.delete(id);
      this.deliver({ type: 'request', request });
    }
  }
}
