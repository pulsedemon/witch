import type * as ChildProcess from 'node:child_process';
import { promisify } from 'node:util';

/** a `perl -e` child that `stall` accepts, such as the one that removes a mailbox exchange on macOS, waits on its stdin before running until `release()`, which also ends stalling. */
export const perl = {
  stall: undefined as ((args: readonly string[]) => boolean) | undefined,
  stalled: [] as ChildProcess.ChildProcess[],
  release() {
    perl.stall = undefined;

    for (const child of perl.stalled.splice(0)) child.stdin?.end();
  },
};

/** a `node:child_process` mock factory; callers promisify `execFile` before a test runs, so it keeps the real `{ stdout, stderr }` result and its child. */
export async function heldPerl(original: () => Promise<typeof ChildProcess>) {
  const actual = await original();

  const execute = promisify(actual.execFile) as (
    ...args: unknown[]
  ) => ChildProcess.PromiseWithChild<unknown>;

  return {
    ...actual,
    execFile: Object.assign(
      (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args),
      {
        [promisify.custom]: (...args: unknown[]) => {
          const [file, script] = args;

          if (
            file !== '/usr/bin/perl' ||
            !Array.isArray(script) ||
            script[0] !== '-e' ||
            !perl.stall?.(script as string[])
          )
            return execute(...args);

          const running = execute(
            file,
            ['-e', `<STDIN>; ${script[1]}`, ...script.slice(2)],
            ...args.slice(2),
          );

          perl.stalled.push(running.child);

          return running;
        },
      },
    ),
  };
}
