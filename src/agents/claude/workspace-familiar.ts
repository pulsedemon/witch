import { spawn } from 'node:child_process';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import type { FamiliarProgress } from '../familiar-report.js';
import { nativeLaunch } from '../native-launch.js';
import { stopDeadline, terminateChild } from '../shutdown.js';
import { readLines, watchChild } from '../stderr.js';
import { ClaudeTask, taskInput } from './task.js';

export const workspaceTools = ['Read', 'Write'] as const;

const workspaceInit = z.object({
  model: z.string(),
  cwd: z.string(),
  tools: z.array(z.enum(workspaceTools)).length(workspaceTools.length),
  mcp_servers: z.array(z.never()),
  permissionMode: z.literal('dontAsk'),
});

export function startWorkspaceFamiliar(
  executable: string,
  cwd: string,
  message: string,
  verify: () => void,
  progress: (progress: FamiliarProgress) => void,
  route: { model: string; effort?: string },
  excluded: readonly string[],
) {
  const tools = workspaceTools.join(',');

  const args = [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--model',
    route.model,
    ...(route.effort ? ['--effort', route.effort] : []),
    '--restricted',
    '--safe-mode',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--tools',
    tools,
    '--allowedTools',
    tools,
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--settings',
    JSON.stringify({
      env: {
        CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
        CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
      },
      disableAllHooks: true,
      disableClaudeAiConnectors: true,
      autoMemoryEnabled: false,
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
        workingDirectoriesAsGiven: [cwd],
        workingDirectoriesExclude: excluded,
      },
    }),
  ];

  const child = nativeLaunch(executable, (command) => {
    verify();

    return spawn(command, args, { cwd, detached: true, stdio: 'pipe' });
  });

  if (child.pid === undefined) {
    child.once('error', () => {});

    throw new Error('Could not start Claude.');
  }

  const exit = watchChild(child);
  const initialized = Promise.withResolvers<void>();
  const task = new ClaudeTask(cwd, progress);
  let failed = false;
  let stopSignal: NodeJS.Signals | undefined;

  const stop = (deadline = stopDeadline()) => {
    if (!exit.exited) stopSignal ??= 'SIGTERM';

    return terminateChild(child, exit.closed, deadline);
  };

  const fail = (error: unknown) => {
    if (failed || stopSignal) return;

    failed = true;
    initialized.reject(error);
    task.failed(errorMessage(error));
    void stop().catch(() => {});
  };

  child.on('error', fail);
  child.stdin.on('error', fail);

  readLines(child.stdout, (line) => {
    if (failed || !line.trim()) return;

    try {
      const frame = JSON.parse(line);

      if (frame.type === 'system' && frame.subtype === 'init') {
        const init = workspaceInit.safeParse(frame).data;

        if (
          init?.cwd !== cwd ||
          init.model !== route.model ||
          !workspaceTools.every((tool) => init.tools.includes(tool))
        )
          throw new Error('Claude did not confirm the workspace file preset.');

        initialized.resolve();
      }

      task.message(frame);
    } catch (error) {
      fail(error);
    }
  });

  child.stdin.end(taskInput(message, true));

  return {
    group: child.pid,
    ready: initialized.promise,
    signalled(signal: NodeJS.Signals) {
      stopSignal = signal;
    },
    stop,
    finished: exit.closed.then(() => {
      const tail = exit.tail();

      initialized.reject(
        new Error(
          tail || 'Claude exited before confirming the workspace file preset.',
        ),
      );

      if (tail && child.exitCode !== 0 && !child.signalCode) task.failed(tail);

      return task.closed(
        child.exitCode,
        failed ? null : (child.signalCode ?? stopSignal ?? null),
      );
    }),
  };
}
