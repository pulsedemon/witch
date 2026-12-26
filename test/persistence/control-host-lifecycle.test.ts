import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { constants, promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import timerPromises from 'node:timers/promises';
import { onTestFinished, test, vi } from 'vitest';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import type { ControlRequest } from '../../src/persistence/control.js';
import { CoordinationStore } from '../../src/persistence/coordination.js';
import { StateStore } from '../../src/persistence/store.js';
import { writeJson } from '../../src/persistence/json.js';
import { openLocked } from '../../src/persistence/lock.js';
import * as openFile from '../../src/persistence/open-file.js';
import { scratch } from '../fixtures/scratch.js';
import { openFamiliarHost } from '../fixtures/familiar-host.js';
import { exists, until, within } from '../fixtures/within.js';
import {
  binding,
  countingHost,
  envelope,
  identity,
  ring,
} from '../fixtures/control-host.js';

const timers = [
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
] as const;

const clock = () =>
  vi.useFakeTimers({ toFake: ['Date', ...timers], now: 1000 });

interface WatchSpy {
  /** events delivered to the host. */
  delivered: number;
  /** events withheld from the host while `dropping`. */
  dropped: number;
  dropping: boolean;
  watcher?: fs.FSWatcher;
  closes: number;
  failing: boolean;
}

/** create before any other `files` spy, since the sync rebinds named `node:fs/promises` imports to the spies active then. */
function spyWatch(): WatchSpy {
  const spy: WatchSpy = {
    delivered: 0,
    dropped: 0,
    dropping: false,
    closes: 0,
    failing: false,
  };

  const original = fs.watch;

  vi.spyOn(fs, 'watch').mockImplementation(((
    path: string,
    options: fs.WatchOptions,
    listener: fs.WatchListener<string>,
  ) => {
    if (spy.failing) throw new Error('watch unavailable');

    const watcher = original(path, options, (event, received) => {
      // the host's options keep the default utf8 names
      const name = received as string | null;

      if (spy.dropping) {
        spy.dropped++;

        return;
      }

      spy.delivered++;
      listener(event, name);
    });

    const close = watcher.close.bind(watcher);

    watcher.close = () => {
      spy.closes++;
      close();
    };

    spy.watcher = watcher;

    return watcher;
  }) as typeof fs.watch);

  syncBuiltinESMExports();

  onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  return spy;
}

/** resolves once a client closes the doorbell handle it opened. install it after the host opens, whose own handle would also match. `opened` runs once the client holds the handle. */
function clientRang(opened?: () => void): Promise<void> {
  const open = openFile.openWithoutSymlinks;
  const finished = Promise.withResolvers<void>();

  vi.spyOn(openFile, 'openWithoutSymlinks').mockImplementation(
    async (...args) => {
      const file = await open(...args);

      if (basename(args[0]) !== 'doorbell') return file;

      opened?.();
      const close = file.close.bind(file);

      file.close = async () => {
        await close();
        finished.resolve();
      };

      return file;
    },
  );

  return finished.promise;
}

/** a follow-up read removes a late reply before listing assertions run, so this counts reply creations instead. */
function replyCreations(id: string): () => number {
  const open = vi.spyOn(files, 'open');

  return () =>
    open.mock.calls.filter(
      ([path, flags]) =>
        basename(String(path)) === `${id}.json` &&
        typeof flags === 'number' &&
        (flags & constants.O_CREAT) !== 0,
    ).length;
}

test('a mutation that expires while waiting for the ledger lock stores no claim', async () => {
  const bound = await binding();

  const store = await CoordinationStore.open(
    await StateStore.open(bound.directory),
  );

  const lock = await openLocked(
    join(bound.directory, 'coordination', 'lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK,
    { mode: 0o600 },
  );

  try {
    await assert.rejects(
      store.claim(
        { conversation: bound.conversation, project: 'project-p' },
        { reference: 'task:expired', summary: 'Expired' },
        identity,
        Date.now() + 100,
        async () => {},
      ),
      /expired/,
    );

    assert.deepEqual(await store.claims(), []);
  } finally {
    await lock.close();
  }
});

test('expiry after asynchronous authority verification removes the exchange without committing the claim', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();

  const store = await CoordinationStore.open(
    await StateStore.open(bound.directory),
  );

  const verified = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async (request) => {
      if (request.action.kind !== 'claim') throw new Error('Expected claim');

      return {
        kind: 'claimed',
        claim: await store.claim(
          { conversation: request.conversation, project: 'project-p' },
          request.action.input,
          identity,
          request.deadline,
          async () => {
            verified.resolve();
            await proceed.promise;
          },
        ),
      };
    },
    (error) => failures.push(error),
  );

  const request = {
    ...envelope(bound),
    action: {
      kind: 'claim',
      input: { reference: 'task:expired', summary: 'Expired' },
    },
  };

  try {
    await host.drain();
    const created = replyCreations(request.id);

    await writeJson(
      join(bound.directory, 'inbox', `${request.id}.json`),
      request,
    );

    await ring(bound.directory);
    await within(verified.promise, 3000, 'authority verification');
    vi.advanceTimersByTime(5001);
    proceed.resolve();
    await host.drain();
    assert.deepEqual(await files.readdir(join(bound.directory, 'inbox')), []);
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
    assert.deepEqual(await store.claims(), []);
    assert.equal(created(), 0);
    assert.deepEqual(failures, []);
  } finally {
    proceed.resolve();
    await host.close();
  }
});

