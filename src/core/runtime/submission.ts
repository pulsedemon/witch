import { randomUUID } from 'node:crypto';
import type {
  AgentSession,
  SendOptions,
  SkillCall,
  TurnResult,
} from '../../agents/types.js';
import { Refusal } from '../../errors.js';
import type { ConversationStore } from '../../persistence/store.js';
import { prepareSubmission } from '../../persistence/submission.js';
import { activate, type TurnPlacement } from '../handoff.js';
import { ranCommand } from '../prompts.js';
import { unsentInput } from '../turn-purposes.js';
import { holdFollowers, type Pending } from '../queue.js';

/** context and compaction choose the native session. only the request spends a shown batch. */
export function turnSubmission(
  files: ConversationStore,
  session: AgentSession,
  placement: TurnPlacement | undefined,
  ready: () => boolean,
  first: 'compact' | 'context' | 'input',
  {
    phase,
    submitted,
    choice,
    repairAttempt,
    beforeContext,
  }: {
    phase?: boolean;
    submitted?: () => void;
    choice?: string;
    repairAttempt?: string;
    beforeContext?: SendOptions['canStart'];
  } = {},
): Pick<SendOptions, 'canStart' | 'onWrite'> {
  const { record } = files;

  const move =
    record.handoff?.balanced && record.handoff.to === record.agent
      ? record.handoff
      : undefined;

  if (!move && !choice && !phase && !repairAttempt) return {};

  const thread = session.info.id;
  let publish: Awaited<ReturnType<typeof prepareSubmission>>;

  return {
    async canStart(kind) {
      // compaction can turn a prompt-only send into a context injection.
      if (kind) first = kind;

      if (!ready()) return false;

      if (!move && !choice && !repairAttempt) return true;

      if (move) move.submission = { id: randomUUID(), session: thread };

      publish = await prepareSubmission(
        files,
        !move
          ? ['input']
          : first === 'context'
            ? ['context', 'input']
            : [first],
        choice,
        repairAttempt,
      );

      if (
        placement &&
        first === 'context' &&
        beforeContext &&
        !(await beforeContext())
      )
        return false;

      return ready();
    },
    onWrite(kind) {
      if (
        phase &&
        (!ready() ||
          record.sessions[record.agent]?.id !== thread ||
          session.info.id !== thread)
      )
        throw new Refusal('The task phase was superseded before delivery.');

      if (!move && ((!choice && !repairAttempt) || kind !== 'input')) return;

      const reference = record.sessions[record.agent];

      if (!ready() || reference?.id !== thread || session.info.id !== thread)
        throw new Refusal('The destination is no longer ready for input.');

      publish(kind);

      if (kind === 'input' && repairAttempt) {
        const repair = record.conflictRepairs?.find(
          (entry) => entry.pendingResume === repairAttempt,
        );

        if (repair) {
          delete repair.pendingResume;
          repair.resumed = true;
        }
      }

      if (move) {
        if (kind === 'context') placement?.writingContext();

        if (
          kind === 'input' &&
          move.awaitingInput &&
          !placement?.carriesQuestion
        )
          holdFollowers(record);

        activate(move, kind === 'input');
        reference.hasHistory = true;

        if (first === 'context') move.contextSession = thread;

        // a save before the compacted event still needs the receipt to invalidate lost context on restart.
        if (kind === 'input') delete move.submission;
      }

      if (kind === 'input') {
        if (choice && reference.nextTurnChoice === choice)
          delete reference.nextTurnChoice;

        submitted?.();
      }
    },
  };
}

/** a retained handoff can outlive its first turn. the next command is spent before its reply. */
export async function submitShell(
  files: ConversationStore,
  session: AgentSession,
  command: string,
  ready: () => boolean,
  delivered?: () => void,
): Promise<TurnResult> {
  const { canStart, onWrite } = turnSubmission(
    files,
    session,
    undefined,
    ready,
    'input',
    { submitted: delivered },
  );

  if (canStart && !(await canStart())) return unsentInput();

  return session.shell(
    command,
    onWrite ? () => onWrite('input') : delivered,
    ready,
  );
}

interface Steer {
  files: ConversationStore;
  session: AgentSession;
  entry: Pending;
  moved(): boolean;

  record(): void;

  show(id?: string): () => void;

  report(error: unknown): void;
  command?: string;
  skill?: SkillCall;
  images?: string[];
}

/** delivery serializes steers, so each preparation saves the prior occurrence's outcome. */
export async function steerPrompt({
  files,
  session,
  entry,
  moved,
  record,
  show,
  report,
  command,
  skill,
  images,
}: Steer): Promise<boolean> {
  const { prompt } = entry;
  const move = files.record.handoff;

  const send = (onWrite?: () => void) =>
    command === undefined
      ? session.steer(skill ? prompt.trimStart() : prompt, {
          skill,
          images,
          typed: true,
          onWrite,
        })
      : session.steer(`${prompt}\n\n${ranCommand}`, { command, onWrite });

  if (!move?.balanced) {
    const retract = command === undefined ? undefined : show();
    // a listener can take a delivery hold as the command's row publishes
    const accepted = !(retract && moved()) && (await send());

    if (!accepted) retract?.();
    else if (!retract) show();

    return accepted;
  }

  const row = randomUUID();
  const thread = session.info.id;
  const steer = { row, index: -1 };
  const held = new Refusal('The turn cannot take this steer.');
  let attempted = false;
  entry.row = row;
  move.submission = { id: row, session: thread, steer };
  let retract: (() => void) | undefined;

  try {
    record();

    if (steer.index < 0)
      throw new Error('The queued prompt is no longer pending.');

    const publish = await prepareSubmission(files, ['steer', 'refused']);

    if (moved()) return false;

    retract = show(row);
    await files.flush();

    if (moved()) return false;

    const accepted = await send(() => {
      if (moved() || session.info.id !== thread) throw held;

      publish('steer');
      attempted = true;
    });

    if (!accepted && attempted) {
      attempted = false;
      publish('refused');
    }
  } catch (error) {
    if (error !== held) report(error);
  } finally {
    // intervening saves must retain the queued occurrence until the receipt settles.
    if (attempted) entry.spent = true;
    else retract?.();

    if (move.submission?.id === row) delete move.submission;

    delete entry.row;
    record();

    if (!entry.spent && !files.closed)
      await files.save(files.record).catch(report);
  }

  return !!entry.spent;
}
