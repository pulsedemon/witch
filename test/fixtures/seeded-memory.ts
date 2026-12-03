import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Memory } from '../../src/memory/memory.js';
import type { GitRunner } from '../../src/memory/memory.js';
import { scratch } from './scratch.js';

const execute = promisify(execFile);
let template: Promise<string> | undefined;

/** a Memory over a copy of one repository `initialize` built in this test file's scratch, saving its six git processes per fixture. */
export async function seededMemory(
  root: string,
  runner?: GitRunner,
): Promise<Memory> {
  const source = await (template ??= build());
  await mkdir(dirname(root), { recursive: true });
  await execute('/bin/cp', ['-R', `${source}/.`, root]);

  return new Memory(root, runner);
}

async function build(): Promise<string> {
  const memory = new Memory(
    join(await scratch('witch-memory-template-'), 'memory.git'),
  );

  await memory.initialize();

  return memory.root;
}
