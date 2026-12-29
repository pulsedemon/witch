import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { object } from './config.js';
import { fileChangeIdentity, fileChangeKey } from './items.js';
import type { JsonRpc, RpcMessage } from './json-rpc.js';
import type {
  AgentEvent,
  FileDiff,
  UserRequest,
  UserResponse,
} from '../types.js';

const questionList = z.array(
  z.object({
    id: z.string(),
    question: z.string(),
    isSecret: z.boolean().optional(),
    options: z.array(z.object({ label: z.string() })).nullable(),
  }),
);

/** a request Codex awaits an answer to, with what Witch showed for it. */
export interface OpenRequest {
  message: RpcMessage;
  request: UserRequest;
}

/** sends an offered decision and resolves its request; an unoffered one leaves the request pending. */
export function answerRequest(
  rpc: Pick<JsonRpc, 'respond'>,
  requests: Map<string, OpenRequest>,
  id: string,
  response: UserResponse,
  emit: (event: AgentEvent) => void,
  /** called with the request's turn before the answer is written. */
  answering?: (turn: unknown) => void,
): void {
  const open = requests.get(id);

  if (open?.message.id === undefined) return;

  if (open.request.decisions?.includes(response.decision) === false) return;

  answering?.(object.parse(open.message.params).turnId);
  rpc.respond(open.message.id, requestResult(open.message, response));
  requests.delete(id);
  emit({ type: 'request-resolved', id });
}

/** shows a native request to the user, or rejects it when Witch can't read or show it. */
export function openRequest(
  rpc: Pick<JsonRpc, 'reject'>,
  requests: Map<string, OpenRequest>,
  message: RpcMessage,
  proposals: ReadonlyMap<string, { diff: FileDiff[] }>,
  owns: (turn: unknown) => boolean,
  emit: (event: AgentEvent) => void,
): void {
  const refuse = (text: string) => {
    rpc.reject(message.id!, text);
    emit({ type: 'notice', text, protocolError: true });
  };

  let request;

  try {
    request = parseRequest(message, proposals, owns);
  } catch (error) {
    return refuse(
      `Witch could not read Codex's ${message.method} request: ${errorMessage(error)}`,
    );
  }

  if (!request) return refuse(`Unsupported native request: ${message.method}`);

  requests.set(request.id, { message, request });
  emit({ type: 'request', request });
}

/** each native turn's root, which ties a subagent's turn to the turn whose work it belongs to. */
export class TurnRoots {
  private readonly roots = new Map<string, string>();

  /** `dispatched` is the native turn the session's current Witch turn runs, once known. */
  constructor(private readonly dispatched: () => string | undefined) {}

  observe({ id, rootTurnId }: Record<string, unknown>): void {
    if (typeof id === 'string' && typeof rootTurnId === 'string')
      this.roots.set(id, rootTurnId);
  }

  /** whether stopping the dispatched turn stops the work of `turn`. */
  readonly owns = (turn: unknown): boolean => {
    const dispatched = this.dispatched();

    return (
      dispatched !== undefined &&
      typeof turn === 'string' &&
      (this.roots.get(turn) ?? turn) ===
        (this.roots.get(dispatched) ?? dispatched)
    );
  };
}

/** the requests Codex awaits answers to, who owns each, and the native turns an answer sent running outside Witch's own. */
export class RequestBook {
  private readonly requests = new Map<string, OpenRequest>();
  private readonly roots: TurnRoots;
  private readonly resumed = new Set<string>();
  private unfinished = false;

  constructor(
    private readonly rpc: Pick<JsonRpc, 'respond' | 'reject' | 'requireInput'>,
    private readonly proposals: ReadonlyMap<string, { diff: FileDiff[] }>,
    dispatched: () => string | undefined,
    private readonly emit: (event: AgentEvent) => void,
  ) {
    this.roots = new TurnRoots(dispatched);
  }

