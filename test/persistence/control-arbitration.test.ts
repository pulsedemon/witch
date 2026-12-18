import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants, promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import timerPromises, { setImmediate } from 'node:timers/promises';
import { onTestFinished, test, vi } from 'vitest';
import {
  callControl,
  ControlHost,
  ControlTimeoutError,
  ControlWithdrawn,
  controlRequestSchema,
  NotHandled,
} from '../../src/persistence/control.js';
import type {
  ControlBinding,
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { writeJson } from '../../src/persistence/json.js';
import { binding, envelope } from '../fixtures/control-host.js';
import { descriptorPath } from '../fixtures/descriptor-path.js';
import { eventually, settled, until, within } from '../fixtures/within.js';

vi.mock('../../src/persistence/control-window.js', () => ({
  controlWindow: 400,
}));

const window = 400;
const released: ControlOutcome = { kind: 'released' };
const inbox = (bound: ControlBinding) => join(bound.directory, 'inbox');
const replies = (bound: ControlBinding) => join(bound.directory, 'replies');
const entries = (directory: string) => files.readdir(directory);

const arbitrated = (bound: ControlBinding, deadline: number) =>
  ({ ...envelope(bound), version: 2, deadline }) satisfies ControlRequest;

async function host(
  bound: ControlBinding,
  handle: (request: ControlRequest) => Promise<ControlOutcome>,
  allowed = true,
  concurrent?: (request: ControlRequest) => boolean,
  recovered?: () => void,
) {
  const failures: unknown[] = [];

  const opened = await ControlHost.open(
    bound.directory,
    handle,
    (error) => failures.push(error),
    recovered,
    { arbitrated: allowed, concurrent },
  );

  onTestFinished(() => opened.close());

  return { host: opened, failures };
}

/** holds the host after it reads a request's file and before it looks again, so a test can act in that gap. */
function pauseAfterRequestRead() {
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let paused = false;
  const read = files.readFile;

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      const text = await read(...args);

      if (!paused && typeof text === 'string' && text.includes('"deadline"')) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }

      return text;
    },
  );

  onTestFinished(() => resume.resolve());

  return { reached: reached.promise, resume: resume.resolve };
}

/** resolves with the id of the first request `matches` accepts once the host read pass that read it ends, when every entry in that pass has had its admission decision. */
function decided(matches: (request: ControlRequest) => boolean) {
  const read = files.readFile;
  const ended = Promise.withResolvers<string>();
  let id: string | undefined;

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      const text = await read(...args);

      if (id || typeof text !== 'string') return text;

      let json: unknown;

      try {
        json = JSON.parse(text);
      } catch {
        // a withdrawal marker or a partial reply
        return text;
      }

      const parsed = controlRequestSchema.safeParse(json);

      if (parsed.success && matches(parsed.data)) id = parsed.data.id;

      return text;
    },
  );

  const recovered = () => {
    if (id) ended.resolve(id);
  };

  return { recovered, ended: ended.promise };
}

/** the ids the host has started to take, recorded as `start` calls `take`, before any of its file operations. */
function takes() {
  const taking = vi.spyOn(
    ControlHost.prototype as unknown as { take(id: string): Promise<unknown> },
    'take',
  );

  return () => taking.mock.calls.map(([id]) => id);
}

/** holds every mailbox removal and ends the client's removal bound, the control path's only unreferenced delay, once one is held; returns the bound lengths it ended. */
function stallRemovals(held?: () => void) {
  const bounds: number[] = [];
  const delay = timerPromises.setTimeout;
  let holding = false;

  vi.spyOn(files, 'rm').mockImplementation(() => {
    holding = true;
    held?.();

    return new Promise<void>(() => {});
  });

  const timer = vi.spyOn(timerPromises, 'setTimeout').mockImplementation(((
    ms?: number,
    value?: unknown,
    options?: { ref?: boolean },
  ) => {
    if (!holding || options?.ref !== false) return delay(ms, value, options);

    bounds.push(ms!);

    return Promise.resolve(value);
  }) as typeof delay);

  syncBuiltinESMExports();

  onTestFinished(() => {
    timer.mockRestore();
    syncBuiltinESMExports();
  });

  return bounds;
}

