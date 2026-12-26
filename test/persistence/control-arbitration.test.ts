import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  constants,
  promises as files,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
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
import type * as ControlWindow from '../../src/persistence/control-window.js';
import { writeJson } from '../../src/persistence/json.js';
import { binding, envelope } from '../fixtures/control-host.js';
import { descriptorPath } from '../fixtures/descriptor-path.js';
import { perl } from '../fixtures/held-perl.js';
import { scratch } from '../fixtures/scratch.js';
import { settled, until, within } from '../fixtures/within.js';

vi.mock('node:child_process', async (original) =>
  (await import('../fixtures/held-perl.js')).heldPerl(original),
);

vi.mock('node:timers/promises', async (original) => {
  const timers = await original<typeof timerPromises>();

  return {
    ...timers,
    // yield to mailbox I/O on each client poll. keep the independent removal bound.
    setTimeout: (ms: number, value: unknown, options?: { ref?: boolean }) =>
      ms === 25
        ? timers.setImmediate(value)
        : timerPromises.setTimeout(ms, value, options),
  };
});

vi.mock('../../src/persistence/control-window.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ControlWindow>()),
  controlWindow: 400,
}));

const window = 400;
const released: ControlOutcome = { kind: 'released' };
const inbox = (bound: ControlBinding) => join(bound.directory, 'inbox');
const replies = (bound: ControlBinding) => join(bound.directory, 'replies');

const entries = async (directory: string) =>
  (await files.readdir(directory)).sort();

/** what a mailbox root holds once its host has opened and no exchange is left. */
const mailboxRoot = ['doorbell', 'inbox', 'replies'];

const arbitrated = (bound: ControlBinding, deadline: number) =>
  ({ ...envelope(bound), version: 2, deadline }) satisfies ControlRequest;

/** finish hooks run in reverse order, so a test registers the release of any gate a handler waits on after this, or the close waits on that handler. */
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

  return { reached: reached.promise, resume: resume.resolve };
}

/** `milestone`, failing as soon as `call` settles first, so a call that fails early ends the wait and its rejection is handled. */
const before = <T>(
  milestone: Promise<T>,
  call: Promise<unknown>,
  what: string,
) =>
  Promise.race([
    milestone,
    call.then(() => {
      throw new Error(`the call settled before ${what}`);
    }),
  ]);

/** follows the host's read passes and the clients' reply reads. `ended(matches, call)` resolves with the id of the first request `matches` accepts once a successful host read pass ends after reading it, when every entry still listed has had its admission decision, and its client has made a protected read of its reply, so it is polling; it fails if `call` settles first. */
function decisions(bound: ControlBinding) {
  const read = files.readFile;
  const open = files.open;
  /** requests the host has read since its last successful pass ended. */
  const reading: ControlRequest[] = [];
  const decided: ControlRequest[] = [];
  const polled = new Set<string>();
  const waiters = new Set<() => void>();
  const notify = () => waiters.forEach((waiter) => waiter());

  vi.spyOn(files, 'readFile').mockImplementation(
    async (...args: Parameters<typeof files.readFile>) => {
      const text = await read(...args);

      if (typeof text !== 'string') return text;

      let json: unknown;

      try {
        json = JSON.parse(text);
      } catch {
        // a withdrawal marker or a partial reply
        return text;
      }

      const parsed = controlRequestSchema.safeParse(json);

      if (parsed.success) reading.push(parsed.data);

      return text;
    },
  );

  vi.spyOn(files, 'open').mockImplementation(
    (...args: Parameters<typeof files.open>) => {
      const [path, flags] = args;
      const file = descriptorPath(String(path));

      // the host's take and the client's withdrawal create the reply exclusively; a poll only reads it
      if (
        dirname(file) === replies(bound) &&
        !(typeof flags === 'number' && flags & constants.O_EXCL)
      ) {
        polled.add(basename(file, '.json'));
        notify();
      }

      return open(...args);
    },
  );

  const recovered = () => {
    decided.push(...reading.splice(0));
    notify();
  };

  const ended = (
    matches: (request: ControlRequest) => boolean,
    call: Promise<unknown>,
  ) => {
    const ready = Promise.withResolvers<string>();

    const waiter = () => {
      const request = decided.find(
        (candidate) => matches(candidate) && polled.has(candidate.id),
      );

      if (request) ready.resolve(request.id);
    };

    waiters.add(waiter);
    waiter();

    return before(ready.promise, call, 'the host decided on it').finally(() =>
      waiters.delete(waiter),
    );
  };

  return { recovered, ended };
}

