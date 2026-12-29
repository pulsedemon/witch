import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, promises as files, openSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import type * as TimerPromises from 'node:timers/promises';
import {
  callControl,
  ControlHost,
  ControlTimeoutError,
} from '../../src/persistence/control.js';
import type { ControlBinding } from '../../src/persistence/control.js';
import { CoordinationStore } from '../../src/persistence/coordination.js';
import { StateStore } from '../../src/persistence/store.js';
import { writeJson } from '../../src/persistence/json.js';
import * as openFile from '../../src/persistence/open-file.js';
import { scratch } from '../fixtures/scratch.js';
import { exists, settled, until, within } from '../fixtures/within.js';
import {
  binding,
  countingHost,
  envelope,
  identity,
  ring,
} from '../fixtures/control-host.js';

const removalTimer = vi.hoisted(() => ({
  held: undefined as PromiseWithResolvers<void> | undefined,
}));

vi.mock('node:timers/promises', async (original) => {
  const timers = await original<typeof TimerPromises>();

  const { removalWindow } =
    await import('../../src/persistence/control-window.js');

  return {
    ...timers,
    // a test that holds the removal window open keeps that timer from lapsing until it releases it
    setTimeout: (ms: number, value: unknown, options?: { ref?: boolean }) =>
      ms === removalWindow && removalTimer.held
        ? removalTimer.held.promise.then(() => value)
        : timers.setTimeout(ms, value, options),
  };
});

async function exchange(bound: ControlBinding): Promise<void> {
  await files.mkdir(join(bound.directory, 'inbox'));
  await files.mkdir(join(bound.directory, 'replies'));
}

/** resolves once a client closes the doorbell handle it opened. install it after the host opens, whose own handle would also match. `opening` runs before the client opens it and `opened` once it holds the handle. */
function clientRang(
  hooks: { opening?: () => Promise<void>; opened?: () => void } = {},
): Promise<void> {
  const open = openFile.openWithoutSymlinks;
  const finished = Promise.withResolvers<void>();

  vi.spyOn(openFile, 'openWithoutSymlinks').mockImplementation(
    async (...args) => {
      const bell = basename(args[0]) === 'doorbell';

      if (bell) await hooks.opening?.();

      const file = await open(...args);

      if (!bell) return file;

      hooks.opened?.();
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

/** a synchronous writer can't queue in the threadpool behind the reader it releases from the FIFO's open. */
async function releaseReader(fifo: string): Promise<void> {
  await until('the FIFO reader', () => {
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));

      return true;
    } catch (error) {
      // ENXIO: no reader has it open yet
      if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;

      return false;
    }
  });
}

/** the id of the request a client published to the inbox. */
async function published(bound: ControlBinding): Promise<string> {
  let id = '';

  await until('published request', async () => {
    id =
      (await files.readdir(join(bound.directory, 'inbox')))
        .find((name) => name.endsWith('.json'))
        ?.slice(0, -5) ?? '';

    return !!id;
  });

  return id;
}

test('control requests preserve their binding and action through a real ledger mutation and acknowledgement', async () => {
  const bound = await binding();
  const directory = join(bound.directory, 'actual');
  const alias = join(bound.directory, 'alias');
  await files.mkdir(directory);
  await files.symlink(directory, alias);
  bound.directory = alias;

  const store = await CoordinationStore.open(
    await StateStore.open(bound.directory),
  );

  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async (request) => {
      assert.equal(request.conversation, 'conversation-a');
      assert.equal(request.activation, bound.activation);
      assert.equal(request.action.kind, 'claim');

      if (request.action.kind !== 'claim') throw new Error('Unexpected action');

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
    const result = await callControl(bound, {
      kind: 'claim',
      input: {
        reference: 'task:release',
        aliases: ['https://github.com/acme/widget/issues/42'],
        summary: 'Release widget',
      },
    });

    assert.equal(result.kind, 'claimed');
    assert.ok(result.id);

    if (result.kind !== 'claimed') assert.fail('Expected a claim');

    assert.deepEqual(result.claim.references, [
      'task:project-p:release',
      'github:acme/widget#42',
    ]);

    assert.equal(result.claim.summary, 'Release widget');

    assert.deepEqual(result.claim.owner, {
      conversation: 'conversation-a',
      project: 'project-p',
    });

    assert.deepEqual(await store.claims(), [result.claim]);
    assert.deepEqual(await files.readdir(join(bound.directory, 'inbox')), []);
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('a reply for another request is not accepted or acknowledged', async () => {
  const bound = await binding();
  await exchange(bound);
  const calling = callControl(bound, { kind: 'peers' });

  const rejected = assert.rejects(calling, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error instanceof ControlTimeoutError, false);
    assert.match(error.message, /result unknown.*Reply id/s);

    return true;
  });

  const id = await published(bound);

  await writeJson(join(bound.directory, 'replies', `${id}.json`), {
    id: randomUUID(),
    kind: 'released',
  });

  await rejected;

  assert.deepEqual(await files.readdir(join(bound.directory, 'inbox')), [
    `${id}.json`,
  ]);

  assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), [
    `${id}.json`,
  ]);
});

