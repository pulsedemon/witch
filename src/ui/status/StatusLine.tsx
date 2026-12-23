import { useEffect, useState } from 'react';
import { Box, Text } from 'ink';

/**
 * redrawn every 5 seconds, as Claude Code refreshes a status line, so the duration and resets keep time. it also rereads
 * the clock when `accounts` changes, so a reading delivered between redraws is not dated after it.
 */
export function useStatusTime(accounts: unknown): number {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setNow(Date.now());
  }, [accounts]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);

    return () => clearInterval(timer);
  }, []);

  return now;
}

export function useLocalAvailability(
  check: ((signal: AbortSignal) => Promise<boolean>) | undefined,
  now: number,
) {
  const [available, setAvailable] = useState<boolean>();

  useEffect(() => {
    if (!check) return;

    const controller = new AbortController();
    const { signal } = controller;

    void check(signal).then((value) => {
      if (!signal.aborted) setAvailable(value);
    });

    return () => controller.abort();
  }, [check, now]);

  return available;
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