/** the ids the host has started to take, recorded at entry to `take`, before its file operations. */
function takes() {
  const taking = vi.spyOn(
    ControlHost.prototype as unknown as {
      take(request: ControlRequest): Promise<unknown>;
    },
    'take',
  );

  return () => taking.mock.calls.map(([request]) => request.id);
}

/** the client's removal bound, the control path's only unreferenced delay, ends only on `end()`; `asked` resolves with its length. */
function holdRemovalBound() {
  const delay = timerPromises.setTimeout;
  const asked = Promise.withResolvers<number>();
  const ended = Promise.withResolvers<void>();

  const timer = vi.spyOn(timerPromises, 'setTimeout').mockImplementation(((
    ms?: number,
    value?: unknown,
    options?: { ref?: boolean },
  ) => {
    if (options?.ref !== false) return delay(ms, value, options);

    asked.resolve(ms!);

    return ended.promise.then(() => value);
  }) as typeof delay);

  return {
    asked: asked.promise,
    end: () => ended.resolve(),
    restore: () => timer.mockRestore(),
  };
}

/** holds every mailbox removal until the test finishes. `requested(call)` resolves with the length of the client's removal bound once it is asked for and a removal is held, and fails if `call` settles first; `end()` ends that bound. */
function stallRemovals(held?: () => void) {
  const rm = files.rm;
  const release = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const bound = holdRemovalBound();

  const holding = () => {
    held?.();
    reached.resolve();
  };

  const removal = vi
    .spyOn(files, 'rm')
    .mockImplementation(async (...args: Parameters<typeof files.rm>) => {
      holding();
      await release.promise;

      return rm(...args);
    });

  // macOS removes through a perl child
  perl.stall = () => {
    holding();

    return true;
  };

  onTestFinished(() => {
    release.resolve();
    perl.release();
    removal.mockRestore();
    bound.restore();
  });

  const requested = Promise.all([bound.asked, reached.promise]).then(
    ([ms]) => ms,
  );

  return {
    requested: (call: Promise<unknown>) =>
      before(requested, call, 'its removal bound'),
    end: bound.end,
  };
}

/** the file name of the request a client published to the inbox. */
async function published(bound: ControlBinding): Promise<string> {
  let name = '';

  await until('the published request', async () => {
    name =
      (await entries(inbox(bound))).find((entry) => entry.endsWith('.json')) ??
      '';

    return !!name;
  });

  return name;
}

/** child processes and pipes that keep the event loop alive. */
const childHandles = () =>
  process
    .getActiveResourcesInfo()
    .filter((type) => type === 'ProcessWrap' || type === 'PipeWrap').length;