  open(message: RpcMessage): void {
    openRequest(
      this.rpc,
      this.requests,
      message,
      this.proposals,
      this.roots.owns,
      this.emit,
    );
  }

  /** a replayed request's answer lets its native turn run on, so the run is reported before the answer is sent. */
  respond(id: string, response: UserResponse): void {
    answerRequest(this.rpc, this.requests, id, response, this.emit, (turn) => {
      this.rpc.requireInput();

      if (
        typeof turn !== 'string' ||
        !this.requests.get(id)?.request.replayed ||
        this.resumed.has(turn)
      )
        return;

      if (!this.resumed.size) this.emit({ type: 'running', running: true });

      this.resumed.add(turn);
    });
  }

  /** a start can name the root of a subagent's turn, and a completion ends a run an answer resumed. */
  observe(method: 'turn/started' | 'turn/completed', turn: unknown): void {
    if (method === 'turn/started') this.roots.observe(object.parse(turn));
    else {
      const { id, status } = object.safeParse(turn).data ?? {};

      if (typeof id === 'string') this.endRun(id, status === 'completed');
    }
  }

  settle(ended?: Parameters<typeof settleRequests>[1]): void {
    settleRequests(this.requests, ended, this.roots.owns, this.emit);

    if (ended === true) this.endRun();
  }

  forget(id: string): void {
    this.requests.delete(id);
  }

  /** `completed` is whether the ended turn finished; closing the session ends the run with no outcome. */
  private endRun(turn?: string, completed = false): void {
    if (!this.resumed.size || (turn !== undefined && !this.resumed.has(turn)))
      return;

    this.unfinished ||= turn !== undefined && !completed;

    if (turn === undefined) this.resumed.clear();
    else this.resumed.delete(turn);

    if (this.resumed.size) return;

    this.emit({
      type: 'running',
      running: false,
      ...(turn !== undefined && {
        run: this.unfinished ? 'unfinished' : 'completed',
      }),
    });

    this.unfinished = false;
  }
}

/**
 * retires the requests of the turn that ended, or all once the session closed, and marks each surviving
 * managed approval replayed unless `owns` says the dispatched turn stops it. One event carries them all.
 */
export function settleRequests(
  requests: Map<string, OpenRequest>,
  ended: true | { thread: string; turn?: string } | undefined,
  owns: (turn: unknown) => boolean,
  emit: (event: AgentEvent) => void,
): void {
  const resolved: string[] = [];
  const updated: UserRequest[] = [];

  for (const [id, open] of requests) {
    const { threadId, turnId } = object.parse(open.message.params);

    if (
      ended === true ||
      (ended?.turn !== undefined &&
        threadId === ended.thread &&
        turnId === ended.turn)
    ) {
      requests.delete(id);
      resolved.push(id);
    } else if (managed(open.message)) {
      const replayed = !owns(turnId);

      if (replayed !== !!open.request.replayed) {
        open.request = { ...open.request, replayed: replayed || undefined };
        updated.push(open.request);
      }
    }
  }

  if (updated.length > 0 || resolved.length > 1)
    emit({ type: 'requests-changed', resolved, updated });
  else for (const id of resolved) emit({ type: 'request-resolved', id });
}

const managed = ({ method, params }: RpcMessage) =>
  method === 'item/commandExecution/requestApproval' &&
  object.parse(params).kind === 'humanCommand';

function requestResult(request: RpcMessage, response: UserResponse): unknown {
  const params = object.parse(request.params);

  switch (request.method) {
    case 'item/tool/requestUserInput':
      return {
        answers: Object.fromEntries(
          Object.entries(response.answers ?? {}).map(([key, answers]) => [
            key,
            { answers },
          ]),
        ),
      };

    case 'mcpServer/elicitation/request':
      return {
        action: response.decision,
        content: response.content ?? null,
        _meta: null,
      };

    case 'item/permissions/requestApproval':
      return {
        permissions:
          response.decision === 'accept'
            ? Object.fromEntries(
                Object.entries(object.parse(params.permissions)).filter(
                  ([, value]) => value !== null,
                ),
              )
            : {},
        scope: 'turn',
      };

    default:
      return { decision: response.decision };
  }
}

