import { readFile } from 'node:fs/promises';

export interface BuildWatch {
  /** the build on disk differs from the one this process loaded. */
  readonly snapshot: boolean;
  subscribe(listener: () => void): () => void;

  close(): void;
}

/**
 * compares the build id `file` holds with `loaded` at once and then every `interval` ms. a failed read keeps the
 * last answer, since a rebuild can remove `dist` before writing it again.
 */
export function watchBuild(
  file: string,
  loaded: string,
  interval = 2000,
): BuildWatch {
  const listeners = new Set<() => void>();
  let available = false;
  let reading = false;
  let closed = false;

  const check = async () => {
    if (reading) return;

    reading = true;

    try {
      const next = (await readFile(file, 'utf8')).trim() !== loaded;

      if (closed || next === available) return;

      available = next;

      for (const listener of listeners) listener();
    } catch {
      // the id is replaced by rename, so a failure means it is missing for now
    } finally {
      reading = false;
    }
  };

  void check();
  const timer = setInterval(() => void check(), interval).unref();

  return {
    get snapshot() {
      return available;
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      clearInterval(timer);
      listeners.clear();
    },
  };
}
