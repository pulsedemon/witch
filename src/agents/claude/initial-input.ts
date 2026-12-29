import type { Writable } from 'node:stream';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Refusal } from '../../errors.js';
import type { InputQueue } from '../input-queue.js';
import type { AgentSession, SkillCall, SendOptions } from '../types.js';
import { content } from './content.js';
import type { Content, ImageBlock, MessageRole } from './content.js';
import type { Turn } from './turn.js';

type Push = (content: Content, composed: boolean, role?: MessageRole) => string;

interface Initial {
  prompt: string;
  options: SendOptions;
  records: string[];
  blocks: ImageBlock[];
  reports?: readonly string[];
  skill?: SkillCall;
}

/**
 * pushes a turn's first input and records it on the turn. a typed send puts Witch's text in a message of its own ahead
 * of the prompt, so the prompt is the only message stamped human.
 */
export function pushInitialInput(
  turn: Turn,
  push: Push,
  { prompt, options, records, blocks, reports, skill }: Initial,
): string {
  const { context, typed, purpose = 'user' } = options;

  const lead =
    typed && (records.length || context !== undefined || reports?.length)
      ? push(
          content(records, context ?? '', [], undefined, reports),
          true,
          'context',
        )
      : undefined;

  const input =
    context === undefined
      ? prompt
      : `${context}\n\n${purpose === 'user' ? 'User' : 'Witch'} request:\n${prompt}`;

  // a typed spell's prompt is its command, which goes as the last block
  const uuid = push(
    typed
      ? content([], skill ? '' : prompt, blocks, skill)
      : content(records, input, blocks, skill, reports),
    !skill && prompt.trim().startsWith('/'),
    typed && 'typed',
  );

  turn.context = lead ?? (context === undefined ? undefined : uuid);

  if (lead) {
    // a refused context message fails the turn, as the single message it replaces did
    turn.inputs.set(lead, { pending: true });
    turn.commandRecords.set(lead, { records, writeAttempted: false });
  }

  turn.initialInput = uuid;
  turn.initialReportDelivery = reports?.length ? 'unconfirmed' : undefined;
  turn.inputs.set(uuid, { pending: true });

  turn.commandRecords.set(uuid, {
    records: lead ? [] : records,
    writeAttempted: false,
  });

  return uuid;
}

/** the SDK consumes its queue asynchronously. only a matching stdin write can spend a prompt. */
export class InputWrites {
  private readonly pending = new Map<string, () => void | false>();
  private readonly gates = new Map<string, () => Promise<boolean>>();

  constructor(
    private readonly session: {
      current(): Turn | undefined;

      closed(): boolean;

      guard(write: SendOptions['onWrite']): SendOptions['onWrite'];

      unsent(turn: Turn): void;

      idle(turn: Turn): void;
    },
  ) {}

  active(turn: Turn) {
    return (
      this.session.current() === turn &&
      !this.session.closed() &&
      !turn.interrupted
    );
  }

  observe(stdin: Writable) {
    const write = stdin.write;

    stdin.write = (...args) => {
      const message = JSON.parse(args[0] as string) as SDKUserMessage;

      if (message.type === 'user' && message.uuid) {
        const uuid = message.uuid;
        // the SDK can drain unguarded input after close has stopped admission.
        const input = this.session.current()?.commandRecords.get(uuid);
        const submit = this.pending.get(uuid);
        this.pending.delete(uuid);

        if (submit?.() === false) return true;

        // a writer can throw after accepting bytes, so record the attempt first.
        if (input) input.writeAttempted = true;
      }

      return Reflect.apply(write, stdin, args) as boolean;
    };
  }

  take(uuid: string) {
    const gate = this.gates.get(uuid);
    this.gates.delete(uuid);

    return gate?.();
  }

  initial(turn: Turn, uuid: string, options: SendOptions) {
    const { beforeInput, canDispatch } = options;
    const onWrite = this.session.guard(options.onWrite);

    if (beforeInput)
      this.gates.set(uuid, async () => {
        if (
          this.active(turn) &&
          (await turn.placement.wait(beforeInput).catch(() => false)) &&
          this.active(turn)
        )
          return true;

        this.pending.delete(uuid);

        if (this.session.current() === turn) this.session.unsent(turn);

        return false;
      });

    if (!onWrite && !beforeInput) return;

    if (turn.context && turn.context !== uuid)
      this.before(turn, turn.context, () => onWrite?.('context'));

    this.before(turn, uuid, () => {
      if (beforeInput && canDispatch?.() === false)
        throw new Refusal('The initial prompt is no longer current.');

      onWrite?.('input');
    });
  }

  /** followers of an unsent request must not run on their own when the SDK resumes draining. */
  withdraw(turn: Turn, input: InputQueue<SDKUserMessage & { uuid: string }>) {
    const withdrawn = input.withdraw(({ uuid }) => turn.inputs.has(uuid));

    return withdrawn.map(({ uuid }) => {
      this.pending.delete(uuid);
      this.gates.delete(uuid);

      return uuid;
    });
  }

  before(
    turn: Turn,
    uuid: string,
    onWrite: () => void,
    refused = this.session.unsent,
  ) {
    this.pending.set(uuid, () => {
      if (this.active(turn)) {
        try {
          onWrite();

          return;
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
        }
      }

      // throwing here would make the SDK tear down the whole session.
      if (this.session.current() === turn) refused(turn);

      return false;
    });
  }

  steer(
    turn: Turn,
    uuid: string,
    prompt: string,
    { contextOnly, onWrite }: NonNullable<Parameters<AgentSession['steer']>[1]>,
  ) {
    const input = {
      prompt: contextOnly || onWrite ? undefined : prompt,
      pending: true,
      contextOnly,
    };

    turn.inputs.set(uuid, input);

    if (!onWrite) return true;

    const written = Promise.withResolvers<boolean>();

    this.before(
      turn,
      uuid,
      () => {
        onWrite();
        input.prompt = contextOnly ? undefined : prompt;
        written.resolve(true);
      },
      () => {
        input.pending = false;
        written.resolve(false);
        this.session.idle(turn);
      },
    );

    return Promise.race([
      written.promise,
      turn.finished.promise.then(() => false),
    ]);
  }
}
