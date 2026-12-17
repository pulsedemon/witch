/**
 * leads a command's process group and holds the lock descriptors it inherited until no other member of the group lives,
 * so a lock outlasts a Witch that exits or execs before its command stops. it writes a line to descriptor 3 when the
 * command itself exits. its children get /dev/null in descriptor 3 and the lock slots, since Linux would otherwise pass
 * them on. it signals the group once stdin names a stop signal, or with the given stop signal once the timeout passes,
 * catches that signal itself and repeats it every 50 ms. self-contained, so it never loads files a rebuild replaces.
 * argv[1] is the JSON of the membership query, the command, its arguments, the number of descriptors after stderr, the
 * timeout in milliseconds, 0 for none, and the stop signal. the guard starts without `NODE_OPTIONS` and restores the
 * variables the JSON in `WITCH_GUARD_ENV` holds for the command; it exits with the command's result.
 */
export const lockGuard = `
const { spawn } = require('node:child_process');
const { openSync, write } = require('node:fs');
const { constants } = require('node:os');
const [query, command, args, extra, timeout, timeoutSignal] = JSON.parse(process.argv[1]);
const slots = Array(extra).fill(openSync('/dev/null', 'r'));
const exited = () => write(3, 'exited\\n', () => {});
const { WITCH_GUARD_ENV: saved, ...inherited } = process.env;
const env = { ...inherited, ...JSON.parse(saved) };
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => {});
let stop;
let result;
const signalGroup = () => {
  try {
    if (stop) process.kill(-process.pid, stop);
  } catch {}
};
const stopWith = (name) => {
  stop = name || stop;
  process.on(stop, () => {});
  signalGroup();
};
process.stdin.setEncoding('utf8').on('error', () => {}).on('data', (text) => stopWith(text.trim()));
// a caller released before the timeout can no longer stop the command
if (timeout > 0) setTimeout(() => stopWith(timeoutSignal), timeout);
// a slow or stuck listing must not hold back the stop
setInterval(signalGroup, 50);
const leader = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'inherit', ...slots] });
leader.on('error', (error) => {
  process.stderr.write(error.message + '\\n');
  result ??= 127;
  exited();
});
leader.on('exit', (code, signal) => {
  result ??= code ?? 128 + constants.signals[signal];
  exited();
});
// the listing moves to a group of its own, outside the one it watches, without leading a session, which job discovery
// would list. it runs without the command's environment, whose settings could break it. a failed or hung listing
// counts as a live member
const members = () => new Promise((resolve) => {
  const listing = spawn('/usr/bin/perl', ['-e', 'setpgrp(0, 0); exec { $ARGV[0] } @ARGV; exit 127', ...query], {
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
  listing.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  listing.on('close', (code) => {
    clearTimeout(timer);
    resolve(hung || code !== 0 || output.split('\\n').some((line) => {
      const [pid, pgid, state = 'Z'] = line.trim().split(/\\s+/);
      return Number(pgid) === process.pid && Number(pid) !== process.pid && !state.startsWith('Z');
    }));
  });
});
(async () => {
  for (;;) {
    if (result !== undefined && !(await members())) process.exit(result);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
})();
`;
