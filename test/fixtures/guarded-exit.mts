/**
 * starts a guarded command whose member ignores SIGTERM, holding `lock` and the FIFO `guard.fifo` in its cwd. on a line
 * of stdin it leaves without stopping the command: `exit` exits, `execve` replaces itself with a process that writes
 * `replaced`, as /restart does.
 */
import { once } from 'node:events';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { runCommand } from '../../src/core/repository/command.js';
import { openLocked } from '../../src/persistence/lock.js';
import { memberScript } from './lock-guard.js';

const mode = process.argv[2];
const lock = await openLocked('lock', constants.O_RDWR | constants.O_CREAT);
const fifo = await open('guard.fifo', 'w');

void runCommand('sh', ['-c', memberScript(`${process.cwd()}/log`)], {
  cwd: process.cwd(),
  timeout: 0,
  signal: new AbortController().signal,
  killSignal: 'SIGTERM',
  locks: [lock, fifo],
}).catch(() => {});

await once(createInterface({ input: process.stdin }), 'line');

if (mode === 'exit') process.exit(0);

process.execve!(process.execPath, [
  process.execPath,
  '-e',
  "process.stdout.write('replaced\\n'); setInterval(() => {}, 1000)",
]);
