import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { errorMessage } from '../../errors.js';
import type { SkillCall, TurnResult } from '../types.js';

export type Content = SDKUserMessage['message']['content'];

/**
 * `typed` is what the person typed and is stamped human; `context` is Witch's own text, which Claude reads without
 * answering it, so it also goes as written.
 */
export function userMessage(
  session: string,
  content: Content,
  composed: boolean,
  role?: 'typed' | 'context',
) {
  return {
    type: 'user' as const,
    uuid: randomUUID(),
    session_id: session,
    message: { role: 'user' as const, content },
    parent_tool_use_id: null,
    ...((composed || role === 'context') && { client_composed: true as const }),
    ...(role === 'typed' && { origin: { kind: 'human' as const } }),
    ...(role === 'context' && { shouldQuery: false }),
  };
}

// `@anthropic-ai/sdk`, which names this type, isn't a direct dependency
export type ImageBlock = Extract<
  Exclude<Content, string>[number],
  { type: 'image' }
>;

/** reads synchronously, so no await opens a gap in which an interrupt is ignored; a failure is the turn's result. */
export function readImages(
  paths: readonly string[],
): ImageBlock[] | TurnResult {
  try {
    return paths.map((path): ImageBlock => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: path.endsWith('.png') ? 'image/png' : 'image/jpeg',
        data: readFileSync(path).toString('base64'),
      },
    }));
  } catch (error) {
    return {
      status: 'failed',
      text: '',
      error: errorMessage(error),
      inputUnsent: true,
    };
  }
}

/**
 * the records of commands run since the last prompt go ahead of it, and a skill goes last, since the CLI dispatches a
 * command only from the last text block and the rest become its context. the Messages API rejects an empty text block.
 */
export function content(
  records: readonly string[],
  text: string,
  images: readonly ImageBlock[],
  skill?: SkillCall,
  reports: readonly string[] = [],
): Content {
  const texts = [...records, ...(text ? [text] : [])];

  const command = skill
    ? [`/${skill.name}${skill.args ? ` ${skill.args}` : ''}`]
    : [];

  if (!reports.length && !images.length && texts.length + command.length <= 1)
    return texts[0] ?? command[0] ?? text;

  return [
    ...reports.map((data) => ({
      type: 'document' as const,
      source: {
        type: 'text' as const,
        media_type: 'text/plain' as const,
        data,
      },
    })),
    ...texts.map(textBlock),
    ...images,
    ...command.map(textBlock),
  ];
}

function textBlock(text: string) {
  return { type: 'text' as const, text };
}
