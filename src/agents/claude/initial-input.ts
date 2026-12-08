import type { SkillCall, SendOptions } from '../types.js';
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

  if (lead) {
    turn.context = lead;
    // a refused context message fails the turn, as the single message it replaces did
    turn.inputs.set(lead, { pending: true });
    turn.commandRecords.set(lead, { records, writeAttempted: false });
  }

  turn.initialInput = uuid;
  turn.inputs.set(uuid, { pending: true });

  turn.commandRecords.set(uuid, {
    records: lead ? [] : records,
    writeAttempted: false,
  });

  return uuid;
}
