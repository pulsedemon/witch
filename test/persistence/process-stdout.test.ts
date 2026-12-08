import assert from 'node:assert/strict';
import { test } from 'vitest';
import { stdoutRedirected } from '../../src/persistence/process.js';
import { scratchProbeTimeout } from '../../src/persistence/scratch-usage.js';
import { nativeTree } from '../fixtures/processes.js';
import { within } from '../fixtures/within.js';

// its lsof read has no deadline of its own, and a blocked process table can stall it
const redirected = (wrapper: number, native: number) =>
  within(
    stdoutRedirected(wrapper, native),
    scratchProbeTimeout,
    'the redirect check',
  );

test('stdoutRedirected reports a command whose stdout is a different regular file', async () => {
  await using tree = await nativeTree(
    'sleep 30 > other.log & echo $! >&3; wait',
  );

  assert.equal(await redirected(tree.wrapper, tree.native), true);
});

test("stdoutRedirected accepts a nested command that writes to its native command's own file", async () => {
  await using tree = await nativeTree('sleep 30 & echo $! >&3; wait');
  assert.equal(await redirected(tree.wrapper, tree.native), false);
});

test('stdoutRedirected ignores a command whose stdout is a pipe', async () => {
  await using tree = await nativeTree(
    '{ sleep 30 & echo $! >&3; wait; } | cat > other.log',
  );

  assert.equal(await redirected(tree.wrapper, tree.native), false);
});

test("stdoutRedirected is false for a command that doesn't descend from the native process", async () => {
  await using tree = await nativeTree(
    'sleep 30 > other.log & echo $! >&3; wait',
  );

  await using unrelated = await nativeTree('sleep 30 & echo $! >&3; wait');
  assert.equal(await redirected(tree.wrapper, unrelated.native), false);
});
