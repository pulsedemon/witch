import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import {
  answeredWithin,
  identifyProcess,
  processArguments,
  processTable,
  runsBefore,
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
 * `claude-task.mjs`. without a custom `handle` the host owns every detached run. with `terminal` the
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
  let runner: ProcessIdentity | undefined;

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
        if (action.detached && !runner) {
          const { pid } = action;
          assert.ok(pid);

          runner = await answeredWithin(
            'Detached runner identity',
            30_000,
            async (timeout) => {
              const identity = await identifyProcess(pid, { timeout });
              assert.ok(identity);

              return identity;
            },
          );
        }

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

    const { pid: groupId, started } = runner;
    const workerUid = process.geteuid!();
    const deadline = performance.now() + 30_000;

    const remaining = () => {
      const left = Math.ceil(deadline - performance.now());
      assert.ok(left > 0, 'the detached group did not exit');

      return left;
    };

    // the runner can spawn after a snapshot. a different leader means the original group emptied.
    for (;;) {
      const rows = await processTable({ timeout: remaining() });
      const leader = rows.find(({ pid }) => pid === groupId);

      if (leader && leader.started !== started) return;

      const group = rows.filter(
        ({ pgid, uid, zombie }) =>
          pgid === groupId && uid === workerUid && !zombie,
      );

      if (!group.length) return;

      const argv = await answeredWithin(
        'Detached group arguments',
        remaining(),
        (timeout) =>
          processArguments(
            group.map(({ pid }) => pid),
            { timeout },
          ),
      );

      const members = group.filter(({ pid }) =>
        argv.get(pid)?.some((word) => word.includes(root)),
      );

      // a missing argv can mean the runner exited between reads, leaving a new child.
      if (!members.length && group.every(({ pid }) => argv.get(pid)?.length))
        return;

      for (const member of members) {
        const alive = await runsBefore(member, deadline);
        assert.notEqual(alive, undefined, 'detached process lookup timed out');

        if (!alive) continue;

        try {
          process.kill(member.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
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
      const identity = runner ?? (await identifyProcess(pid));
      assert.ok(identity);

      return { action, pid, identity };
    },
  };
}