const approvalDecisions = ['accept', 'decline', 'cancel'] as const;

/** keeps the command distinguishable on a terminal that trims and normalizes text. */
const literal = (command: string) =>
  command.replace(/[^ -~]|\\| +/gu, (hidden, offset: number) =>
    hidden === '\\'
      ? '\\\\'
      : hidden.startsWith(' ')
        ? offset + hidden.length === command.length
          ? '\\u{20}'.repeat(hidden.length)
          : hidden
        : `\\u{${hidden.codePointAt(0)!.toString(16)}}`,
  );

/** undefined for an unsupported method; throws when the params don't parse. */
export function parseRequest(
  message: RpcMessage,
  proposals: ReadonlyMap<string, { diff: FileDiff[] }>,
  /** whether the dispatched turn stops the work of a native turn; absent when none is dispatched. */
  owns?: (turn: unknown) => boolean,
): UserRequest | undefined {
  const id = String(message.id);
  const data = object.parse(message.params);

  const request = {
    id,
    title: String(
      data.reason ?? data.message ?? data.command ?? message.method,
    ),
    detail: JSON.stringify(data, null, 2),
    survivesTurn: true,
  };

  if (message.method === 'item/tool/requestUserInput')
    return {
      ...request,
      kind: 'question',
      questions: questionList.parse(data.questions).map((question) => ({
        id: question.id,
        title: question.question,
        secret: question.isSecret,
        options: question.options?.map((option) => option.label) ?? [],
      })),
    };

  if (message.method === 'mcpServer/elicitation/request')
    return {
      ...request,
      kind: 'elicitation',
      url: typeof data.url === 'string' ? data.url : undefined,
      schema: data.requestedSchema
        ? object.parse(data.requestedSchema)
        : undefined,
    };

  if (message.method === 'item/fileChange/requestApproval') {
    const identity = fileChangeIdentity.safeParse(data);

    const diff = identity.success
      ? proposals.get(
          fileChangeKey(
            identity.data.threadId,
            identity.data.turnId,
            identity.data.itemId,
          ),
        )?.diff
      : undefined;

    return { ...request, kind: 'approval', ...(diff ? { diff } : {}) };
  }

  if (managed(message)) {
    const offered = z
      .array(z.unknown())
      .nullish()
      .parse(data.availableDecisions);

    const shown =
      typeof data.command === 'string' && /\S/u.test(data.command)
        ? data.command
        : undefined;

    // without a command on screen there is nothing to approve
    const decisions = approvalDecisions.filter(
      (decision) =>
        (!offered || offered.includes(decision)) &&
        (decision !== 'accept' || shown !== undefined),
    );

    if (!decisions.includes('decline') && !decisions.includes('cancel'))
      throw new Error('a managed approval must offer decline or cancel');

    // Codex replays a pending request after a resume, for a turn this session's stop cannot reach
    const replayed = !owns?.(data.turnId);

    return {
      ...request,
      ...(shown !== undefined && {
        title: literal(shown),
        commandTitle: true,
        // the escaped title is the one place the command shows
        detail: JSON.stringify({ ...data, command: undefined }, null, 2),
      }),
      kind: 'approval',
      instance: randomUUID(),
      declineFirst: true,
      warning:
        'Codex requires your approval. The command may continue off screen.',
      ...((offered || shown === undefined) && { decisions }),
      ...(replayed && { replayed }),
    };
  }

  if (
    [
      'item/commandExecution/requestApproval',
      'item/permissions/requestApproval',
    ].includes(message.method ?? '')
  )
    return { ...request, kind: 'approval' };

  return undefined;
}