test('a request queued behind a slow handler is withdrawn at its deadline and never runs', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const handled: string[] = [];
  const deadline = 1300;
  const scans = decisions(bound);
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
    scans.recovered,
  );

  onTestFinished(() => gate.resolve());

  const slow = callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 10_000,
    undefined,
    true,
  );

  // an early failed assertion ends the test before it settles
  slow.catch(() => {});
  await within(reached.promise, 3000, 'the slow handler');

  const withdrawn = callControl(
    bound,
    { kind: 'release', claim: randomUUID() },
    deadline,
    undefined,
    true,
  );

  const id = await scans.ended(
    (request) => request.deadline === deadline,
    withdrawn,
  );

  // checked before the clock moves: a taken request would keep the client polling on the frozen clock
  assert.ok(
    !taken().includes(id),
    'the host took a request behind a busy handler',
  );

  vi.setSystemTime(deadline);
  await assert.rejects(withdrawn, ControlWithdrawn);
  gate.resolve();
  assert.equal((await slow).kind, 'released');
  await opened.drain();
  assert.deepEqual(handled, ['peers']);
  assert.deepEqual(await entries(bound.directory), mailboxRoot);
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
  const scans = decisions(bound);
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
    scans.recovered,
  );

  onTestFinished(() => gate.resolve());

  const send = (action: ControlRequest['action'], deadline: number) =>
    callControl(bound, action, deadline, undefined, true);

  const release = () => ({ kind: 'release', claim: randomUUID() }) as const;
  const slow = send(release(), Date.now() + 10_000);
  // an early failed assertion ends the test before these settle
  slow.catch(() => {});
  await within(reached.promise, 3000, 'the stalled handler');
  const later = Date.now() + 20_000;
  const queued = send(release(), later);
  queued.catch(() => {});
  const withdrawn = send(release(), deadline);

  const ids = await Promise.all([
    scans.ended((request) => request.deadline === later, queued),
    scans.ended((request) => request.deadline === deadline, withdrawn),
  ]);

  // checked before the clock moves: a taken request would keep the client polling on the frozen clock
  assert.ok(
    ids.every((id) => !taken().includes(id)),
    'the host took a request behind a busy handler',
  );

  vi.setSystemTime(deadline);
  await assert.rejects(withdrawn, ControlWithdrawn);

  assert.equal(
    (await send({ kind: 'peers' }, Date.now() + 3000)).kind,
    'released',
  );

  assert.deepEqual(handled, ['release', 'peers']);
  // only the stalled release and the concurrent peers request; a queued release taken early fails here
  assert.equal(taken().length, 2);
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
  const scanned = Promise.withResolvers<void>();
  // seeded with no client, so nothing renotifies and no other scan can hold the close
  const request = arbitrated(bound, Date.now() + 60_000);
  await mailbox(bound, request);

  const { host: opened } = await host(
    bound,
    async () => {
      reached.resolve();
      await gate.promise;

      return released;
    },
    true,
    undefined,
    () => scanned.resolve(),
  );

  onTestFinished(() => gate.resolve());
  await within(reached.promise, 3000, 'the stalled handler');
  await scanned.promise;
  const bell = vi.spyOn(opened['bell']!, 'close');
  let closed = false;
  const closing = opened.close().then(() => (closed = true));
  // only the handler is left to hold the close
  await bell.mock.results[0]!.value;
  await setImmediate();
  assert.equal(closed, false);
  gate.resolve();
  await closing;

  assert.deepEqual(
    JSON.parse(
      await files.readFile(join(replies(bound), `${request.id}.json`), 'utf8'),
    ),
    { ...released, id: request.id },
  );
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

for (const change of ['replaced', 'restored'] as const)
  test(`a handled request stays unsafe to retry when replies is ${change} before withdrawal`, async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
    const bound = await binding();
    const original = join(bound.directory, 'original');
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let calls = 0;

    const { host: opened, failures } = await host(bound, async () => {
      calls++;
      entered.resolve();
      await finish.promise;

      return released;
    });

    onTestFinished(() => finish.resolve());

    const replace = async () => {
      await files.rename(replies(bound), original);
      await files.mkdir(replies(bound));
    };

    const paused = pauseAfterRequestRead();
    onTestFinished(() => paused.resume());
    const call = bounded(bound, 1300);
    await before(paused.reached, call, 'the host read the request');

    if (change === 'restored') await replace();

    paused.resume();
    await before(entered.promise, call, 'dispatch');

    if (change === 'restored') {
      await files.rename(replies(bound), join(bound.directory, 'held'));
      await files.rename(original, replies(bound));
    } else await replace();

    vi.setSystemTime(1300);

    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof ControlWithdrawn));
      assert.match(error.message, /result unknown/);
      assert.match(error.message, /another replies directory/);

      return true;
    });

    finish.resolve();
    await opened.drain();
    assert.equal(calls, 1);
    assert.deepEqual(failures, []);
  });

