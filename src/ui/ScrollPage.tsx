import { useLayoutEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import { Box, Text, measureElement, useInput } from 'ink';
import type { DOMElement } from 'ink';
import { usePointer } from './terminal/mouse.js';
import type { PreviewHandle } from './Preview.js';
import { useSelection } from './useSelection.js';
import { pageSelection } from './page-selection.js';
import { highlightRow } from './selection.js';
import type { WrappedLines } from './wrap.js';
import { pageAnchorAt, pageTop } from './scroll-page-layout.js';
import type { PagePosition } from './scroll-page-layout.js';

interface Props {
  lines: WrappedLines;
  width: number;
  identity: unknown;
  copy?(text: string): void;

  current?(): boolean;

  height: number;
  scroll: PagePosition;
  setScroll(position: PagePosition): void;

  setKeyboardScroll?(position: PagePosition): void;

  arrows?: boolean;
  active?: boolean;
  previewHandle?: RefObject<PreviewHandle | null>;
}

export function ScrollPage({
  lines,
  width,
  identity,
  copy,
  current,
  height,
  scroll,
  setScroll,
  setKeyboardScroll = setScroll,
  arrows = false,
  active = true,
  previewHandle,
}: Props) {
  const source = useMemo(() => pageSelection(lines), [lines]);
  const rows = source.lines;
  const box = useRef<DOMElement>(null);
  const liveScroll = useRef(scroll);

  useLayoutEffect(() => {
    liveScroll.current = scroll;
  });

  const top = useMemo(
    () => pageTop(lines, scroll, rows.length, height),
    [lines, scroll, rows.length, height],
  );

  const liveTop = () => pageTop(lines, liveScroll.current, rows.length, height);

  /** steps from the shown top, so movement still works after the page shrinks. */
  const scrollBy = (amount: number, move: Props['setScroll']) => {
    if (height <= 0) return false;

    const shown = liveTop();
    const next = Math.max(0, Math.min(rows.length - height, shown + amount));

    if (next === shown) return false;

    liveScroll.current = pageAnchorAt(lines, next);
    move(liveScroll.current);

    return true;
  };

  const shown = () => active && (current?.() ?? true);

  const selection = useSelection({
    source,
    identity,
    width,
    bodyWidth: width,
    box,
    top,
    shown,
    viewport: () => ({
      top: liveTop(),
      height,
    }),
    scrollBy: (amount) => scrollBy(amount, setScroll),
    covers: ({ column }) =>
      !!box.current && column < measureElement(box.current).x,
    previewHandle,
    copy,
  });

  usePointer(selection.point);

  useInput((input, key) => {
    if (!shown() || key.eventType === 'release') return;

    if (key.super && input === 'c') selection.key(input, key);

    const rows = key.pageDown
      ? height
      : arrows && key.downArrow
        ? 1
        : key.pageUp
          ? -height
          : arrows && key.upArrow
            ? -1
            : 0;

    if (rows) scrollBy(rows, setKeyboardScroll);
  });

  return (
    <Box ref={box} height={height} overflow="hidden">
      <Text>
        {Array.from(
          { length: Math.max(0, Math.min(height, rows.length - top)) },
          (_, index) => {
            const row = top + index;
            const text = rows.at(row)!;

            return selection.ends &&
              row >= selection.ends[0].row &&
              row <= selection.ends[1].row
              ? highlightRow(text, row, ...selection.ends, width)
              : text;
          },
        ).join('\n')}
      </Text>
    </Box>
  );
}
