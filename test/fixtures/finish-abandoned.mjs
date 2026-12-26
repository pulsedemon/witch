// abandons a full output pipe after the drain starts, with an optional blocked FIFO read
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import timerPromises from 'node:timers/promises';

// importing node:process would read the stdio getters before the inherited flags are recorded
const { performance, process } = globalThis;
let now = 0;
let began;
performance.now = () => now;

timerPromises.setTimeout = (delay, ...args) => {
  now += delay;

  // well past any drain bound, so a drain that ignores abandonment, or never asks about it, fails at once instead of at the test's timeout
  if (began !== undefined && now - began > 60_000) {
    process.stderr.write('the drain outlasted its abandonment\n');
    process.kill(process.pid, 'SIGKILL');
  }

  return timerPromises.setImmediate(...args);
};

syncBuiltinESMExports();

const { finishCommand, recordInheritedFlags } =
  await import('../../src/cli/blocked-exit.ts');

await recordInheritedFlags();

if (process.argv[2]) {
  const { readFile } = await import('node:fs/promises');
  void readFile(process.argv[2]);
}

while (process.stdout.writableLength === 0)
  process.stdout.write('s'.repeat(1024));

process.exitCode = 3;
let checks = 0;
let abandonedAt;
began = now;

process.once('exit', () => {
  if (!process.argv[2]) assert.equal(now - abandonedAt, 8_000);

  writeSync(2, 'exit handler ran\n');
});

await finishCommand(() => {
  if (++checks < 5) return false;

  abandonedAt ??= now;

  return true;
});

process.stderr.write('finishCommand returned with stdout still blocked\n');
process.kill(process.pid, 'SIGKILL');