test('an ownership reply carrying a field its standing does not allow is not accepted', async () => {
  const bound = await binding();
  await exchange(bound);

  const calling = callControl(bound, {
    kind: 'ownership',
    repository: 'acme/widget',
  });

  const rejected = assert.rejects(calling, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error instanceof ControlTimeoutError, false);
    assert.match(error.message, /result unknown.*private/s);

    return true;
  });

  const id = await published(bound);

  await writeJson(join(bound.directory, 'replies', `${id}.json`), {
    id,
    kind: 'ownership',
    repository: 'acme/widget',
    standing: 'outside',
    private: true,
  });

  await rejected;
});

test('a FIFO planted at the reply path cannot hold a control call past its deadline', async () => {
  const bound = await binding();
  await exchange(bound);
  const replies = join(bound.directory, 'replies');
  const originalRead = files.readFile;
  let fifo: string | undefined;
  let fifoRead: { value?: unknown } | undefined;

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      if (fifo || !String(args[0]).startsWith(replies))
        return originalRead(...args);

      fifo = String(args[0]);
      execFileSync('/usr/bin/mkfifo', [fifo]);
      const reading = originalRead(...args);

      void reading.then(
        (value) => (fifoRead = { value }),
        () => (fifoRead = {}),
      );

      return reading;
    },
  );

  const deadline = Date.now() + 2000;
  const calling = callControl(bound, { kind: 'peers' }, deadline);

  const rejected = assert.rejects(calling, (error: unknown) => {
    assert.ok(error instanceof ControlTimeoutError);

    return true;
  });

  try {
    await within(
      rejected,
      deadline - Date.now() + 1000,
      'the FIFO reply timeout',
    );

    assert.deepEqual(fifoRead, { value: '' });
  } finally {
    if (fifo && !fifoRead) {
      await releaseReader(fifo);

      await within(
        calling.catch(() => {}),
        2000,
        'the released FIFO reader',
      );
    }
  }
});

test('the client waits through an incomplete reply before accepting and acknowledging it', async () => {
  const bound = await binding();
  await exchange(bound);
  const partialRead = Promise.withResolvers<void>();
  const originalRead = files.readFile;

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      const text = await originalRead(...args);

      if (
        String(args[0]).startsWith(join(bound.directory, 'replies')) &&
        text === '{"id":'
      )
        partialRead.resolve();

      return text;
    },
  );

  const calling = callControl(bound, { kind: 'peers' });
  const isSettled = settled(calling);
  const id = await published(bound);
  const reply = join(bound.directory, 'replies', `${id}.json`);

  try {
    await files.writeFile(reply, '{"id":');
    await within(partialRead.promise, 3000, 'partial reply read');
    await setImmediate();
    assert.equal(isSettled(), false);
    await writeJson(reply, { id, kind: 'released' });
    assert.deepEqual(await calling, { id, kind: 'released' });
    assert.deepEqual(await files.readdir(join(bound.directory, 'inbox')), []);
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
  } finally {
    if (!isSettled()) await writeJson(reply, { id, kind: 'released' });

    await calling.catch(() => {});
  }
});

