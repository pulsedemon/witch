/**
 * keeps the build sources and index lock until the last writer closes Git's pipe, even if Witch exits. it forks so the
 * guard is not Witch's child, takes Git's input on descriptor 3 and reports `guard <pid>` then `result <code>` on
 * descriptor 4 before exiting with that code.
 */
export const holdIndex = `
use Cwd qw(abs_path);
use Fcntl qw(O_WRONLY O_CREAT O_EXCL);
use File::Temp ();
use IO::Handle ();
my $pid = fork;
die "cannot start the index guard: $!" unless defined $pid;
exit 0 if $pid;

open my $input, '<&=3' or die "cannot open Git's input: $!";
open STDIN, '<&', $input or die "cannot redirect Git's input: $!";
close $input;
open my $report, '>&=4' or die "cannot open the guard report: $!";
$report->autoflush(1);
sub report {
  local $SIG{PIPE} = 'IGNORE';
  print $report "$_[0]\\n";
}
report("guard $$");

my $lock = shift;
$SIG{TERM} = sub {};
$| = 1;
sub announce {
  local $SIG{PIPE} = 'IGNORE';
  return print "$_[0]\\n";
}
sub hold {
  my $snapshot = File::Temp->newdir('dist.source-XXXXXXXX');
  my $path = abs_path("$snapshot") // die "cannot resolve snapshot: $!";
  return 0 unless announce("$snapshot");
  sysopen(my $file, $lock, O_WRONLY | O_CREAT | O_EXCL, 0600) or do {
    if ($!{EEXIST}) { announce("index busy"); return 0; }
    die "cannot acquire index lock: $!";
  };
  if (syswrite($file, $path) != length($path)) {
    unlink $lock;
    die "cannot record the build snapshot: $!";
  }
  my $result = system { $ARGV[0] } @ARGV;
  unlink $lock or die "cannot release index lock: $!";
  return 127 if $result == -1;
  return ($result & 127) ? 128 + ($result & 127) : $result >> 8;
}
my $result = hold();
report("result $result");
exit $result;
`;

const launcherPrefix = 'WITCH_GUARD_VAR_';
/**
 * names Perl reads at startup, its locale settings included, the DYLD_* names macOS strips from a system binary, and
 * names that already start with the prefix, which the launcher would otherwise shorten.
 */
const launcherHeld = new RegExp(`^(PERL|LC_|LANG|DYLD_|${launcherPrefix})`);

/**
 * a Perl script that forks the guard and exits at once, so the guard is not Witch's child. a `/restart` replacement
 * keeps Witch's pid and never reaps a child the old image spawned, which would leave a guard that ends later a zombie
 * until the host exits. a Node launcher would open Witch's executable a second time, which can fail while a rebuild
 * replaces it. the launcher leads the session and group the guard joins.
 * argv[0] is Node's path, argv[1] the guard's source and argv[2] its JSON argument. its environment comes from
 * `launcherEnv`, and the guard gets the original.
 */
export const orphanLauncher = `
my $group = $$;
my $pid = fork;
die "Cannot start the guard: $!\\n" unless defined $pid;
exit 0 if $pid;
for (keys %ENV) { $ENV{$1} = delete $ENV{$_} if /^${launcherPrefix}(.*)\\z/s }
{ exec { $ARGV[0] } $ARGV[0], '-e', $ARGV[1], $ARGV[2], $group; }
print STDERR "Cannot start the guard: $!\\n";
exit 127;
`;

/**
 * the guard's environment as the launcher takes it, with the names `launcherHeld` matches prefixed. the launcher removes
 * the prefix for the guard. a prefix on every name would grow an environment near the exec size limit past it.
 */
export function launcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).map(([name, value]) => [
      launcherHeld.test(name) ? launcherPrefix + name : name,
      value,
    ]),
  );
}

