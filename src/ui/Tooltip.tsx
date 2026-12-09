import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { Box, Text, measureElement, useWindowSize } from 'ink';
import type { DOMElement } from 'ink';
import stringWidth from 'string-width';
import { useHover } from './terminal/mouse.js';
import type { Cell } from './terminal/mouse.js';
import { accentDim } from './theme.js';
import { wrapLines } from './wrap.js';

interface Tip {
  owner: symbol;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

type Show = (owner: symbol, tip?: Omit<Tip, 'owner'>) => void;

const TooltipContext = createContext<Show | undefined>(undefined);

/** a box that clips its overflow would cut the tip off, so the layer draws it for every `Tooltip` below it. mount it at the screen's origin. */
export function TooltipLayer({ children }: { children: ReactNode }) {
  const [tip, setTip] = useState<Tip>();
  const size = useWindowSize();

  const show = useCallback<Show>(
    (owner, next) =>
      setTip((current) => {
        if (!next) return current?.owner === owner ? undefined : current;

        const same =
          current?.owner === owner &&
          (Object.keys(next) as (keyof typeof next)[]).every(
            (key) => current[key] === next[key],
          );

        return same ? current : { owner, ...next };
      }),
    [],
  );

  return (
    <TooltipContext.Provider value={show}>
      {children}
      {tip && <Bubble tip={tip} columns={size.columns} rows={size.rows} />}
    </TooltipContext.Provider>
  );
}

/** below its box when it fits there, otherwise above, or from the screen's top over the box when neither fits, and moved left to end inside the screen. */
function Bubble({
  tip,
  columns,
  rows,
}: {
  tip: Tip;
  columns: number;
  rows: number;
}) {
  const inner = Math.max(1, Math.min(stringWidth(tip.text), columns - 2));
  const lines = wrapLines(tip.text, inner, true);
  const width = Math.min(columns, inner + 2);
  const below = tip.y + tip.height;
  const top = below + lines.length <= rows ? below : tip.y - lines.length;

  return (
    <Box
      position="absolute"
      top={Math.max(0, top)}
      left={Math.max(0, Math.min(tip.x, columns - width))}
      width={width}
      flexDirection="column"
    >
      {lines.map((line, index) => (
        <Text key={index} backgroundColor={accentDim} wrap="truncate-end">
          {` ${line}${' '.repeat(Math.max(0, inner - stringWidth(line)))} `}
        </Text>
      ))}
    </Box>
  );
}

/** shows `text` on hover while it is wider than the box `children` render in; a row that fits gets no tip. */
export function Tooltip({
  text,
  children,
}: {
  text: string;
  children: ReactNode;
}) {
  const show = useContext(TooltipContext);
  const box = useRef<DOMElement>(null);
  const [owner] = useState(() => Symbol('tooltip'));
  const pointer = useRef<Cell>(undefined);

  const place = useCallback(() => {
    if (!show || !box.current || !pointer.current) return;

    const { column, row } = pointer.current;
    const { x, y, width, height } = measureElement(box.current);

    const inside =
      column >= x && column < x + width && row >= y && row < y + height;

    show(
      owner,
      inside && stringWidth(text) > width
        ? { text, x, y, width, height }
        : undefined,
    );
  }, [show, owner, text]);

  useHover(
    useCallback(
      (cell: Cell) => {
        pointer.current = cell;
        place();
      },
      [place],
    ),
  );

  // the box moves when rows above it come and go, and a changed text is checked against the box again
  useEffect(place);
  useEffect(() => () => show?.(owner), [show, owner]);

  return <Box ref={box}>{children}</Box>;
}
