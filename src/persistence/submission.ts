import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson, writeJson } from './json.js';
import type { ConversationStore } from './store.js';

const receipt = z.object({
  id: z.string(),
  kind: z.enum(['compact', 'context', 'input', 'steer', 'refused']),
  context: z.boolean(),
  choice: z.string().optional(),
  repairAttempt: z.string().optional(),
});

type Kind = z.infer<typeof receipt>['kind'];

const path = (files: ConversationStore) =>
  join(files.directory, 'submission.json');

export const readSubmission = (files: ConversationStore) =>
  readJson(path(files), receipt);

/** the saved record includes every earlier attempt before the next one can replace its receipt.
 * a single rename publishes the chosen transition at the native writer, without yielding to a stop.
 */
export async function prepareSubmission(
  files: ConversationStore,
  kinds: readonly Kind[],
  choice?: string,
  repairAttempt?: string,
) {
  const pending = files.record.handoff?.submission;
  const id = pending?.id ?? choice ?? repairAttempt;

  if (!id) throw new Error('Missing submission identity.');

  const destination = path(files);
  const staged = (kind: Kind) => destination + '.' + kind;
  const context = kinds.includes('context');

  await files.stageSubmission(async () => {
    for (const kind of kinds)
      await writeJson(staged(kind), {
        id,
        kind,
        context,
        choice,
        repairAttempt,
      });
  });

  return (kind: Kind) => {
    if (
      files.closed ||
      files.record.handoff?.submission !== pending ||
      !kinds.includes(kind)
    )
      throw new Error(
        'The native submission no longer owns this conversation.',
      );

    renameSync(staged(kind), destination);
  };
}