test('an inbox check failure after taking the reply reaches the client without dispatch', async () => {
  const bound = await binding();
  const lstat = files.lstat;
  let checks = 0;
  const handle = vi.fn(async () => released);

  vi.spyOn(files, 'lstat').mockImplementation(async (...args) => {
    if (dirname(String(args[0])) === inbox(bound) && ++checks === 2)
      throw Object.assign(new Error('inbox check failed'), { code: 'EIO' });

    return lstat(...args);
  });

  const { failures } = await host(bound, handle);
  const result = await bounded(bound, Date.now() + 3000);
  assert.equal(result.kind, 'error');
  assert.equal(result.message, 'inbox check failed');
  assert.equal(handle.mock.calls.length, 0);
  assert.deepEqual(failures, []);
  assert.deepEqual(await entries(bound.directory), mailboxRoot);
});

test('a handler that takes an arbitrated request in time and finishes after its deadline still replies', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  await host(bound, async () => {
    entered.resolve();
    await finish.promise;

    return released;
  });

  onTestFinished(() => finish.resolve());
  const calling = callControl(bound, { kind: 'peers' }, 2000, undefined, true);

  await within(
    before(entered.promise, calling, 'its handler ran'),
    3000,
    'the handler',
  );

  // past the client's deadline, inside its further window
  vi.setSystemTime(2000 + window / 2);
  finish.resolve();
  assert.equal((await calling).kind, 'released');
});

/** an inbox written before its host opens. nothing rings for a request written outside `callControl`, so the startup read answers it without waiting for the 1 s timed read. */
async function mailbox(bound: ControlBinding, request: ControlRequest) {
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  await writeJson(join(inbox(bound), `${request.id}.json`), request);
}

test('a taken request whose deadline passes right after the host reads the clock still runs', async () => {
  const bound = await binding();
  const request = arbitrated(bound, Date.now() + 60_000);
  const lstat = files.lstat;
  const now = Date.now;
  let reads = 0;
  let lookups = 0;

  // the take's inbox recheck, the request's second lookup after the scan's, marks the moment; the clock then reads once
  // before the deadline, and after it from then on
  vi.spyOn(files, 'lstat').mockImplementation(async (...args) => {
    const stats = await lstat(...args);

    if (String(args[0]).endsWith(`${request.id}.json`) && ++lookups === 2)
      reads = 1;

    return stats;
  });

  vi.spyOn(Date, 'now').mockImplementation(() => {
    if (reads === 0) return now();

    return reads++ === 1 ? request.deadline - 1 : request.deadline + 1;
  });

  await mailbox(bound, request);
  const { host: opened, failures } = await host(bound, async () => released);
  const reply = join(replies(bound), `${request.id}.json`);
  await opened.drain();

  assert.deepEqual(JSON.parse(await files.readFile(reply, 'utf8')), {
    ...released,
    id: request.id,
  });

  // the stub gave the reading just before the deadline and at least one after it
  assert.ok(
    reads > 2,
    "the clock never crossed the deadline after the take's recheck",
  );

  assert.deepEqual(failures, []);
});

