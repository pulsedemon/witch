import { useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Box, Text, measureElement } from 'ink';
import type { DOMElement } from 'ink';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type { previewLayout } from './preview-layout.js';
import {
  sameBounds,
  useClick,
  useFrame,
  usePointer,
} from './terminal/mouse.js';
import type { Cell } from './terminal/mouse.js';
import type { PreviewPane } from './usePreview.js';
import { tickMs, tickRate, useTick } from './useTick.js';

type Action = 'minimize' | 'restore' | 'close';

function controls(width: number, minimized: boolean, range: string) {
  if (width === 1)
    return {
      titleWidth: 0,
      buttons: minimized ? '+\n×' : '−',
      at: (_column: number, row: number): Action =>
        !minimized ? 'minimize' : row === 0 ? 'restore' : 'close',
    };

  // give the range or four title cells priority over brackets and the full label.
  const room = width - Math.max(4, range.length) - 1;
  const bracketed = room >= 7;
  const close = bracketed ? '[×]' : '×';
  const toggle = minimized ? (room >= 13 ? 'Restore' : '+') : '−';
  const left = bracketed ? `[${toggle}]` : toggle;
  const buttons = bracketed ? `${left} ${close}` : left + close;
  const titleWidth = width - buttons.length;

  return {
    titleWidth,
    buttons,
    at(column: number): Action | undefined {
      if (column >= width - close.length) return 'close';

      if (minimized) return 'restore';

      if (column >= titleWidth && column < titleWidth + left.length)
        return 'minimize';
    },
  };
}

function drawnPane(
  node: DOMElement,
  pane: PreviewPane,
  bar: ReturnType<typeof controls>,
  rows: number,
) {
  const bounds = measureElement(node);
  const { x, y, width, height } = bounds;
  const { id, rows: total } = pane.status;
  const frameTop = y + height - rows;

  return {
    matches(element: DOMElement, currentId: string, buttons: string) {
      if (element !== node || currentId !== id || buttons !== bar.buttons)
        return false;

      return sameBounds(bounds, measureElement(element));
    },
    controlAt({ column, row }: Cell) {
      if (column < x || column >= x + width || row < y || row >= frameTop)
        return;

      return bar.at(column - x, row - y);
    },
    wheel(step: number, { column, row }: Cell) {
      if (
        rows >= total ||
        column < x ||
        column >= x + width ||
        row < frameTop ||
        row >= y + height
      )
        return false;

      // the old frame owns the wheel until its replacement is drawn.
      if (pane.owner.snapshot?.status.id === id) pane.scroll(step, rows);

      return true;
    },
  };
}

export type PreviewHandle = ReturnType<typeof drawnPane>;

export function Preview({
  pane,
  width,
  layout,
  request,
  ref,
}: {
  pane?: PreviewPane;
  width: number;
  layout: ReturnType<typeof previewLayout>;
  request?: string;
  ref?: RefObject<PreviewHandle | null>;
}) {
  const owner = pane?.owner;
  const id = pane?.status.id;
  const document = pane?.document;
  const { preview: height, frameRows: rows } = layout;
  const total = pane?.status.rows ?? 0;
  const tick = useTick(tickRate, rows > 0 && (pane?.status.frames ?? 0) > 1);
  const box = useRef<DOMElement>(null);
  const offset = Math.min(pane?.offset ?? 0, total - rows);

  const range =
    rows && rows < total
      ? `rows ${offset + 1}–${offset + rows} of ${total}`
      : '';

  const bar = controls(width, !!pane?.minimized, range);
  const local = useRef<PreviewHandle>(null);
  const drawn = ref ?? local;
  const pressed = useRef<{ target: PreviewHandle; action: Action }>(undefined);

  const [cache, setCache] = useState(() => ({
    document,
    width,
    rows,
    offset,
    frames: new Map<number, string>(),
  }));

  useLayoutEffect(() => {
    if (!id) return;

    owner?.placed(id, { columns: width, rows, request });

    return () => owner?.placed(id);
  }, [owner, id, width, rows, request]);

  useFrame(() => {
    const node = box.current;

    if (!node || !pane || !height) drawn.current = null;
    else if (!drawn.current?.matches(node, pane.status.id, bar.buttons))
      drawn.current = drawnPane(node, pane, bar, rows);
  });

  const active = () => {
    const target = drawn.current;

    if (
      id &&
      id === owner?.snapshot?.status.id &&
      box.current &&
      target?.matches(box.current, id, bar.buttons)
    )
      return target;
  };

  usePointer((event, cell) => {
    const target = event === 'press' && active();
    const action = target && target.controlAt(cell);
    pressed.current = target && action ? { target, action } : undefined;
  });

  useClick(() => {
    const press = pressed.current;

    if (!press || !pane || press.target !== active()) return;

    if (press.action === 'close') pane.owner.close(pane.status.id);
    else pane.setMinimized(press.action === 'minimize');
  });

  const frame = pane
    ? Math.max(0, Math.floor((tick * tickMs - pane.startedAt) / tickMs)) %
      pane.status.frames
    : 0;

  let frames =
    cache.document === document &&
    cache.width === width &&
    cache.rows === rows &&
    cache.offset === offset
      ? cache.frames
      : new Map<number, string>();

  let text = frames.get(frame);

  if (document && rows > 0 && text === undefined) {
    text = document.frames[frame]!.slice(offset, offset + rows)
      .map((line) => {
        const first =
          wrapAnsi(line, width, {
            hard: true,
            trim: false,
            wordWrap: false,
          }).split('\n')[0] ?? '';

        return `${stringWidth(first) <= width ? first : ''}\u001b[0m`;
      })
      .join('\n');

    frames = new Map(frames).set(frame, text);
  }

  if (frames !== cache.frames)
    setCache({ document, width, rows, offset, frames });

  if (!pane || !height) return null;

  const title = !range
    ? pane.status.title
    : bar.titleWidth <= range.length + 1
      ? range
      : `${range} · ${pane.status.title}`;

  return (
    <Box
      ref={box}
      height={height}
      flexShrink={0}
      flexDirection="column"
      overflow="hidden"
    >
      <Box height={height - rows} flexShrink={0}>
        {bar.titleWidth > 0 && (
          <Box
            width={bar.titleWidth}
            paddingRight={Number(bar.titleWidth > Math.max(1, range.length))}
            flexShrink={0}
          >
            <Text dimColor wrap="truncate-end">
              {title}
            </Text>
          </Box>
        )}
        <Text bold>{bar.buttons}</Text>
      </Box>
      {rows > 0 && <Text>{text}</Text>}
    </Box>
  );
}
