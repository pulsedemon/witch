import { constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultPolicy, policySchema } from '../core/runtime/routing.js';
import type { Policy } from '../core/runtime/routing.js';
import { errorMessage, Refusal } from '../errors.js';
import { readJson, writeJson } from './json.js';
import { tryOpenLocked } from './lock.js';

const lockRetry = 25;
/** how long a change waits for other Witches' changes to the policy. */
const lockWait = 5000;

/** cancellation unwinds both the lock wait and the temporary file write. */
class Abandoned extends Error {}

/** one policy per state directory, so every Witch on it routes the same way. */
export class DelegationStore {
  private constructor(private readonly file: string) {}

  static async open(directory: string): Promise<DelegationStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 });

    return new DelegationStore(join(directory, 'policy.json'));
  }

  async read(): Promise<Policy> {
    try {
      return (
        (await readJson(this.file, policySchema)) ??
        structuredClone(defaultPolicy)
      );
    } catch (error) {
      throw new Error(
        `The delegation policy at ${this.file} is unreadable; fix or delete it. ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * the lock keeps another Witch's change from being overwritten. a string means refusal and `undefined` means cancellation.
   * once the policy is replaced, report a lock close failure separately so the batch doesn't list the saved command for retry.
   */
  async update<T extends Policy | string>(
    change: (policy: Policy) => T,
    canceled: () => boolean,
    onCloseError: (error: unknown) => void,
  ): Promise<T | undefined> {
    const deadline = performance.now() + lockWait;
    let lock: FileHandle | undefined;
    let saved = false;

    const checkWait = () => {
      if (canceled()) throw new Abandoned();

      const remaining = deadline - performance.now();

      if (remaining <= 0)
        throw new Refusal(
          `Waiting ${lockWait / 1000} s for other Witches to finish changing the delegation policy at ${this.file} timed out. Try the change again.`,
        );

      return remaining;
    };

    try {
      // a blocking open can occupy a libuv worker the lock holder needs to finish.
      for (;;) {
        checkWait();

        lock = await tryOpenLocked(
          `${this.file}.lock`,
          constants.O_RDWR | constants.O_CREAT,
          { mode: 0o600 },
        );

        const remaining = checkWait();

        if (lock) break;

        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(lockRetry, remaining)),
        );
      }

      const changed = change(await this.read());

      if (canceled()) return undefined;

      if (typeof changed === 'string') return changed;

      await writeJson(this.file, policySchema.parse(changed), () => {
        if (canceled()) throw new Abandoned();
      });

      saved = true;

      return changed;
    } catch (error) {
      if (error instanceof Abandoned) return undefined;

      throw error;
    } finally {
      await lock?.close().catch((error: unknown) => {
        if (!saved) throw error;

        onCloseError(error);
      });
    }
  }
}
