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

export function warningCall(name: string, cwd: string, input: unknown): string {
  return JSON.stringify([name, cwd, sortedKeys(input)]);
}

export function warningOutput(text: string, refuse: boolean) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      ...(refuse
        ? {
            permissionDecision: 'deny' as const,
            permissionDecisionReason: text,
          }
        : { additionalContext: text }),
    },
  };
}

export const warningReceiptPrefix = '\n\nWitch warning receipt: ';
