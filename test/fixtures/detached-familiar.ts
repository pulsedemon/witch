import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import {
  identifyProcess,
  processArguments,
  processTable,
  runs,
} from '../../src/persistence/process.js';
import { quote } from '../../src/shell.js';
import { releaseClaude } from './claude-familiar.js';
import { compiledCli } from './compiled-cli.js';
import { scratch } from './scratch.js';
import { eventually, exists, within } from './within.js';

type Registration = Extract<FamiliarAction, { kind: 'familiar-register' }>;

/** runs its arguments with a terminal as their output, which it closes on SIGUSR1 and then says so. */
const underTerminal = `import os, pty, signal, subprocess, sys
master, slave = pty.openpty()
def close(*_):
    os.close(master)
    os.write(1, b"closed\\n")
signal.signal(signal.SIGUSR1, close)
child = subprocess.Popen(sys.argv[1:], stdout=slave, stderr=slave)
os.close(slave)
sys.exit(child.wait())`;

/**
 * runs the compiled Claude familiar wrapper, asked to detach unless `detach` is false, against the scripted
 * `claude-task.mjs`. `handle` answers its mailbox; without one the host owns every detached run. with `terminal` the
 * wrapper writes to a terminal that `hangUp` closes.
 */
export async function detachedFamiliar(
  mode: string,
  handle?: (request: ControlRequest) => Promise<ControlOutcome>,
  { detach = true, terminal = false } = {},
) {
  const root = await scratch('witch-detach-');
  await mkdir(join(root, 'bin'));

  await copyFile(
    fileURLToPath(new URL('./claude-task.mjs', import.meta.url)),
    join(root, 'bin/claude'),
  );

  await chmod(join(root, 'bin/claude'), 0o700);
  const registered = Promise.withResolvers<Registration>();
  const statuses: string[] = [];
  let runner: number | undefined;

  const binding = {
    directory: join(root, 'control'),
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      const { action } = request;

      if (action.kind === 'familiar-register') {
        if (action.detached) runner = action.pid;

        registered.resolve(action);
      }

      if (action.kind === 'familiar-update')
        statuses.push(action.progress.status);

      if (handle) return handle(request);

      return action.kind === 'familiar-register'
        ? {
            kind: 'familiar-registered',
            ...(action.detached && { owned: true as const }),
          }
        : { kind: 'familiar-updated' };
    },
    () => {},
  );

  onTestFinished(() => host.close());

  const launch = [
    process.execPath,
    await compiledCli(),
    '--control-dir',
    binding.directory,
    '--control-conversation',
    binding.conversation,
    '--control-activation',
    binding.activation,
  ];

  const child = spawn(
    terminal ? 'python3' : launch[0]!,
    [
      ...(terminal ? ['-I', '-c', underTerminal, launch[0]!] : []),
      ...launch.slice(1),
      '--familiar-claude',
      'lifetime',
      ...(detach ? ['--familiar-detach'] : []),
      '--report-file',
      join(root, 'report.txt'),
      '--',
      '--model',
      'requested-alias',
      '--effort',
      'high',
      '--permission-prompts',
      'none',
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        WITCH_CLAUDE_EXECUTABLE: join(root, 'bin/claude'),
        WITCH_FAMILIAR_FIXTURE: mode,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  );

  // a surviving runner keeps the carrier's output open
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );

  child.stdin.end('Read the supplied plan.');

  onTestFinished(async () => {
    // an attached wrapper stops its native child on SIGTERM. a carrier only relays its runner's exit
    child.kill(detach ? 'SIGKILL' : 'SIGTERM');
    await within(exited, 30_000, 'wrapper exit');

    if (runner === undefined) return;

    // the runner leads the group its native child runs in, and a gated child never exits by itself. a group that
    // already emptied can have given its id away, so only members run from this scratch directory are killed
    const group = (await processTable()).filter(
      ({ pgid, zombie }) => pgid === runner && !zombie,
    );

    const argv = await processArguments(group.map(({ pid }) => pid));

    const left = group.filter(({ pid }) =>
      argv.get(pid)?.some((word) => word.includes(root)),
    );

    for (const member of left)
      if (await runs(member))
        try {
          process.kill(member.pid, 'SIGKILL');
        } catch {
          // it exited after the look
        }

    await eventually(
      AbortSignal.timeout(30_000),
      'the detached group to exit',
      async () =>
        !(await Promise.all(left.map((member) => runs(member)))).some(Boolean),
    );
  });

  return {
    root,
    child,
    binding,
    /** the familiar prefix a session bound to this mailbox gives its agent. */
    prefix: launch.map(quote).join(' '),
    closed: () => within(closed, 30_000, 'wrapper exit'),
    exited: () => within(exited, 30_000, 'carrier exit'),
    output: () => ({ stdout, stderr }),
    statuses,
    /** closes the terminal the wrapper writes to. */
    hangUp: async (signal: AbortSignal) => {
      child.kill('SIGUSR1');

      await eventually(signal, 'the terminal to close', () =>
        stdout.includes('closed'),
      );
    },
    /** lets a `gated` native child finish, once it has started. */
    finish: async (signal: AbortSignal) => {
      await eventually(signal, 'native launch', () =>
        exists(join(root, 'launched.json')),
      );

      await releaseClaude(root, 'exit');
    },
    /** the registration and the identity of the process that sent it. */
    registered: async () => {
      const action = await within(
        registered.promise,
        30_000,
        'familiar registration',
      );

      const { pid } = action;
      assert.ok(pid);
      const identity = await identifyProcess(pid);
      assert.ok(identity);

      return { action, pid, identity };
    },
  };
}
