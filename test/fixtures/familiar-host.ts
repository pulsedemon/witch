import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { vi } from 'vitest';
import { ControlHost } from '../../src/persistence/control.js';

// the coordination fixture intercepts ControlHost.open to register each inbox.
const openHost = ControlHost.open;

/** signal inbox writes directly. on macOS even closing the directory watch can stall the worker. */
export async function openFamiliarHost(
  ...args: Parameters<typeof ControlHost.open>
) {
  const inbox = join(args[0], 'inbox');
  const watch = fs.watch;
  const events = new EventEmitter();

  const watcher = Object.assign(events, {
    close: () => events.removeAllListeners(),
  });

  const spy = vi.spyOn(fs, 'watch').mockImplementation(((
    path: string,
    options: fs.WatchOptionsWithStringEncoding,
    listener: fs.WatchListener<string>,
  ) => {
    if (path !== inbox) return watch(path, options, listener);

    return watcher.on('change', listener);
  }) as typeof fs.watch);

  syncBuiltinESMExports();

  try {
    const host = await openHost(...args);

    if (!Object.is(host['watcher'], watcher)) {
      await host.close();

      throw new Error('The fixture did not replace the inbox watch.');
    }

    return host;
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}

export function notifyOnPost(child: EventEmitter, host: ControlHost) {
  child.on('message', (message) => {
    if (message === 'posted') host['watcher']?.emit('change', 'rename', null);
  });
}
