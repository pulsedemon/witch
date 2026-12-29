import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { signalGroup } from '../agents/shutdown.js';
import type { ConversationRecord, ProcessIdentity } from '../core/state.js';
import type { ConversationStore } from './store.js';

const execute = promisify(execFile);

// macOS returns 648-byte kinfo_proc records
const processReader = `
sub processes {
  my ($mib, $length) = @_;
  my $size = pack('Q', 0);
  syscall(202, $mib, $length, 0, $size, 0, 0) == 0 or die "Cannot size processes: $!";
  my $buffer = "\\0" x (unpack('Q', $size) * 2 + 648 * 16);
  $size = pack('Q', length($buffer));
  syscall(202, $mib, $length, $buffer, $size, 0, 0) == 0 or die "Cannot read processes: $!";
  return map { substr($buffer, $_ * 648, 648) } 0 .. unpack('Q', $size) / 648 - 1;
}
`;

// KERN_PROC_PID for each requested pid, or KERN_PROC_ALL without a list
const kernelProcesses = `${processReader}
# ps lists no pid 0, the kernel itself
my @records = grep { unpack('i', substr($_, 40, 4)) != 0 } (@ARGV
  ? map { processes(pack('i*', 1, 14, 1, $_), 4) } @ARGV
  : processes(pack('i*', 1, 14, 0), 3));
`;

const tableQuery = `${kernelProcesses}
for my $record (@records) {
  print join("\\0",
    unpack('q', substr($record, 0, 8)),
    unpack('C', substr($record, 36, 1)),
    unpack('i', substr($record, 40, 4)),
    unpack('i', substr($record, 560, 4)),
    unpack('i', substr($record, 564, 4)),
    unpack('l', substr($record, 420, 4)),
    unpack('i', substr($record, 612, 4)),
    unpack('Z*', substr($record, 243, 17))), "\\0";
}
`;

/**
 * prints `pid pgid state` lines for the parent's group on macOS and all processes on Linux.
 * a zombie's state starts with Z.
 */
export const membershipQuery: readonly string[] =
  process.platform === 'linux'
    ? ['/bin/ps', '-A', '-o', 'pid=,pgid=,stat=']
    : [
        '/usr/bin/perl',
        '-e',
        `${processReader}
# this reader runs in its own group. it checks the group its parent, the guard, belongs to.
# a sandbox can allow KERN_PROC_PGRP while denying KERN_PROC_ALL.
my $group = getpgrp(getppid());
die "Cannot read the guard's process group: $!" if $group == -1;
for my $record (processes(pack('i*', 1, 14, 2, $group), 4)) {
  print join(' ',
    unpack('i', substr($record, 40, 4)),
    unpack('i', substr($record, 564, 4)),
    unpack('C', substr($record, 36, 1)) == 5 ? 'Z' : 'R'), "\\n";
}
`,
      ];

// argc, then the saved executable path padded to eight bytes on 64-bit macOS, then argv, the environment and the
// kernel's own strings. ps replaces argument separators with spaces; KERN_PROCARGS2 preserves them.
const argumentsReader = `
my $argmax = pack('i*', 1, 8);
my $maximum = pack('i', 0);
my $length = pack('Q', length($maximum));
syscall(202, $argmax, 2, $maximum, $length, 0, 0) == 0 or die "Cannot read KERN_ARGMAX: $!";
sub arguments {
  my $mib = pack('i*', 1, 49, $_[0]);
  my $buffer = "\\0" x unpack('i', $maximum);
  my $size = pack('Q', length($buffer));
  syscall(202, $mib, 3, $buffer, $size, 0, 0) == 0 or return;
  my $count = unpack('i', $buffer);
  $buffer = substr($buffer, 4, unpack('Q', $size) - 4);
  $buffer = substr($buffer, (index($buffer, "\\0") + 8) & ~7);
  return ($count, split(/\\0/, $buffer, -1));
}
# EIO comes from a process tearing down its address space, which ps also lists by name
sub refused { $!{ESRCH} || $!{EINVAL} || $!{EPERM} || $!{EACCES} || $!{EIO} }
`;

