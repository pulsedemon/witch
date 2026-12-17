import { appendFileSync, existsSync, watch } from 'node:fs';
import process from 'node:process';

// macOS rebuilds the process's event stream when a directory watch opens or closes, losing pending notifications.
const waiting = new Set();

export const checkMarkers = () => {
  for (const check of [...waiting]) check();
};

const watcher = watch(process.cwd(), { persistent: false }, checkMarkers);
let holds = 0;

/** a regular file uses kqueue on macOS even when the directory stream misses a rename. */
export function watchMarkerWrites() {
  appendFileSync('marker-writes', '');
  watch('marker-writes', { persistent: false }, checkMarkers);
}

export function once(file, then, persistent = false) {
  if (persistent && ++holds === 1) watcher.ref();

  const paths = Array.isArray(file) ? file : [file];

  const check = () => {
    const path = paths.find((path) => existsSync(path));

    if (!path) return;

    waiting.delete(check);

    if (persistent && --holds === 0) watcher.unref();

    then(path);
  };

  waiting.add(check);
  check();
}

export function marker(...paths) {
  return new Promise((resolve) => once(paths, resolve, true));
}
