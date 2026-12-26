import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { trackRestartChild } from '../../restart-children.js';
import type { FamiliarProgress } from '../familiar-report.js';
import { nativeLaunch } from '../native-launch.js';
import { stopDeadline, terminateChild } from '../shutdown.js';
import { readLines, watchChild } from '../stderr.js';
import { familiarEnvironment } from './familiar-environment.js';
import { ClaudeTask, taskInput } from './task.js';

export const workspaceTools = ['Read', 'Write'] as const;

const workspaceInit = z.object({
  cwd: z.string(),
  tools: z.array(z.enum(workspaceTools)).length(workspaceTools.length),
  mcp_servers: z.array(z.never()),
  permissionMode: z.literal('dontAsk'),
});

/** claude silently drops paths that its workspace settings parser cannot represent. */
export function validateWorkspacePaths(
  cwd: string,
  excluded: readonly string[],
) {
  for (const path of [cwd, ...excluded]) {
    if (
      path !== resolve(path) ||
      path !== path.trim() ||
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)
    )
      throw new Error(
        `Claude cannot enforce the workspace file preset for ${JSON.stringify(path)}.`,
      );
  }
}

export async function startWorkspaceFamiliar(
  executable: string,
  cwd: string,
  message: string,
  verify: () => void,
  progress: (progress: FamiliarProgress) => void,
  route: { model: string; effort?: string },
  excluded: readonly string[],
  stopFailed: (failure: unknown, stopError: unknown) => void,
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
      env: familiarEnvironment,
      disableAllHooks: true,
      disableClaudeAiConnectors: true,
      autoMemoryEnabled: false,
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
        // both file fences then use launch directories alone, even when native settings add directories
        blockFileToolReadsOutsideWorkingDirectories: true,
        workingDirectoriesAsGiven: [cwd],
        workingDirectoriesExclude: excluded,
      },
    }),
  ];

  const child = nativeLaunch(executable, (command) => {
    verify();

    return spawn(command, args, { cwd, detached: true, stdio: 'pipe' });
  });

  trackRestartChild(child, 'Claude workspace familiar');

  if (child.pid === undefined) {
    const [error] = await once(child, 'error');

    throw new Error(
      `Could not start Claude at ${executable}. ${errorMessage(error)}`,
      {
        cause: error,
      },
    );
  }

  const exit = watchChild(child);
  const initialized = Promise.withResolvers<void>();
  const task = new ClaudeTask(cwd, progress);
  let confirmed = false;
  let failed = false;
  let stopSignal: NodeJS.Signals | undefined;

  const stop = (deadline = stopDeadline()) => {
    if (!exit.exited) stopSignal ??= 'SIGTERM';

    return terminateChild(child, exit.closed, deadline);
  };

  const fail = (error: unknown) => {
    if (failed || stopSignal) return;

    failed = true;
    task.failed(errorMessage(error));

    if (confirmed)
      void stop().catch((stopError: unknown) => stopFailed(error, stopError));
    else initialized.reject(error);
  };

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);

  readLines(child.stdout, (line) => {
    if (failed || !line.trim()) return;

    try {
      const frame = JSON.parse(line);

      if (frame.type === 'system' && frame.subtype === 'init') {
        const init = workspaceInit.safeParse(frame).data;

        if (
          init?.cwd !== cwd ||
          frame.model !== route.model ||
          !workspaceTools.every((tool) => init.tools.includes(tool))
        )
          throw new Error('Claude did not confirm the workspace file preset.');
      }

      const accepted = task.message(frame);

      if (task.failureReason !== undefined) throw new Error(task.failureReason);

      if (accepted) {
        confirmed = true;
        initialized.resolve();
      }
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