test('a request queued behind a slow handler is withdrawn at its deadline and never runs', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const handled: string[] = [];
  const deadline = 1300;
  const queued = decided((request) => request.deadline === deadline);
  const taken = takes();

  const { host: opened, failures } = await host(
    bound,
    async (request) => {
      handled.push(request.action.kind);

      if (request.action.kind === 'peers') {
        reached.resolve();
        await gate.promise;
      }

      return released;
    },
    true,
    undefined,
    queued.recovered,
  );

  // finish hooks run in reverse order, so this opens the gate before the host's close waits on it
  onTestFinished(() => gate.resolve());

  const slow = callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 10_000,
    undefined,
    true,
  );

  await within(reached.promise, 3000, 'the slow handler');

  const withdrawn = callControl(
    bound,
    { kind: 'release', claim: randomUUID() },
    deadline,
    undefined,
    true,
  );

  const id = await queued.ended;
  vi.setSystemTime(deadline);
  await assert.rejects(withdrawn, ControlWithdrawn);

  assert.ok(
    !taken().includes(id),
    'the host took a request behind a busy handler',
  );

  gate.resolve();
  assert.equal((await slow).kind, 'released');
  await opened.drain();
  assert.deepEqual(handled, ['peers']);
  assert.deepEqual(await entries(inbox(bound)), []);
  assert.deepEqual(await entries(replies(bound)), []);
  assert.deepEqual(failures, []);
});

test('a concurrent request is answered beside a stalled handler while other requests wait untaken for their turn', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const handled: string[] = [];
  const deadline = 1300;
  const third = decided((request) => request.deadline === deadline);
  const taken = takes();

  const { host: opened, failures } = await host(
    bound,
    async (request) => {
      handled.push(request.action.kind);

      if (request.action.kind === 'release') {
        reached.resolve();
        await gate.promise;
      }

      return released;
    },
    true,
    (request) => request.action.kind === 'peers',
    third.recovered,
  );

  // finish hooks run in reverse order, so this opens the gate before the host's close waits on it
  onTestFinished(() => gate.resolve());

  const send = (action: ControlRequest['action'], deadline: number) =>
    callControl(bound, action, deadline, undefined, true);

  const release = () => ({ kind: 'release', claim: randomUUID() }) as const;
  const slow = send(release(), Date.now() + 10_000);
  await within(reached.promise, 3000, 'the stalled handler');
  const queued = send(release(), Date.now() + 10_000);
  const withdrawn = send(release(), deadline);
  const id = await third.ended;
  vi.setSystemTime(deadline);
  await assert.rejects(withdrawn, ControlWithdrawn);

  assert.ok(
    !taken().includes(id),
    'the host took a request behind a busy handler',
  );

  assert.equal(
    (await send({ kind: 'peers' }, Date.now() + 3000)).kind,
    'released',
  );

  assert.deepEqual(handled, ['release', 'peers']);
  gate.resolve();
  assert.equal((await slow).kind, 'released');
  assert.equal((await queued).kind, 'released');
  await opened.drain();
  assert.deepEqual(handled, ['release', 'peers', 'release']);
  assert.deepEqual(failures, []);
});

test('closing waits for a handler still running after its scan ended', async () => {
  const bound = await binding();
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  onTestFinished(() => gate.resolve());

  const { host: opened } = await host(bound, async () => {
    reached.resolve();
    await gate.promise;

    return released;
  });

  const slow = callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 10_000,
    undefined,
    true,
  );

  await within(reached.promise, 3000, 'the stalled handler');
  let closed = false;
  const closing = opened.close().then(() => (closed = true));
  await setImmediate();
  assert.equal(closed, false);
  gate.resolve();
  await closing;
  assert.equal((await slow).kind, 'released');
});

test('with no host reading the mailbox an arbitrated request is withdrawn at its deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const call = callControl(bound, { kind: 'peers' }, 1300, undefined, true);
  // the deadline passes during the inbox write, so the client goes straight to its withdrawal
  vi.setSystemTime(1300);

  await assert.rejects(call, (error: unknown) => {
    assert.ok(error instanceof ControlWithdrawn);
    assert.ok(error instanceof ControlTimeoutError);
    assert.doesNotMatch(error.message, /Query peers/);

    return true;
  });

  assert.deepEqual(await entries(inbox(bound)), []);
  assert.deepEqual(await entries(replies(bound)), []);
});