for (const redirect of ['file', 'inbox'] as const) {
  test(`the host refuses a request redirected through a symlinked ${redirect}`, async () => {
    const bound = await binding();
    const target = await scratch('witch-control-request-target-');
    const request = envelope(bound);
    const { host, failures, calls } = await countingHost(bound);

    try {
      await host.drain();
      const inbox = join(bound.directory, 'inbox');
      const name = `${request.id}.json`;
      await writeJson(join(target, name), request);

      if (redirect === 'file')
        await files.symlink(join(target, name), join(inbox, name));
      else {
        await files.rename(inbox, join(bound.directory, 'original-inbox'));
        await files.symlink(target, inbox);
      }

      // the redirect is in place before the ring starts the read
      await ring(bound.directory);

      await until(
        'request read or refused',
        () =>
          calls() > 0 ||
          failures.some(
            (error) => (error as NodeJS.ErrnoException).code === 'ELOOP',
          ),
      );

      await host.drain();
      assert.equal(calls(), 0);

      assert.deepEqual(
        await files.readdir(join(bound.directory, 'replies')),
        [],
      );

      assert.deepEqual(
        JSON.parse(await files.readFile(join(target, name), 'utf8')),
        request,
      );
    } finally {
      await host.close();
    }
  });
}

test('the host cannot create a reply through a redirected parent', async () => {
  const bound = await binding();
  const target = await scratch('witch-control-reply-target-');
  const { host, failures, calls } = await countingHost(bound);

  try {
    await host.drain();
    const replies = join(bound.directory, 'replies');
    await files.rename(replies, join(bound.directory, 'original-replies'));
    await files.symlink(target, replies);
    const request = envelope(bound);

    await writeJson(
      join(bound.directory, 'inbox', `${request.id}.json`),
      request,
    );

    await ring(bound.directory);
    await until('request handled', () => calls() > 0);
    await host.drain();
    assert.deepEqual(await files.readdir(target), []);
    assert.equal((failures[0] as NodeJS.ErrnoException).code, 'ELOOP');
  } finally {
    await host.close();
  }
});

test('replacing a parent after open cannot redirect the request being read', async (t) => {
  const bound = await binding();
  const target = await scratch('witch-control-open-target-');
  const request = envelope(bound);
  request.action = { kind: 'release', claim: randomUUID() };
  const name = `${request.id}.json`;
  const inbox = join(bound.directory, 'inbox');
  const outside = { ...request, action: { kind: 'peers' } };
  await writeJson(join(target, name), outside);
  const failures: unknown[] = [];
  const actions: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async ({ action }) => {
      actions.push(action);

      return { kind: 'released' };
    },
    (error) => failures.push(error),
  );

  t.onTestFinished(() => host.close());
  await host.drain();
  let redirected = false;
  const originalOpen = files.open;

  vi.spyOn(files, 'open').mockImplementation(
    async (...args: Parameters<typeof files.open>) => {
      const handle = await originalOpen(...args);

      try {
        if (
          !redirected &&
          basename(String(args[0])) ===
            (process.platform === 'linux' ? 'inbox' : name)
        ) {
          redirected = true;
          await files.rename(inbox, `${inbox}-held`);
          await files.symlink(target, inbox);
        }

        return handle;
      } catch (error) {
        await handle.close();

        throw error;
      }
    },
  );

  await writeJson(join(inbox, name), request);
  await ring(bound.directory);

  await until(
    'original request handled',
    () => actions.length > 0 || failures.length > 0,
  );

  await host.close();
  assert.equal(redirected, true);
  assert.deepEqual(actions, [request.action]);

  // a read of the replaced inbox, if one runs, is refused
  assert.ok(
    failures.every(
      (error) => (error as NodeJS.ErrnoException).code === 'ELOOP',
    ),
  );

  assert.deepEqual(
    JSON.parse(await files.readFile(join(target, name), 'utf8')),
    outside,
  );

  assert.equal(
    JSON.parse(
      await files.readFile(join(bound.directory, 'replies', name), 'utf8'),
    ).kind,
    'released',
  );
});

