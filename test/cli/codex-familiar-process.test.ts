import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test } from 'vitest';
import { ControlHost } from '../../src/persistence/control.js';
import { quote } from '../../src/shell.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import { exists } from '../fixtures/within.js';

test('a Codex familiar offered a process report, as a detached run is, names its native child before it sends the prompt', async () => {
  const root = await scratch('codex-process-');
  const bin = join(root, 'codex');

  const script = fileURLToPath(
    new URL('../fixtures/codex.mjs', import.meta.url),
  );

  await writeFile(
    bin,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
    { mode: 0o700 },
  );

  const binding = {
    directory: join(root, 'control'),
    conversation: 'owner',
    activation: randomUUID(),
  };

  const reported: { wrapper: number; child: number; beforePrompt: boolean }[] =
    [];

  const host = await ControlHost.open(
    binding.directory,
    async ({ action }) => {
      if (action.kind === 'familiar-register')
        return { kind: 'familiar-registered', processReport: true };

      if (action.kind === 'familiar-process')
        reported.push({
          wrapper: action.wrapper,
          child: action.child,
          beforePrompt: !(await exists(join(root, 'prompts.jsonl'))),
        });

      if (action.kind === 'familiar-request')
        return { kind: 'familiar-request-pending' };

      if (action.kind === 'familiar-request-poll')
        return { kind: 'familiar-response', response: { decision: 'accept' } };

      return { kind: 'familiar-updated' };
    },
    () => {},
  );

  onTestFinished(() => host.close());

  const child = spawn(
    process.execPath,
    [
      await compiledCli(),
      '--control-dir',
      binding.directory,
      '--control-conversation',
      binding.conversation,
      '--control-activation',
      binding.activation,
      '--familiar-codex',
      'implementation',
      '--report-file',
      join(root, 'report.txt'),
      '--',
      '-c',
      'model="requested-alias"',
      '-c',
      'approval_policy="on-request"',
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        WITCH_CODEX_EXECUTABLE: bin,
        WITCH_CODEX_FAMILIAR_FIXTURE: 'success',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let output = '';

  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));

  child.stdin.end('implement');
  const [code] = (await once(child, 'close')) as [number | null];
  assert.equal(code, 0, output);

  const { pid } = JSON.parse(
    await readFile(join(root, 'launched.json'), 'utf8'),
  ) as { pid: number };

  assert.deepEqual(reported, [
    { wrapper: child.pid, child: pid, beforePrompt: true },
  ]);
});
