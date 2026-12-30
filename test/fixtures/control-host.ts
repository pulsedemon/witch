import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as files } from 'node:fs';
import { join } from 'node:path';
import { ControlHost } from '../../src/persistence/control.js';
import type {
  ControlBinding,
  ControlRequest,
} from '../../src/persistence/control.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { testWait } from './probe-clock.js';
import { scratch } from './scratch.js';

export const identity = (await identifyProcess(process.pid))!;

export async function binding(): Promise<ControlBinding> {
  return {
    directory: await scratch('witch-control-'),
    conversation: 'conversation-a',
    activation: randomUUID(),
  };
}

export function envelope(bound: ControlBinding): ControlRequest {
  return {
    id: randomUUID(),
    version: 1,
    conversation: bound.conversation,
    activation: bound.activation,
    deadline: Date.now() + 5000,
    action: { kind: 'peers' },
  };
}

/** a host that releases every request, counting how many reach its handler. */
export async function countingHost(bound: ControlBinding) {
  let calls = 0;
  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async () => {
      calls++;

      return { kind: 'released' };
    },
    (error) => failures.push(error),
  );

  return { host, failures, calls: () => calls };
}

/** touches a mailbox's doorbell as a client does. it only touches the file: a watch can miss a ring made while its listener runs, so wait for the read before ringing again. */
export function ring(directory: string): Promise<void> {
  const now = new Date();

  return files.lutimes(join(directory, 'doorbell'), now, now);
}

/** a missing or silent watch leaves the next inbox read to the host's timer. */
export async function ringHost(host: ControlHost) {
  const started = Promise.withResolvers<void>();
  const read = host['read'];

  host['read'] = (pass) => {
    started.resolve();

    return read.call(host, pass);
  };

  try {
    await ring(host.directory);
    await testWait(started.promise, 'next inbox read');
  } finally {
    host['read'] = read;
  }
}

/** a dropped or deferred event needn't start a read. */
export async function ringWatcher(host: ControlHost) {
  const watcher = host['watcher'];
  assert.ok(watcher);
  const controller = new AbortController();

  try {
    await testWait(
      Promise.all([
        once(watcher, 'change', { signal: controller.signal }),
        ring(host.directory),
      ]),
      'doorbell event',
    );
  } finally {
    controller.abort();
  }
}
