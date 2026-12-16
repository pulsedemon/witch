import { useState, useSyncExternalStore } from 'react';
import type { Preview } from '../core/preview.js';

const unwatched = () => () => {};

export function usePreview(owner?: Preview) {
  const snapshot = useSyncExternalStore(
    owner?.subscribe ?? unwatched,
    () => owner?.snapshot,
  );

  const id = snapshot?.status.id;
  const [view, setView] = useState({ id, minimized: false, offset: 0 });

  // chat and requests mount different panes for the same document.
  if (view.id !== id) setView({ id, minimized: false, offset: 0 });

  if (!owner || !snapshot) return;

  return {
    owner,
    ...snapshot,
    minimized: view.minimized,
    offset: view.offset,
    setMinimized(minimized: boolean) {
      setView((current) =>
        current.id === id ? { ...current, minimized } : current,
      );
    },
    scroll(step: number, rows: number) {
      const last = snapshot.status.rows - rows;

      // several wheel reports can arrive before the next render.
      setView((current) => {
        if (current.id !== id || current.minimized) return current;

        const next = Math.min(current.offset, last) + step;
        const offset = Math.max(0, Math.min(next, last));

        return offset === current.offset ? current : { ...current, offset };
      });
    },
  };
}

export type PreviewPane = NonNullable<ReturnType<typeof usePreview>>;
