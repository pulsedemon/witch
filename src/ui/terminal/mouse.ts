import { EventEmitter } from 'node:events';
import { useEffect, useInsertionEffect, useLayoutEffect, useRef } from 'react';
import { useStdin, useStdout } from 'ink';
import type { ElementMetrics } from 'ink';

/**
 * button reports and all motion, with SGR coordinates, and whether the pane can be seen, which an unfocused split still
 * can. Shift+drag still selects text natively.
 */
export const captureMouse = '\u001b[?1003h\u001b[?1006h\u001b[?2033h';
export const releaseMouse = '\u001b[?2033l\u001b[?1006l\u001b[?1003l';
/** how long after a press another on its cell still counts with it, as a double or triple click. */
const repeatWithin = 500;

const report =
  // eslint-disable-next-line no-control-regex
  /\u001b\[<(\d+);(\d+);(\d+)([Mm])|\u001b\[\?999;(\d+)n|\u001b\[20([01])~/g;

const pasteStart = '\u001b[200~';
const pasteEnd = '\u001b[201~';
// reject each Escape run once to keep non-mouse input linear
// eslint-disable-next-line no-control-regex
const partial = /(?<!\u001b)\u001b+\[?$|\u001b\[(?:[<?][\d;]*|2\d{0,2})$/;

export interface Cell {
  /** zero-based cell. */
  column: number;
  row: number;
}

/** what the left button did at a cell: went down, moved there held, or came up. */
export type Pointer = 'press' | 'drag' | 'release';

interface Source {
  setEncoding(encoding: 'utf8'): unknown;

  setRawMode(mode: boolean): unknown;

  on(event: 'data', listener: (chunk: string) => void): unknown;

  ref(): unknown;

  unref(): unknown;
}

/**
 * Ink reads keys here. left-button reports emit `pointer` with the action and cell.
 * a press counts consecutive clicks on that cell within 500 ms of the preceding press.
 * releasing on the same cell emits `click` with that count unless a drag, wheel step
 * or motion with no button held cancelled the press.
 * vertical wheel steps emit `wheel` with the row delta (-1 up, 1 down) and cell.
 * other reports emit `hover` with the cell and whether no button is held.
 * visibility reports emit `visible` with whether the pane may be seen, which any state but 2, not visible, allows.
 * a bracketed paste reaches Ink whole, so pasted bytes that look like a report stay text.
 * ambiguous escape prefixes wait 20 ms for mouse input before reaching Ink.
 */
export class MouseInput extends EventEmitter {
  readonly isTTY = true;
  readonly onRender = () => this.emit('frame');
  private text = '';
  private pending = '';
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  /** the cell still eligible for a click on release. */
  private pressed: Cell | undefined;
  private lastPress: { cell: Cell; at: number; count: number } | undefined;
  private pasting = false;
  /** the end of what Ink read, where a paste marker's expired prefix waits for the rest that Ink still joins to it. */
  private forwarded = '';

  constructor(private readonly source: Source) {
    super();
    source.setEncoding('utf8');
    source.on('data', (chunk) => this.receive(chunk));
  }

  read(): string | null {
    const text = this.text;
    this.text = '';

    return text || null;
  }

  /** the source already decodes UTF-8. */
  setEncoding(): void {}

  setRawMode(mode: boolean): void {
    if (!mode) {
      clearTimeout(this.escapeTimer);
      this.escapeTimer = undefined;
      this.pending = '';
      this.pasting = false;
      this.forwarded = '';
    }

    this.source.setRawMode(mode);
  }

  ref(): void {
    this.source.ref();
  }

  unref(): void {
    this.source.unref();
  }

  private forward(text: string): void {
    this.text += text;
    this.forwarded = (this.forwarded + text).slice(-pasteStart.length);
  }

  private cancelPress(): void {
    this.pressed = undefined;
    this.lastPress = undefined;
  }

  private receive(chunk: string): void {
    clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    let data = this.pending + chunk;
    this.pending = partial.exec(data)?.[0] ?? '';

    if (this.pending && !/[<?]/.test(this.pending)) {
      this.escapeTimer = setTimeout(() => {
        this.escapeTimer = undefined;
        this.forward(this.pending);
        this.pending = '';
        this.emit('readable');
      }, 20);

      this.escapeTimer.unref();
    }

    data = data.slice(0, data.length - this.pending.length);
    let end = 0;

    for (const marker of [pasteStart, pasteEnd])
      for (let split = 1; split < marker.length; split++)
        if (
          this.forwarded.endsWith(marker.slice(0, split)) &&
          data.startsWith(marker.slice(split))
        )
          this.pasting = marker === pasteStart;

    for (const match of data.matchAll(report)) {
      const [, code, x, y, kind, visibility, paste] = match;

      // the paste markers and everything between them stay in the text Ink reads
      if (paste) {
        this.pasting = paste === '0';

        continue;
      }

      if (this.pasting) continue;

      this.forward(data.slice(end, match.index));
      end = match.index + match[0].length;

      // the keys before a report reach Ink first, so a Cmd+C after a drag in the same read copies what it selected
      if (this.text) this.emit('readable');

      if (visibility) {
        this.emit('visible', visibility !== '2');

        continue;
      }

      // without the Shift, Alt and Ctrl bits; Ghostty reports Cmd+click as a plain click
      const button = Number(code) & ~0b11100;
      const cell = { column: Number(x) - 1, row: Number(y) - 1 };

      if (button === 64 || button === 65) {
        this.cancelPress();
        this.emit('wheel', button === 64 ? -1 : 1, cell);
      } else if (button === 0 && kind === 'M') {
        const at = performance.now();
        const last = this.lastPress;

        // a press still down when the next arrives lost its release, and never clicked
        const count =
          last &&
          !this.pressed &&
          last.cell.column === cell.column &&
          last.cell.row === cell.row &&
          at - last.at <= repeatWithin
            ? last.count + 1
            : 1;

        this.lastPress = { cell, at, count };
        this.pressed = cell;
        this.emit('pointer', 'press', cell, count);
      } else if (button === 32) {
        // held motion is reported only on reaching a new cell, so a drag has left the press cell
        this.cancelPress();
        this.emit('pointer', 'drag', cell);
      } else if (button === 0) {
        // held motion reports every cell it reaches, so a release elsewhere follows reports that went missing
        if (
          this.pressed?.column === cell.column &&
          this.pressed.row === cell.row
        )
          this.emit('click', this.lastPress?.count ?? 1);
        // a press that never clicked starts no double click
        else this.lastPress = undefined;

        this.pressed = undefined;
        this.emit('pointer', 'release', cell);
      } else {
        // only motion with no button held proves we missed the left release.
        const noButton = button === 35;

        if (noButton && this.pressed) this.cancelPress();

        this.emit('hover', cell, noButton);
      }
    }

    this.forward(data.slice(end));

    if (this.text) this.emit('readable');
  }
}

function useMouse<T extends unknown[]>(
  event: string,
  handler: (...values: T) => void,
) {
  const { stdin } = useStdin();

  useEffect(() => {
    stdin.on(event, handler);

    return () => {
      stdin.off(event, handler);
    };
  }, [stdin, event, handler]);
}

/** Ink can draw during commit, before refs attach, or throttle a draw past several commits. */
export function useFrame(capture: () => void) {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const terminal = 'isTTY' in stdout && stdout.isTTY;
  const phase = useRef<'commit' | 'drawn' | 'ready'>('ready');

  useInsertionEffect(() => {
    if (!terminal) return;

    phase.current = 'commit';

    const draw = () => {
      if (phase.current === 'ready') capture();
      else phase.current = 'drawn';
    };

    stdin.on('frame', draw);

    return () => {
      stdin.off('frame', draw);
    };
  });

  useLayoutEffect(() => {
    if (!terminal || phase.current === 'drawn') capture();

    phase.current = 'ready';
  });
}

export function sameBounds(a: ElementMetrics, b: ElementMetrics) {
  return (
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  );
}

export function useWheel(handler: (rows: number, cell: Cell) => void): void {
  useMouse('wheel', handler);
}

export function useClick(handler: () => void): void {
  useMouse('click', handler);
}

export function useHover(
  handler: (cell: Cell, noButton: boolean) => void,
): void {
  useMouse('hover', handler);
}

/** runs `handler` for each left press, drag and release, a press with its count. outside a MouseInput none arrive. */
export function usePointer(
  handler: (pointer: Pointer, cell: Cell, presses?: number) => void,
): void {
  useMouse('pointer', handler);
}
