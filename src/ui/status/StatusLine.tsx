import { useEffect, useState } from 'react';
import { Box, Text } from 'ink';

/** redrawn every 5 seconds, as Claude Code refreshes a status line, so the duration and resets keep time. */
export function useStatusTime(): number {
  'use no memo';
  const [, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);

    return () => clearInterval(timer);
  }, []);

  return Date.now();
}

export function StatusLine({
  lines,
  padding,
}: {
  lines: readonly string[];
  padding: number;
}) {
  return (
    <Box flexDirection="column" height={lines.length} paddingX={padding}>
      {lines.map((line, row) => (
        <Text key={row} wrap="truncate-end">
          {line}
        </Text>
      ))}
    </Box>
  );
}