test('a missing host reply leaves the result unknown and keeps the published request', async () => {
  const bound = await binding();
  await exchange(bound);

  await assert.rejects(
    callControl(
      bound,
      {
        kind: 'claim',
        input: { reference: 'task:kept', summary: 'Unknown outcome' },
      },
      Date.now() + 500,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ControlTimeoutError);

      assert.match(
        error.message,
        /result unknown.*Query peers before doing work/s,
      );

      return true;
    },
  );

  assert.equal(
    (await files.readdir(join(bound.directory, 'inbox'))).filter((name) =>
      name.endsWith('.json'),
    ).length,
    1,
  );
});

test('a reply the host holds past 10 s reaches a call on the default window', async () => {
  const bound = await binding();
  const real = Date.now.bind(Date);
  let held = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + held);

  const host = await ControlHost.open(
    bound.directory,
    async () => {
      held = 11_000;

      return { kind: 'released' };
    },
    (error) => {
      throw error;
    },
  );

  try {
    await host.drain();

    const result = await within(
      callControl(bound, { kind: 'release', claim: randomUUID() }),
      5000,
      'the held reply',
    );

    assert.equal(result.kind, 'released');
  } finally {
    await host.close();
  }
});

for (const { code, expired } of [
  { code: 'ENOENT', expired: true },
  { code: 'ENOENT', expired: false },
  { code: 'EACCES', expired: true },
])
  test(`re-notification ${code} ${expired ? 'after' : 'before'} expiry preserves its failure kind`, async () => {
    const bound = await binding();
    await exchange(bound);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const failure = Object.assign(new Error('Cannot touch request'), { code });

    vi.spyOn(files, 'lutimes').mockImplementation(async () => {
      now.mockReturnValue(expired ? 2001 : 1500);

      throw failure;
    });

    await assert.rejects(
      callControl(bound, { kind: 'peers' }, 2000),
      (error: unknown) => {
        assert.ok(error instanceof Error);

        assert.equal(
          error instanceof ControlTimeoutError,
          code === 'ENOENT' && expired,
        );

        assert.match(error.message, /Coordination result unknown/);

        if (error instanceof ControlTimeoutError)
          assert.match(error.message, /host did not reply before the deadline/);
        else assert.equal(error.cause, failure);

        return true;
      },
    );
  });

test('acknowledgement between reply lookup and request read cannot dispatch the request twice', async () => {
  const bound = await binding();
  const replyRead = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const resumeLookup = Promise.withResolvers<void>();
  let clientWaiting = false;
  let lookupWaiting = false;
  const originalRead = files.readFile;
  const originalAccess = files.access;

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      const text = await originalRead(...args);

      if (
        String(args[0]).startsWith(join(bound.directory, 'replies')) &&
        !clientWaiting
      ) {
        clientWaiting = true;
        replyRead.resolve();
        await acknowledge.promise;
      }

      return text;
    },
  );

  vi.spyOn(files, 'access').mockImplementation(
    async (...args: Parameters<typeof files.access>) => {
      if (
        clientWaiting &&
        !lookupWaiting &&
        String(args[0]).startsWith(join(bound.directory, 'replies'))
      ) {
        lookupWaiting = true;
        lookup.resolve();
        await resumeLookup.promise;
      }

      return originalAccess(...args);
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
  const calling = callControl(bound, { kind: 'release', claim: randomUUID() });

  // the client gives up after its own deadline, which a stalled step would otherwise outlast unobserved
  const beforeCallEnds = (step: Promise<unknown>, what: string) =>
    within(
      Promise.race([
        step,
        calling.then((result) => {
          throw new Error(`the call ended with ${result.kind} before ${what}`);
        }),
      ]),
      what,
    );

  try {
    await beforeCallEnds(replyRead.promise, 'reply read');
    // a host looks up the reply only of a request it hasn't parsed, so a reopened host meets the race
    await host.close();
    host = await open();
    await beforeCallEnds(lookup.promise, 'next reply lookup');
    acknowledge.resolve();
    assert.equal((await calling).kind, 'released');
    resumeLookup.resolve();
    await host.drain();
    assert.equal(await originalRead(work, 'utf8'), 'handled\n');
    assert.deepEqual(failures, []);
  } finally {
    acknowledge.resolve();
    resumeLookup.resolve();
    await calling.catch(() => {});
    await host.close();
  }
});

