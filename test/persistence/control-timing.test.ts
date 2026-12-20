import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { EventLoopUtilization } from 'node:perf_hooks';
import { onTestFinished, test, vi } from 'vitest';
import { controlTimingLog } from '../../src/core/coordination/control-timing-log.js';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import type {
  ControlBinding,
  ControlRequest,
} from '../../src/persistence/control.js';
import type { ControlTiming } from '../../src/persistence/control-timing.js';
import { writeJson } from '../../src/persistence/json.js';
import { StateStore } from '../../src/persistence/store.js';
import { binding, envelope, watching } from '../fixtures/control-host.js';
import { scratch } from '../fixtures/scratch.js';

const clock = () =>
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval'],
    now: 1000,
  });

/** inbox entries report the birth time set here for their id, so a test decides when each request's write began. */
function births(): Map<string, number> {
  const born = new Map<string, number>();
  const lstat = files.lstat.bind(files);

  vi.spyOn(files, 'lstat').mockImplementation((async (
    path: string,
    ...rest: []
  ) => {
    const stats = await lstat(path, ...rest);
    const at = born.get(basename(path, '.json'));

    return at === undefined ? stats : Object.assign(stats, { birthtimeMs: at });
  }) as typeof files.lstat);

  return born;
}

/** some tests write before the host opens, which is when it creates the inbox. */
async function send(bound: ControlBinding, request: ControlRequest) {
  await files.mkdir(join(bound.directory, 'inbox'), { recursive: true });

  await writeJson(
    join(bound.directory, 'inbox', `${request.id}.json`),
    request,
  );
}

/** a host whose handler waits on `hold` for the ids in it; `started` settles as each of `watched` reaches the handler. */
async function holdingHost(
  bound: ControlBinding,
  hold: Map<string, Promise<void>>,
  watched: ControlRequest[] = [],
) {
  const records: ControlTiming[] = [];

  const started = new Map(
    watched.map(({ id }) => [id, Promise.withResolvers<void>()]),
  );

  const host = await ControlHost.open(
    bound.directory,
    async (request) => {
      started.get(request.id)?.resolve();
      await hold.get(request.id);

      return { kind: 'released' };
    },
    (error) => assert.fail(String(error)),
    undefined,
    { concurrent: () => true, slow: (timing) => records.push(timing) },
  );

  const handling = (request: ControlRequest) =>
    started.get(request.id)!.promise;

  return { host, records, handling };
}

test('a prompt exchange records nothing, and a slow one records how long its handler held it', async () => {
  clock();
  const born = births();
  const quick = await binding();
  const prompt = envelope(quick);
  born.set(prompt.id, Date.now());
  await send(quick, prompt);
  const answered = await holdingHost(quick, new Map());

  try {
    await answered.host.drain();
    assert.deepEqual(answered.records, []);
  } finally {
    await answered.host.close();
  }

  const bound = await binding();
  const gate = Promise.withResolvers<void>();
  const slow = envelope(bound);
  slow.deadline = Date.now() + 30_000;
  born.set(slow.id, Date.now());
  await send(bound, slow);

  const { host, records, handling } = await holdingHost(
    bound,
    new Map([[slow.id, gate.promise]]),
    [slow],
  );

  try {
    await handling(slow);
    vi.advanceTimersByTime(12_000);
    gate.resolve();
    await host.drain();
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record!.outcome, 'replied');
    assert.equal(record!.settled! - record!.handled!, 12_000);
    assert.ok(record!.synced! >= 12_000);
  } finally {
    gate.resolve();
    await host.close();
  }
});

test('a handler that settles after its request expires is recorded as expired, with no reply', async () => {
  clock();
  const bound = await binding();
  const born = births();
  const gate = Promise.withResolvers<void>();
  const request = envelope(bound);
  born.set(request.id, Date.now());
  await send(bound, request);

  const { host, records, handling } = await holdingHost(
    bound,
    new Map([[request.id, gate.promise]]),
    [request],
  );

  try {
    await handling(request);
    vi.advanceTimersByTime(6000);
    gate.resolve();
    await host.drain();
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record!.outcome, 'expired');
    assert.equal(record!.settled, 6000);
    assert.equal(record!.written, undefined);
    assert.equal(record!.synced, undefined);

    await assert.rejects(
      files.access(join(bound.directory, 'replies', `${request.id}.json`)),
    );
  } finally {
    gate.resolve();
    await host.close();
  }
});

test('a request written long before the host reads it is recorded with the wait before its pass', async () => {
  clock();
  const bound = await binding();
  const born = births();
  const request = envelope(bound);
  born.set(request.id, Date.now() - 15_000);
  await send(bound, request);
  const { host, records } = await holdingHost(bound, new Map());

  try {
    await host.drain();
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record!.outcome, 'replied');
    assert.equal(record!.pass.started, 15_000);
    assert.equal(record!.handled, 15_000);
    assert.equal(record!.synced, 15_000);
  } finally {
    await host.close();
  }
});

