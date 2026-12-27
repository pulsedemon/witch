/** `text` in a backtick fence longer than any run inside it, so the text can't close it; its final newline is the fence's. */
export function fenced(text: string, info = ''): string {
  const longest = (text.match(/`+/g) ?? []).reduce(
    (most, run) => Math.max(most, run.length),
    0,
  );

  const fence = '`'.repeat(Math.max(3, longest + 1));

  return `${fence}${info}\n${text.endsWith('\n') ? text.slice(0, -1) : text}\n${fence}`;
}
