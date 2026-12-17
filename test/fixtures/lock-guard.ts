import { execFile } from 'node:child_process';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { quote } from '../../src/shell.js';

const execute = promisify(execFile);

/**
 * a FIFO whose write end, passed among a guarded command's locks, the guard inherits. `exited` resolves at end of file,
 * once the guard and anything that inherited the end from it have exited, so a test awaits the guard without polling.
 */
export async function guardExit(cwd: string) {
  const path = join(cwd, 'guard.fifo');
  await execute('mkfifo', [path]);

  // each open of a FIFO blocks until the other end opens
  const [reader, writer] = await Promise.all([
    open(path, 'r'),
    open(path, 'w'),
  ]);

  // a blocking read returns at end of file, once no writer remains
  const ended = reader.readFile().finally(() => reader.close());

  return {
    writer,
    /** call once the guard has started, so only its copy keeps the FIFO open. */
    exited: async () => {
      await writer.close();
      await ended;
    },
  };
}

/**
 * a shell script whose background member logs `member <pid>` and each SIGTERM as `term` to `log`. the member ignores
 * SIGTERM, or exits at its `exitOn`th, and exits once `log` is gone; the script waits for it unless `leave` lets the
 * leader exit first. `quiet` sends the member's output to /dev/null; `chatty` has it write to stdout until a write
 * fails.
 */
export function memberScript(
  log: string,
  { exitOn = Infinity, leave = false, quiet = false, chatty = false } = {},
) {
  const member = String.raw`
const fs = require('node:fs');
const log = process.argv[1];
let terms = 0;

// a member that starts or is signalled after teardown removed the log must not recreate it
const append = (line) => {
  try {
    fs.appendFileSync(log, line + '\n', { flag: fs.constants.O_WRONLY | fs.constants.O_APPEND });
  } catch {
    process.exit(0);
  }
};

process.on('SIGTERM', () => {
  append('term');
  if (++terms >= ${exitOn}) process.exit(0);
});

append('member ' + process.pid);
setInterval(() => {
  if (!fs.existsSync(log)) process.exit(0);
  if (${chatty}) process.stdout.write('.');
}, 100);
`;

  return `${quote(process.execPath)} -e ${quote(member)} -- ${quote(log)}${quiet ? ' >/dev/null 2>&1' : ''} &${leave ? '' : ' wait'}`;
}

/** removes `log`, which ends every member writing to it, so a failed test leaves none holding its lock. */
export async function endMembers(log: string) {
  await rm(log, { force: true });
}