test('the host reads a request from disk once while its entry stays, waiting behind a busy group or answered', async () => {
  const bound = await binding();
  const blocking = envelope(bound);
  const waiting = envelope(bound);
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const failures: unknown[] = [];
  const reply = join(bound.directory, 'replies', `${waiting.id}.json`);

  const host = await ControlHost.open(
    bound.directory,
    async (request) => {
      started.push(request.id);

      if (request.id === blocking.id) await gate.promise;

      return { kind: 'released' };
    },
    (error) => failures.push(error),
  );

  try {
    await host.drain();
    const access = vi.spyOn(files, 'access');
    const readdir = vi.spyOn(files, 'readdir');
    const lookups = () => access.mock.calls.filter(([path]) => path === reply);

    /** later inbox reads, each started by a ring */
    const reads = async (count: number) => {
      for (let at = 0; at < count; at++) {
        const seen = readdir.mock.calls.length;
        await ring(bound.directory);

        await until(
          'the next inbox read',
          () => readdir.mock.calls.length > seen,
        );
      }
    };

    await writeJson(
      join(bound.directory, 'inbox', `${blocking.id}.json`),
      blocking,
    );

    await ring(bound.directory);
    await until('the blocking request', () => started.length === 1);

    await writeJson(
      join(bound.directory, 'inbox', `${waiting.id}.json`),
      waiting,
    );

    await ring(bound.directory);
    await until('the waiting request read', () => lookups().length > 0);
    await reads(3);
    assert.deepEqual(started, [blocking.id]);
    gate.resolve();
    await until('the waiting request', () => started.length === 2);

    await until('its reply', async () =>
      (await files.readdir(join(bound.directory, 'replies'))).includes(
        `${waiting.id}.json`,
      ),
    );

    await reads(3);
    assert.equal(lookups().length, 1);
    assert.deepEqual(failures, []);
  } finally {
    gate.resolve();
    await host.close();
  }
});

test('a listed request removed before its read is acknowledged without dispatch or an error reply', async () => {
  const bound = await binding();
  const request = envelope(bound);
  const inbox = join(bound.directory, 'inbox', `${request.id}.json`);
  const reached = Promise.withResolvers<void>();
  const originalOpen = files.open;

  vi.spyOn(files, 'open').mockImplementation(
    async (...args: Parameters<typeof files.open>) => {
      if (basename(String(args[0])) === `${request.id}.json`) {
        await files.unlink(inbox);
        reached.resolve();
      }

      return originalOpen(...args);
    },
  );

  const { host, failures, calls } = await countingHost(bound);

  try {
    await host.drain();
    await writeJson(inbox, request);
    await ring(bound.directory);
    await within(reached.promise, 3000, 'request disappearance');
    await host.drain();
    assert.equal(calls(), 0);
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
    assert.deepEqual(failures, []);
  } finally {
    await host.close();
  }
});