test('a handler that takes an arbitrated request in time and finishes after its deadline still replies', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  onTestFinished(() => finish.resolve());

  await host(bound, async () => {
    entered.resolve();
    await finish.promise;

    return released;
  });

  const calling = callControl(bound, { kind: 'peers' }, 2000, undefined, true);
  await within(entered.promise, 3000, 'the handler');
  // past the client's deadline, inside its further window
  vi.setSystemTime(2000 + window / 2);
  finish.resolve();
  assert.equal((await calling).kind, 'released');
});

/** an inbox written before its host opens, since a watch can miss a change made just after it starts and only a real client renotifies. */
async function mailbox(bound: ControlBinding, request: ControlRequest) {
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  await writeJson(join(inbox(bound), `${request.id}.json`), request);
}

const replied = async (path: string) =>
  (await files.readFile(path, 'utf8').catch(() => '')).endsWith('\n');

test('a taken request whose deadline passes right after the host reads the clock still runs', async ({
  signal,
}) => {
  const bound = await binding();
  const request = arbitrated(bound, Date.now() + 60_000);
  const lstat = files.lstat;
  const now = Date.now;
  let reads = 0;

  // the take's inbox recheck marks the moment; the clock then reads once before the deadline, and after it from then on
  vi.spyOn(files, 'lstat').mockImplementation(async (...args) => {
    const stats = await lstat(...args);

    if (String(args[0]).endsWith(`${request.id}.json`)) reads = 1;

    return stats;
  });

  vi.spyOn(Date, 'now').mockImplementation(() => {
    if (reads === 0) return now();

    return reads++ === 1 ? request.deadline - 1 : request.deadline + 1;
  });

  await mailbox(bound, request);
  const { failures } = await host(bound, async () => released);
  const reply = join(replies(bound), `${request.id}.json`);
  await eventually(signal, 'the reply', () => replied(reply));

  assert.deepEqual(JSON.parse(await files.readFile(reply, 'utf8')), {
    ...released,
    id: request.id,
  });

  assert.deepEqual(failures, []);
});

test('a version 2 request found past its deadline gets the not-handled reply and no dispatch', async ({
  signal,
}) => {
  const bound = await binding();
  const now = Date.now();
  // past its deadline and inside its reply retention however long a loaded host takes to reach it
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const request = arbitrated(bound, now - 100);
  let calls = 0;
  await mailbox(bound, request);

  const { failures } = await host(bound, async () => {
    calls++;

    return released;
  });

  const reply = join(replies(bound), `${request.id}.json`);
  await eventually(signal, 'the reply', () => replied(reply));

  assert.deepEqual(JSON.parse(await files.readFile(reply, 'utf8')), {
    kind: 'not-handled',
    id: request.id,
  });

  assert.equal(calls, 0);
  assert.deepEqual(failures, []);
});

test('a handler that never ran anything reports not-handled for version 2 only', async () => {
  const bound = await binding();

  await host(bound, async () => {
    throw new NotHandled();
  });

  await assert.rejects(
    callControl(bound, { kind: 'peers' }, Date.now() + 3000, undefined, true),
    ControlWithdrawn,
  );

  const outcome = await callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 3000,
  );

  assert.equal(outcome.kind, 'error');
});

test('a host that takes a request after its client withdrew and cleaned up removes its reply and does not dispatch', async () => {
  // the client's deadline passes only once the host has read the request
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  let calls = 0;
  const paused = pauseAfterRequestRead();

  const { host: opened, failures } = await host(bound, async () => {
    calls++;

    return released;
  });

  // the call can reject while the test still waits, so its handler is attached first
  const withdrawn = assert.rejects(
    callControl(bound, { kind: 'peers' }, 1300, undefined, true),
    ControlWithdrawn,
  );

  await paused.reached;
  vi.setSystemTime(1300);
  await withdrawn;
  paused.resume();
  await opened.drain();
  assert.equal(calls, 0);
  assert.deepEqual(await entries(replies(bound)), []);
  assert.deepEqual(await entries(inbox(bound)), []);
  assert.deepEqual(failures, []);
});

