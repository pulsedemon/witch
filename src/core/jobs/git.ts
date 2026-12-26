/** global options that take the next argument. */
const operands = new Set(['-c', '-C']);

/** global options that change how git runs without selecting another action. */
const flags = new Set([
  '--no-pager',
  '--no-optional-locks',
  '--literal-pathspecs',
]);

/**
 * whether `argv` is `git [-c k=v | -C dir | --no-pager ...] fsmonitor--daemon run`, the file watcher that stays up
 * until its repository goes away, as the Claude CLI and `core.fsmonitor` start it. any other form stays a job.
 */
export function isFsmonitorDaemon(argv: readonly string[]): boolean {
  let at = 1;

  while (operands.has(argv[at]!) || flags.has(argv[at]!))
    at += operands.has(argv[at]!) ? 2 : 1;

  return argv[at] === 'fsmonitor--daemon' && argv[at + 1] === 'run';
}