test('a version 2 request found past its deadline gets the not-handled reply and no dispatch', async () => {
  const bound = await binding();
  const now = Date.now();
  // past its deadline and inside its reply retention however long a loaded host takes to reach it
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const request = arbitrated(bound, now - 100);
  let calls = 0;
  await mailbox(bound, request);

  const { host: opened, failures } = await host(bound, async () => {
    calls++;

    return released;
  });

  const reply = join(replies(bound), `${request.id}.json`);
  await opened.drain();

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

  onTestFinished(() => paused.resume());

  // the call can reject while the test still waits, so its handler is attached first
  const withdrawn = assert.rejects(
    callControl(bound, { kind: 'peers' }, 1300, undefined, true),
    ControlWithdrawn,
  );

  await before(paused.reached, withdrawn, 'the host read its request');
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

  onTestFinished(() => paused.resume());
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

for (const entry of ['late reply', 'withdrawal marker'] as const)
  test(`a ${entry} expires after two windows without another request`, async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
      now: 1000,
    });

    const bound = await binding();
    const request = arbitrated(bound, 1200);
    const last = request.deadline + 2 * window - 1;
    const name = `${request.id}.json`;
    const reply = join(replies(bound), name);
    const marker = join(bound.directory, name);
    await mailbox(bound, request);

    if (entry === 'withdrawal marker') {
      await files.writeFile(reply, '');
      await files.writeFile(marker, '');
    }

    const handle = vi.fn(async () => {
      vi.setSystemTime(last);

      return released;
    });

    const { host: opened, failures } = await host(bound, handle);
    await opened.drain();
    vi.advanceTimersByTime(last - Date.now());
    await opened.drain();
    assert.equal(handle.mock.calls.length, entry === 'late reply' ? 1 : 0);
    assert.deepEqual(await entries(inbox(bound)), [name]);
    assert.equal(await files.readFile(marker, 'utf8'), '');

    assert.equal(
      await files.readFile(reply, 'utf8'),
      entry === 'late reply'
        ? `${JSON.stringify({ ...released, id: request.id })}\n`
        : '',
    );

    vi.advanceTimersByTime(1);
    await opened.drain();
    assert.deepEqual(await entries(inbox(bound)), []);
    assert.deepEqual(await entries(replies(bound)), []);
    assert.deepEqual(await entries(bound.directory), mailboxRoot);
    assert.deepEqual(failures, []);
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

test('a version 2 request sent to a host that does not arbitrate is refused without dispatch', async () => {
  const bound = await binding();
  const request = arbitrated(bound, Date.now() + 60_000);
  let calls = 0;
  await mailbox(bound, request);

  const { host: opened } = await host(
    bound,
    async () => {
      calls++;

      return released;
    },
    false,
  );

  const reply = join(replies(bound), `${request.id}.json`);
  await opened.drain();
  const refused = JSON.parse(await files.readFile(reply, 'utf8'));
  assert.equal(refused.kind, 'error');
  assert.match(refused.message, /version 2/);
  assert.equal(calls, 0);
});

test('a version 1 client cannot infer a safe retry from a version 2 withdrawal reply', async () => {
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));

  vi.spyOn(files, 'readFile').mockImplementationOnce(
    async (path) =>
      `${JSON.stringify({ id: basename(String(path), '.json'), kind: 'not-handled' })}\n`,
  );

  await assert.rejects(
    callControl(bound, { kind: 'peers' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof ControlWithdrawn));
      assert.match(error.message, /result unknown/);
      assert.equal((error.cause as Error).name, 'ZodError');

      return true;
    },
  );
});

test('a version 2 client cannot write a request through a redirected inbox', async () => {
  const bound = await binding();
  const target = await scratch('witch-control-publication-');
  await files.symlink(target, inbox(bound));
  await files.mkdir(replies(bound));

  await assert.rejects(
    callControl(bound, { kind: 'peers' }, Date.now() - 1, undefined, true),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error.cause as NodeJS.ErrnoException).code, 'ELOOP');

      return true;
    },
  );

  assert.deepEqual(await entries(target), []);
});

test.runIf(process.platform === 'darwin')(
  'a replacement inbox gets no temporary request after the client opens the directory',
  async () => {
    const bound = await binding();
    const held = join(bound.directory, 'held');
    await files.mkdir(inbox(bound));
    await files.mkdir(replies(bound));
    const open = files.open;

    vi.spyOn(files, 'open').mockImplementationOnce(async (...args) => {
      assert.equal(args[0], inbox(bound));
      const directory = await open(...args);
      await files.rename(inbox(bound), held);
      await files.mkdir(inbox(bound));

      return directory;
    });

    await assert.rejects(
      callControl(bound, { kind: 'peers' }, Date.now() - 1, undefined, true),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error.cause as NodeJS.ErrnoException).code, 'ENOENT');

        return true;
      },
    );

    assert.deepEqual(await entries(inbox(bound)), []);
    assert.deepEqual(await entries(held), []);
  },
);

