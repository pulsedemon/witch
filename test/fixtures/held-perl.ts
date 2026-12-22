import type * as ChildProcess from 'node:child_process';
import { promisify } from 'node:util';

/** `hold` runs before each command a promisified `execFile` starts, such as the perl child that removes a mailbox exchange on macOS, which a `files` spy can't reach. */
export const perl: {
  hold?: (file: string, args: readonly string[]) => Promise<void>;
} = {};

/** a `node:child_process` mock factory; callers promisify `execFile` before a test runs, so it keeps the real `{ stdout, stderr }` result. */
export async function heldPerl(original: () => Promise<typeof ChildProcess>) {
  const actual = await original();
  const execute = promisify(actual.execFile);

  return {
    ...actual,
    execFile: Object.assign(
      (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args),
      {
        [promisify.custom]: async (...args: Parameters<typeof execute>) => {
          await perl.hold?.(args[0], (args[1] as string[] | undefined) ?? []);

          return execute(...args);
        },
      },
    ),
  };
}
