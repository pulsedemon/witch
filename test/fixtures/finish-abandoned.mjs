// finishes with stdout full behind a reader that never reads and a FIFO read held in the threadpool, abandoned only once the drain has begun; the clock moves only with the finishing step's polls
import { syncBuiltinESMExports } from 'node:module';
import timerPromises from 'node:timers/promises';

// importing node:process would read the stdio getters before the inherited flags are recorded
const { performance, process } = globalThis;
let now = 0;
let abandonedAt;
performance.now = () => now;

timerPromises.setTimeout = (delay, ...args) => {
  now += delay;

  // well past any drain bound, so a drain that ignores abandonment fails at once instead of at the test's timeout
  if (abandonedAt !== undefined && now - abandonedAt > 60_000) {
    process.stderr.write('the drain outlasted its abandonment\n');
    process.kill(process.pid, 'SIGKILL');
  }

  return timerPromises.setImmediate(...args);
};

syncBuiltinESMExports();

const { finishCommand, recordInheritedFlags } =
  await import('../../src/cli/blocked-exit.ts');

await recordInheritedFlags();
const { readFile } = await import('node:fs/promises');
void readFile(process.argv[2]);

while (process.stdout.writableLength === 0)
  process.stdout.write('s'.repeat(1024));

process.exitCode = 3;
let checks = 0;

await finishCommand(() => {
  if (++checks < 5) return false;

  abandonedAt ??= now;

  return true;
});

// the held read keeps both exits open, so a finish that returns instead of replacing the process ends it here
process.stderr.write('finished without replacing the process\n');
process.kill(process.pid, 'SIGKILL');
