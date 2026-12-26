/** global options that take the next argument when written without `=`. */
const globalOperands = new Set([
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

/** global options that make git print something and exit instead of running a command. */
const otherActions = new Set([
  '--version',
  '-v',
  '--help',
  '-h',
  '--html-path',
  '--man-path',
  '--info-path',
  '--exec-path',
]);

/** `fsmonitor--daemon` options that take the next argument, which git also accepts abbreviated. */
const daemonOperands = ['--ipc-threads', '--start-timeout'];

/**
 * whether `argv` is `git fsmonitor--daemon run`, the file watcher that stays up until its repository goes away. a
 * global option missing from `globalOperands` only leaves a daemon counted as a job.
 */
export function isFsmonitorDaemon(argv: readonly string[]): boolean {
  let at = 1;

  while (at < argv.length && argv[at]!.startsWith('-')) {
    if (otherActions.has(argv[at]!)) return false;

    at += globalOperands.has(argv[at]!) ? 2 : 1;
  }

  if (argv[at] !== 'fsmonitor--daemon') return false;

  for (at++; at < argv.length; at++) {
    const argument = argv[at]!;

    if (argument === '--') return argv[at + 1] === 'run';

    if (!argument.startsWith('-')) return argument === 'run';

    if (
      argument.length > 2 &&
      daemonOperands.some((option) => option.startsWith(argument))
    )
      at++;
  }

  return false;
}