// a zombie is listed as <defunct> and any other process the kernel refuses arguments for by name in parentheses, as ps prints them.
const commandsQuery = `${kernelProcesses}${argumentsReader}
for my $record (@records) {
  my $pid = unpack('i', substr($record, 40, 4));
  my $text;
  if (my ($count, @fields) = arguments($pid)) {
    # the environment ends at the first empty string. like ps -E, a process still starting can run on into the kernel's own strings
    my $end = $count;
    $end++ while $end < @fields && $fields[$end] ne '';
    $text = join(' ', @fields[0 .. $end - 1]);
    $text =~ tr/\\n/ /;
  } elsif ($!{ESRCH}) {
    next;
  } elsif (refused()) {
    $text = unpack('C', substr($record, 36, 1)) == 5 ? '<defunct>' : '(' . unpack('Z*', substr($record, 243, 17)) . ')';
  } else {
    die "Cannot read arguments for $pid: $!";
  }
  print join("\\0", $pid, $text), "\\0";
}
`;

async function procFields(pid: number, file: 'cmdline' | 'environ') {
  try {
    const content = await readFile(`/proc/${pid}/${file}`, 'utf8');

    if (content) return content.split('\0').slice(0, -1);
  } catch (error) {
    if (
      !['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
  }
}

const environmentQuery = `${argumentsReader}
my $entry = shift;
for my $pid (@ARGV) {
  my ($count, @fields) = arguments($pid) or refused() ? next : die "Cannot read environment for $pid: $!";
  for (my $i = $count; $i < @fields && $fields[$i] ne ''; $i++) {
    if ($fields[$i] eq $entry) { print "$pid\\n"; last }
  }
}
`;

/** only matches whole environment entries. command text loses the boundary between argv and the environment. */
export function processesWithEnvironment(
  pids: readonly number[],
  entry: string,
  timeout: number,
): Promise<Set<number>> {
  return answeredWithin('Process environments', timeout, async (timeout) => {
    if (process.platform !== 'linux') {
      const { stdout } = await execute(
        '/usr/bin/perl',
        ['-e', environmentQuery, '--', entry, ...pids.map(String)],
        kernelOptions({ timeout }),
      );

      return new Set(stdout.split('\n').filter(Boolean).map(Number));
    }

    const matches = new Set<number>();

    for (const pid of pids)
      if ((await procFields(pid, 'environ'))?.includes(entry)) matches.add(pid);

    return matches;
  });
}

const argumentsQuery = `${argumentsReader}
for my $pid (@ARGV) {
  my ($count, @args) = arguments($pid) or refused() ? next : die "Cannot read arguments for $pid: $!";
  print join("\\0", $pid, $count, @args[0 .. $count - 1]), "\\0";
}
`;

/** preserves argv boundaries; exited or inaccessible processes are omitted. */
export async function processArguments(
  pids: readonly number[],
  options: { timeout?: number } = {},
): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();

  if (!pids.length) return result;

  if (process.platform === 'linux') {
    for (const pid of pids) {
      const argv = await procFields(pid, 'cmdline');

      if (argv) result.set(pid, argv);
    }

    return result;
  }

  const { stdout } = await execute(
    '/usr/bin/perl',
    ['-e', argumentsQuery, '--', ...pids.map(String)],
    kernelOptions(options),
  );

  const fields = stdout.split('\0');

  for (let at = 0; at < fields.length - 1;) {
    const pid = Number(fields[at++]);
    const count = Number(fields[at++]);
    result.set(pid, fields.slice(at, at + count));
    at += count;
  }

  return result;
}

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** `ps`'s `lstart` for an epoch second, in UTC. */
export function lstart(seconds: number): string {
  const date = new Date(seconds * 1000);
  const two = (value: number) => String(value).padStart(2, '0');

  return `${weekdays[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2)} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
}

/** one process of the table. `started` is `ps`'s `lstart` in UTC, so a row is a `ProcessIdentity`. */
export interface ProcessRow extends ProcessIdentity {
  ppid: number;
  pgid: number;
  /** the effective user id. */
  uid: number;
  name: string;
  zombie: boolean;
  leadsSession: boolean;
}

// an environment is about 5 KB, so the default 1 MiB overflows at about 200 processes
const kernelOptions = (options: { timeout?: number }) => ({
  maxBuffer: 64 << 20,
  ...(options.timeout === undefined
    ? {}
    : { timeout: options.timeout, killSignal: 'SIGKILL' as const }),
});

async function kernelTable(
  pids: readonly number[],
  options: { timeout?: number },
): Promise<ProcessRow[]> {
  const { stdout } = await execute(
    '/usr/bin/perl',
    ['-e', tableQuery, '--', ...pids.map(String)],
    kernelOptions(options),
  );

  const fields = stdout.split('\0');
  const rows: ProcessRow[] = [];

  for (let at = 0; at + 8 <= fields.length; at += 8) {
    const [seconds, state, pid, ppid, pgid, uid, flags, name] = fields.slice(
      at,
      at + 8,
    );

    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      uid: Number(uid),
      started: lstart(Number(seconds)),
      // ps trims a name's trailing spaces
      name: name!.trimEnd(),
      zombie: Number(state) === 5,
      leadsSession: (Number(flags) & 0x2) !== 0,
    });
  }

  // the kernel lists newest first; jobs breaks a group's same-second ties by pid, which is ps's order within one terminal
  return rows.sort((a, b) => a.pid - b.pid);
}

/** every process, from the kernel on macOS and from `ps` on Linux, rejecting once a nonzero `timeout` passes. */
export function processTable(
  options: { timeout?: number } = {},
): Promise<ProcessRow[]> {
  return options.timeout
    ? answeredWithin('The process table', options.timeout, (timeout) =>
        readTable({ timeout }),
      )
    : readTable({});
}

async function readTable(options: { timeout?: number }): Promise<ProcessRow[]> {
  if (process.platform !== 'linux') return kernelTable([], options);

  return (
    await ps('pid=,ppid=,pgid=,uid=,stat=,lstart=,ucomm=', undefined, options)
  ).map((line) => {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w+ \w+ +\d+ [\d:]+ \d+)\s*(.*?)\s*$/.exec(
        line,
      );

    if (!match) throw new Error('Incomplete process observation.');

    const [, pid, ppid, pgid, uid, state, started, name] = match;

    return {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      uid: Number(uid),
      started: started!,
      name: name!,
      zombie: state!.startsWith('Z'),
      leadsSession: state!.includes('s'),
    };
  });
}

/**
 * `<pid> <command>` lines for the listed processes, or every process without a list, with each command's environment
 * after its arguments. on macOS a zombie is listed as `<defunct>` and any other process whose arguments the kernel refuses by
 * its name in parentheses, as `ps` prints them, and an argument or environment entry's newlines become spaces so each line
 * is one process. Linux returns `ps`'s own text. rejects once a nonzero `timeout` passes.
 */
export function processCommands(
  pids?: readonly number[],
  options: { timeout?: number } = {},
): Promise<string[]> {
  return options.timeout
    ? answeredWithin('Process commands', options.timeout, (timeout) =>
        readCommands(pids, { timeout }),
      )
    : readCommands(pids, {});
}

async function readCommands(
  pids: readonly number[] | undefined,
  options: { timeout?: number },
): Promise<string[]> {
  if (process.platform === 'linux')
    return ps('pid=,command=', pids && [...pids], {
      ...options,
      environment: true,
    });

  if (pids && !pids.length) return [];

  const { stdout } = await execute(
    '/usr/bin/perl',
    ['-e', commandsQuery, '--', ...(pids ?? []).map(String)],
    kernelOptions(options),
  );

  const fields = stdout.split('\0');
  const lines: string[] = [];

  for (let at = 0; at + 2 <= fields.length; at += 2)
    lines.push(`${fields[at]} ${fields[at + 1]}`);

  return lines;
}

/**
 * whether `wrapper` writes stdout to a regular file other than the one its native command writes to: the stdout of the
 * ancestor `native` started. a Claude command's own stdout is a regular file too. false whenever it can't tell.
 */
export async function stdoutRedirected(
  wrapper: number,
  native: number,
  options: { timeout?: number } = {},
): Promise<boolean> {
  try {
    const parents = new Map(
      (await processTable(options)).map(({ pid, ppid }) => [pid, ppid]),
    );

    let command = wrapper;

    for (;;) {
      const parent = parents.get(command);

      if (parent === undefined || parent <= 1) return false;

      if (parent === native) break;

      command = parent;
    }

    const [own, commands] = await stdoutFiles([wrapper, command], options);

    return !!own && own !== commands;
  } catch {
    return false;
  }
}

/** each process's stdout as `device:inode` when it is a regular file. */
async function stdoutFiles(
  pids: readonly number[],
  options: { timeout?: number },
): Promise<(string | undefined)[]> {
  if (process.platform === 'linux')
    return Promise.all(
      pids.map(async (pid) => {
        const stats = await stat(`/proc/${pid}/fd/1`);

        return stats.isFile() ? `${stats.dev}:${stats.ino}` : undefined;
      }),
    );

  const { stdout } = await execute(
    '/usr/sbin/lsof',
    ['-b', '-w', '-a', '-p', pids.join(','), '-d', '1', '-F', 'ptDi'],
    kernelOptions(options),
  );

  const files = new Map<number, string>();

  for (const block of stdout.split(/^p/m).slice(1)) {
    const [pid, ...fields] = block.split('\n');

    const field = (tag: string) =>
      fields.find((line) => line.startsWith(tag))?.slice(1);

    if (field('t') === 'REG')
      files.set(Number(pid), `${field('D')}:${field('i')}`);
  }

  return pids.map((pid) => files.get(pid));
}

export async function bootSession(): Promise<string> {
  if (process.platform === 'linux')
    return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();

  const { stdout } = await execute('/usr/sbin/sysctl', [
    '-n',
    'kern.bootsessionuuid',
  ]);

  return stdout.trim();
}

/**
 * `ps -o format` for the listed processes, or every process without a list, with each command's environment after it
 * when `environment` is set, on Linux only. dates and decimals are C's, which Date and Number parse, and dates are in
 * UTC so a time zone change keeps every identity. Linux's C.UTF-8 keeps command text intact even when a user's locale is unavailable.
 */
export async function ps(
  format: string,
  pids?: number[],
  options: { environment?: boolean; timeout?: number } = {},
): Promise<string[]> {
  if (pids?.length === 0) return [];

  try {
    const { stdout } = await execute(
      '/bin/ps',
      [
        ...(process.platform === 'linux'
          ? [options.environment ? 'eww' : 'ww']
          : []),
        ...(pids ? ['-p', pids.join(',')] : ['-A']),
        '-o',
        format,
      ],
      {
        ...(options.timeout === undefined
          ? {}
          : { timeout: options.timeout, killSignal: 'SIGKILL' as const }),
        env: {
          ...process.env,
          LC_ALL: process.platform === 'linux' ? 'C.UTF-8' : undefined,
          LC_TIME: 'C',
          LC_NUMERIC: 'C',
          TZ: 'UTC',
        },
        // an environment is about 5 KB, so the default 1 MiB overflows at about 200 processes
        ...(options.environment ? { maxBuffer: 64 << 20 } : {}),
      },
    );

    return stdout.split('\n').filter(Boolean);
  } catch (error) {
    // ps exits 1 without a diagnostic when none of the requested pids exists
    if (
      pids &&
      error instanceof Error &&
      'code' in error &&
      error.code === 1 &&
      'stderr' in error &&
      error.stderr === ''
    )
      return [];

    throw error;
  }
}

async function processStates(pids: number[], options: { timeout?: number }) {
  // macOS ps reads the whole table for multiple pids, so one blocked process can stall it
  if (process.platform !== 'linux' && pids.length > 1)
    return kernelTable(pids, options);

  const lines = await ps('pid=,stat=,lstart=', pids, options);

  return lines.map((line) => {
    const [, pid, state, started] = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)!;

    return {
      pid: Number(pid),
      started: started!,
      zombie: state!.startsWith('Z'),
    };
  });
}

/** Witch's own identity from the first read that included it, since a running process keeps its pid and start. */
let own: ProcessIdentity | undefined;

export async function identifyProcesses(
  pids: readonly number[],
  options: { timeout?: number } = {},
): Promise<Map<number, ProcessIdentity>> {
  const known = own && pids.includes(process.pid) ? own : undefined;

  const probed = [...new Set(pids)].filter(
    (pid) => !known || pid !== known.pid,
  );

  const identities = new Map<number, ProcessIdentity>(
    known ? [[known.pid, known]] : [],
  );

  if (!probed.length) return identities;

  for (const { pid, started } of await processStates(probed, options))
    identities.set(pid, { pid, started });

  own ??= identities.get(process.pid);

  return identities;
}

export async function identifyProcess(
  pid: number,
  options: { timeout?: number } = {},
): Promise<ProcessIdentity | undefined> {
  return (await identifyProcesses([pid], options)).get(pid);
}

/** the native processes a conversation records, besides its `!` shell. */
export const nativeProcessKeys = [
  'process',
  'usageProcess',
  'answerProcess',
] as const;

/** stops the processes a record left by a crash holds and returns whether it held any; a shell that won't stop throws at once, a native process once every native stop settles. */
export async function stopLeftProcesses(
  record: Pick<
    ConversationRecord,
    'shell' | (typeof nativeProcessKeys)[number]
  >,
): Promise<boolean> {
  const natives = nativeProcessKeys.flatMap((key) => {
    const identity = record[key];

    return identity ? [identity] : [];
  });

  if (!record.shell && !natives.length) return false;

  // the shell goes first, so a CLI that won't stop still leaves the command killed
  if (record.shell) await stopPreviousShell(record.shell);

  const stopped = await Promise.allSettled(natives.map(stopPreviousProcess));

  for (const result of stopped)
    if (result.status === 'rejected') throw result.reason;

  return true;
}

/** session callbacks that save the identity of each native process a session reports, so a later Witch can stop it. */
export function processReports(
  conversation: ConversationRecord,
  files: ConversationStore,
  track: (pid: number) => void,
) {
  const identify = (key: (typeof nativeProcessKeys)[number] | 'shell') => {
    let registered: ProcessIdentity | undefined;

    return async (pid?: number) => {
      const id = pid === undefined ? undefined : await identifyProcess(pid);

      if (
        files.closed ||
        (pid === undefined && conversation[key] !== registered)
      )
        return;

      conversation[key] = registered = id;
      await files.save(conversation);
    };
  };

  const shell = identify('shell');

  return {
    onProcess: identify('process'),
    onUsageProcess: identify('usageProcess'),
    onAnswerProcess: identify('answerProcess'),
    // a `!cmd &` shell can exit before the next read, so its group goes over at spawn
    onShell: async (pid?: number) => {
      if (pid !== undefined) track(pid);

      await shell(pid);
    },
  };
}

export function sameProcess(
  left: ProcessIdentity | undefined,
  right: ProcessIdentity,
): boolean {
  return left?.pid === right.pid && left.started === right.started;
}

/** false once the recorded process has exited, even when a later one holds its pid. */
export async function runs(
  recorded: ProcessIdentity,
  options: { timeout?: number } = {},
): Promise<boolean> {
  if (recorded.pid === process.pid)
    return sameProcess(await identifyProcess(recorded.pid, options), recorded);

  const [row] = await processStates([recorded.pid], options);

  return !!row && !row.zombie && sameProcess(row, recorded);
}

/** `work`'s result, or undefined once `deadline`, a `performance.now()` time, passes first; a late result is dropped. */
export async function settleBefore<T>(
  work: Promise<T>,
  deadline: number,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;

  const expired = new Promise<undefined>((resolve) => {
    const check = () => {
      const left = deadline - performance.now();

      if (left > 0) timer = setTimeout(check, Math.ceil(left));
      else resolve(undefined);
    };

    check();
  });

  try {
    const result = await Promise.race([work, expired]);

    return performance.now() < deadline ? result : undefined;
  } catch (error) {
    // a lookup killed by its own timeout at the deadline is the deadline passing, not a failure
    if (performance.now() >= deadline) return undefined;

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `read`'s result, rejecting with `what` named once `timeout` passes, since execFile rejects a killed child only on `close`,
 * which a child stuck in the kernel never reaches.
 */
export async function answeredWithin<T extends object>(
  what: string,
  timeout: number,
  read: (timeout: number) => Promise<T>,
): Promise<T> {
  // the deadline comes first, so a child killed at its own timeout settles past it and reads as unanswered
  const deadline = performance.now() + timeout;
  const result = await settleBefore(read(timeout), deadline);

  if (!result)
    throw new Error(`${what} didn't answer within ${timeout / 1000} s.`);

  return result;
}

/** the recorded process's liveness, or undefined when `deadline` passes before the lookup answers. */
export function runsBefore(
  recorded: ProcessIdentity,
  deadline: number,
): Promise<boolean | undefined> {
  const left = deadline - performance.now();

  if (left <= 0) return Promise.resolve(undefined);

  return settleBefore(runs(recorded, { timeout: Math.ceil(left) }), deadline);
}

/** true once the recorded process has exited, false when `deadline` passes first. */
async function exitsBefore(
  recorded: ProcessIdentity,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const left = deadline - performance.now();

    if (left <= 0) return false;

    await delay(Math.min(100, left));
    const running = await runsBefore(recorded, deadline);

    if (running === undefined) return false;

    if (!running) return true;
  }
}

