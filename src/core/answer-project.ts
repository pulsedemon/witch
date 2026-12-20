import type { Memory } from '../memory/memory.js';
import { transactionBudget } from '../persistence/coordination.js';

/**
 * whether `cwd` still belongs to `project`, checked just before an answer's native input.
 * `stop` or the budget answers no at once, even mid-read; Git also gets the signal. other failures reject.
 */
export function sameProject(
  memory: Pick<Memory, 'scopePaths'>,
  cwd: string,
  project: string,
  stop: AbortSignal,
): Promise<boolean> {
  const signal = AbortSignal.any([
    stop,
    AbortSignal.timeout(transactionBudget),
  ]);

  const ended = new Promise<false>((resolve) => {
    if (signal.aborted) resolve(false);
    else signal.addEventListener('abort', () => resolve(false), { once: true });
  });

  const read = memory.scopePaths(cwd, signal).then(
    (scope) => scope.project === project,
    (error: unknown) => {
      if (signal.aborted) return false;

      throw error;
    },
  );

  return Promise.race([read, ended]);
}
