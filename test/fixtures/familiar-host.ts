import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { vi } from 'vitest';
import { ControlHost } from '../../src/persistence/control.js';

// the coordination fixture intercepts ControlHost.open to register each inbox.
const openHost = ControlHost.open;

/** the host watches its doorbell through the path of the descriptor it holds open. */
function namesFile(path: string, file: string): boolean {
  const fd = /^\/dev\/fd\/(\d+)$/.exec(path)?.[1];

  if (!fd) return false;

  const held = fs.fstatSync(Number(fd));
  const named = fs.statSync(file);

  return held.dev === named.dev && held.ino === named.ino;
}

/** signal inbox writes directly, by replacing the host's doorbell watch with an emitter the test fires. */
export async function openFamiliarHost(
  ...args: Parameters<typeof ControlHost.open>
) {
  const bell = join(args[0], 'doorbell');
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
    if (!namesFile(path, bell)) return watch(path, options, listener);

    return watcher.on('change', listener);
  }) as typeof fs.watch);

  syncBuiltinESMExports();

  try {
    const host = await openHost(...args);

    if (!Object.is(host['watcher'], watcher)) {
      await host.close();

      throw new Error('The fixture did not replace the doorbell watch.');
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
