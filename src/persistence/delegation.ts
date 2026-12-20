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

/** thrown through the policy write to abandon it once the change is canceled. */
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

  /** reads and writes under one cross-process lock, so another Witch's change made meanwhile isn't written over. a string is a refusal and writes nothing; `undefined` means `canceled` held before the policy file was replaced. */
  async update<T extends Policy | string>(
    change: (policy: Policy) => T,
    canceled: () => boolean = () => false,
  ): Promise<T | undefined> {
    const lock = await this.lock(canceled);

    if (!lock) return undefined;

    try {
      const changed = change(await this.read());

      if (canceled()) return undefined;

      if (typeof changed !== 'string')
        await writeJson(this.file, policySchema.parse(changed), () => {
          if (canceled()) throw new Abandoned();
        });

      return changed;
    } catch (error) {
      if (error instanceof Abandoned) return undefined;

      throw error;
    } finally {
      await lock.close();
    }
  }

  /** retries without blocking, since a waiting open holds a libuv worker that the holder's read and write may need. */
  private async lock(canceled: () => boolean): Promise<FileHandle | undefined> {
    const deadline = performance.now() + lockWait;

    while (true) {
      const lock = await tryOpenLocked(
        `${this.file}.lock`,
        constants.O_RDWR | constants.O_CREAT,
        { mode: 0o600 },
      );

      if (lock) return lock;

      if (canceled()) return undefined;

      const remaining = deadline - performance.now();

      if (remaining <= 0)
        throw new Refusal(
          `Waiting ${lockWait / 1000} s for other Witches to finish changing the delegation policy at ${this.file} timed out. Try the change again.`,
        );

      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(lockRetry, remaining)),
      );
    }
  }
}