test('an inbox close failure after publication still lets the client receive the reply', async () => {
  const bound = await binding();
  await host(bound, async () => released);
  const open = files.open;
  let failed = false;

  const spy = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);

    if (descriptorPath(String(args[0])) === inbox(bound)) {
      spy.mockRestore();
      const close = handle.close.bind(handle);

      handle.close = async () => {
        await close();
        failed = true;

        throw new Error('inbox close failed');
      };
    }

    return handle;
  });

  const result = await callControl(
    bound,
    { kind: 'peers' },
    undefined,
    undefined,
    true,
  );

  assert.ok(failed);
  assert.equal(result.kind, 'released');
});

test('replacing the inbox after the temporary file opens cannot redirect publication', async () => {
  const bound = await binding();
  const held = join(bound.directory, 'held');
  const target = await scratch('witch-control-publication-');
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const open = files.open;

  const spy = vi
    .spyOn(files, 'open')
    .mockImplementation(async (...args: Parameters<typeof files.open>) => {
      const handle = await open(...args);

      try {
        const path = descriptorPath(String(args[0]));

        if (dirname(path) === inbox(bound) && path.endsWith('.tmp')) {
          await files.rename(inbox(bound), held);
          await files.symlink(target, inbox(bound));
          await files.writeFile(join(target, basename(path)), 'untouched');
        }

        return handle;
      } catch (error) {
        await handle.close();

        throw error;
      }
    });

  syncBuiltinESMExports();

  onTestFinished(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });

  // the replaced inbox cannot confirm withdrawal
  await assert.rejects(
    callControl(bound, { kind: 'peers' }, Date.now() - 1, undefined, true),
    /result unknown/,
  );

  const [name] = await entries(held);
  assert.ok(name && name.endsWith('.json'));

  const request = controlRequestSchema.parse(
    JSON.parse(await files.readFile(join(held, name), 'utf8')),
  );

  assert.equal(name, `${request.id}.json`);
  assert.deepEqual(request.action, { kind: 'peers' });
  const outside = await entries(target);
  assert.equal(outside.length, 1);
  assert.ok(outside[0]!.endsWith('.tmp'));

  assert.equal(
    await files.readFile(join(target, outside[0]!), 'utf8'),
    'untouched',
  );
});

for (const redirect of ['symlink', 'directory'] as const)
  test(`a version 2 re-notification cannot touch a replacement request through a new inbox ${redirect}`, async () => {
    const bound = await binding();
    await files.mkdir(inbox(bound));
    await files.mkdir(replies(bound));
    const target = await scratch('witch-control-touch-');
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const open = files.open;
    let replacement = '';

    vi.spyOn(files, 'open').mockImplementation(async (...args) => {
      const path = descriptorPath(String(args[0]));

      if (dirname(path) === replies(bound)) {
        if (replacement) throw new Error('unexpected second reply poll');

        await files.rename(inbox(bound), join(bound.directory, 'held'));

        if (redirect === 'symlink') await files.symlink(target, inbox(bound));
        else await files.mkdir(inbox(bound));

        replacement = join(inbox(bound), basename(path));
        await files.writeFile(replacement, 'untouched');
        await files.utimes(replacement, 1, 1);
        clock.mockReturnValue(101);
      }

      return open(...args);
    });

    await assert.rejects(
      callControl(bound, { kind: 'peers' }, undefined, undefined, true),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /result unknown/);

        if (redirect === 'symlink')
          assert.equal((error.cause as NodeJS.ErrnoException).code, 'ELOOP');
        else assert.match(error.message, /control request was replaced/);

        return true;
      },
    );

    assert.equal((await files.stat(replacement)).mtimeMs, 1000);
  });

