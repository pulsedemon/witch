import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import { readLines, watchChild, withTail } from '../stderr.js';
import type { ChildExit } from '../stderr.js';
import { running, stopDeadline, terminateChild } from '../shutdown.js';
import type { AgentStopOptions } from '../types.js';

const envelope = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z
    .object({ message: z.string(), code: z.number().optional() })
    .optional(),
});

export type RpcMessage = z.infer<typeof envelope>;

export class RpcResponseError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }

  /** invalid request, unknown method, invalid parameters and overload reject submission before delivery. */
  get refused(): boolean {
    return [-32600, -32601, -32602, -32001].some((code) => code === this.code);
  }
}

interface PendingRequest {
  result: ReturnType<typeof Promise.withResolvers<unknown>>;
  accept?: (result: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** the app-server handshake every connection opens with. */
export async function initializeRpc(rpc: JsonRpc): Promise<void> {
  await rpc.request('initialize', {
    clientInfo: { name: 'witch', title: 'Witch', version: '0.1.0' },
    capabilities: { experimentalApi: true },
  });

  rpc.notify('initialized');
}

/** each page of an app-server list; the first request sends `params` exactly, since the native replays compare its keys. */
export async function* pages<T>(
  rpc: JsonRpc,
  method: string,
  params: Record<string, unknown>,
  schema: z.ZodType<{ data: T[]; nextCursor?: string | null }>,
): AsyncGenerator<T[]> {
  let request = params;

  for (;;) {
    const page = schema.parse(await rpc.request(method, request));
    yield page.data;

    if (!page.nextCursor) return;

    request = { ...params, cursor: page.nextCursor };
  }
}

export class JsonRpc {
  onMessage: (message: RpcMessage) => void = () => {};
  onExit: (error: Error) => void = () => {};
  onProtocolError: (error: Error) => void = () => {};
  private sequence = 0;
  private pending = new Map<number, PendingRequest>();
  private readonly lateOptionalReplies = new Set<number>();
  private failure?: Error;
  private readonly child: ChildExit;
  private closing?: Promise<boolean>;

  constructor(
    private readonly process: ChildProcessWithoutNullStreams,
    private readonly strict = false,
  ) {
    this.child = watchChild(process);
    readLines(process.stdout, (line) => this.receive(line));
    process.stdin.on('error', (error) => this.fail(error));
    process.on('error', (error) => this.fail(error));

    process.on('close', (code, signal) => {
      this.fail(
        new Error(
          withTail(
            `Agent process exited (${signal ?? code})`,
            this.child.tail(),
          ),
        ),
      );
    });
  }

  /**
   * `accept` reads the reply as its line arrives, before later lines in the same chunk.
   * after a deadline, strict connections reject late replies unless the request marked its reply optional.
   */
  request(
    method: string,
    params: unknown,
    {
      accept,
      deadline,
      onWrite,
    }: {
      onWrite?: () => void;
      accept?: (result: unknown) => void;
      deadline?: {
        milliseconds: number;
        message: string;
        optionalReply?: boolean;
      };
    } = {},
  ): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);

    const id = ++this.sequence;
    const result = Promise.withResolvers<unknown>();

    const timer =
      deadline &&
      setTimeout(() => {
        this.pending.delete(id);

        if (this.strict && deadline.optionalReply)
          this.lateOptionalReplies.add(id);

        result.reject(new Error(deadline.message));
      }, deadline.milliseconds);

    this.pending.set(id, { result, accept, timer });

    try {
      this.write({ id, method, params }, onWrite);
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      result.reject(error);
    }

    return result.promise;
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  reject(id: string | number, message: string): void {
    this.write({ id, error: { code: -32601, message } });
  }

  get closed(): Promise<void> {
    return this.child.closed;
  }

  close(options: AgentStopOptions = {}): Promise<boolean> {
    return (this.closing ??= this.stop(options));
  }

  private async stop(options: AgentStopOptions): Promise<boolean> {
    this.process.stdin.end();

    if (!options.restart)
      return terminateChild(
        this.process,
        this.child.closed,
        stopDeadline(options.deadline),
      );

    // killing in the tick after a failed spawn signals the caller's whole process group
    if (running(this.process)) this.process.kill('SIGTERM');

    await this.child.closed;

    return false;
  }

  private write(message: RpcMessage, onWrite?: () => void): void {
    if (this.failure) throw this.failure;

    const line = `${JSON.stringify(message)}\n`;
    onWrite?.();
    this.process.stdin.write(line);
  }

  private receive(line: string): void {
    if (this.failure) return;

    try {
      const message = envelope.parse(JSON.parse(line));
      const { method, id, error } = message;

      if (this.strict) {
        const result = Object.hasOwn(message, 'result');
        const validId = typeof id !== 'number' || Number.isInteger(id);

        const valid =
          method !== undefined
            ? !!method && !result && !error
            : typeof id === 'number' &&
              (error ? Number.isInteger(error.code) && !result : result);

        if (!validId || !valid)
          throw new Error('Witch could not read the Codex RPC message.');
      }

      if (message.method) {
        this.onMessage(message);
      } else if (typeof message.id === 'number') {
        const request = this.pending.get(message.id);

        if (!request) {
          if (this.lateOptionalReplies.delete(message.id)) return;

          if (this.strict)
            throw new Error(
              'Codex replied to a request Witch did not send or had already settled.',
            );

          return;
        }

        this.pending.delete(message.id);
        clearTimeout(request.timer);

        if (message.error)
          request.result.reject(
            new RpcResponseError(message.error.message, message.error.code),
          );
        else settle(request, message.result);
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));

      if (this.strict) this.onProtocolError(failure);

      this.fail(failure);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;

    this.failure = error;

    // a failed spawn has already set exitCode
    if (this.process.exitCode === null && this.process.signalCode === null)
      this.process.kill();

    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.result.reject(error);
    }

    this.pending.clear();
    this.onExit(error);
  }
}

function settle(request: PendingRequest, value: unknown): void {
  try {
    request.accept?.(value);
    request.result.resolve(value);
  } catch (error) {
    request.result.reject(error);
  }
}
