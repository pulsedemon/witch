/**
 * leads a command's process group and holds the lock descriptors it inherited until no other member of the group lives,
 * so a lock outlasts a Witch that exits or execs before its command stops. Linux also passes the descriptors to the
 * command, whose processes then hold the lock until they close them. it signals the group only once stdin names a stop
 * signal, which it catches itself, then repeats that signal every 50 ms. self-contained, so it never loads files a
 * rebuild replaces. argv[1] is the JSON of the membership query, the command and its arguments; it exits with the
 * command's result.
 */
export const lockGuard = `
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const [query, command, args] = JSON.parse(process.argv[1]);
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
const leader = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
leader.on('error', (error) => {
  process.stderr.write(error.message + '\\n');
  result ??= 127;
});
leader.on('exit', (code, signal) => {
  result ??= code ?? 128 + constants.signals[signal];
});
// the listing runs in its own group, outside the one it watches. a failed or hung listing counts as a live member
const members = () => new Promise((resolve) => {
  const listing = spawn(query[0], query.slice(1), { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  const timer = setTimeout(() => {
    try {
      process.kill(-listing.pid, 'SIGKILL');
    } catch {}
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
