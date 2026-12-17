import { execFile } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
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
 * SIGTERM, or exits at its `exitOn`th; the script waits for it unless `leave` lets the leader exit first.
 */
export function memberScript(
  log: string,
  { exitOn = Infinity, leave = false } = {},
) {
  const member = `const fs = require('node:fs'); let terms = 0; process.on('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(log)}, 'term\\n'); if (++terms >= ${exitOn}) process.exit(0); }); fs.appendFileSync(${JSON.stringify(log)}, 'member ' + process.pid + '\\n'); setInterval(() => {}, 1000);`;

  return `${quote(process.execPath)} -e ${quote(member)} &${leave ? '' : ' wait'}`;
}

/** kills each member `log` names that still runs the member script, so a failed test leaves none holding its lock. */
export async function killMembers(log: string) {
  const text = await readFile(log, 'utf8').catch(() => '');

  for (const [, pid] of text.matchAll(/^member (\d+)$/gm)) {
    // an exited member's pid can belong to another process by now; only a member's arguments name this log
    const args = await execute('ps', ['-ww', '-o', 'args=', '-p', pid!]).then(
      ({ stdout }) => stdout,
      () => '',
    );

    if (args.includes(JSON.stringify(log)))
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch {
        // exited since
      }
  }
}