/**
 * sends SIGTERM and waits for the exit: true once the process ended, false when `deadline` passes before Witch sees it end.
 * the caller confirms `recorded` still runs just before, since this signals its pid without another identity read.
 */
export async function terminateBefore(
  recorded: ProcessIdentity,
  deadline: number,
): Promise<boolean> {
  // past the deadline the identity read is stale, and its pid may already be another process's
  if (performance.now() >= deadline) return false;

  try {
    process.kill(recorded.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;

    throw error;
  }

  return exitsBefore(recorded, deadline);
}

/** waits up to 5 s for the recorded process to exit, and throws if it hasn't. */
async function ends(recorded: ProcessIdentity, what: string): Promise<void> {
  if (await exitsBefore(recorded, performance.now() + 5000)) return;

  throw new Error(
    `The previous ${what} (${recorded.pid}) has not stopped. Stop it before restarting Witch.`,
  );
}

async function stopPreviousProcess(recorded: ProcessIdentity): Promise<void> {
  if (!(await runs(recorded))) return;

  try {
    process.kill(recorded.pid, 'SIGTERM');
  } catch (error) {
    // it can exit between the check above and the signal
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;

    throw error;
  }

  await ends(recorded, 'agent process');
}

/** kills a recorded `!` command's group, then the group again once its shell exits, for a child forked as the first kill landed. */
async function stopPreviousShell(recorded: ProcessIdentity): Promise<void> {
  // an unreaped shell can still have live children in its group
  if (!sameProcess(await identifyProcess(recorded.pid), recorded)) return;

  signalGroup(recorded.pid, 'SIGKILL');
  await ends(recorded, 'shell command');
  signalGroup(recorded.pid, 'SIGKILL');
}
