/** leave the guarded command running across exit or execve, as during /restart. */
import { once } from 'node:events';
import { constants } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { runCommand } from '../../src/core/repository/command.js';
import { reapRestartChildren } from '../../src/restart-children.js';
import { openLocked } from '../../src/persistence/lock.js';
import { memberScript, watchGuard } from './lock-guard.js';

const mode = process.argv[2];
const lock = await openLocked('lock', constants.O_RDWR | constants.O_CREAT);
const guard = watchGuard(process.cwd());

void runCommand('sh', ['-c', memberScript(`${process.cwd()}/log`)], {
  cwd: process.cwd(),
  timeout: 0,
  signal: new AbortController().signal,
  killSignal: 'SIGTERM',
  locks: [lock],
}).catch(() => {});

await appendFile('log', `guard ${await guard.pid()} ${guard.child().pid}\n`, {
  flag: constants.O_WRONLY | constants.O_APPEND,
});

await once(createInterface({ input: process.stdin }), 'line');

if (mode === 'exit') process.exit(0);

// as /restart does, since the replacement never reaps the launcher
await reapRestartChildren();

process.execve!(process.execPath, [
  process.execPath,
  '-e',
  "process.stdout.write('replaced\\n'); setInterval(() => {}, 1000)",
]);
