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

/** global options that change how git runs without selecting another action. */
const globalFlags = new Set([
  '-p',
  '-P',
  '--paginate',
  '--no-pager',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-optional-locks',
  '--no-advice',
  '--bare',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
]);

/** `fsmonitor--daemon` options that take the next argument, which git also accepts abbreviated. */
const daemonOperands = ['--ipc-threads', '--start-timeout'];

/**
 * whether `argv` is `git fsmonitor--daemon run`, the file watcher that stays up until its repository goes away. an
 * option before the subcommand that neither list names leaves the process counted as a job.
 */
export function isFsmonitorDaemon(argv: readonly string[]): boolean {
  let at = 1;

  while (at < argv.length && argv[at]!.startsWith('-')) {
    const option = argv[at]!;

    if (globalOperands.has(option)) at += 2;
    else if (
      globalFlags.has(option) ||
      globalOperands.has(option.split('=')[0]!)
    )
      at++;
    // an option this list lacks may print and exit, so the process stays a job
    else return false;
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