test('a withdrawal created between the host reading a request and taking it is skipped without failing the scan', async () => {
  const bound = await binding();
  // the request outlives the test, so its expiry can't stand in for the withdrawal
  const request = arbitrated(bound, Date.now() + 60_000);
  const calls: string[] = [];
  const paused = pauseAfterRequestRead();
  await mailbox(bound, request);

  const { failures } = await host(bound, async (received) => {
    calls.push(received.id);

    return released;
  });

  await paused.reached;

  await files.writeFile(join(replies(bound), `${request.id}.json`), '', {
    flag: 'wx',
  });

  paused.resume();

  const next = await callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 30_000,
    undefined,
    true,
  );

  assert.equal(next.kind, 'released');
  assert.equal(calls.includes(request.id), false);
  assert.deepEqual(failures, []);
});

test('a late reply stays until the host expires the exchange at its deadline plus two windows', async ({
  signal,
}) => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const request = arbitrated(bound, 1200);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  onTestFinished(() => finish.resolve());
  await mailbox(bound, request);

  const { host: opened } = await host(bound, async () => {
    entered.resolve();
    await finish.promise;

    return released;
  });

  await entered.promise;
  // the last moment before expiry, so a host that drops the exchange any earlier fails
  vi.setSystemTime(request.deadline + 2 * window - 1);
  finish.resolve();
  // the host's scan after the handler settles is where an early expiry would drop the exchange
  await opened.drain();
  assert.ok(await replied(join(replies(bound), `${request.id}.json`)));
  assert.equal((await entries(inbox(bound))).length, 1);
  vi.setSystemTime(request.deadline + 2 * window);

  // no further request wakes the host, so its own scan time removes both entries
  await eventually(
    signal,
    'the expired exchange',
    async () =>
      (await entries(inbox(bound))).length === 0 &&
      (await entries(replies(bound))).length === 0,
  );
});

test('a marker left by a withdrawal expires without another request', async () => {
  const bound = await binding();
  const request = arbitrated(bound, Date.now() + 200);
  const name = `${request.id}.json`;
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  await writeJson(join(inbox(bound), name), request);
  await files.writeFile(join(replies(bound), name), '');
  await host(bound, async () => released);

  await until(
    'the expired marker',
    async () =>
      (await entries(inbox(bound))).length === 0 &&
      (await entries(replies(bound))).length === 0,
    200,
  );

  assert.ok(Date.now() >= request.deadline + 2 * window);
});

test('a client that reaches its withdrawal after the host may be expiring the exchange reports unknown', async () => {
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));

  await assert.rejects(
    callControl(
      bound,
      { kind: 'peers' },
      Date.now() - 2 * window - 100,
      undefined,
      true,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof ControlWithdrawn));
      assert.match(error.message, /result unknown/);

      return true;
    },
  );

  assert.deepEqual(await entries(inbox(bound)), []);
  assert.deepEqual(await entries(replies(bound)), []);
});

test('a version 2 request sent to a host that does not arbitrate is refused without dispatch', async ({
  signal,
}) => {
  const bound = await binding();
  const request = arbitrated(bound, Date.now() + 60_000);
  let calls = 0;
  await mailbox(bound, request);

  await host(
    bound,
    async () => {
      calls++;

      return released;
    },
    false,
  );

  const reply = join(replies(bound), `${request.id}.json`);
  await eventually(signal, 'the reply', () => replied(reply));
  const refused = JSON.parse(await files.readFile(reply, 'utf8'));
  assert.equal(refused.kind, 'error');
  assert.match(refused.message, /version 2/);
  assert.equal(calls, 0);
});

test('a symlink planted at the reply path leaves a version 2 result unknown', async () => {
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));

  // the call can reject while the reply is still being planted, so its handler is attached first
  const unknown = assert.rejects(
    callControl(bound, { kind: 'peers' }, Date.now() + 500, undefined, true),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof ControlWithdrawn));
      assert.match(error.message, /result unknown/);

      return true;
    },
  );

  let id = '';

  await until('the published request', async () => {
    id =
      (await entries(inbox(bound)))
        .find((name) => name.endsWith('.json'))
        ?.slice(0, -5) ?? '';

    return !!id;
  });

  const forged = join(bound.directory, 'forged.json');
  await files.writeFile(forged, `${JSON.stringify({ ...released, id })}\n`);
  await files.symlink(forged, join(replies(bound), `${id}.json`));
  await unknown;
});

