import { appendFileSync, existsSync, watch } from 'node:fs';
import { setImmediate } from 'node:timers';

const waiting = new Set();

export const checkMarkers = () => {
  for (const check of [...waiting]) check();
};

let writes;
let holds = 0;

/**
 * wake on appends to `marker-writes`, which `writeMarker` makes after each marker. a directory watch is an FSEvents
 * stream on macOS: while other processes churn files it can take seconds to go live, reports no marker written
 * before then and holds the fixture's exit until then. a regular file's watch is kqueue.
 */
function watchWrites() {
  appendFileSync('marker-writes', '');

  // kqueue rearms the watch once this listener returns, so a write in between shows only to the later check
  const watcher = watch('marker-writes', { persistent: false }, () => {
    checkMarkers();
    setImmediate(checkMarkers);
  });

  // the loop registers the watch at its next poll, a turn after this one for a caller already inside a poll
  setImmediate(() => setImmediate(checkMarkers));

  return watcher;
}

export function once(file, then, persistent = false) {
  writes ??= watchWrites();

  if (persistent && ++holds === 1) writes.ref();

  const paths = Array.isArray(file) ? file : [file];

  const check = () => {
    const path = paths.find((path) => existsSync(path));

    if (!path) return;

    waiting.delete(check);

    if (persistent && --holds === 0) writes.unref();

    then(path);
  };

  waiting.add(check);
  check();
}

export function marker(...paths) {
  return new Promise((resolve) => once(paths, resolve, true));
}
