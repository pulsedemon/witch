import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import {
  beforeDeadline,
  NativeStopTimeout,
  stopDeadline,
  terminationReserveMs,
} from '../shutdown.js';
import type { AgentEvent } from '../types.js';
import { requestInterrupt, type Turn } from './input.js';
import type { JsonRpc } from './json-rpc.js';

/** a compaction that leaves the context above its own trigger starts the next one, each a full-context request. */
const loopLimit = 3;

/** what the turn's own model produces: its text, reasoning, plan and tool calls. */
const modelItems = new Set([
  'agentMessage',
  'reasoning',
  'plan',
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageView',
  'imageGeneration',
  'sleep',
]);

/** whether the turn's own model produced the item. a spawn shares its type with the reports its child sends later. */
function produced(item: { type: string; kind?: unknown }): boolean {
  return item.type === 'subAgentActivity'
    ? item.kind === 'started'
    : modelItems.has(item.type);
}

/** follows the thread's compaction items: the one in flight, and a turn's automatic ones that repeat, which it stops. */
export class CompactionItems {
  shutdown?: { done: Promise<void>; joined: boolean; join(): Promise<void> };
  private running?: { item: string; turn: string };

  constructor(
    private readonly rpc: JsonRpc,
    private readonly thread: () => string,
    private readonly onEvent: (event: AgentEvent) => void,
    /** whether the session still runs the turn and takes requests for it. */
    private readonly runs: (turn: Turn) => boolean,
    /** ends the process under a turn still running at its stop's deadline. */
    private readonly abandon: (deadline: number) => Promise<void>,
    private readonly fail: (error: string) => void,
  ) {}

  /** the turn whose compaction is in flight. */
  get turn(): string | undefined {
    return this.running?.turn;
  }

  /** stops the turn once its automatic compactions repeat with no model item between them. */
  receive(
    turn: Turn | undefined,
    item: { id: string; type: string; kind?: unknown; clientId?: unknown },
    turnId: unknown,
    completed: boolean,
  ): void {
    const own = turn?.id !== undefined && turnId === turn.id;

    if (item.type !== 'contextCompaction') {
      if (
        own &&
        completed &&
        item.type === 'userMessage' &&
        turn.pendingInput &&
        item.clientId === turn.pendingInput
      )
        turn.pendingInput = undefined;

      // an item's later frames, re-sent context, hook prompts and a child's reports arrive without the model moving
      if (own && produced(item) && !turn.counted.has(item.id)) {
        turn.counted.add(item.id);
        turn.compactions = 0;
      }

      return;
    }

    const requested = own ? turn.compaction : undefined;

    if (!completed) {
      if (requested) requested.item = item.id;

      this.running = { item: item.id, turn: z.string().parse(turnId) };
      this.onEvent({ type: 'compacting', compacting: true });

      return;
    }

    if (requested?.item === item.id) requested.completed = true;

    if (this.running?.item === item.id && this.running.turn === turnId)
      this.end();

    this.onEvent({ type: 'compacted' });

    if (!own || turn.compaction || turn.stalled || turn.counted.has(item.id))
      return;

    turn.counted.add(item.id);

    if (++turn.compactions < loopLimit) return;

    turn.stalled = `Stopped the turn: Codex compacted ${loopLimit} times in a row with no output between them, so compacting is not freeing enough context to continue.`;

    void this.stop(turn).catch((error: unknown) =>
      this.onEvent({ type: 'notice', text: errorMessage(error) }),
    );
  }

  /** waits for the turn to end whatever Codex answers, and ends the process under one that outlasts the deadline. */
  private async stop(turn: Turn): Promise<void> {
    const deadline = stopDeadline();
    void this.ask(turn);

    try {
      await beforeDeadline(
        turn.finished.promise,
        deadline - terminationReserveMs,
      );
    } catch (error) {
      if (!(error instanceof NativeStopTimeout)) throw error;

      // a closing session ends the turn by its own deadline
      if (!this.runs(turn)) return;

      // the timeout notice can synchronously trigger a stop or deliver the final frame.
      const shutdown = Promise.withResolvers<void>();

      this.shutdown = {
        done: shutdown.promise,
        joined: false,
        join() {
          this.joined = true;

          return this.done;
        },
      };

      shutdown.resolve(
        this.abandon(deadline).catch((cause: unknown) => {
          this.fail(`${turn.stalled} ${errorMessage(cause)}`);
          this.rpc.rejectPending(cause);

          throw cause;
        }),
      );

      await shutdown.promise;
    }
  }

  /**
   * asks only while the session runs the turn, since a closing one ends its input. a refusal of a request
   * this joined answered the user's stop, so it then asks once more for itself.
   */
  private async ask(turn: Turn): Promise<void> {
    if (!this.runs(turn)) return;

    const joined = turn.interruptRequest !== undefined;

    const refused = await requestInterrupt(this.rpc, this.thread(), turn).then(
      () => false,
      () => true,
    );

    if (refused && joined) await this.ask(turn);
  }

  end(): void {
    if (!this.running) return;

    this.running = undefined;
    this.onEvent({ type: 'compacting', compacting: false });
  }
}
