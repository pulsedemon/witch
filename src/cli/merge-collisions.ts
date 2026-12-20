import { mergeCollisions } from '../core/repository/merge-collisions.js';
import { errorMessage } from '../errors.js';

/** exits 0 with or without collisions, so a failed check can't be read as a clear one. */
export async function runMergeCollisions(
  cwd: string,
  commit: string,
  json: boolean,
): Promise<number> {
  try {
    const paths = await mergeCollisions(cwd, commit);

    process.stdout.write(
      json
        ? `${JSON.stringify({ kind: 'merge-collisions', paths })}\n`
        : paths.length
          ? `The merge would replace these untracked or ignored files:\n${paths.join('\n')}\n`
          : "No untracked or ignored file is in the merge's way.\n",
    );

    return 0;
  } catch (error) {
    process.stderr.write(`witch: ${errorMessage(error)}\n`);

    return 1;
  }
}
