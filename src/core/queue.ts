import type { ConversationStore } from '../persistence/store.js';
import type { Snapshot } from './snapshot.js';
import type { ConversationRecord } from './state.js';
import type { Skill } from '../agents/types.js';
import { shellCommand, skillCall } from './prompts.js';

/**
 * a listed spell or native command, or a `!` command, takes a turn alone: a spell runs from a turn's prompt, and a
 * `!` command's reply is a turn of its own. any other `/` text, such as a path, is a prompt, but until a session lists
 * its skills any `/` text could be a spell.
 */
export function alone(prompt: string, skills?: readonly Skill[]): boolean {
  return (
    (skills
      ? skillCall(prompt, skills) !== undefined
      : prompt.trimStart().startsWith('/')) ||
    shellCommand(prompt) !== undefined
  );
}

/** the queue's next turn: a prompt that goes alone, or the prompts before the next one, a line each. */
export function nextTurn(
  queue: readonly string[],
  skills?: readonly Skill[],
): string[] {
  const command = queue.findIndex((prompt) => alone(prompt, skills));

  return queue.slice(
    0,
    command === 0 ? 1 : command < 0 ? queue.length : command,
  );
}

/** a prompt sent now keeps its place behind a queued prompt or `!` command; a spell the turn refused holds nothing. */
export function waitsBehind(
  queue: readonly string[],
  skills: readonly Skill[],
): boolean {
  return queue.some((queued) => !skillCall(queued, skills));
}

/** what is queued behind a turn's prompt and can join it: everything before the first `!` command. */
export function joining(queue: readonly string[]): string[] {
  const command = queue.findIndex(
    (prompt) => shellCommand(prompt) !== undefined,
  );

  return queue.slice(0, command < 0 ? queue.length : command);
}

/**
 * steers the prompts in order, and gives `back` those still owed to the queue: a refused spell, which holds nothing,
 * and a refused prompt with the ones after it. a steer that throws gives back its prompt and the rest.
 */
export async function steerInOrder(
  prompts: readonly string[],
  skills: readonly Skill[],
  steer: (prompt: string) => Promise<boolean>,
  back: (prompts: string[]) => void,
): Promise<void> {
  const refused: string[] = [];
  let next = 0;

  try {
    for (; next < prompts.length; next++) {
      const prompt = prompts[next]!;

      if (await steer(prompt)) continue;

      if (skillCall(prompt, skills)) refused.push(prompt);
      else break;
    }
  } finally {
    const owed = [...refused, ...prompts.slice(next)];

    if (owed.length) back(owed);
  }
}

/** a sent prompt, kept by identity so equal texts stay distinct. */
export interface Pending {
  prompt: string;
  row?: string;
  spent?: boolean;
}

/** a review retry can take an ordinary steer, but commands need their own turn even before admission queues them. */
export function reviewInputWaiting(
  { queue, skills }: Pick<Snapshot, 'queue' | 'skills'>,
  arriving: readonly Pending[],
): boolean {
  return (
    queue.length > 0 || arriving.some(({ prompt }) => alone(prompt, skills))
  );
}

export function without(list: readonly Pending[], removed: readonly Pending[]) {
  return list.filter((entry) => !removed.includes(entry));
}

/** copies the prompts sent but not yet shown into the record, in the order they were sent; true when they changed. */
export function recordQueue(
  record: ConversationRecord | undefined,
  taken: readonly Pending[],
  queued: readonly string[],
  arriving: readonly Pending[],
): boolean {
  if (!record) return false;

  const steer = record.handoff?.submission?.steer;
  const queue: string[] = [];

  const copy = (entry: Pending) => {
    if (entry.spent) return;

    if (steer && entry.row === steer.row) steer.index = queue.length;

    queue.push(entry.prompt);
  };

  taken.forEach(copy);
  queue.push(...queued);
  arriving.forEach(copy);
  const saved = record.queue ?? [];

  if (
    queue.length === saved.length &&
    queue.every((prompt, i) => prompt === saved[i])
  )
    return false;

  if (queue.length) record.queue = queue;
  else delete record.queue;

  return true;
}

/** the matched prefix can be omitted separately when a historical answer loses its question. */
export function openingReply(
  text: string,
  incoming = false,
): string | undefined {
  const word =
    /^(?:yes|no(?:pe)?|ok(?:ay)?|sure|go ahead|proceed|do it)/iu.exec(
      text,
    )?.[0];

  if (!word) return;

  const rest = text.slice(word.length);

  if (incoming && /^\s/u.test(rest)) return word;

  const ending =
    /^(?:[,.!;]?\s+(?:please|go ahead(?: and)?|proceed|do it|do that|thanks|thank you|(?:that )?sounds good))*(?:[,.!]+(?:\s+|$)|[ \t]*(?:[:;]|[\u2013\u2014]|-(?=\s|$))\s*|[ \t]*\r?\n|$)/iu.exec(
      rest,
    );

  if (ending) return word + ending[0];
}