/**
 * a member of the command's process group, which the launcher leads, that holds the lock descriptors it inherited until
 * no other member of the group lives, so a lock outlasts a Witch that exits or execs before its command stops.
 * descriptor 3 is a socket the guard reads stop names from, one per line, and reports on, which Witch can close while
 * the guard still runs: `guard <pid>` before it starts the command, `exited` when the command itself exits and
 * `timed out` at the deadline. once the group is empty it closes the lock descriptors, then reports `result <code>` and
 * exits with it. its children get /dev/null in descriptor 3 and the lock slots, since Linux would otherwise pass them
 * on. it signals the group once a stop signal arrives, or with the given stop signal once the timeout passes, catches
 * that signal itself and repeats it every 50 ms. self-contained, so it never loads files a rebuild replaces.
 * argv[1] is the JSON of the membership query, the command, its arguments, the number of descriptors after stderr, the
 * timeout in milliseconds, 0 for none, and the stop signal. argv[2] is the group's id. the guard starts without
 * `NODE_OPTIONS` and restores the variables the JSON in `WITCH_GUARD_ENV` holds for the command.
 */
export const lockGuard = `
const { spawn } = require('node:child_process');
const { closeSync, openSync, writeSync } = require('node:fs');
const { Socket } = require('node:net');
const { constants } = require('node:os');
const [query, command, args, extra, timeout, timeoutSignal] = JSON.parse(process.argv[1]);
const group = Number(process.argv[2]);
const slots = Array(extra).fill(openSync('/dev/null', 'r'));
// synchronous, since the result is followed by process.exit. a closed pipe means the caller no longer reads reports
const report = (line) => {
  try {
    writeSync(3, line + '\\n');
  } catch {}
};
const { WITCH_GUARD_ENV: saved, ...inherited } = process.env;
const env = { ...inherited, ...JSON.parse(saved) };
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => {});
let stop;
let result;
let joining = false;
const signalGroup = () => {
  try {
    if (stop && !joining) process.kill(-group, stop);
  } catch {}
};
const stopWith = (name) => {
  stop = name || stop;
  process.on(stop, () => {});
  signalGroup();
};
let pending = '';
new Socket({ fd: 3, allowHalfOpen: true }).setEncoding('utf8').on('error', () => {}).on('data', (text) => {
  const lines = (pending + text).split('\\n');
  pending = lines.pop();
  for (const line of lines) stopWith(line.trim());
});
// a caller released before the timeout can no longer stop the command
if (timeout > 0)
  setTimeout(() => {
    report('timed out');
    stopWith(timeoutSignal);
  }, timeout);
// a slow listing holds back the stop only until it leaves the group
setInterval(signalGroup, 50);
report('guard ' + process.pid);
const leader = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'inherit', ...slots] });
leader.on('error', (error) => {
  process.stderr.write(error.message + '\\n');
  result ??= 127;
  report('exited');
});
leader.on('exit', (code, signal) => {
  result ??= code ?? 128 + constants.signals[signal];
  report('exited');
});
// the listing moves to a group of its own, outside the one it watches, without leading a session, which job discovery
// would list. it runs without the command's environment, whose settings could break it. a failed or hung listing
// counts as a live member. the group's signal waits while the listing is still a member, which it would kill, until
// the empty line it prints after leaving
const members = () => new Promise((resolve) => {
  joining = true;
  const listing = spawn('/usr/bin/perl', ['-e', '$| = 1; setpgrp(0, 0); print "\\n"; exec { $ARGV[0] } @ARGV; exit 127', ...query], {
    env: {},
    stdio: ['ignore', 'pipe', 'ignore', ...slots],
  });
  let output = '';
  let hung = false;
  // the next listing waits for a killed one to exit, so listings stuck in the kernel can't pile up
  const timer = setTimeout(() => {
    hung = true;
    listing.kill('SIGKILL');
    listing.stdout.destroy();
  }, 10000);
  listing.on('error', () => {});
  listing.stdout.setEncoding('utf8').on('data', (chunk) => {
    joining = false;
    output += chunk;
  });
  listing.on('close', (code) => {
    joining = false;
    clearTimeout(timer);
    resolve(hung || code !== 0 || output.split('\\n').some((line) => {
      const [pid, pgid, state = 'Z'] = line.trim().split(/\\s+/);
      return Number(pgid) === group && Number(pid) !== process.pid && !state.startsWith('Z');
    }));
  });
});
(async () => {
  for (;;) {
    if (result !== undefined && !(await members())) {
      for (let fd = 4; fd < 3 + extra; fd++) {
        try {
          closeSync(fd);
        } catch {}
      }
      report('result ' + result);
      process.exit(result);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
})();
`;
