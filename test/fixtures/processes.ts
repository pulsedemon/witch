import type { ProcessIdentity } from '../../src/core/state.js';
import { runs } from '../../src/persistence/process.js';

/** SIGKILLs a fixture process that still runs; one that exits before the signal, or whose pid was reused, is left alone. */
export async function killRecorded(
  recorded: ProcessIdentity | undefined,
): Promise<boolean> {
  if (!recorded || !(await runs(recorded))) return false;

  try {
    process.kill(recorded.pid, 'SIGKILL');

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;

    throw error;
  }
}