test('a symlink planted at the reply path leaves a version 2 result unknown', async () => {
  // the deadline never passes, so the client is still polling when the link lands
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const open = files.open;
  const polled = Promise.withResolvers<string>();

  vi.spyOn(files, 'open').mockImplementation(
    (...args: Parameters<typeof files.open>) => {
      const path = descriptorPath(String(args[0]));

      if (path.startsWith(`${replies(bound)}/`))
        polled.resolve(basename(path, '.json'));

      return open(...args);
    },
  );

  // the call can reject while the reply is still being planted, so its handler is attached first
  const unknown = assert.rejects(
    callControl(bound, { kind: 'peers' }, 1500, undefined, true),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof ControlWithdrawn));
      assert.match(error.message, /result unknown/);
      // the protected read refused the planted link, rather than some earlier read failing
      assert.equal((error.cause as NodeJS.ErrnoException).code, 'ELOOP');

      return true;
    },
  );

  const id = await within(
    before(polled.promise, unknown, 'it polled for its reply'),
    3000,
    "the client's protected reply read",
  );

  const forged = join(bound.directory, 'forged.json');
  await files.writeFile(forged, `${JSON.stringify({ ...released, id })}\n`);
  await files.symlink(forged, join(replies(bound), `${id}.json`));
  await unknown;
});

for (const [gone, kept] of [
  ['replies', 'inbox'],
  ['inbox', 'replies'],
] as const)
  test(`a client's cleanup removes its ${kept} entry when the ${gone} directory is gone`, async () => {
    const bound = await binding();
    await files.mkdir(inbox(bound));
    await files.mkdir(replies(bound));
    const removalBound = holdRemovalBound();
    onTestFinished(removalBound.restore);
    const directory = join(bound.directory, gone);

    const calling = callControl(
      bound,
      { kind: 'peers' },
      Date.now() + 5000,
      undefined,
      true,
      () => renameSync(directory, `${directory}-original`),
    );

    const name = await published(bound);

    await writeJson(join(replies(bound), name), {
      kind: 'released',
      id: name.slice(0, -'.json'.length),
    });

    assert.equal((await calling).kind, 'released');
    assert.deepEqual(await entries(join(bound.directory, kept)), []);
  });

test("a client's cleanup ignores an inherited perl environment", async () => {
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const removalBound = holdRemovalBound();
  onTestFinished(removalBound.restore);
  // taint mode refuses an unlink of a name from the arguments
  vi.stubEnv('PERL5OPT', '-T');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const calling = callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 5000,
    undefined,
    true,
  );

  const name = await published(bound);

  await writeJson(join(replies(bound), name), {
    kind: 'released',
    id: name.slice(0, -'.json'.length),
  });

  assert.equal((await calling).kind, 'released');
  assert.deepEqual(await entries(inbox(bound)), []);
  assert.deepEqual(await entries(replies(bound)), []);
});

test("a client's cleanup removes its files through a mailbox spelled past a missing directory", async () => {
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const removalBound = holdRemovalBound();
  onTestFinished(removalBound.restore);

  const calling = callControl(
    { ...bound, directory: `${bound.directory}/missing/..` },
    { kind: 'peers' },
    Date.now() + 5000,
    undefined,
    true,
  );

  const name = await published(bound);

  await writeJson(join(replies(bound), name), {
    kind: 'released',
    id: name.slice(0, -'.json'.length),
  });

  assert.equal((await calling).kind, 'released');
  assert.deepEqual(await entries(inbox(bound)), []);
  assert.deepEqual(await entries(replies(bound)), []);
});

test('a failed inbox removal after a withdrawal leaves the reply in place', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  const bound = await binding();
  await files.mkdir(inbox(bound));
  await files.mkdir(replies(bound));
  const call = callControl(bound, { kind: 'peers' }, 1300, undefined, true);
  await published(bound);
  // a read-only directory refuses the unlink on both platforms' removal paths
  await files.chmod(inbox(bound), 0o500);
  onTestFinished(() => files.chmod(inbox(bound), 0o700));
  vi.setSystemTime(1300);
  await assert.rejects(call, ControlWithdrawn);
  assert.equal((await entries(replies(bound))).length, 1);
  assert.equal((await entries(inbox(bound))).length, 1);
  // even a host whose clock still allows dispatch must respect the withdrawal after a swap.
  await files.rename(replies(bound), join(bound.directory, 'original'));
  await files.mkdir(replies(bound));
  vi.setSystemTime(1200);
  const taken = takes();
  const handle = vi.fn(async () => released);
  const { host: opened, failures } = await host(bound, handle);
  await opened.drain();
  assert.equal(taken().length, 1);
  assert.equal(handle.mock.calls.length, 0);
  assert.deepEqual(failures, []);
});

