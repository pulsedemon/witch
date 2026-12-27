import { renameSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  warningCall,
  warningOutput,
  warningReceiptPrefix,
} from '../../memory/warning-tool.js';
import type { ToolTarget } from '../../memory/warnings.js';
import { loadWarnings, warningContext } from '../../memory/warnings.js';

const toolInput = z.object({
  command: z.string().optional(),
  file_path: z.string().optional(),
  notebook_path: z.string().optional(),
});

const edits = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Monitor's command form starts a shell too; its WebSocket form has no command. */
const shells = new Set(['Bash', 'PowerShell', 'Monitor']);

export function toolTarget(
  name: string,
  input: unknown,
): ToolTarget | undefined {
  const parsed = toolInput.safeParse(input);

  if (!parsed.success) return undefined;

  const { command, file_path, notebook_path } = parsed.data;

  if (shells.has(name)) return command === undefined ? undefined : { command };

  const path = edits.has(name) ? (file_path ?? notebook_path) : undefined;

  return path === undefined ? undefined : { paths: [path] };
}

/**
 * refuses a tool call that matches a memory warning note once, with the note as the reason, and runs the identical
 * call when repeated, so a stale warning costs one retry. a session without memory directories gets no hook.
 */
export function memoryWarnings({
  memoryDirectories: directories,
  cwd,
}: {
  memoryDirectories: readonly string[];
  cwd: string;
}): HookCallback | undefined {
  if (!directories.length) return undefined;

  const refused = new Set<string>();

  return async (input, _id, { signal }) => {
    if (input.hook_event_name !== 'PreToolUse') return {};

    const target = toolTarget(input.tool_name, input.tool_input);
    const call = warningCall(input.tool_name, input.cwd, input.tool_input);

    if (!target || refused.has(call)) return {};

    const context = await loadWarnings(directories).then(
      (notes) => warningContext(notes, target, cwd),
      () => undefined,
    );

    // an identical call can pass the first check while this one reads the notes. a call cancelled meanwhile
    // has its answer discarded, so a warning spent on it would be missing from the live retry
    if (!context || refused.has(call) || signal.aborted) return {};

    if (context.refuse) refused.add(call);

    return warningOutput(context.text, context.refuse);
  };
}

const claudeDenial = z.object({
  type: z.literal('user'),
  tool_result_meta: z.array(
    z.object({ id: z.string(), refused_by: z.string().optional() }),
  ),
  message: z.object({
    content: z.array(z.unknown()),
  }),
});

const deniedTool = z.object({
  type: z.literal('tool_result'),
  is_error: z.literal(true),
  tool_use_id: z.string(),
  content: z.string(),
});

/** Claude can write its transcript after the next hook starts, so use its delivered tool result. */
export function confirmClaudeWarning(directory: string, value: unknown): void {
  const denial = claudeDenial.safeParse(value).data;

  if (!denial) return;

  for (const block of denial.message.content) {
    const result = deniedTool.safeParse(block).data;

    if (
      !result ||
      !denial.tool_result_meta.some(
        ({ id, refused_by }) =>
          id === result.tool_use_id && refused_by === 'hook',
      )
    )
      continue;

    const token = result.content.slice(-64);

    if (
      /^[a-f0-9]{64}$/.test(token) &&
      result.content.endsWith(warningReceiptPrefix + token)
    )
      spendClaudeReservation(directory, token);
  }
}

/**
 * records the refusal before it is denied, so a full or over-quota directory yields advisory context instead of a
 * denial whose acknowledgement could never be written.
 */
export async function reserveClaudeWarning(
  directory: string,
  token: string,
): Promise<boolean> {
  try {
    const file = await open(join(directory, `pending-${token}`), 'wx', 0o600);
    await file.close();

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST';
  }
}

function spendClaudeReservation(directory: string, token: string): void {
  try {
    renameSync(join(directory, `pending-${token}`), join(directory, token));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    try {
      writeFileSync(join(directory, token), '', { flag: 'wx', mode: 0o600 });
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure;
    }
  }
}