test('a phase decision returns to its requesting turn over protocol 2', async () => {
  const bound = await binding();
  const turn = randomUUID();
  const action = { kind: 'phase', turn, phase: 'execute' } as const;
  const failures: unknown[] = [];

  const host = await ControlHost.open(
    bound.directory,
    async (request) => {
      assert.equal(request.version, 2);
      assert.deepEqual(request.action, action);

      return { kind: 'phase', decision: 'continue', reason: 'Already on Sol' };
    },
    (error) => failures.push(error),
    undefined,
    { arbitrated: true },
  );

  try {
    const reply = await callControl(bound, action, undefined, undefined, true);
    assert.equal(reply.kind, 'phase');
    assert.equal(reply.decision, 'continue');
    assert.deepEqual(failures, []);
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
  await exchange(bound);
  await files.writeFile(bell, '');
  await files.utimes(bell, 0, 0);
  const abandon = new AbortController();
  const rung = clientRang({ opened: () => abandon.abort() });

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

  // the abort came with the doorbell open, so the ring never looked at the request
  assert.deepEqual(
    vi
      .mocked(openFile.openWithoutSymlinks)
      .mock.calls.filter(([path]) => path.endsWith('.json')),
    [],
  );
});

test('a client leaves a hard-linked doorbell untouched', async () => {
  const bound = await binding();
  const bell = join(bound.directory, 'doorbell');
  const twin = join(bound.directory, 'twin');
  await exchange(bound);
  await files.writeFile(bell, '');
  await files.link(bell, twin);
  await files.utimes(bell, 0, 0);
  const rung = clientRang();
  const abandon = new AbortController();

  const rejected = assert.rejects(
    callControl(
      bound,
      { kind: 'release', claim: randomUUID() },
      undefined,
      abandon.signal,
    ),
  );

  await within(rung, 3000, 'the ring');
  abandon.abort();
  await rejected;
  assert.equal((await files.stat(twin)).mtimeMs, 0);
});

for (const arbitrated of [false, true])
  test(`a version ${arbitrated ? 2 : 1} ring does not touch the doorbell of a directory that replaces the mailbox after publication`, async () => {
    const bound = await binding();
    const mailbox = join(bound.directory, 'mailbox');
    const spare = join(bound.directory, 'spare');
    const bell = join(spare, 'doorbell');

    for (const root of [mailbox, spare]) {
      await files.mkdir(join(root, 'inbox'), { recursive: true });
      await files.mkdir(join(root, 'replies'));
    }

    await files.writeFile(bell, '');
    await files.utimes(bell, 0, 0);
    // no re-notification, whose touch fails in the replaced mailbox and would end the call before the ring reaches its request check
    vi.spyOn(performance, 'now').mockReturnValue(0);

    // the swap lands as the ring opens the doorbell, after the request is published
    const rung = clientRang({
      opening: async () => {
        await files.rename(mailbox, join(bound.directory, 'moved'));
        await files.rename(spare, mailbox);
      },
    });

    const abandon = new AbortController();

    const rejected = assert.rejects(
      callControl(
        { ...bound, directory: mailbox },
        { kind: 'release', claim: randomUUID() },
        undefined,
        abandon.signal,
        arbitrated,
      ),
    );

    try {
      await within(rung, 3000, 'the ring');

      // the ring reached the replacement's request check, which found no request, before the call ended
      assert.deepEqual(
        vi
          .mocked(openFile.openWithoutSymlinks)
          .mock.calls.map(([path]) => relative(mailbox, path))
          .filter(
            (path) => path === 'doorbell' || /^inbox\/[^/]+\.json$/.test(path),
          )
          .map((path) => path.replace(/[^/]+\.json$/, 'request')),
        ['doorbell', 'inbox/request'],
      );
    } finally {
      abandon.abort();
      await rejected;
    }

    assert.equal((await files.stat(join(mailbox, 'doorbell'))).mtimeMs, 0);
  });

test('a ring that resumes after the reply is validated does not touch the doorbell', async () => {
  const bound = await binding();
  const bell = join(bound.directory, 'doorbell');
  const inbox = join(bound.directory, 'inbox');
  const replies = join(bound.directory, 'replies');
  await exchange(bound);
  await files.writeFile(bell, '');
  await files.utimes(bell, 0, 0);
  const validated = Promise.withResolvers<void>();
  const removal = Promise.withResolvers<void>();
  const remove = files.rm;
  onTestFinished(() => removal.resolve());

  // the request stays in the inbox while the call cleans up, so only the call's own state tells the ring to stop
  vi.spyOn(files, 'rm').mockImplementation(async (...args) => {
    await removal.promise;

    return remove(...args);
  });

  // the ring waits at the doorbell open while the host's reply is written and validated
  const rung = clientRang({
    opening: async () => {
      const [name] = (await files.readdir(inbox)).filter((entry) =>
        entry.endsWith('.json'),
      );

      await writeJson(join(replies, name!), {
        kind: 'released',
        id: basename(name!, '.json'),
      });

      await validated.promise;
    },
  });

  const calling = callControl(
    bound,
    { kind: 'release', claim: randomUUID() },
    undefined,
    undefined,
    false,
    () => validated.resolve(),
  );

  await within(rung, 3000, 'the ring');
  removal.resolve();
  assert.equal((await calling).kind, 'released');
  assert.equal((await files.stat(bell)).mtimeMs, 0);
});

test('a call does not return while its ring is still opening the doorbell and the removal window is open', async () => {
  const bound = await binding();
  const inbox = join(bound.directory, 'inbox');
  const replies = join(bound.directory, 'replies');
  await exchange(bound);
  await files.writeFile(join(bound.directory, 'doorbell'), '');
  const validated = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  removalTimer.held = held;

  onTestFinished(() => {
    held.resolve();
    removalTimer.held = undefined;
  });

  let returned = false;
  let early: boolean | undefined;

  // the ring waits at the doorbell open while the reply is written, validated and cleaned up
  const rung = clientRang({
    opening: async () => {
      const [name] = (await files.readdir(inbox)).filter((entry) =>
        entry.endsWith('.json'),
      );

      await writeJson(join(replies, name!), {
        kind: 'released',
        id: basename(name!, '.json'),
      });

      await validated.promise;

      await until(
        'the cleanup',
        async () =>
          !(await exists(join(inbox, name!))) &&
          !(await exists(join(replies, name!))),
      );

      await setImmediate();
      early = returned;
    },
  });

  const calling = callControl(
    bound,
    { kind: 'release', claim: randomUUID() },
    undefined,
    undefined,
    false,
    () => validated.resolve(),
  ).then((result) => {
    returned = true;

    return result;
  });

  await within(rung, 3000, 'the ring');
  assert.equal(early, false);
  assert.equal((await calling).kind, 'released');
});

test('a version 1 client rings the doorbell of a host through a directory alias', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const bound = await binding();
  const alias = join(bound.directory, 'alias');
  await files.mkdir(join(bound.directory, 'actual'));
  await files.symlink(join(bound.directory, 'actual'), alias);
  const { host } = await countingHost({ ...bound, directory: alias });

  try {
    // the host's first read is done and its timed read is frozen, so only the ring can start another
    await host.drain();

    const reply = await Promise.race([
      callControl(
        { ...bound, directory: alias },
        { kind: 'release', claim: randomUUID() },
      ),
      delay(3000, undefined, { ref: false }).then(() =>
        assert.fail('no reply before the timed read'),
      ),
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
  await files.mkdir(join(outside, 'mailbox', 'inbox'), { recursive: true });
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

  // no re-notification, whose touch fails in the swapped parent and would end the call before a slow bell open returns
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const rung = clientRang();
  const abandon = new AbortController();

  const rejected = assert.rejects(
    callControl(
      { ...bound, directory: join(parent, 'mailbox') },
      { kind: 'release', claim: randomUUID() },
      undefined,
      abandon.signal,
    ),
  );

  // the call stays live until the ring has closed the replacement's doorbell
  await within(rung, 3000, 'the ring');
  abandon.abort();
  await rejected;
  assert.equal((await files.stat(bell)).mtimeMs, 0);
  const replacement = await realpath(join(outside, 'mailbox'));

  // the ring reached the replacement's request check, which found no request
  assert.deepEqual(
    vi
      .mocked(openFile.openWithoutSymlinks)
      .mock.calls.map(([path]) =>
        relative(replacement, path).replace(/[^/]+\.json$/, 'request'),
      ),
    ['doorbell', 'inbox/request'],
  );
});

test('a version 1 ring does not follow a request entry replaced by a symlink to another mailbox', async () => {
  const bound = await binding();
  const mailbox = join(bound.directory, 'mailbox');
  const inbox = join(mailbox, 'inbox');
  const outside = join(bound.directory, 'outside');
  const target = join(outside, 'inbox', 'request.json');
  const bells = [join(mailbox, 'doorbell'), join(outside, 'doorbell')];
  await files.mkdir(inbox, { recursive: true });
  await files.mkdir(join(mailbox, 'replies'));
  await files.mkdir(join(outside, 'inbox'), { recursive: true });
  await files.writeFile(target, '');

  for (const bell of bells) {
    await files.writeFile(bell, '');
    await files.utimes(bell, 0, 0);
  }

  const realpath = files.realpath;

  // the replacement lands after publication, as the ring looks up its directory
  vi.spyOn(files, 'realpath').mockImplementation((async (
    ...args: Parameters<typeof files.realpath>
  ) => {
    const [name] = await files.readdir(inbox);
    await files.rm(join(inbox, name!));
    await files.symlink(target, join(inbox, name!));

    return realpath(...args);
  }) as typeof files.realpath);

  // no re-notification, whose touch fails while the request is unlinked and would end the call before the ring opens its doorbell
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const rung = clientRang();
  const abandon = new AbortController();

  const rejected = assert.rejects(
    callControl(
      { ...bound, directory: mailbox },
      { kind: 'release', claim: randomUUID() },
      undefined,
      abandon.signal,
    ),
  );

  // the call stays live until the ring has closed its doorbell, so a ring that followed the symlink would have touched the other bell
  await within(rung, 3000, 'the ring');
  abandon.abort();
  await rejected;

  assert.deepEqual(
    vi
      .mocked(openFile.openWithoutSymlinks)
      .mock.calls.map(([path]) => path)
      .filter((path) => basename(path) === 'doorbell'),
    [join(await realpath(mailbox), 'doorbell')],
  );

  for (const bell of bells) assert.equal((await files.stat(bell)).mtimeMs, 0);
});

test('a client abandoned while its ring resolves the request directory opens no doorbell', async () => {
  const bound = await binding();
  await exchange(bound);
  await files.writeFile(join(bound.directory, 'doorbell'), '');
  const abandon = new AbortController();
  const resolved = Promise.withResolvers<void>();
  const realpath = files.realpath;
  const open = vi.spyOn(openFile, 'openWithoutSymlinks');

  vi.spyOn(files, 'realpath').mockImplementation((async (
    ...args: Parameters<typeof files.realpath>
  ) => {
    abandon.abort();
    const path = await realpath(...args);
    resolved.resolve();

    return path;
  }) as typeof files.realpath);

  await assert.rejects(
    callControl(
      bound,
      { kind: 'release', claim: randomUUID() },
      undefined,
      abandon.signal,
    ),
  );

  // the ring continues in the microtasks after the lookup, so one macrotask later it has opened what it will
  await within(resolved.promise, 3000, 'the lookup');
  await setImmediate();

  assert.deepEqual(
    open.mock.calls.filter(([path]) => basename(path) === 'doorbell'),
    [],
  );
});

test('a client abandoned while its ring holds the request open reads no identity', async () => {
  const bound = await binding();
  await exchange(bound);
  await files.writeFile(join(bound.directory, 'doorbell'), '');
  const abandon = new AbortController();
  const held = Promise.withResolvers<void>();
  const open = openFile.openWithoutSymlinks;
  let stat: { mock: { calls: unknown[] } } | undefined;
  // no re-notification, whose own request open would take the spy from the ring's
  vi.spyOn(performance, 'now').mockReturnValue(0);

  vi.spyOn(openFile, 'openWithoutSymlinks').mockImplementation(
    async (...args) => {
      const file = await open(...args);

      if (args[0].endsWith('.json')) {
        stat = vi.spyOn(file, 'stat');
        abandon.abort();
        held.resolve();
      }

      return file;
    },
  );

  await assert.rejects(
    callControl(
      bound,
      { kind: 'release', claim: randomUUID() },
      undefined,
      abandon.signal,
      true,
    ),
  );

  // the ring continues in the microtasks after the open, so one macrotask later it has read what it will
  await within(held.promise, 3000, 'the request open');
  await setImmediate();
  assert.deepEqual(stat?.mock.calls, []);
});