test('a stalled removal after a validated reply still returns that reply and releases its child', async () => {
  const bound = await binding();
  await host(bound, async () => released);
  const baseline = childHandles();
  const removal = stallRemovals();

  const calling = callControl(
    bound,
    { kind: 'peers' },
    Date.now() + 3000,
    undefined,
    true,
  );

  assert.equal(await removal.requested(calling), 1000);
  removal.end();
  assert.equal((await calling).kind, 'released');
  assert.equal(childHandles(), baseline);
});

for (const redirect of ['inbox', 'replies'] as const)
  test(`a client's cleanup cannot delete through a redirected ${redirect}`, async () => {
    const bound = await binding();
    await files.mkdir(inbox(bound));
    await files.mkdir(replies(bound));
    const target = await scratch('witch-control-cleanup-target-');
    // the bound never ends, so the call returns only once its removals settle
    const removalBound = holdRemovalBound();
    onTestFinished(removalBound.restore);
    let name = '';

    // the redirect lands after validation and before the removals
    const calling = callControl(
      bound,
      { kind: 'peers' },
      Date.now() + 5000,
      undefined,
      true,
      () => {
        const directory = join(bound.directory, redirect);
        renameSync(directory, `${directory}-original`);
        writeFileSync(join(target, name), 'untouched');
        symlinkSync(target, directory);
      },
    );

    name = await published(bound);

    await writeJson(join(replies(bound), name), {
      kind: 'released',
      id: name.slice(0, -'.json'.length),
    });

    assert.equal((await calling).kind, 'released');
    assert.equal(await files.readFile(join(target, name), 'utf8'), 'untouched');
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

/** resolves when the client tries to create its withdrawal marker, and stalls that create until the test ends when `hold` is set; the host's take makes the same create before `deadline`. */
function watchWithdrawal(
  bound: ControlBinding,
  deadline: number,
  hold = false,
) {
  const open = files.open;
  const attempted = Promise.withResolvers<void>();
  const held = Promise.withResolvers<never>();
  // the held open fails once the test ends, so the lookup closes the directory handles it opened on Linux
  held.promise.catch(() => undefined);
  onTestFinished(() => held.reject(new Error('the held open was released')));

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

        if (hold) return held.promise;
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
  await before(attempted, call, 'attempting its withdrawal');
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
  const deadline = 1300;
  const attempted = watchWithdrawal(bound, deadline);

  await host(bound, async () => {
    entered.resolve();
    await finish.promise;

    return released;
  });

  onTestFinished(() => finish.resolve());
  const calling = bounded(bound, deadline);
  await before(entered.promise, calling, 'its handler ran');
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
  const removal = stallRemovals(() => vi.setSystemTime(1200 + window));
  const schedule = globalThis.setTimeout;
  const armed: { callback: () => void; timer: NodeJS.Timeout }[] = [];

  // only the client's timers in the control module, so the host's and the runner's stay untouched
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: () => void,
    ...rest: number[]
  ) => {
    const timer = schedule(callback, ...rest);
    const stack = new Error().stack ?? '';

    if (
      stack.includes('/persistence/control.') &&
      !stack.includes('ControlHost.')
    )
      armed.push({ callback, timer });

    return timer;
  }) as typeof setTimeout);

  const calling = bounded(bound, 1200);
  assert.equal(await removal.requested(calling), 1000);

  // any timer the call left running over the cleanup, such as a cutoff armed before it, fires here before the removal
  // bound ends; Node marks a fired or cleared timer `_destroyed`
  for (const { callback, timer } of armed)
    if (!(timer as unknown as { _destroyed: boolean })._destroyed) callback();

  removal.end();
  assert.equal((await calling).kind, 'released');
  assert.ok(Date.now() >= 1200 + window, 'the removals ran past the limit');
});
