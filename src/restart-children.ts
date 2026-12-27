import type { ChildProcess } from 'node:child_process';

const children = new Map<Promise<void>, string>();

/** the replacement's event loop cannot reap children spawned before execve. */
export function trackRestartChild(child: ChildProcess, name: string): void {
  const { promise, resolve } = Promise.withResolvers<void>();

  const forget = () => {
    child.off('exit', forget);
    child.off('error', failed);
    children.delete(promise);
    resolve();
  };

  const failed = () => {
    if (child.pid === undefined) forget();
  };

  children.set(promise, name);
  child.once('exit', forget);
  child.on('error', failed);
}

export async function reapRestartChildren(timeout = 5000): Promise<void> {
  const expired = Promise.withResolvers<never>();

  const timer = setTimeout(() => {
    const names = [...new Set(children.values())].join(', ');

    expired.reject(
      new Error(`Children did not exit within ${timeout} ms: ${names}.`),
    );
  }, timeout);

  try {
    while (children.size)
      await Promise.race([Promise.all(children.keys()), expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}
