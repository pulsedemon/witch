/** settings shared by Claude familiars, independent of the conversation's environment. */
export const familiarEnvironment = {
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
  CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
  // familiar requests rarely pause long enough to justify the one-hour write rate
  CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
  // a familiar answers the reminder inside its final message, so the saved report would open with a status line
  CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
};
