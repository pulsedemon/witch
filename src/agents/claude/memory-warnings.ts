import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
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

/** the value with object keys sorted, so a retry whose input keys come back reordered still counts as identical. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);

  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
  );
}

/**
 * refuses a tool call that matches a memory warning note once, with the note as the reason, and runs the identical
 * call when repeated, so a stale warning costs one retry. a failure, or a session without memory directories, such
 * as a familiar, gets nothing.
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

    const call = JSON.stringify([
      input.tool_name,
      input.cwd,
      sortedKeys(input.tool_input),
    ]);

    if (!target || refused.has(call)) return {};

    const context = await loadWarnings(directories).then(
      (notes) => warningContext(notes, target, cwd),
      () => undefined,
    );

    // an identical call can pass the first check while this one reads the notes. a call cancelled meanwhile
    // has its answer discarded, so a warning spent on it would be missing from the live retry
    if (!context || refused.has(call) || signal.aborted) return {};

    if (!context.refuse)
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: context.text,
        },
      };

    refused.add(call);

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: context.text,
      },
    };
  };
}
