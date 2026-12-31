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
/** asks for one visibility report. */
const askVisibility = '\u001b[?998n';
const recheckVisibility = 2000;
/** how long after a press another on its cell still counts with it, as a double or triple click. */
const repeatWithin = 500;

const report =
  // eslint-disable-next-line no-control-regex
  /\u001b\[<(\d+);(\d+);(\d+)([Mm])|\u001b\[\?999;(\d+)n|\u001b\[(20[01])~/g;

// reject each Escape run once to keep non-mouse input linear
const partial =
  // eslint-disable-next-line no-control-regex
  /\u001b\[\?1049;\d\$$|(?<!\u001b)\u001b+\[?$|\u001b\[(?:[<?][\d;]*|2(?:0[01]?)?)$/;

// eslint-disable-next-line no-control-regex
const cursorPrefix = /\u001b\[\d+(?:;\d*)?$/;
// eslint-disable-next-line no-control-regex
const response = /\u001b\[(?:(20[01])~|(\d+);\d+R|0n)/g;
const pasteEnd = '\u001b[201~';

export interface Cell {
  /** zero-based cell. */
  column: number;
  row: number;
}

/** what the left button did at a cell: went down, moved there held, or came up. */
export type Pointer = 'press' | 'drag' | 'release';

type Measurement = () => (row: number) => void;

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
 * an ambiguous Escape prefix reaches Ink after 20 ms. a started mouse or visibility report waits for its end,
 * a split paste opener waits for more input, and inside a paste so does a possible terminator.
 */
export class MouseInput extends EventEmitter {
  readonly isTTY = true;
  readonly onRender = () => this.emit('frame');
  /** a late row belongs to this query until a later status reply proves the terminal has passed it. */
  private cursor:
    | {
        receive: ((row: number) => void) | undefined;
        priorStatus: number;
      }
    | undefined;
  private nextCursor: Measurement | undefined;
  private sentStatus = 0;
  private receivedStatus = 0;
  private cursorDeadline: ReturnType<typeof setTimeout> | undefined;
  /** a redraw waits for the cursor reply that places its frame. */
  private heldRedraw: (() => void) | undefined;
  private pasting = false;
  /** reports inside a paste are pasted text. */
  private inPaste = false;
  private text = '';
  private pending = '';
  private heldPasteEnd = '';
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  /** the cell still eligible for a click on release. */
  private pressed: Cell | undefined;
  private lastPress: { cell: Cell; at: number; count: number } | undefined;

  constructor(
    private readonly source: Source,
    private readonly output?: Pick<NodeJS.WriteStream, 'write'>,
  ) {
    super();
    source.setEncoding('utf8');
    source.on('data', (chunk) => this.receive(chunk));
  }

  /** measures the frame once Ink has enabled raw input. */
  locate(start: Measurement): void {
    if (!this.cursor) return this.measure(start);

    const waiting = this.nextCursor;
    this.nextCursor = start;

    if (!waiting && !this.cursor.receive) this.awaitStatus();
  }

  private awaitStatus(): void {
    this.cursorDeadline = this.expire(() => {
      this.nextCursor = undefined;
      this.releaseRedraw();
    });

    this.sentStatus++;
    this.output?.write('\u001b[5n');
  }

  /** runs `redraw` once the frame's placement settles, so it positions from the measured row. */
  afterLocate(redraw: () => void): void {
    if (this.heldRedraw) return;

    if (this.cursor?.receive || this.nextCursor) this.heldRedraw = redraw;
    else redraw();
  }

  private measure(start: Measurement): void {
    this.cursor = { receive: start(), priorStatus: this.sentStatus };

    this.cursorDeadline = this.expire(() => {
      this.cursor!.receive = undefined;

      if (this.nextCursor) this.awaitStatus();
      else this.releaseRedraw();
    });

    this.output?.write('\u001b[6n');
  }

  private expire(end: () => void): ReturnType<typeof setTimeout> {
    const deadline = setTimeout(end, 100);
    deadline.unref();

    return deadline;
  }

  /** a row or a later status ends the query, even if its receiver expired. */
  private located(row?: number): void {
    clearTimeout(this.cursorDeadline);
    const { receive, priorStatus } = this.cursor!;
    this.receivedStatus = Math.max(this.receivedStatus, priorStatus);
    const next = this.nextCursor;
    this.cursor = this.nextCursor = undefined;

    if (next) return this.measure(next);

    if (row !== undefined) receive?.(row);

    this.releaseRedraw();
  }

  private releaseRedraw(): void {
    const redraw = this.heldRedraw;
    this.heldRedraw = undefined;
    redraw?.();
  }

  read(): string | null {
    const text = this.text;
    this.text = '';

    // leave reports for Ink to consume and pasted text for its paste handler
    for (const [, paste, row] of text.matchAll(response)) {
      if (paste) this.pasting = paste === '200';
      else if (this.pasting) continue;
      else if (row) {
        if (this.cursor) this.located(Number(row) - 1);
      } else if (this.receivedStatus < this.sentStatus) {
        this.receivedStatus++;

        if (this.cursor && this.receivedStatus > this.cursor.priorStatus)
          this.located();
      }
    }

    return text || null;
  }

  /** the source already decodes UTF-8. */
  setEncoding(): void {}

  setRawMode(mode: boolean): void {
    if (!mode) {
      clearTimeout(this.cursorDeadline);
      this.heldRedraw = this.cursor = this.nextCursor = undefined;
      this.receivedStatus = this.sentStatus;
      this.pasting = this.inPaste = false;
      clearTimeout(this.escapeTimer);
      this.escapeTimer = undefined;
      this.pending = this.heldPasteEnd = '';
    }

    this.source.setRawMode(mode);
  }

  ref(): void {
    this.source.ref();
  }

  unref(): void {
    this.source.unref();
  }

  private cancelPress(): void {
    this.pressed = undefined;
    this.lastPress = undefined;
  }

  private receive(chunk: string): void {
    clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;

    if (this.heldPasteEnd) {
      const joined = this.heldPasteEnd + chunk;
      const suffix = joined.slice(this.heldPasteEnd.lastIndexOf('\u001b'));

      if (suffix.startsWith(pasteEnd)) chunk = joined;
      else if (pasteEnd.startsWith(suffix)) {
        this.heldPasteEnd = joined;

        return;
      } else this.text += this.heldPasteEnd;

      this.heldPasteEnd = '';
    }

    let data = this.pending + chunk;

    this.pending =
      partial.exec(data)?.[0] ??
      (this.cursor ? cursorPrefix.exec(data)?.[0] : undefined) ??
      '';

    // Ink also holds a split paste opener past the Escape deadline.
    if (
      this.pending &&
      !/[<?]/.test(this.pending) &&
      this.pending !== '\u001b[20' &&
      this.pending !== '\u001b[200'
    ) {
      this.escapeTimer = setTimeout(() => {
        this.escapeTimer = undefined;

        // Ink waits for the paste to end, so keep its split terminator too.
        if (
          this.inPaste &&
          pasteEnd.startsWith(
            this.pending.slice(this.pending.lastIndexOf('\u001b')),
          )
        ) {
          this.heldPasteEnd = this.pending;
          this.pending = '';

          return;
        }

        this.text += this.pending;
        this.pending = '';
        this.emit('readable');
      }, 20);

      this.escapeTimer.unref();
    }

    data = data.slice(0, data.length - this.pending.length);
    let end = 0;

    for (const match of data.matchAll(report)) {
      this.text += data.slice(end, match.index);
      end = match.index + match[0].length;
      const [, code, x, y, kind, visibility, boundary] = match;

      if (boundary || this.inPaste) {
        if (boundary === (this.inPaste ? '201' : '200'))
          this.inPaste = !this.inPaste;

        this.text += match[0];

        continue;
      }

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

    this.text += data.slice(end);

    if (this.text) this.emit('readable');
  }
}

/**
 * holds animations while the terminal reports the pane hidden. it asks every 2 seconds, so the next answer corrects a
 * report lost to a split read or taken from pasted text, and a pane whose terminal leaves a question unanswered shows.
 */
export function followVisibility(
  input: MouseInput,
  write: (data: string) => void,
  hold: (held: boolean) => void,
): () => void {
  let answered = true;

  const visible = (shown: boolean) => {
    answered = true;
    hold(!shown);
  };

  const recheck = setInterval(() => {
    if (!answered) hold(false);

    answered = false;
    write(askVisibility);
  }, recheckVisibility);

  recheck.unref();
  input.on('visible', visible);

  return () => {
    input.off('visible', visible);
    clearInterval(recheck);
  };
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