test('a request created during a fallback listing measures loop activity only up to the pass start', async () => {
  clock();
  const bound = await binding();
  const born = births();
  const { host, records } = await holdingHost(bound, new Map());
  const gate = Promise.withResolvers<void>();

  try {
    await host.drain();
    const list = files.readdir;

    vi.spyOn(files, 'readdir').mockImplementationOnce(async (...args) => {
      await gate.promise;

      return list(...args);
    });

    vi.advanceTimersByTime(1000);
    vi.advanceTimersByTime(2000);
    host.sample();
    vi.advanceTimersByTime(400);
    const request = { ...envelope(bound), deadline: Date.now() + 30_000 };
    born.set(request.id, Date.now());
    await send(bound, request);
    vi.advanceTimersByTime(10_500);
    gate.resolve();
    await host.drain();
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record!.pass.cause, 'timer');
    assert.equal(record!.pass.started, -2400);
    assert.deepEqual(record!.loop, { active: 0, window: 0, age: 2400 });
  } finally {
    gate.resolve();
    await host.close();
  }
});

test('a loop blocked between a write and its read pass shows as active time from a sample just before the write', async () => {
  clock();
  let active = 0;
  const utilization = performance.eventLoopUtilization.bind(performance);

  vi.spyOn(performance, 'eventLoopUtilization').mockImplementation(((
    later?: EventLoopUtilization,
    earlier?: EventLoopUtilization,
  ) =>
    later && earlier
      ? { ...utilization(), active: later.active - earlier.active }
      : {
          ...utilization(),
          active,
        }) as typeof performance.eventLoopUtilization);

  const bound = await binding();
  const born = births();
  const request = envelope(bound);

  const { host, records, handling } = await holdingHost(bound, new Map(), [
    request,
  ]);

  try {
    await host.drain();
    await watching(bound.directory);
    vi.advanceTimersByTime(2000);
    // the fallback pass this starts must finish before the sample, so only the write's pass lists the request
    await host.drain();
    // what the coordination tick takes every 2 s
    host.sample();
    const written = Date.now() + 500;
    active = 20_000;
    vi.setSystemTime(written + 19_500);
    request.deadline = Date.now() + 30_000;
    born.set(request.id, written);
    await send(bound, request);
    await handling(request);
    await host.drain();
    assert.equal(records.length, 1);
    const { loop } = records[0]!;
    assert.equal(loop.active, 20_000);
    assert.equal(loop.age, 500);
    assert.equal(loop.window, 20_000);
  } finally {
    await host.close();
  }
});

test('the coordination log appends each record, and a failed append shows until the next one succeeds', async () => {
  const root = await scratch('witch-control-timing-');
  const store = await StateStore.open(root);
  const failed = Promise.withResolvers<unknown>();
  const recovered = Promise.withResolvers<void>();
  let recoveries = 0;

  const log = controlTimingLog(store, failed.resolve, () => {
    recoveries++;
    recovered.resolve();
  });

  const timing: ControlTiming = {
    action: 'familiar-update',
    version: 1,
    outcome: 'expired',
    pass: { cause: 'change', requested: 85_000, started: 85_010 },
    checked: 85_020,
    read: 85_030,
    handled: 85_031,
    settled: 85_032,
    loop: { active: 3, window: 86_000, age: 1000 },
  };

  // a directory where the log belongs fails the append
  const file = join(root, 'control-timing.jsonl');
  await files.mkdir(file);
  log('familiar')(timing);

  assert.equal(
    ((await failed.promise) as NodeJS.ErrnoException).code,
    'EISDIR',
  );

  assert.equal(recoveries, 0);
  await files.rmdir(file);
  log('familiar')(timing);
  await recovered.promise;
  const lines = (await files.readFile(file, 'utf8')).split('\n').slice(1);
  assert.equal(lines.length, 1);

  const { at, pid, mailbox, ...saved } = JSON.parse(lines[0]!) as Record<
    string,
    unknown
  >;

  assert.ok(typeof at === 'string');
  assert.equal(pid, process.pid);
  assert.equal(mailbox, 'familiar');
  assert.deepEqual(saved, timing);
});

test('a client whose write outlasts its deadline says how long the write took', async () => {
  clock();
  const bound = await binding();
  await files.mkdir(join(bound.directory, 'inbox'));
  const rename = files.rename.bind(files);

  vi.spyOn(files, 'rename').mockImplementation((async (
    ...args: Parameters<typeof files.rename>
  ) => {
    vi.setSystemTime(Date.now() + 11_400);

    return rename(...args);
  }) as typeof files.rename);

  syncBuiltinESMExports();

  onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  await assert.rejects(
    callControl(
      bound,
      { kind: 'release', claim: randomUUID() },
      Date.now() + 5000,
    ),
    /The host did not reply before the deadline\. Writing the request took 11 s\.$/,
  );
});
