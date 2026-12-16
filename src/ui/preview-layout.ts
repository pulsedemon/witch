import type { PreviewPane } from './usePreview.js';

/** reserve space for input and text before offering a pane that can reopen. */
export function previewLayout(
  height: number,
  minimum: number,
  width: number,
  pane?: Pick<PreviewPane, 'status' | 'minimized'>,
) {
  const available = height - minimum;

  if (!pane || available < 2 || !width)
    return { preview: 0, body: Math.max(0, height), frameRows: 0 };

  const frameRows = pane.minimized
    ? 0
    : Math.min(available - 1, pane.status.rows);

  const preview = pane.minimized && width === 1 ? 2 : frameRows + 1;

  return { preview, body: height - preview, frameRows };
}