test('invalid envelopes never reach the action handler', async () => {
  const bound = await binding();
  const { host, failures, calls } = await countingHost(bound);

  try {
    await host.drain();

    for (const fields of [
      { version: 2 },
      { action: { kind: 'shell', command: 'ignored' } },
      { id: randomUUID() },
    ]) {
      const id = randomUUID();
      const request = { ...envelope(bound), id, ...fields };
      await writeJson(join(bound.directory, 'inbox', `${id}.json`), request);
      await ring(bound.directory);
      const reply = join(bound.directory, 'replies', `${id}.json`);
      await until('error reply', () => exists(reply));
      await host.drain();

      const result = JSON.parse(await files.readFile(reply, 'utf8')) as {
        id: string;
        kind: string;
      };

      assert.equal(result.id, id);
      assert.equal(result.kind, 'error');
    }

    assert.equal(calls(), 0);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

async function rejectedExchange() {
  clock();
  const bound = await binding();
  const { host, failures, calls } = await countingHost(bound);
  onTestFinished(() => host.close());
  await host.drain();
  const request = envelope(bound);
  const name = `${request.id}.json`;
  const inbox = join(bound.directory, 'inbox', name);
  const reply = join(bound.directory, 'replies', name);

  const poll = async () => {
    vi.advanceTimersByTime(1000);
    await host.drain();
  };

  const replace = async () => {
    await files.rm(inbox);
    await files.rm(reply);
    await writeJson(inbox, request);
  };

  await writeJson(inbox, { ...request, version: 0 });
  await poll();
  const error = await files.readFile(reply, 'utf8');
  assert.equal(JSON.parse(error).kind, 'error');
  assert.equal(calls(), 0);

  const released = async () => {
    assert.equal(calls(), 1);
    assert.deepEqual(failures, []);

    assert.deepEqual(JSON.parse(await files.readFile(reply, 'utf8')), {
      id: request.id,
      kind: 'released',
    });
  };

  return {
    host,
    request,
    inbox,
    reply,
    error,
    poll,
    replace,
    released,
    calls,
    failures,
  };
}

test('a rejection skips repeat reads but allows a replacement between scans', async () => {
  const { poll, replace, released, calls } = await rejectedExchange();
  const reads = vi.spyOn(files, 'readFile');
  await poll();
  assert.equal(reads.mock.calls.length, 0);
  assert.equal(calls(), 0);
  await replace();
  await poll();
  await released();
});

test('a valid replacement with the old error reply expires without dispatch', async () => {
  const { host, request, inbox, reply, error, poll, calls, failures } =
    await rejectedExchange();

  await writeJson(inbox, { ...request, deadline: Date.now() + 1400 });
  await poll();
  vi.advanceTimersByTime(399);
  await host.drain();
  assert.ok(await exists(inbox));
  assert.equal(await files.readFile(reply, 'utf8'), error);
  vi.advanceTimersByTime(1);
  await host.drain();
  assert.equal(await exists(inbox), false);
  assert.equal(await exists(reply), false);
  assert.equal(calls(), 0);
  assert.deepEqual(failures, []);
});

test('a reply removed before opening the replacement cannot suppress dispatch', async () => {
  const { inbox, request, poll, replace, released } = await rejectedExchange();
  await writeJson(inbox, { ...request, version: 3 });
  const open = files.open;

  vi.spyOn(files, 'open').mockImplementationOnce(async (...args) => {
    await replace();

    return open(...args);
  });

  await poll();
  await released();
});

test('a rejection read before replacement cannot write a stale reply', async () => {
  const { inbox, request, reply, poll, replace, released } =
    await rejectedExchange();

  await writeJson(inbox, { ...request, version: 3 });
  const read = files.readFile;

  vi.spyOn(files, 'readFile').mockImplementationOnce(async (...args) => {
    const text = await read(...args);
    await replace();

    return text;
  });

  await poll();
  assert.equal(await exists(reply), false);
  await poll();
  await released();
});

test('a client touching a rejected request during its read still gets the error', async () => {
  const { inbox, request, reply, poll, calls } = await rejectedExchange();
  await files.rm(inbox);
  await files.rm(reply);
  await writeJson(inbox, { ...request, version: 3 });
  const read = files.readFile;

  vi.spyOn(files, 'readFile').mockImplementationOnce(async (...args) => {
    const text = await read(...args);
    // the waiting client's renotify
    await files.lutimes(inbox, new Date(), new Date(Date.now() + 60_000));

    return text;
  });

  await poll();
  assert.equal(JSON.parse(await files.readFile(reply, 'utf8')).kind, 'error');
  assert.equal(calls(), 0);
});

test('a first-seen malformed request replaced after its read gets no stale error', async () => {
  clock();
  const bound = await binding();
  const { host, failures, calls } = await countingHost(bound);
  onTestFinished(() => host.close());
  await host.drain();
  const request = envelope(bound);
  const name = `${request.id}.json`;
  const inbox = join(bound.directory, 'inbox', name);
  const reply = join(bound.directory, 'replies', name);
  await writeJson(inbox, { ...request, version: 3 });
  const open = files.open;
  let wrapped = false;

  // the replacement lands after the stat that follows the read, which still describes the file read
  vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const [path, flags] = args;

    if (
      !wrapped &&
      basename(String(path)) === name &&
      typeof flags === 'number' &&
      (flags & constants.O_CREAT) === 0
    ) {
      wrapped = true;
      const stat = handle.stat.bind(handle);

      handle.stat = (async (...options: Parameters<typeof stat>) => {
        const result = await stat(...options);
        await files.rm(inbox);
        await writeJson(inbox, request);

        return result;
      }) as typeof handle.stat;
    }

    return handle;
  });

  const poll = async () => {
    vi.advanceTimersByTime(1000);
    await host.drain();
  };

  await poll();
  assert.equal(await exists(reply), false);
  await poll();
  assert.equal(calls(), 1);
  assert.deepEqual(failures, []);

  assert.deepEqual(JSON.parse(await files.readFile(reply, 'utf8')), {
    id: request.id,
    kind: 'released',
  });
});

test('an unread successful reply expires without undoing its claim', async () => {
  clock();
  const bound = await binding();

  const store = await CoordinationStore.open(
    await StateStore.open(bound.directory),
  );

  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async (request) => {
      if (request.action.kind !== 'claim') throw new Error('Expected claim');

      return {
        kind: 'claimed',
        claim: await store.claim(
          { conversation: request.conversation, project: 'project-p' },
          request.action.input,
          identity,
          request.deadline,
          async () => {},
        ),
      };
    },
    (error) => failures.push(error),
  );

  try {
    await host.drain();

    const request = {
      ...envelope(bound),
      deadline: 1500,
      action: {
        kind: 'claim',
        input: { reference: 'task:expiry', summary: 'Keep the claim' },
      },
    };

    const name = `${request.id}.json`;
    const inbox = join(bound.directory, 'inbox');
    const replies = join(bound.directory, 'replies');
    await writeJson(join(inbox, name), request);
    // the ring is the only event, so once its read is done only the deadline timer can trigger expiry
    await ring(bound.directory);
    await until('reply', () => exists(join(replies, name)));
    await host.drain();
    const claims = await store.claims();
    assert.equal(claims.length, 1);
    assert.deepEqual(claims[0]!.references, ['task:project-p:expiry']);
    assert.deepEqual(await files.readdir(inbox), [name]);
    assert.deepEqual(await files.readdir(replies), [name]);
    vi.advanceTimersByTime(499);
    await host.drain();
    assert.deepEqual(await files.readdir(inbox), [name]);
    assert.deepEqual(await files.readdir(replies), [name]);
    vi.advanceTimersByTime(1);
    await host.drain();
    assert.deepEqual(await files.readdir(inbox), []);
    assert.deepEqual(await files.readdir(replies), []);
    assert.deepEqual(await store.claims(), claims);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('an expired unanswered request is removed without dispatch', async () => {
  clock();
  const bound = await binding();
  const { host, failures, calls } = await countingHost(bound);

  try {
    await host.drain();

    const request = {
      ...envelope(bound),
      deadline: 1000,
      action: { kind: 'release', claim: randomUUID() },
    };

    const created = replyCreations(request.id);

    await writeJson(
      join(bound.directory, 'inbox', `${request.id}.json`),
      request,
    );

    await ring(bound.directory);

    await until(
      'empty inbox',
      async () =>
        (await files.readdir(join(bound.directory, 'inbox'))).length === 0,
    );

    await host.drain();
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
    assert.equal(calls(), 0);
    assert.equal(created(), 0);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('a handler finishing after expiry leaves no late reply', async () => {
  clock();
  const bound = await binding();
  let entered = false;
  const proceed = Promise.withResolvers<void>();
  const work = join(bound.directory, 'handled');
  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async () => {
      entered = true;
      await proceed.promise;
      await files.appendFile(work, 'handled\n');

      return { kind: 'released' };
    },
    (error) => failures.push(error),
  );

  try {
    await host.drain();

    const request = {
      ...envelope(bound),
      deadline: 1500,
      action: { kind: 'release', claim: randomUUID() },
    };

    const created = replyCreations(request.id);

    await writeJson(
      join(bound.directory, 'inbox', `${request.id}.json`),
      request,
    );

    await ring(bound.directory);
    await until('handler entry', () => entered);
    vi.advanceTimersByTime(500);
    proceed.resolve();
    await host.drain();
    assert.deepEqual(await files.readdir(join(bound.directory, 'inbox')), []);
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
    assert.equal(await files.readFile(work, 'utf8'), 'handled\n');
    assert.equal(created(), 0);
    assert.deepEqual(failures, []);
  } finally {
    proceed.resolve();
    await host.close();
  }
});

test('expiry cleanup tolerates concurrent acknowledgement', async () => {
  clock();
  const bound = await binding();
  const inbox = join(bound.directory, 'inbox');
  const replies = join(bound.directory, 'replies');
  const acknowledge = Promise.withResolvers<void>();
  const resumeHost = Promise.withResolvers<void>();
  let clientWaiting = false;
  let hostWaiting = false;
  const originalRead = files.readFile;

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      const text = await originalRead(...args);

      if (String(args[0]).startsWith(replies) && !clientWaiting) {
        clientWaiting = true;
        await acknowledge.promise;
      } else if (
        typeof args[0] === 'object' &&
        'fd' in args[0] &&
        clientWaiting &&
        !hostWaiting
      ) {
        hostWaiting = true;
        await resumeHost.promise;
      }

      return text;
    },
  );

  const work = join(bound.directory, 'handled');
  const failures: unknown[] = [];

  const open = () =>
    ControlHost.open(
      bound.directory,
      async () => {
        await files.appendFile(work, 'handled\n');

        return { kind: 'released' };
      },
      (error) => failures.push(error),
    );

  let host = await open();
  await host.drain();

  const calling = callControl(
    bound,
    { kind: 'release', claim: randomUUID() },
    Date.now() + 10_000,
  );

  try {
    await until('client reply read', () => clientWaiting);
    // a host rereads only a request it hasn't parsed, so a host reopened past the deadline reads it while expiring it
    await host.close();
    vi.advanceTimersByTime(10_000);
    host = await open();
    await until('host request read', () => hostWaiting);
    acknowledge.resolve();
    assert.equal((await calling).kind, 'released');
    resumeHost.resolve();
    await host.drain();
    assert.equal(await originalRead(work, 'utf8'), 'handled\n');
    assert.deepEqual(await files.readdir(inbox), []);
    assert.deepEqual(await files.readdir(replies), []);
    assert.deepEqual(failures, []);
  } finally {
    acknowledge.resolve();
    resumeHost.resolve();
    await calling.catch(() => {});
    await host.close();
  }
});

for (const redirect of ['inbox', 'replies', 'reply'] as const)
  test(`expiry cleanup cannot delete through a redirected ${redirect}`, async () => {
    clock();
    const bound = await binding();
    const target = await scratch('witch-control-expiry-target-');
    const request = { ...envelope(bound), deadline: 1000 };
    const name = `${request.id}.json`;
    const outside = join(target, name);

    const contents =
      redirect === 'inbox' ? JSON.stringify(request) : 'untouched';

    await files.writeFile(outside, contents);
    const { host, failures, calls } = await countingHost(bound);

    try {
      await host.drain();

      if (redirect === 'reply')
        await files.symlink(outside, join(bound.directory, 'replies', name));
      else {
        const directory = join(bound.directory, redirect);
        await files.rename(directory, `${directory}-original`);
        await files.symlink(target, directory);
      }

      if (redirect !== 'inbox')
        await writeJson(join(bound.directory, 'inbox', name), request);

      // the redirect is in place before the ring starts the read
      await ring(bound.directory);

      if (redirect === 'inbox')
        await until('a refused redirect', () =>
          failures.some(
            (error) => (error as NodeJS.ErrnoException).code === 'ELOOP',
          ),
        );
      else if (redirect === 'replies')
        await until('a failure', () => failures.length > 0);
      else
        await until(
          'empty inbox',
          async () =>
            (await files.readdir(join(bound.directory, 'inbox'))).length === 0,
        );

      await host.drain();
      assert.equal(await files.readFile(outside, 'utf8'), contents);
      assert.equal(calls(), 0);

      if (redirect === 'reply') {
        assert.deepEqual(
          await files.readdir(join(bound.directory, 'inbox')),
          [],
        );

        assert.deepEqual(
          await files.readdir(join(bound.directory, 'replies')),
          [],
        );

        assert.deepEqual(failures, []);
      } else if (redirect === 'replies') assert.equal(failures.length, 1);
    } finally {
      await host.close();
    }
  });

test('a failed expiry deletion leaves the request available for retry', async () => {
  clock();
  const spy = spyWatch();
  const bound = await binding();
  const request = { ...envelope(bound), deadline: 1000 };
  const name = `${request.id}.json`;
  const { host, failures, calls } = await countingHost(bound);

  try {
    await host.drain();
    const inbox = join(bound.directory, 'inbox');
    const replies = join(bound.directory, 'replies');
    await files.mkdir(join(replies, name));
    await writeJson(join(inbox, name), request);
    await ring(bound.directory);
    await until('a failure', () => failures.length > 0);
    await host.drain();
    // a change during the backoff starts no read
    const delivered = spy.delivered;
    await ring(bound.directory);
    await until('the ring event', () => spy.delivered > delivered);
    await host.drain();
    assert.equal(failures.length, 1);
    vi.advanceTimersByTime(249);
    await host.drain();
    assert.equal(failures.length, 1);

    assert.deepEqual(
      JSON.parse(await files.readFile(join(inbox, name), 'utf8')),
      request,
    );

    assert.deepEqual(await files.readdir(replies), [name]);
    await files.rmdir(join(replies, name));
    vi.advanceTimersByTime(1);
    await host.drain();
    assert.deepEqual(await files.readdir(inbox), []);
    assert.deepEqual(await files.readdir(replies), []);
    assert.equal(calls(), 0);
    assert.equal(failures.length, 1);
  } finally {
    await host.close();
  }
});

test('a read finishing during backoff leaves only the retry timer', async () => {
  clock();
  const bound = await binding();
  const inbox = join(bound.directory, 'inbox');
  const first = envelope(bound);
  const other = envelope(bound);
  const reply = join(bound.directory, 'replies', `${first.id}.json`);
  await files.mkdir(inbox);
  await writeJson(join(inbox, `${first.id}.json`), first);
  await writeJson(join(inbox, `${other.id}.json`), other);
  const failed = Promise.withResolvers<void>();
  const failures: unknown[] = [];
  const access = files.access;

  // keep the pass open until the first reply fails
  vi.spyOn(files, 'access').mockImplementation(async (path, mode) => {
    if (basename(String(path)) === `${other.id}.json`) await failed.promise;

    return access(path, mode);
  });

  const failure = new Error('cannot open reply');

  const host = await ControlHost.open(
    bound.directory,
    async ({ id }) => {
      if (id === first.id && !failures.length)
        vi.spyOn(files, 'open').mockRejectedValueOnce(failure);

      return { kind: 'released' };
    },
    (error) => {
      failures.push(error);
      failed.resolve();
    },
  );

  onTestFinished(() => {
    failed.resolve();

    return host.close();
  });

  await host.drain();
  assert.deepEqual(failures, [failure]);
  assert.equal(vi.getTimerCount(), 1);
  vi.advanceTimersByTime(250);
  await host.drain();

  assert.deepEqual(JSON.parse(await files.readFile(reply, 'utf8')), {
    id: first.id,
    kind: 'released',
  });
});

test('a host watches its open doorbell file and no directory', async () => {
  const bound = await binding();
  const watched: string[] = [];
  const original = fs.watch;

  vi.spyOn(fs, 'watch').mockImplementation(((
    ...args: Parameters<typeof fs.watch>
  ) => {
    watched.push(String(args[0]));

    return original(...args);
  }) as typeof fs.watch);

  syncBuiltinESMExports();

  onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  const { host } = await countingHost(bound);

  try {
    const doorbell = await files.lstat(
      join(await files.realpath(bound.directory), 'doorbell'),
    );

    assert.ok(doorbell.isFile());
    assert.equal(watched.length, 1);
    assert.match(watched[0]!, /^\/dev\/fd\/\d+$/);
    const held = fs.fstatSync(Number(watched[0]!.split('/').at(-1)));
    assert.deepEqual([held.dev, held.ino], [doorbell.dev, doorbell.ino]);
  } finally {
    await host.close();
  }
});

for (const planted of ['directory', 'symlink'] as const)
  test(`a ${planted} at the doorbell leaves the host scanning every 250 ms with no watch`, async () => {
    vi.useFakeTimers({ toFake: [...timers] });
    const spy = spyWatch();
    const bound = await binding();
    const bell = join(bound.directory, 'doorbell');

    if (planted === 'directory') await files.mkdir(bell);
    else await files.symlink(bound.directory, bell);

    const host = await ControlHost.open(
      bound.directory,
      async () => ({ kind: 'released' }),
      () => {},
    );

    try {
      await host.drain();
      assert.equal(spy.watcher, undefined);
      const readdir = vi.spyOn(files, 'readdir');
      vi.advanceTimersByTime(249);
      assert.equal(readdir.mock.calls.length, 0);
      vi.advanceTimersByTime(1);
      assert.equal(readdir.mock.calls.length, 1);
      await host.drain();
    } finally {
      await host.close();
    }
  });

test('a doorbell swapped for a directory as the watch starts is still watched as a file', async () => {
  const bound = await binding();
  const bell = join(await files.realpath(bound.directory), 'doorbell');
  const original = fs.watch;
  const regular: boolean[] = [];

  vi.spyOn(fs, 'watch').mockImplementation(((
    ...args: Parameters<typeof fs.watch>
  ) => {
    fs.rmSync(bell);
    fs.mkdirSync(bell);
    regular.push(fs.statSync(String(args[0])).isFile());

    return original(...args);
  }) as typeof fs.watch);

  syncBuiltinESMExports();

  onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  const { host } = await countingHost(bound);

  try {
    assert.deepEqual(regular, [true]);
    assert.ok(host['watcher']);
  } finally {
    await host.close();
  }
});

test('a client leaves a planted directory at the doorbell untouched', async () => {
  const bound = await binding();
  const bell = join(bound.directory, 'doorbell');
  await files.mkdir(bell);
  await files.utimes(bell, 0, 0);
  const { host } = await countingHost(bound);
  const rung = clientRang();

  try {
    const reply = await callControl(bound, {
      kind: 'release',
      claim: randomUUID(),
    });

    assert.equal(reply.kind, 'released');
    await within(rung, 3000, 'the ring');
    assert.equal((await files.stat(bell)).mtimeMs, 0);
  } finally {
    await host.close();
  }
});

test('a client abandoned while it opens the doorbell does not touch it', async () => {
  const bound = await binding();
  const bell = join(bound.directory, 'doorbell');
  await files.mkdir(join(bound.directory, 'inbox'));
  await files.mkdir(join(bound.directory, 'replies'));
  await files.writeFile(bell, '');
  await files.utimes(bell, 0, 0);
  const abandon = new AbortController();
  const rung = clientRang(() => abandon.abort());

  await assert.rejects(
    callControl(
      bound,
      { kind: 'release', claim: randomUUID() },
      undefined,
      abandon.signal,
    ),
  );

  await within(rung, 3000, 'the ring');
  assert.equal((await files.stat(bell)).mtimeMs, 0);
});

test('a version 1 client rings the doorbell of a host through a directory alias', async () => {
  vi.useFakeTimers({ toFake: [...timers] });
  const bound = await binding();
  const alias = join(bound.directory, 'alias');
  await files.mkdir(join(bound.directory, 'actual'));
  await files.symlink(join(bound.directory, 'actual'), alias);
  const { host } = await countingHost({ ...bound, directory: alias });

  try {
    // the host's timed read is frozen, so only the ring can start its read
    const reply = await Promise.race([
      callControl(
        { ...bound, directory: alias },
        { kind: 'release', claim: randomUUID() },
      ),
      timerPromises
        .setTimeout(3000, undefined, { ref: false })
        .then(() => assert.fail('no reply before the timed read')),
    ]);

    assert.equal(reply.kind, 'released');
  } finally {
    await host.close();
  }
});

test('a version 1 ring does not touch the doorbell of a directory swapped in after publication', async () => {
  const bound = await binding();
  const parent = join(bound.directory, 'parent');
  const outside = join(bound.directory, 'outside');
  const bell = join(outside, 'mailbox', 'doorbell');
  await files.mkdir(join(parent, 'mailbox', 'inbox'), { recursive: true });
  await files.mkdir(join(parent, 'mailbox', 'replies'));
  await files.mkdir(join(outside, 'mailbox'), { recursive: true });
  await files.writeFile(bell, '');
  await files.utimes(bell, 0, 0);
  const realpath = files.realpath;

  // the swap lands after publication, as the ring looks up its directory
  vi.spyOn(files, 'realpath').mockImplementation((async (
    ...args: Parameters<typeof files.realpath>
  ) => {
    await files.rename(parent, join(bound.directory, 'moved'));
    await files.symlink(outside, parent);

    return realpath(...args);
  }) as typeof files.realpath);

  await assert.rejects(
    callControl(
      { ...bound, directory: join(parent, 'mailbox') },
      { kind: 'release', claim: randomUUID() },
      Date.now() + 300,
    ),
  );

  assert.equal((await files.stat(bell)).mtimeMs, 0);
});

test('a host creates no doorbell through a parent swapped after its path resolves', async () => {
  const bound = await binding();
  const parent = join(bound.directory, 'parent');
  const outside = join(bound.directory, 'outside');
  await files.mkdir(join(parent, 'mailbox'), { recursive: true });
  await files.mkdir(join(outside, 'mailbox'), { recursive: true });
  const realpath = files.realpath;

  vi.spyOn(files, 'realpath').mockImplementation((async (
    ...args: Parameters<typeof files.realpath>
  ) => {
    const resolved = await realpath(...args);
    await files.rename(parent, join(bound.directory, 'moved'));
    await files.symlink(outside, parent);

    return resolved;
  }) as typeof files.realpath);

  const host = await ControlHost.open(
    join(parent, 'mailbox'),
    async () => ({ kind: 'released' }),
    () => {},
  );

  try {
    assert.deepEqual(await files.readdir(join(outside, 'mailbox')), []);
    assert.equal(host['watcher'], undefined);
  } finally {
    await host.close();
  }
});

test('an idle watched host reads its inbox once a second', async () => {
  vi.useFakeTimers({ toFake: [...timers] });
  const bound = await binding();

  const host = await ControlHost.open(
    bound.directory,
    async () => ({ kind: 'released' }),
    () => {},
  );

  try {
    await host.drain();
    const readdir = vi.spyOn(files, 'readdir');

    for (const reads of [1, 2]) {
      // synchronous, so only a timer could start a read here
      vi.advanceTimersByTime(999);
      assert.equal(readdir.mock.calls.length, reads - 1);
      vi.advanceTimersByTime(1);
      assert.equal(readdir.mock.calls.length, reads);
      await host.drain();
    }
  } finally {
    await host.close();
  }
});

test('a host whose watch stays silent answers a request at its next timed read', async () => {
  clock();
  const spy = spyWatch();
  const bound = await binding();
  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async () => ({ kind: 'released' }),
    (error) => failures.push(error),
  );

  try {
    await host.drain();
    spy.dropping = true;
    const request = envelope(bound);
    const name = `${request.id}.json`;
    await writeJson(join(bound.directory, 'inbox', name), request);
    await ring(bound.directory);
    await until('the dropped ring', () => spy.dropped > 0);
    vi.advanceTimersByTime(999);
    await host.drain();
    assert.equal(await exists(join(bound.directory, 'replies', name)), false);
    vi.advanceTimersByTime(1);
    await host.drain();
    assert.ok(await exists(join(bound.directory, 'replies', name)));
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('a request written during a read is answered after it', async () => {
  vi.useFakeTimers({ toFake: [...timers] });
  const spy = spyWatch();
  const bound = await binding();

  const first = {
    ...envelope(bound),
    action: { kind: 'release', claim: randomUUID() },
  };

  const second = envelope(bound);
  const actions: unknown[] = [];
  let blocked = false;
  const release = Promise.withResolvers<void>();
  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async ({ action }) => {
      actions.push(action);

      if (action.kind === 'release') {
        blocked = true;
        await release.promise;
      }

      return { kind: 'released' };
    },
    (error) => failures.push(error),
  );

  try {
    await host.drain();
    const inbox = join(bound.directory, 'inbox');
    await writeJson(join(inbox, `${first.id}.json`), first);
    await ring(bound.directory);
    await until('first request handled', () => blocked);
    const delivered = spy.delivered;
    await writeJson(join(inbox, `${second.id}.json`), second);
    await ring(bound.directory);
    await until('an event during the read', () => spy.delivered > delivered);
    spy.dropping = true;
    release.resolve();
    // no until: drain must cover the re-read
    await host.drain();

    for (const request of [first, second])
      assert.ok(
        await exists(join(bound.directory, 'replies', `${request.id}.json`)),
      );

    assert.deepEqual(actions, [first.action, second.action]);
    assert.deepEqual(failures, []);
  } finally {
    release.resolve();
    await host.close();
  }
});

test('a waiting client touches its request every 100 ms for hosts that watch the inbox', async () => {
  clock();

  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    syncBuiltinESMExports();
  });

  const bound = await binding();

  const host = await openFamiliarHost(
    bound.directory,
    async () => ({ kind: 'released' }),
    (error) => assert.fail(String(error)),
  );

  // move the client's clocks by each poll delay without firing the host's fallback
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  const delay = timerPromises.setTimeout;

  vi.spyOn(timerPromises, 'setTimeout').mockImplementation((...args) => {
    if (args[2]?.ref === false) return delay(...args);

    vi.setSystemTime(Date.now() + args[0]!);

    return Promise.resolve(args[1]);
  });

  syncBuiltinESMExports();
  const touches: [string, number][] = [];
  const lutimes = files.lutimes;

  vi.spyOn(files, 'lutimes').mockImplementation(
    async (...args: Parameters<typeof files.lutimes>) => {
      await lutimes(...args);
      const file = String(args[0]);
      touches.push([file, performance.now()]);

      if (touches.length === 2) {
        // the fixture host's replaced watch stands in for an older host's inbox watch, which wakes on a touch
        host['watcher']!.emit('change', 'change', basename(file));
        await host.drain();
      }
    },
  );

  try {
    await host.drain();
    const start = Date.now();

    const result = await callControl(
      bound,
      { kind: 'release', claim: randomUUID() },
      start + 250,
    );

    assert.equal(result.kind, 'released');
    const request = join(bound.directory, 'inbox', `${result.id}.json`);

    assert.deepEqual(touches, [
      [request, start + 100],
      [request, start + 200],
    ]);
  } finally {
    await host.close();
  }
});

for (const failure of ['open', 'error'] as const)
  test(`a host whose watch fails at ${failure} falls back to the 250 ms poll`, async () => {
    vi.useFakeTimers({ toFake: [...timers] });
    const spy = spyWatch();
    spy.failing = failure === 'open';
    const bound = await binding();
    const failures: unknown[] = [];

    const host = await ControlHost.open(
      bound.directory,
      async () => ({ kind: 'released' }),
      (error) => failures.push(error),
    );

    try {
      await host.drain();

      if (failure === 'error') {
        // Node closes an errored watcher before it emits
        spy.watcher!.close();
        spy.watcher!.emit('error', new Error('watch failed'));
        await host.drain();
      }

      // the first reply stays unacknowledged, with its deadline 5 s away
      for (const request of [envelope(bound), envelope(bound)]) {
        const name = `${request.id}.json`;
        await writeJson(join(bound.directory, 'inbox', name), request);
        vi.advanceTimersByTime(250);

        await until('its reply', () =>
          exists(join(bound.directory, 'replies', name)),
        );

        await host.drain();
      }

      assert.deepEqual(failures, []);
    } finally {
      await host.close();
    }
  });

test('a request answered before the host reads it expires at its deadline', async () => {
  clock();
  const bound = await binding();
  const { host, failures, calls } = await countingHost(bound);

  try {
    await host.drain();
    const access = vi.spyOn(files, 'access');
    const inbox = join(bound.directory, 'inbox');
    const replies = join(bound.directory, 'replies');
    const later = { ...envelope(bound), deadline: 1700 };
    const earlier = { ...envelope(bound), deadline: 1400 };

    for (const request of [later, earlier]) {
      const name = `${request.id}.json`;

      await writeJson(join(replies, name), {
        id: request.id,
        kind: 'released',
      });

      await writeJson(join(inbox, name), request);
      await ring(bound.directory);

      // its reply lookup shows the host has listed it
      await until('the host lists it', () =>
        access.mock.calls.some(([path]) =>
          String(path).endsWith(join('replies', name)),
        ),
      );

      await host.drain();
    }

    const names = (requests: ControlRequest[]) =>
      requests.map(({ id }) => `${id}.json`).toSorted();

    vi.advanceTimersByTime(399);
    await host.drain();

    assert.deepEqual(
      (await files.readdir(inbox)).toSorted(),
      names([later, earlier]),
    );

    vi.advanceTimersByTime(1);
    await host.drain();
    assert.deepEqual(await files.readdir(inbox), names([later]));
    assert.deepEqual(await files.readdir(replies), names([later]));
    assert.equal(calls(), 0);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('closing during the initial inbox read leaves no timer', async () => {
  clock();
  const { host, failures } = await countingHost(await binding());
  await host.close();
  assert.equal(vi.getTimerCount(), 0);
  assert.deepEqual(failures, []);
});

test('a closed host keeps no timer or watch', async () => {
  vi.useFakeTimers({ toFake: [...timers] });
  const spy = spyWatch();
  const bound = await binding();

  const host = await ControlHost.open(
    bound.directory,
    async () => ({ kind: 'released' }),
    () => {},
  );

  let closed = false;

  try {
    await host.drain();
    const request = envelope(bound);
    const name = `${request.id}.json`;
    const inbox = join(bound.directory, 'inbox');
    await writeJson(join(inbox, name), request);
    await ring(bound.directory);

    await until('its reply', () =>
      exists(join(bound.directory, 'replies', name)),
    );

    await host.drain();
    const delivered = spy.delivered;
    await ring(bound.directory);
    await until('the ring event', () => spy.delivered > delivered);
    await host.drain();
    // the re-read replaced the expiry timer rather than adding one
    assert.equal(vi.getTimerCount(), 1);
    await host.close();
    closed = true;
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(spy.closes, 1);
  } finally {
    if (!closed) await host.close();
  }
});

test('a far deadline sets no 1 ms timer', async () => {
  // fake timers, like Node, fire a delay past 2 ** 31 - 1 after 1 ms
  vi.useFakeTimers({ toFake: [...timers] });
  const bound = await binding();

  const host = await ControlHost.open(
    bound.directory,
    async () => ({ kind: 'released' }),
    () => {},
  );

  try {
    await host.drain();
    const request = { ...envelope(bound), deadline: Date.now() + 2 ** 32 };
    const name = `${request.id}.json`;
    await writeJson(join(bound.directory, 'inbox', name), request);
    await ring(bound.directory);

    await until('its reply', () =>
      exists(join(bound.directory, 'replies', name)),
    );

    await host.drain();
    const readdir = vi.spyOn(files, 'readdir');
    // synchronous, so only a timer could start a read here
    vi.advanceTimersByTime(999);
    assert.equal(readdir.mock.calls.length, 0);
  } finally {
    await host.close();
  }
});
