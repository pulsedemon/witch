/**
 * leads a command's process group and holds the lock descriptors it inherited until no other member of the group lives,
 * so a lock outlasts a Witch that exits or execs before its command stops. it writes a line to descriptor 3 when the
 * command itself exits. its children get /dev/null in descriptor 3 and the lock slots, since Linux would otherwise pass
 * them on. it signals the group only once stdin names a stop signal, which it catches itself, then repeats that signal
 * every 50 ms. self-contained, so it never loads files a rebuild replaces. argv[1] is the JSON of the membership query,
 * the command, its arguments and the number of descriptors after stderr. the guard starts without `NODE_OPTIONS` and
 * restores it for the command from `WITCH_GUARD_NODE_OPTIONS`; it exits with the command's result.
 */
export const lockGuard = `
const { spawn } = require('node:child_process');
const { openSync, write } = require('node:fs');
const { constants } = require('node:os');
const [query, command, args, extra] = JSON.parse(process.argv[1]);
const slots = Array(extra).fill(openSync('/dev/null', 'r'));
const exited = () => write(3, 'exited\\n', () => {});
const { WITCH_GUARD_NODE_OPTIONS: nodeOptions, ...inherited } = process.env;
const env = nodeOptions === undefined ? inherited : { ...inherited, NODE_OPTIONS: nodeOptions };
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => {});
let stop;
let result;
const signalGroup = () => {
  try {
    if (stop) process.kill(-process.pid, stop);
  } catch {}
};
process.stdin.setEncoding('utf8').on('error', () => {}).on('data', (text) => {
  stop = text.trim() || stop;
  process.on(stop, () => {});
  signalGroup();
});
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
// the listing runs in its own group, outside the one it watches, and without the command's environment, whose
// settings could break it. a failed or hung listing counts as a live member
const members = () => new Promise((resolve) => {
  const listing = spawn(query[0], query.slice(1), {
    detached: true,
    env: {},
    stdio: ['ignore', 'pipe', 'ignore', ...slots],
  });
  let output = '';
  // a listing stuck in the kernel may never close, so the next probe starts afresh
  const timer = setTimeout(() => {
    try {
      process.kill(-listing.pid, 'SIGKILL');
    } catch {}
    listing.stdout.destroy();
    resolve(true);
  }, 10000);
  listing.on('error', () => {});
  listing.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  listing.on('close', (code) => {
    clearTimeout(timer);
    resolve(code !== 0 || output.split('\\n').some((line) => {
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
