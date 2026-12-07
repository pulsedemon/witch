import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { test } from 'vitest';
import { stdoutRedirected } from '../../src/persistence/process.js';
import { scratch } from '../fixtures/scratch.js';

/**
 * starts a stand-in native command whose stdout is `own.log`. it runs `inner` in a shell that keeps that stdout; `inner`
 * starts a `sleep` and writes its pid to fd 3.
 */
async function nativeTree(inner: string) {
  const cwd = await scratch('process-stdout-');
  const own = await open(join(cwd, 'own.log'), 'w');

  const native = spawn('sh', ['-c', `sh -c '${inner}'; :`], {
    cwd,
    detached: true,
    stdio: ['ignore', own.fd, 'ignore', 'pipe'],
  });

  await own.close();
  const [pid] = (await once(native.stdio[3] as Readable, 'data')) as [Buffer];

  return {
    native: native.pid!,
    wrapper: Number(pid.toString()),
    async [Symbol.asyncDispose]() {
      const exited = once(native, 'exit');
      process.kill(-native.pid!, 'SIGKILL');
      await exited;
    },
  };
}

test('stdoutRedirected reports a command whose stdout is a different regular file', async () => {
  await using tree = await nativeTree(
    'sleep 30 > other.log & echo $! >&3; wait',
  );

  assert.equal(await stdoutRedirected(tree.wrapper, tree.native), true);
});

test("stdoutRedirected accepts a nested command that writes to its native command's own file", async () => {
  await using tree = await nativeTree('sleep 30 & echo $! >&3; wait');
  assert.equal(await stdoutRedirected(tree.wrapper, tree.native), false);
});

test('stdoutRedirected ignores a command whose stdout is a pipe', async () => {
  await using tree = await nativeTree(
    '{ sleep 30 & echo $! >&3; wait; } | cat > other.log',
  );

  assert.equal(await stdoutRedirected(tree.wrapper, tree.native), false);
});

test("stdoutRedirected is false for a command that doesn't descend from the native process", async () => {
  await using tree = await nativeTree(
    'sleep 30 > other.log & echo $! >&3; wait',
  );

  await using unrelated = await nativeTree('sleep 30 & echo $! >&3; wait');
  assert.equal(await stdoutRedirected(tree.wrapper, unrelated.native), false);
});
