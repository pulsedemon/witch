import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlRequest,
  ControlOutcome,
} from '../../src/persistence/control.js';
import { compiledCli } from './compiled-cli.js';
import { scratch } from './scratch.js';
import { cliDeadlineHook } from './cli-deadline.js';
import { eventLog, written, within } from './within.js';

/** keep a reader open during the write so a child that already exited cannot block cleanup. */
export function releaseClaude(
  root: string,
  gate: 'exit' | 'report' | 'release',
) {
  return writeFile(join(root, gate), 'yes', { flag: 'r+' });
}

/** runs the compiled familiar wrapper for Claude against the scripted `claude-task.mjs`, with a control host answering its reports. */
export async function claudeFamiliar(
  mode = 'success',
  handle?: (request: ControlRequest) => Promise<ControlOutcome>,
  existing?: string,
  wrapper: readonly string[] = [],
  {
    prompt = 'Read the supplied plan.',
    openStdin = false,
    preload = [] as string[],
    positional = [] as string[],
    discardStdout = false,
  } = {},
) {
  const root = await scratch('witch-review-');
  await mkdir(join(root, 'bin'));

  await copyFile(
    fileURLToPath(new URL('./claude-task.mjs', import.meta.url)),
    join(root, 'bin/claude'),
  );

  await chmod(join(root, 'bin/claude'), 0o700);

  if (existing) await writeFile(join(root, 'report.txt'), existing);

  const binding = {
    directory: join(root, 'control'),
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const { events: requests, record, received } = eventLog<ControlRequest>();
  const errors: unknown[] = [];

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      record(request);

      if (handle) return handle(request);

      return {
        kind:
          request.action.kind === 'familiar-register'
            ? 'familiar-registered'
            : 'familiar-updated',
      };
    },
    (error) => errors.push(error),
  );

  const sent = join(root, 'result-sent');
  await writeFile(sent, '');

  const child = spawn(
    process.execPath,
    [
      ...preload,
      ...(mode === 'claude-signaled'
        ? [
            '--import',
            cliDeadlineHook('broken-pipe', join(root, 'broken-pipe')),
          ]
        : []),
      await compiledCli(),
      '--control-dir',
      binding.directory,
      '--control-conversation',
      binding.conversation,
      '--control-activation',
      binding.activation,
      '--familiar-claude',
      'plan review',
      '--report-file',
      join(root, 'report.txt'),
      ...wrapper,
      '--',
      '--model',
      'requested-alias',
      '--effort',
      'high',
      '--permission-prompts',
      'none',
      ...positional,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        WITCH_CLAUDE_EXECUTABLE: join(root, 'bin/claude'),
        WITCH_FAMILIAR_FIXTURE: mode,
        WITCH_FAMILIAR_MARK: 'kept',
      },
      stdio: ['pipe', discardStdout ? 'ignore' : 'pipe', 'pipe'],
    },
  ) as ChildProcessByStdio<Writable, Readable | null, Readable>;

  let stdout = '';
  let stderr = '';

  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  );

  if (openStdin) child.stdin.write(prompt);
  else child.stdin.end(prompt);

  return {
    root,
    child,
    requests,
    received,
    closed,
    output: () => ({ stdout, stderr }),
    updates: () =>
      requests.flatMap((request) =>
        request.action.kind === 'familiar-update' ? [request.action] : [],
      ),
    ready: () =>
      written(
        sent,
        async () => (await readFile(sent)).length > 0,
        AbortSignal.timeout(30_000),
      ),
    launch: async () =>
      JSON.parse(await readFile(join(root, 'launched.json'), 'utf8')) as {
        pid: number;
        argv: string[];
        input: unknown[];
        mark: string;
        tmp: string;
      },
    close: async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGTERM');

      try {
        await within(closed, 4000, 'wrapper cleanup');
      } finally {
        await host.close();
      }

      assert.deepEqual(errors, []);
    },
  };
}

interface CommandHook {
  type: string;
  command: string;
  args: string[];
}

type Hooks = Record<string, { hooks: CommandHook[] }[]>;

export function launchedSettings(argv: readonly string[]) {
  return JSON.parse(argv[argv.indexOf('--settings') + 1]!) as {
    hooks?: Hooks;
  };
}

/** one exec-form hook each for tool calls and turn ends, run by this Node without a shell. */
export function assertEffortHooks(hooks: Hooks | undefined) {
  assert.deepEqual(Object.keys(hooks ?? {}), ['PreToolUse', 'Stop']);

  for (const matchers of Object.values(hooks!)) {
    assert.equal(matchers.length, 1);
    assert.equal(matchers[0]!.hooks.length, 1);
    const [hook] = matchers[0]!.hooks;
    assert.equal(hook!.type, 'command');
    assert.equal(hook!.command, process.execPath);
    assert.equal(hook!.args[0], '-e');
  }
}