test('a failed inbox removal after a withdrawal leaves the reply in place', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const remove = files.rm;

  vi.spyOn(files, 'rm').mockImplementation(
    async (...args: Parameters<typeof files.rm>) => {
      if (String(args[0]).startsWith(inbox(bound)))
        throw new Error('inbox removal failed');

      return remove(...args);
    },
  );

  const call = callControl(bound, { kind: 'peers' }, 1300, undefined, true);
  vi.setSystemTime(1300);
  await assert.rejects(call, ControlWithdrawn);
  assert.equal((await entries(replies(bound))).length, 1);
  assert.equal((await entries(inbox(bound))).length, 1);
});

test('a stalled removal after a validated reply still returns that reply', async () => {
  const bound = await binding();
  await host(bound, async () => released);
  const bounds = stallRemovals();

  const result = await callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 3000,
    undefined,
    true,
  );

  assert.equal(result.kind, 'released');
  assert.deepEqual(bounds, [1000]);
});

/** a bounded call to a version 2 host: the control command's call. */
const bounded = (bound: ControlBinding, deadline: number) =>
  callControl(
    bound,
    { kind: 'peers' },
    deadline,
    undefined,
    true,
    undefined,
    true,
  );

/** resolves when the client tries to create its withdrawal marker, and holds that create forever when `hold` is set; the host's take makes the same create before `deadline`. */
function watchWithdrawal(
  bound: ControlBinding,
  deadline: number,
  hold = false,
) {
  const open = files.open;
  const attempted = Promise.withResolvers<void>();

  vi.spyOn(files, 'open').mockImplementation(
    (...args: Parameters<typeof files.open>) => {
      const [path, flags] = args;

      if (
        descriptorPath(String(path)).startsWith(replies(bound)) &&
        typeof flags === 'number' &&
        flags & constants.O_EXCL &&
        Date.now() >= deadline
      ) {
        attempted.resolve();

        if (hold) return new Promise<never>(() => {});
      }

      return open(...args);
    },
  );

  return attempted.promise;
}

test('a bounded call whose withdrawal never settles reports an unknown result at the end of its further window', async () => {
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));

  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
    now: 1000,
  });

  const deadline = 1300;
  const attempted = watchWithdrawal(bound, deadline, true);
  const call = bounded(bound, deadline);
  const done = settled(call);
  // the deadline passes during the inbox write, so the client goes straight to its withdrawal
  vi.setSystemTime(deadline);

  assert.equal(
    await Promise.race([
      attempted.then(() => 'attempted'),
      call.then(
        () => 'settled',
        () => 'settled',
      ),
    ]),
    'attempted',
    'the call settled before attempting its withdrawal',
  );

  vi.advanceTimersByTime(window - 1);
  await setImmediate();
  assert.ok(!done(), 'the cutoff fired before the end of the further window');
  vi.advanceTimersByTime(1);
  await setImmediate();
  assert.ok(done(), 'the cutoff did not fire at the end of the further window');

  await assert.rejects(call, (error: unknown) => {
    assert.ok(error instanceof ControlTimeoutError);
    assert.ok(!(error instanceof ControlWithdrawn));

    assert.equal(
      error.message,
      'Coordination result unknown. Query peers before doing work. The host did not reply before the deadline.',
    );

    return true;
  });
});

test('a bounded call that has entered withdrawal still returns a reply the host sends in its further window', async () => {
  // the deadline passes only once the host has taken the request
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  onTestFinished(() => finish.resolve());
  const deadline = 1300;
  const attempted = watchWithdrawal(bound, deadline);

  await host(bound, async () => {
    entered.resolve();
    await finish.promise;

    return released;
  });

  const calling = bounded(bound, deadline);
  await entered.promise;
  // exactly the deadline, so each step after it still gets the whole further window
  vi.setSystemTime(deadline);
  await attempted;
  finish.resolve();
  assert.equal((await calling).kind, 'released');
});

test('a bounded call keeps a reply validated before its last limit while the removals stall past it', async () => {
  // the host takes the request before its deadline however long it waits to scan; the clock passes the last limit only
  // while the removals stall
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  await host(bound, async () => released);
  const bounds = stallRemovals(() => vi.setSystemTime(1200 + window));
  const result = await bounded(bound, 1200);
  assert.ok(Date.now() >= 1200 + window, 'the removals ran past the limit');
  assert.equal(result.kind, 'released');
  assert.deepEqual(bounds, [1000]);
});
