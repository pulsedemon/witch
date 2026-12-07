/** settings env for every Claude familiar Witch launches; the routed model runs as named and an overload doesn't switch it. */
export const familiarEnvironment: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
  CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
  // a familiar answers the reminder inside its final message, so the saved report would open with a status line
  CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
};
