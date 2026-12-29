import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { access } from 'node:fs/promises';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

// on globalThis, since a file that resets its modules imports a fresh copy of this one after the setup bound it
const bound = Symbol.for('witch.test.signal');
const scope = globalThis as { [bound]?: AbortSignal };

/** bounds the waits that name no bound by the running test, which `vitest-setup.ts` binds for each case, or by nothing, which leaves them their fixed bounds. */
export function follow(signal?: AbortSignal) {
  scope[bound] = signal;
}

/** a wait outside a case, or in cleanup after its timeout, keeps a fixed bound so it still ends. */
const live = () => (scope[bound]?.aborted === false ? scope[bound] : undefined);

/** `promise` until the running test ends, or for `milliseconds` when given, failing with `what` timed out. */
export async function within<T>(promise: Promise<T>, what: string): Promise<T>;

export async function within<T>(
  promise: Promise<T>,
  milliseconds: number,
  what: string,
): Promise<T>;

export async function within<T>(
  promise: Promise<T>,
  limit: number | string,
  named?: string,
): Promise<T> {
  if (typeof limit === 'string') {
    const signal = live();

    return signal
      ? unlessAborted(promise, signal, () => new Error(`${limit} timed out`))
      : within(promise, 3000, limit);
  }

  const what = named!;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out`)), limit);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  attempts?: number,
) {
  const signal = attempts === undefined ? live() : undefined;
  const limit = attempts ?? (signal ? Infinity : 150);

  const expired = () =>
    new assert.AssertionError({ message: `timed out waiting for ${what}` });

  // a read still running when the test ends must not keep the wait pending or report success after it
  const bounded = <T>(work: Promise<T>) =>
    signal ? unlessAborted(work, signal, expired) : work;

  for (let attempt = 0; attempt < limit && !signal?.aborted; attempt++) {
    if (await bounded(Promise.resolve(predicate()))) {
      // a view shown after an await attaches its Ink input listeners in a later React task, so keys sent before it reach the previous view
      await bounded(setImmediate());

      return;
    }

    await delay(20);
  }

  throw expired();
}

/** `until` bounded by `signal`, which also holds in hooks the setup doesn't bind, and fails at once when it has already aborted. */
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

/** `promise`, or a rejection once the signal aborts, with its reason unless `rejection` makes another, such as a test's `signal` at its timeout. */
export async function unlessAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  rejection: () => unknown = () => signal.reason,
) {
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(rejection());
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
      ? within(wait(), limit)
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
