import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { running } from '../../src/agents/shutdown.js';
import type {
  ControlRequest,
  ControlOutcome,
} from '../../src/persistence/control.js';
import { orderedCleanup } from './cleanup.js';
import { cliDeadlineHook } from './cli-deadline.js';
import { compiledCli } from './compiled-cli.js';
import { notifyOnPost, openFamiliarHost } from './familiar-host.js';
import { scratch } from './scratch.js';
import { killFixtureGroup } from './shell-gate.js';
import { hasTestTimeout } from './probe-clock.js';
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
    manualEscalation = false,
    files = {} as Record<string, string>,
  } = {},
) {
  // setup can outlive a timed-out test while the host is opening
  const cleanup = orderedCleanup(onTestFinished);
  const finished = new AbortController();
  cleanup(() => finished.abort());
  const root = await scratch('witch-review-');
  await mkdir(join(root, 'bin'));

  await copyFile(
    fileURLToPath(new URL('./claude-task.mjs', import.meta.url)),
    join(root, 'bin/claude'),
  );

  await chmod(join(root, 'bin/claude'), 0o700);

  if (existing) await writeFile(join(root, 'report.txt'), existing);

  for (const [name, text] of Object.entries(files))
    await writeFile(join(root, name), text);

  const binding = {
    directory: join(root, 'control'),
    conversation: 'conversation',
    activation: randomUUID(),
  };

  const { events: requests, record, received } = eventLog<ControlRequest>();
  const errors: unknown[] = [];
  const sent = join(root, 'result-sent');
  await writeFile(sent, '');
  const cli = await compiledCli();
  finished.signal.throwIfAborted();

  const host = await openFamiliarHost(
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

  if (finished.signal.aborted) await host.close();

  finished.signal.throwIfAborted();

  const child = spawn(
    process.execPath,
    [
      '--import',
      cliDeadlineHook('inbox-posted'),
      ...preload,
      ...(manualEscalation
        ? ['--import', cliDeadlineHook('kill-escalation')]
        : []),
      ...(mode === 'claude-signaled'
        ? [
            '--import',
            cliDeadlineHook('broken-pipe', join(root, 'broken-pipe')),
          ]
        : []),
      cli,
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
      detached: manualEscalation,
      env: {
        ...process.env,
        WITCH_CLAUDE_EXECUTABLE: join(root, 'bin/claude'),
        WITCH_FAMILIAR_FIXTURE: mode,
        WITCH_FAMILIAR_MARK: 'kept',
      },
      stdio: ['pipe', discardStdout ? 'ignore' : 'pipe', 'pipe', 'ipc'],
    },
  ) as ChildProcessByStdio<Writable, Readable | null, Readable>;

  let stdout = '';
  let stderr = '';
  notifyOnPost(child, host);

  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  );

  const close = async () => {
    try {
      if (manualEscalation) await killFixtureGroup(child);
      else if (running(child)) child.kill('SIGTERM');

      if (finished.signal.aborted || !hasTestTimeout())
        await within(closed, 4000, 'wrapper cleanup');
      else await within(closed, 'wrapper cleanup');
    } finally {
      await host.close();
    }

    assert.deepEqual(errors, []);
  };

  // the test can end with the kill timer held and no native pid recorded
  if (manualEscalation) cleanup(close);

  if (openStdin) child.stdin.write(prompt);
  else child.stdin.end(prompt);

  return {
    root,
    child,
    requests,
    received,
    closed,
    close,
    afterTeardown: cleanup,
    output: () => ({ stdout, stderr }),
    updates: () =>
      requests.flatMap((request) =>
        request.action.kind === 'familiar-update' ? [request.action] : [],
      ),
    ready: () =>
      written(
        sent,
        async () => (await readFile(sent)).length > 0,
        hasTestTimeout() ? undefined : AbortSignal.timeout(30_000),
      ),
    launch: async () =>
      JSON.parse(await readFile(join(root, 'launched.json'), 'utf8')) as {
        pid: number;
        argv: string[];
        input: unknown[];
        mark: string;
        tmp: string;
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