export const answers = (prompt: string) => !!openingReply(prompt.trim(), true);

/** a context receipt alone cannot prove that the destination received the question. */
export function questionDue(record: ConversationRecord): boolean {
  const move = record.handoff;

  return (
    !!move?.questionIncluded &&
    move.contextSession !== record.sessions[move.to]?.id
  );
}

/** only the replies before a shell command can join the current turn. */
export function heldAnswer(
  record: ConversationRecord,
  queue: readonly string[],
): number | undefined {
  if (!protectedQueue(record, queue)) return;

  const index = joining(queue).findIndex(answers);

  if (index >= 0) return index;
}

/** after a successful send the handoff goes away, but these replies still need their original question. */
export function holdFollowers(record: ConversationRecord): void {
  const count = record.queue?.filter(answers).length;

  if (count) record.heldAnswers = count;
}

function protectedQueue(
  record: ConversationRecord,
  queue: readonly string[],
): boolean {
  const move = record.handoff;

  return (
    !!record.heldAnswers ||
    (!!move?.awaitingInput && !questionDue(record) && queue.some(answers))
  );
}

export interface ComposerHost {
  record(): ConversationRecord | undefined;

  current(): ConversationRecord;

  files(): ConversationStore | undefined;

  snapshot(): Snapshot;

  publish(update: Partial<Snapshot>): void;

  persist(operation: Promise<void>): void;

  save(): Promise<void>;

  notice(text: string, options?: { save?: boolean }): void;
}

export class QueueComposer {
  constructor(
    private readonly host: ComposerHost,
    private readonly release: (resume: boolean) => void,
  ) {}

  /** replace the original occurrence in place. a blank submission withdraws only that reply. */
  resolve(id: string, index: number, original: string, value: string): boolean {
    const record = this.composing(id);
    const snapshot = this.host.snapshot();

    if (
      !record ||
      snapshot.phase !== 'idle' ||
      index !== snapshot.heldAnswer ||
      snapshot.queue[index] !== original
    )
      return false;

    if (answers(value) || alone(value)) {
      this.host.notice(
        'Write a standalone instruction or clear the reply and press Enter to remove it.',
      );

      return false;
    }

    const queue = [...snapshot.queue];
    queue.splice(index, 1, ...(value.trim() ? [value] : []));

    if (record.heldAnswers === 1) delete record.heldAnswers;
    else if (record.heldAnswers) record.heldAnswers--;

    this.host.publish({ queue });
    this.release(true);

    return true;
  }

  /** the record conversation `id`'s composer may write: none for another conversation's composer, or once its files close. */
  private composing(id: string): ConversationRecord | undefined {
    const record = this.host.record();

    return record?.id === id && this.host.files()?.closed === false
      ? record
      : undefined;
  }

  /** hands the queue to conversation `id`'s composer, saving the composer's resulting text in the same save; refused as `composing` is. */
  unqueue(id: string, draft: string): string[] {
    const record = this.composing(id);
    const queue = [...this.host.snapshot().queue];

    if (
      !record ||
      !queue.length ||
      (this.host.snapshot().phase !== 'error' && protectedQueue(record, queue))
    )
      return [];

    if (draft) record.draft = draft;
    else delete record.draft;

    this.host.publish({ queue: [], waitingForUsage: undefined });
    this.release(false);

    return queue;
  }

  /** saves the composer's text with its conversation; a write for another conversation, or after it closed, is dropped. */
  draft(id: string, text: string): void {
    const record = this.composing(id);

    if (!record || (record.draft ?? '') === text) return;

    if (text) record.draft = text;
    else delete record.draft;

    this.host.persist(this.host.save());
  }

  /** keeps a prompt Claude took back unread for the composer, saved apart from the draft so typing can't overwrite it; once the conversation's files close it is kept only in memory. */
  takeBack(text: string): void {
    const record = this.host.current();
    record.takenBack = text;
    this.host.publish({ takenBack: text });

    if (this.host.files()?.closed === false)
      this.host.persist(this.host.save());
  }

  /** hands the taken-back prompt to conversation `id`'s composer, clearing the slot in the save of the composer's resulting text; refused as `composing` is, which leaves the slot unchanged. */
  giveBack(id: string, draft: string): boolean {
    const record = this.composing(id);

    if (record?.takenBack === undefined) return false;

    delete record.takenBack;

    if (draft) record.draft = draft;
    else delete record.draft;

    this.host.publish({ takenBack: undefined });
    this.host.persist(this.host.save());

    return true;
  }
}
