/** global options that take the next argument when written without `=`. */
const operandOptions = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
  '--attr-source',
  '--shallow-file',
]);

/**
 * whether `argv` is `git fsmonitor--daemon run`, the file watcher that stays up until its repository goes away. its
 * own options and their operands can come before the action, so the action is any later `run`. a global option missing
 * from `operandOptions` only leaves a daemon counted as a job.
 */
export function isFsmonitorDaemon(argv: readonly string[]): boolean {
  let at = 1;

  while (at < argv.length && argv[at]!.startsWith('-'))
    at += operandOptions.has(argv[at]!) ? 2 : 1;

  return argv[at] === 'fsmonitor--daemon' && argv.slice(at + 1).includes('run');
}
