import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { access } from 'node:fs/promises';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

export async function within<T>(
  promise: Promise<T>,
  milliseconds: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  attempts = 150,
) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await predicate()) {
      // a view shown after an await attaches its Ink input listeners in a later React task, so keys sent before it reach the previous view
      await setImmediate();

      return;
    }

    await delay(20);
  }

  assert.fail(`timed out waiting for ${what}`);
}

/** `until` bounded only by the test timeout, since a stall of unknown cause can outlast any attempt count; it stops once the test's `signal` aborts. */
export const eventually = (
  signal: AbortSignal,
  what: string,
  predicate: () => boolean | Promise<boolean>,
) =>
  until(
    what,
    () => {
      signal.throwIfAborted();

      return predicate();
    },
    Infinity,
  );

/** `promise`, or a rejection with the signal's reason once it aborts, such as a test's `signal` at its timeout. */
export async function unlessAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal,
) {
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });

  try {
    if (signal.aborted) stop();

    return await Promise.race([aborted.promise, promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** subscribe before the first read, including changes racing an asynchronous read. */
export async function onChange(
  subscribe: (notify: () => void) => () => void,
  ready: () => boolean | Promise<boolean>,
  limit: string | AbortSignal,
): Promise<true> {
  if (typeof limit !== 'string') limit.throwIfAborted();

  let next = Promise.withResolvers<void>();
  const off = subscribe(() => next.resolve());
  let waiting = true;

  const wait = async (): Promise<true> => {
    while (waiting && !(await ready())) {
      await next.promise;
      next = Promise.withResolvers<void>();
    }

    return true;
  };

  try {
    return await (typeof limit === 'string'
      ? within(wait(), 3000, limit)
      : unlessAborted(wait(), limit));
  } finally {
    waiting = false;
    next.resolve();
    off();
  }
}

/** the file must already exist and be written in place. a rename replaces the watched inode. */
export const written = (
  file: string,
  ready: () => Promise<boolean>,
  signal?: AbortSignal,
) =>
  onChange(
    (notify) => {
      const watcher = watch(file, { persistent: false }, notify);

      return () => watcher.close();
    },
    ready,
    signal ?? file,
  );

export function eventLog<T>() {
  const events: T[] = [];
  const listeners = new Set<() => void>();

  return {
    events,
    record(event: T) {
      events.push(event);

      for (const notify of listeners) notify();
    },
    received: (
      match: (event: T) => boolean,
      limit: string | AbortSignal = 'Fixture event',
    ) =>
      onChange(
        (notify) => {
          listeners.add(notify);

          return () => listeners.delete(notify);
        },
        () => events.some(match),
        limit,
      ),
  };
}

export async function appears(path: string, what = path) {
  await until(what, () => exists(path));
}

/** whether the promise has settled yet, either way. */
export function settled(promise: Promise<unknown>) {
  let done = false;

  void promise.then(
    () => (done = true),
    () => (done = true),
  );

  return () => done;
}
