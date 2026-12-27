import { dirname } from 'node:path';
import type {
  AgentSession,
  AgentStopOptions,
  SendOptions,
  SessionInfo,
  SessionOptions,
  TurnResult,
} from './types.js';
import { sessionEffort } from './types.js';
import { NativeStop } from './shutdown.js';

/** the owner remains connected while a restricted process answers from its history. */
export class AnswerTurn {
  private active?: {
    abort: AbortController;
    session?: AgentSession;
    finished: PromiseWithResolvers<void>;
    cancelled: boolean;
    stop?: AgentStopOptions;
  };

  constructor(
    private readonly options: SessionOptions,
    private readonly connect: (
      options: SessionOptions,
    ) => Promise<AgentSession>,
  ) {}

  get busy(): boolean {
    return this.active !== undefined;
  }

  /** `guard` is the owning session's state, checked before the answer's own. */
  async run(
    guard: { closed: boolean; running: boolean; label: string },
    source: SessionInfo,
    prompt: string,
    { answer: input, context, canStart, canDispatch, onWrite }: SendOptions,
  ): Promise<TurnResult> {
    if (guard.closed) throw new Error(`The ${guard.label} session is closed`);
    if (guard.running) throw new Error('This agent is already running');
    if (!input) throw new Error('A peer answer requires its request file.');
    if (this.active) throw new Error('A peer answer is already running.');

    const active = {
      abort: new AbortController(),
      finished: Promise.withResolvers<void>(),
      session: undefined as AgentSession | undefined,
      cancelled: false,
      stop: undefined as AgentStopOptions | undefined,
    };

    this.active = active;

    // a stop before the send leaves the input unsent
    let result: TurnResult = {
      status: 'interrupted',
      text: '',
      inputUnsent: true,
    };

    const hidden = new Set<string>();

    try {
      active.session = await this.connect({
        ...this.options,
        resume: source.hasHistory ? source.id : undefined,
        model: source.model,
        effort: sessionEffort(source, source.model),
        answer: {
          ...input,
          permissionProfile: source.permissionProfile,
          controlDirectory:
            this.options.familiarBinding &&
            dirname(this.options.familiarBinding.directory),
        },
        automaticCompaction: undefined,
        // an answer refuses every request, and a reviewer of its own would approve what that refusal is there to stop
        autoReview: undefined,
        requiredHumanApproval: undefined,
        signal: active.abort.signal,
        familiarBinding: undefined,
        onUsageProcess: undefined,
        onShell: undefined,
        onProcess: async (pid) => this.options.onAnswerProcess?.(pid),
        onEvent: (event) => {
          if (event.type === 'tool') {
            if (event.title === 'StructuredOutput') hidden.add(event.id);

            if (hidden.has(event.id)) return;
          }

          if (
            event.type === 'tool' ||
            event.type === 'notice' ||
            event.type === 'retracted'
          )
            this.options.onEvent(event);
        },
      });

      if (!active.cancelled)
        result = await active.session.send(prompt, {
          context,
          purpose: 'peer-answer',
          canStart,
          canDispatch,
          onWrite,
        });
    } catch (error) {
      if (!active.cancelled || !(error instanceof NativeStop)) throw error;
    } finally {
      try {
        await active.session?.close(active.stop);
      } finally {
        const tokens = active.session?.answerUsage?.tokens() ?? [];

        if (tokens.length) void this.options.onAnswerUsage?.(tokens);

        this.active = undefined;
        active.finished.resolve();
      }
    }

    if (!active.cancelled) return result;

    // cancellation discards the answer, but cannot undo evidence of undelivered input.
    return {
      status: 'interrupted',
      text: '',
      ...(result.inputUnsent && { inputUnsent: true }),
      ...(result.inputUnread && { inputUnread: true }),
      ...(result.contextUnread && { contextUnread: true }),
      ...(result.unreadContext && { unreadContext: result.unreadContext }),
    };
  }

  async interrupt(options: AgentStopOptions = {}): Promise<void> {
    const active = this.active;

    if (!active) return;

    active.cancelled = true;
    active.stop = options;

    try {
      if (active.session)
        try {
          await active.session.interrupt(options);
        } catch (error) {
          await active.session.close(options);

          throw error;
        }
      else active.abort.abort(new NativeStop(options));
    } finally {
      await active.finished.promise;
    }
  }
}
