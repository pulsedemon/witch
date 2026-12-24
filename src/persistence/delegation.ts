import { constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { localOverrides } from '../agents/local/models.js';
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

const delegationDirectory = (root: string) => join(root, 'delegation');
const localPolicySchema = z.record(z.string(), localOverrides);

export type LocalPolicy = z.infer<typeof localPolicySchema>;

export type PolicyAccess<T extends object> = Pick<
  PolicyFile<T>,
  'read' | 'update'
>;

class PolicyFile<T extends object> {
  constructor(
    private readonly file: string,
    private readonly lock: string,
    private readonly schema: z.ZodType<T>,
    private readonly defaults: T,
  ) {}

  async read(): Promise<T> {
    try {
      return (
        (await readJson(this.file, this.schema)) ??
        structuredClone(this.defaults)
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
  async update<Result extends T | string>(
    change: (policy: T) => Result,
    canceled: () => boolean,
    onCloseError: (error: unknown) => void,
  ): Promise<Result | undefined> {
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
          this.lock,
          constants.O_RDWR | constants.O_CREAT,
          { mode: 0o600 },
        );

        const remaining = checkWait();

        if (lock) break;

        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(lockRetry, remaining)),
        );
      }

      const current = await this.read();
      const changed = change(current);

      if (canceled()) return undefined;

      if (typeof changed === 'string') return changed;

      if (isDeepStrictEqual(current, changed)) return changed;

      await writeJson(this.file, this.schema.parse(changed), () => {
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

export class DelegationStore extends PolicyFile<Policy> {
  readonly local: PolicyAccess<LocalPolicy>;

  private constructor(directory: string) {
    const file = join(directory, 'policy.json');
    const lock = `${file}.lock`;
    super(file, lock, policySchema, defaultPolicy);

    // its own file: older Witches strip unknown keys when they rewrite policy.json
    this.local = new PolicyFile(
      join(directory, 'local.json'),
      lock,
      localPolicySchema,
      {},
    );
  }

  static forRoot(root: string) {
    return DelegationStore.open(delegationDirectory(root));
  }

  static readLocal(root: string) {
    return new DelegationStore(delegationDirectory(root)).local.read();
  }

  static async open(directory: string): Promise<DelegationStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 });

    return new DelegationStore(directory);
  }
}
