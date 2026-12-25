import type { DisplayItem } from '../../core/state.js';
import type { ScrollAnchor, TranscriptLayout } from './transcript-layout.js';

interface ViewportOptions {
  anchor: ScrollAnchor | null;
  read: { conversation: string | undefined; items: readonly DisplayItem[] };
  conversation: string | undefined;
  items: readonly DisplayItem[];
  queue: number;
  freeRows: number;
  minimumRows: number;
  transcript: Pick<
    ReturnType<TranscriptLayout['render']>,
    'lines' | 'rowOf' | 'stickyHeader'
  >;
  clearedAt: number | undefined;
}

export type TranscriptViewport = ReturnType<typeof transcriptViewport>;

/** owns every frame's reserved rows, since the pinned diff header makes the transcript's height depend on its top. */
export function transcriptViewport({
  anchor,
  read,
  conversation,
  items,
  queue,
  freeRows,
  minimumRows,
  transcript,
  clearedAt,
}: ViewportOptions) {
  const newMessages =
    anchor !== null &&
    read.conversation === conversation &&
    read.items !== items;

  const queueRows = Math.max(0, Math.min(queue, freeRows - minimumRows));
  const availableRows = Math.max(minimumRows, freeRows - queueRows);
  const last = transcript.lines.length;
  const plain = Math.max(0, last - availableRows);

  /** the reminder, file header and transcript height of a frame whose first transcript row is `top`. */
  const frameAt = (top: number) => {
    // decide before the reminder takes a row, so hiding the last old row cannot turn it off
    const pinned =
      availableRows > 1 &&
      clearedAt !== undefined &&
      Math.min(top, plain) < clearedAt;

    const rest = availableRows - Number(pinned);

    const header =
      rest - 1 >= Math.max(1, minimumRows)
        ? transcript.stickyHeader(top)
        : undefined;

    return { pinned, header, height: rest - Number(header !== undefined) };
  };

  // the lowest top whose frame still reaches the last row
  const followTop = [plain, plain + 1, plain + 2].find(
    (top) => top + frameAt(top).height >= last,
  )!;

  const top = Math.min(
    anchor === null ? Infinity : transcript.rowOf(anchor),
    followTop,
  );

  return {
    ...frameAt(top),
    newMessages,
    queueRows,
    availableRows,
    top,
    followTop,
    frameAt,
  };
}

/** where scrolling `rows` lines, or a page toward the sign of `rows`, puts the top, so no row is skipped when the destination's reserved rows differ. */
export function scrollTarget(
  { top, height, frameAt, availableRows, followTop }: TranscriptViewport,
  rows: number,
  page = false,
): number {
  /** the first of `from` and the two rows after it whose frame shows `row`. */
  const showing = (from: number, row: number) =>
    [from, from + 1, from + 2].find(
      (top) => top + frameAt(Math.max(0, top)).height - 1 >= row,
    )!;

  const next = !page
    ? rows > 0
      ? showing(top + rows, top + height - 1 + rows)
      : top + rows
    : rows > 0
      ? top + height
      : showing(top - availableRows, top - 1);

  return Math.max(0, Math.min(followTop, next));
}
