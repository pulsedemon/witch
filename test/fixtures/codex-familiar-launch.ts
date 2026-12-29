import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import {
  ControlHost,
  type ControlOutcome,
  type ControlRequest,
} from '../../src/persistence/control.js';
import { quote } from '../../src/shell.js';
import { compiledCli } from './compiled-cli.js';
import { scratch } from './scratch.js';

/** runs a Codex familiar on `codex.mjs` in `mode`, registered with a stand-in Witch whose mailbox answers with `reply`. */
export async function launchCodexFamiliar(
  mode: string,
  reply: (request: ControlRequest, root: string) => Promise<ControlOutcome>,
  prompt = 'implement',
) {
  const root = await scratch('codex-familiar-');
  const bin = join(root, 'codex');
  const script = fileURLToPath(new URL('./codex.mjs', import.meta.url));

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

  const host = await ControlHost.open(
    binding.directory,
    (request) => reply(request, root),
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
        WITCH_CODEX_FAMILIAR_FIXTURE: mode,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const closed = once(child, 'close').then(([code]) => code as number | null);

  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGTERM');

    await closed;
  });

  let output = '';

  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));

  child.stdin.end(prompt);

  return { root, child, closed, output: () => output };
}
