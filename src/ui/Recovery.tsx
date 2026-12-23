import { useLayoutEffect, useRef } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { Box, Text, useStdout } from 'ink';
import type { WindowSize } from 'ink';
import { ScrollPage } from './ScrollPage.js';
import { useFrame } from './terminal/mouse.js';
import type { PagePosition } from './scroll-page-layout.js';
import { piped } from './theme.js';
import { wrapLines } from './wrap.js';
import type { WrappedLines } from './wrap.js';

const hintLimit = (height: number) =>
  Math.max(1, height - Number(height >= 3) - 2);

export function useDiscardPrompt(
  confirmation: object | undefined,
  size: WindowSize,
  width: number,
  height: number,
) {
  const { stdout } = useStdout();
  const drawn = useRef<object | undefined>(undefined);
  const warning = ['y DISCARD INCLUDING UNCHECKED FILES', 'n CANCEL'];

  const fits =
    !!confirmation &&
    wrapLines(piped(warning), width).length <= hintLimit(height);

  // a resize or a covering view can invalidate the warning between Ink frames.
  useLayoutEffect(() => {
    drawn.current = undefined;
  }, [fits, confirmation, width, height, size]);

  useFrame(() => {
    drawn.current = fits ? confirmation : undefined;
  });

  if (!confirmation) return;

  return {
    hints: fits ? warning : ['RESIZE TO CONFIRM', 'n CANCEL'],
    // Ink can repaint the old layout before useWindowSize commits a resize.
    accepts: (pending: object) =>
      fits &&
      drawn.current === pending &&
      (!('columns' in stdout) ||
        !stdout.columns ||
        stdout.columns === size.columns) &&
      (!('rows' in stdout) || !stdout.rows || stdout.rows === size.rows),
  };
}

export function Recovery({
  conflict,
  lines,
  height,
  width,
  scroll,
  setScroll,
  confirmation,
  waiting,
  discardOnly,
  changed,
  identity,
  copy,
  current,
}: {
  confirmation?: string[];
  waiting: boolean;
  discardOnly?: boolean;
  changed: boolean;
  identity: unknown;
  copy?(text: string): void;

  current?(): boolean;
  conflict: boolean;
  lines: WrappedLines;
  height: number;
  width: number;
  scroll: PagePosition;
  setScroll: Dispatch<SetStateAction<PagePosition>>;
}) {
  const heading = Number(height >= 3);

  const explanation = discardOnly
    ? 'These changes can only be discarded.'
    : conflict
      ? 'Another conversation published changes to the same notes. Keep mine merges your current changes.'
      : 'Accept these changes with their original attribution, or discard them.';

  const hints = wrapLines(
    piped([
      ...(waiting
        ? ['WAITING FOR THE NATIVE RUN TO FINISH']
        : confirmation
          ? confirmation
          : changed
            ? ['ENTER ENABLE CHOICES FOR UPDATED PREVIEW']
            : conflict
              ? [
                  'k KEEP MINE (YOUR SIDE OF EACH CONFLICTING CHANGE WINS)',
                  'd DISCARD MINE',
                ]
              : discardOnly
                ? ['d DISCARD']
                : ['a ACCEPT', 'd DISCARD']),
      '↑/↓ SCROLL',
      'CTRL+C QUIT',
    ]),
    width,
  );

  const hintRows = Math.min(hints.length, hintLimit(height));

  const explanationRows = Math.min(
    wrapLines(explanation, width).length,
    Math.max(0, height - heading - hintRows - 1),
  );

  const pageRows = Math.min(
    height - heading - explanationRows - hintRows,
    Math.max(1, height - 5),
  );

  return (
    <Box flexDirection="column" height={height}>
      {heading > 0 && (
        <Text color="yellow" bold wrap="truncate-end">
          {conflict
            ? 'Memory conflicts with another conversation'
            : 'Unfinished memory changes'}
        </Text>
      )}
      <Box height={explanationRows} overflow="hidden" flexShrink={0}>
        <Text>{explanation}</Text>
      </Box>
      <ScrollPage
        width={width}
        identity={identity}
        copy={copy}
        current={current}
        lines={lines}
        height={pageRows}
        scroll={scroll}
        setScroll={setScroll}
        arrows
      />
      <Box height={hintRows} overflow="hidden" flexShrink={0}>
        <Text bold>{hints.slice(0, hintRows).join('\n')}</Text>
      </Box>
    </Box>
  );
}
