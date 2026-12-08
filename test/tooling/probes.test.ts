import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { countProbes } from '../fixtures/probes.js';

const run = promisify(execFile);

test('a probe count leaves out a ps that work started outside it spawns during the count', async () => {
  const release = Promise.withResolvers<void>();

  const leftover = (async () => {
    await release.promise;
    await run('/bin/ps', ['-p', String(process.pid)]);
  })();

  const counted = await countProbes(async () => {
    release.resolve();
    await run('/bin/ps', ['-p', String(process.pid)]);
    await leftover;
  });

  assert.equal(counted.ps, 1);
});
