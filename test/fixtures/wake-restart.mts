/** hold the wake, stop it and replace this process as /restart does, printing what the holder became under the replacement. */
import { spawn } from 'node:child_process';
import { keepAwake } from '../../src/core/jobs/wake.js';
import { initialSnapshot } from '../../src/core/snapshot.js';

let holder = 0;

const stop = keepAwake(
  { snapshot: initialSnapshot([]), subscribe: () => () => {} },
  { live: true, subscribe: () => () => {} },
  (error) => {
    throw error;
  },
  {
    platform: 'darwin',
    // detached and exiting on SIGTERM like caffeinate, so the test runs off macOS too
    launch: () => {
      const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        { stdio: 'ignore', detached: true },
      );

      holder = child.pid!;

      return child;
    },
  },
);

await stop();

// node, as Witch's replacement is: it reaps only children it spawned, where a shell would reap any
const replacement = `
const { execFileSync } = require('node:child_process');

const state = () => {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', '${holder}'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};

let seen = state();

// a holder still running here ends as a zombie, so wait for it to end before reading what it became
for (let tries = 0; seen && !seen.startsWith('Z') && tries < 100; tries++) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  seen = state();
}

process.stdout.write('holder ' + (seen || 'gone') + '\\n');
`;

process.execve!(process.execPath, [process.execPath, '-e', replacement]);
