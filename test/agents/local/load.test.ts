import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import * as files from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, onTestFinished, test, vi } from 'vitest';
import { localHost } from '../../../src/agents/local/host.js';
import {
  coldRefusals,
  ensureLoaded,
  prepareLocal,
  verifyLoaded,
} from '../../../src/agents/local/load.js';
import * as locks from '../../../src/persistence/lock.js';
import { studioHome } from '../../fixtures/opencode-home.js';
import { scratch } from '../../fixtures/scratch.js';

beforeEach(async () => {
  vi.stubEnv('HOME', await studioHome());

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
});

vi.mock('node:fs/promises', { spy: true });
const model = 'qwen/qwen4-35b-a3b';
const signal = new AbortController().signal;

const instance = (context: number, id = model) => ({
  id,
  config: { context_length: context },
});

const listed = (...instances: unknown[]) => ({
  type: 'llm',
  key: model,
  max_context_length: 65536,
  loaded_instances: instances,
});

const ready = listed(instance(65536));
const loaded = { modelKey: model, identifier: model, ttlMs: 600000 };
const path = 'vendor/qwen-mlx-4bit';
const endpoint = ['--host', '127.0.0.1', '--port', '1234'];
const inventory = ['ls', ...endpoint, '--json'];

interface Row {
  key: string;
  loaded_instances?: { id: string }[];
}

/** Simulate the loopback listing, inference that needs a loaded instance and the separate LM Studio CLI. */
function studio(
  models: unknown[],
  after: unknown[] = models,
  status: unknown = [loaded],
  pressure: 'normal' | 'warning' | 'critical' = 'normal',
) {
  const calls: string[][] = [];
  const redirects: (RequestRedirect | undefined)[] = [];
  const refreshes: unknown[] = [];
  let reads = 0;
  let current = models;

  const request: typeof fetch = async (url, init) => {
    redirects.push(init?.redirect);

    if (new URL(String(url)).pathname === '/api/v1/chat') {
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init.body)) as { model: string };
      refreshes.push(body);

      const serving = (current as Row[]).some(
        ({ key, loaded_instances }) =>
          key === body.model &&
          loaded_instances?.some(({ id }) => id === body.model),
      );

      return serving
        ? Response.json({ output: [] })
        : new Response('No models loaded', { status: 400 });
    }

    assert.equal(new URL(String(url)).pathname, '/api/v1/models');
    assert.equal(init?.method ?? 'GET', 'GET');
    reads++;

    return Response.json({ models: current });
  };

  const host = {
    pressure: async () => pressure,
    run: async (args: string[]) => {
      calls.push(args);

      if (args[0] === 'ls')
        return JSON.stringify([
          { type: 'llm', modelKey: (models[0] as { key: string }).key, path },
        ]);

      if (args[0] === 'load') {
        current = after;

        return '';
      }

      return JSON.stringify(status);
    },
  };

  return {
    calls,
    request,
    host,
    redirects,
    refreshes,
    reads: () => reads,
    expire() {
      current = [listed()];
    },
  };
}

test('a canonical warm instance suffices even beside an unrelated or custom instance, once its idle timer restarts', async () => {
  const f = studio([
    { type: 'embedding', key: 'other', max_context_length: null },
    listed(instance(8192, 'custom'), instance(131072)),
  ]);

  await ensureLoaded(model, signal, f.request, f.host);
  await verifyLoaded(model, signal, f.request);
  assert.deepEqual(f.calls, []);

  assert.deepEqual(f.refreshes, [
    { model, input: '.', max_output_tokens: 1, store: false },
  ]);

  assert.deepEqual(f.redirects, ['error', 'error', 'error']);
});

test('an instance that expires between the listing and its refresh is loaded again, unless pressure refuses first', async () => {
  for (const pressure of ['normal', 'critical'] as const) {
    const f = studio([ready], [ready], [loaded], pressure);
    const request = f.request;

    f.request = async (url, init) => {
      if (init?.method === 'POST') f.expire();

      return request(url, init);
    };

    const start = ensureLoaded(model, signal, f.request, f.host);

    if (pressure === 'normal') await start;
    else await assert.rejects(start, /memory pressure/);

    assert.equal(f.refreshes.length, 1);

    assert.deepEqual(
      f.calls.map((args) => args[0]),
      pressure === 'normal' ? ['ls', 'load', 'ps'] : [],
    );
  }
});

test('a refresh that fails for an instance LM Studio still lists fails the launch', async () => {
  const failed = `LM Studio did not restart the idle timeout of ${model}`;
  const cause = new TypeError('fetch failed');

  for (const [answer, expected] of [
    [
      () => new Response('unknown field', { status: 400 }),
      { message: `${failed}: /api/v1/chat answered 400: unknown field` },
    ],
    [
      () => {
        throw cause;
      },
      { message: `${failed}: the request to /api/v1/chat failed.`, cause },
    ],
  ] as const) {
    const f = studio([ready]);
    const request = f.request;

    f.request = async (url, init) =>
      init?.method === 'POST' ? answer() : request(url, init);

    await assert.rejects(
      ensureLoaded(model, signal, f.request, f.host),
      expected,
    );

    assert.deepEqual(f.calls, []);
    assert.equal(f.reads(), 2);
  }
});

test('a refresh unanswered past its wait continues on an instance the listing still shows', async () => {
  const timer = new AbortController();

  const waits = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(timer.signal);

  const expiry = new DOMException('Timed out', 'TimeoutError');
  const f = studio([ready]);
  const request = f.request;
  let reached: unknown;

  f.request = async (url, init) => {
    if (init?.method !== 'POST') return request(url, init);

    timer.abort(expiry);
    reached = init.signal?.reason;

    throw init.signal?.reason;
  };

  await ensureLoaded(model, signal, f.request, f.host);
  assert.equal(reached, expiry);
  assert.deepEqual(waits.mock.calls, [[5_000], [1_500]]);
  assert.deepEqual(f.calls, []);
  assert.equal(f.reads(), 2);
});

test('a listing left unanswered after an unanswered refresh fails the launch at the list deadline', async () => {
  const refreshTimer = new AbortController();
  const listTimer = new AbortController();

  const waits = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(refreshTimer.signal)
    .mockReturnValueOnce(listTimer.signal);

  const expiry = new DOMException('Timed out', 'TimeoutError');
  const f = studio([ready]);
  const request = f.request;

  f.request = async (url, init) => {
    const refresh = init?.method === 'POST';

    if (!refresh && f.reads() === 0) return request(url, init);

    (refresh ? refreshTimer : listTimer).abort(expiry);
    init?.signal?.throwIfAborted();

    return assert.fail(`${String(url)} ran without its deadline`);
  };

  await assert.rejects(ensureLoaded(model, signal, f.request, f.host), {
    message: 'LM Studio did not answer /api/v1/models within 1500 ms.',
    cause: expiry,
  });

  assert.deepEqual(waits.mock.calls, [[5_000], [1_500]]);
  assert.deepEqual(f.calls, []);
});

/** LM Studio's own CLI, which a cold launch needs whatever PATH a shell has. */
async function installLms() {
  const bin = join(homedir(), '.lmstudio', 'bin');
  await files.mkdir(bin, { recursive: true });
  await files.writeFile(join(bin, 'lms'), '#!/bin/sh\n');
  await files.chmod(join(bin, 'lms'), 0o755);
}

test('a cold launch is refused up front when the CLI is missing or its inventory names no single exact download', async () => {
  const rows = (...keys: string[]) =>
    JSON.stringify(keys.map((modelKey) => ({ type: 'llm', modelKey, path })));

  const host = (run: () => Promise<string>) => ({
    pressure: async () => 'normal' as const,
    run,
  });

  assert.deepEqual(await coldRefusals([], signal, host(assert.fail)), {});
  const missing = await coldRefusals([model], signal, host(assert.fail));
  assert.match(missing[model] ?? '', /needs LM Studio's own CLI at/);
  await installLms();

  assert.deepEqual(
    await coldRefusals(
      [model],
      signal,
      host(async () => rows(model)),
    ),
    {},
  );

  const ambiguous = await coldRefusals(
    [model],
    signal,
    host(async () => rows(model, model)),
  );

  assert.match(ambiguous[model] ?? '', /Cannot identify one exact path/);

  assert.deepEqual(
    await coldRefusals(
      [model],
      signal,
      host(async () => {
        throw new Error('A cold local launch needs the LM Studio CLI.');
      }),
    ),
    { [model]: 'A cold local launch needs the LM Studio CLI.' },
  );

  const stalled = new AbortController();

  const pending = coldRefusals(
    [model],
    stalled.signal,
    host(() => new Promise(() => {})),
  );

  stalled.abort(new Error('timed out'));
  assert.deepEqual(await pending, { [model]: 'timed out' });
});

test("the CLI runs from LM Studio's install directory before PATH, and a missing CLI says so", async () => {
  const bin = await scratch('witch-path-');
  vi.stubEnv('PATH', bin);

  await assert.rejects(
    localHost.run(['ls'], signal),
    /Install lms and put it on PATH/,
  );

  const stub = async (directory: string, label: string) => {
    await files.mkdir(directory, { recursive: true });

    await files.writeFile(
      join(directory, 'lms'),
      `#!/bin/sh\necho "${label}$@"\n`,
    );

    await files.chmod(join(directory, 'lms'), 0o755);
  };

  await stub(bin, 'path ');
  assert.equal((await localHost.run(['ls'], signal)).trim(), 'path ls');
  const home = await studioHome();
  await stub(join(home, '.lmstudio', 'bin'), 'install ');
  vi.stubEnv('HOME', home);

  assert.equal(
    (await localHost.run(['ls', '--json'], signal)).trim(),
    'install ls --json',
  );
});

test('JIT cannot start a cold load or bypass verification after a settings change', async () => {
  const warm = studio([ready]);
  await ensureLoaded(model, signal, warm.request, warm.host);
  const cold = studio([listed()], [ready]);
  vi.stubEnv('HOME', await studioHome(true));

  await assert.rejects(
    verifyLoaded(model, signal, warm.request),
    /Just.in.Time Model Loading/i,
  );

  await assert.rejects(
    ensureLoaded(model, signal, cold.request, cold.host),
    /Just.in.Time Model Loading/i,
  );

  assert.deepEqual(cold.calls, []);
});

test('a short canonical context and a custom ID each refuse without unloading', async () => {
  for (const instances of [
    [instance(8192)],
    [instance(65536, 'first')],
    [instance(8192), instance(65536, 'custom')],
    [instance(65536), instance(65536)],
    [{ id: model, config: {} }],
  ]) {
    const f = studio([listed(...instances)]);

    await assert.rejects(
      ensureLoaded(model, signal, f.request, f.host),
      /65536/,
    );

    assert.deepEqual(f.calls, []);
  }
});

test('only an explicit empty instance list permits loading, and only during preparation', async () => {
  for (const row of [
    { key: model },
    { ...listed(), max_context_length: 0 },
    { ...listed(), loaded_instances: null },
  ]) {
    const f = studio([row]);
    await assert.rejects(ensureLoaded(model, signal, f.request, f.host));
    assert.deepEqual(f.calls, []);
  }

  for (const rows of [[], [listed()]]) {
    const f = studio(rows);
    await assert.rejects(verifyLoaded(model, signal, f.request), /LM Studio/);
    assert.deepEqual(f.calls, []);
  }
});

test('a cold launch caps context and verifies what the server loaded', async () => {
  for (const [limit, wanted] of [
    [1048576, 131072],
    [65536, 65536],
  ] as const) {
    const row = { ...listed(), max_context_length: limit };
    const f = studio([row], [{ ...row, loaded_instances: [instance(wanted)] }]);
    await ensureLoaded(model, signal, f.request, f.host);

    assert.deepEqual(f.calls, [
      inventory,
      [
        'load',
        ...endpoint,
        '--exact',
        '--context-length',
        String(wanted),
        '--identifier',
        model,
        '--ttl',
        '600',
        '--',
        path,
      ],
      ['ps', ...endpoint, '--json'],
    ]);

    assert.equal(f.reads(), 3);
    assert.deepEqual(f.redirects, ['error', 'error', 'error']);
  }
});

test('an instance that appears during inventory is refreshed and reused, or refused, without a second load', async () => {
  const homes = await scratch('studio-');

  for (const arrival of [
    instance(65536),
    instance(65536, 'custom'),
    instance(8192),
  ]) {
    const row = listed();
    const f = studio([row], [ready]);
    const run = f.host.run;

    f.host.run = async (args) => {
      const output = await run(args);

      if (args[0] === 'ls') row.loaded_instances.push(arrival);

      return output;
    };

    const start = prepareLocal(model, signal, homes, f.request, f.host);

    const suitable =
      arrival.id === model && arrival.config.context_length === 65536;

    if (suitable) await start;
    else await assert.rejects(start, /65536/);

    assert.deepEqual(f.calls, [inventory]);
    assert.equal(f.reads(), 2);
    assert.equal(f.refreshes.length, suitable ? 1 : 0);
  }
});

test('an unconfirmed endpoint or ambiguous model never triggers a load', async () => {
  const exact = { type: 'llm', modelKey: model, path };

  for (const answer of [
    null,
    'unrelated diagnostic',
    [],
    [{ ...exact, modelKey: model + '-other' }],
    [{ ...exact, type: 'embedding' }],
    [{ ...exact, path: '' }],
    [exact, { ...exact, path: 'other' }],
    [exact, { ...exact, modelKey: 'other' }],
  ]) {
    const f = studio([listed()], [ready]);
    const run = f.host.run;

    f.host.run = async (args) => {
      await run(args);

      if (answer === null) throw new Error('server unavailable');

      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    };

    await assert.rejects(
      ensureLoaded(model, signal, f.request, f.host),
      /server unavailable|lms ls --host 127\.0\.0\.1 --port 1234 --json/,
    );

    assert.deepEqual(f.calls, [inventory]);
  }
});

test('a new instance needs its canonical ID, confirmed idle timeout and sufficient context', async () => {
  for (const [status, after] of [
    [[{ ...loaded, ttlMs: null }], [ready]],
    [[{ ...loaded, ttlMs: 600 }], [ready]],
    [[{ ...loaded, modelKey: 'other' }], [ready]],
    [[{ ...loaded, identifier: 'custom' }], [ready]],
    [[loaded, loaded], [ready]],
    [[], [ready]],
    [[loaded], []],
    [[loaded], [listed()]],
    [[loaded], [listed(instance(8192))]],
    [[loaded], [listed(instance(65536, 'other'))]],
  ] as const) {
    const f = studio([listed()], [...after], status);
    await assert.rejects(ensureLoaded(model, signal, f.request, f.host));

    assert.deepEqual(
      f.calls.map((args) => args[0]),
      ['ls', 'load', 'ps'],
    );
  }
});

test('an unconfirmed idle timeout directs the user to the same server Witch checked', async () => {
  const f = studio([listed()], [ready], [{ ...loaded, ttlMs: null }]);

  await assert.rejects(
    ensureLoaded(model, signal, f.request, f.host),
    /Check lms ps --host 127\.0\.0\.1 --port 1234 --json before retrying/,
  );

  assert.deepEqual(f.calls.at(-1), ['ps', ...endpoint, '--json']);
});

test('pressure rising during download inventory can block a cold load', async () => {
  for (const [key, pressure] of [
    [model, 'warning'],
    [model, 'critical'],
    ['qwen3.5-4b-mlx', 'critical'],
  ] as const) {
    const f = studio([{ ...listed(), key }]);
    const run = f.host.run;

    f.host.run = async (args) => {
      const output = await run(args);

      if (args[0] === 'ls') f.host.pressure = async () => pressure;

      return output;
    };

    await assert.rejects(
      ensureLoaded(key, signal, f.request, f.host),
      /memory pressure/,
    );

    assert.deepEqual(f.calls, [inventory]);
  }
});

test('a cold load respects current pressure, and a suitable warm instance is reused under pressure without another load', async () => {
  const small = 'qwen3.5-4b-mlx';

  for (const pressure of ['warning', 'critical'] as const) {
    for (const key of [model, small]) {
      const row = { ...listed(), key };
      const warm = { ...listed(instance(65536, key)), key };
      const reuse = studio([warm], [], [], pressure);
      await ensureLoaded(key, signal, reuse.request, reuse.host);
      assert.deepEqual(reuse.calls, []);

      const cold = studio(
        [row],
        [warm],
        [{ ...loaded, modelKey: key, identifier: key }],
        pressure,
      );

      const start = ensureLoaded(key, signal, cold.request, cold.host);

      if (pressure === 'warning' && key === small) {
        await start;
        assert.deepEqual(cold.calls[0], inventory);
        assert.equal(cold.calls[1]?.at(-1), path);
      } else {
        await assert.rejects(start, /memory pressure/);
        assert.deepEqual(cold.calls, []);
      }
    }
  }
});

test('a redirect during either listing or verification fails without following it', async () => {
  for (const at of [1, 2, 3]) {
    let count = 0;
    const options = studio([listed()], [ready]);

    const request: typeof fetch = async (url, init) => {
      if (++count === at && init?.redirect === 'error')
        throw new TypeError('redirect');

      return options.request(url, init);
    };

    await assert.rejects(
      ensureLoaded(model, signal, request, options.host),
      /LM Studio/,
    );

    assert.equal(count, at);

    if (at < 3) assert.deepEqual(options.calls, at === 1 ? [] : [inventory]);
  }
});

test('a local verification timeout identifies the LM Studio request', async () => {
  const timer = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timer.signal);
  const reason = new DOMException('Timed out', 'TimeoutError');

  await assert.rejects(
    verifyLoaded(model, signal, async (_, init) => {
      timer.abort(reason);
      init?.signal?.throwIfAborted();

      return Response.json({ models: [ready] });
    }),
    {
      message: 'LM Studio did not answer /api/v1/models within 1500 ms.',
      cause: reason,
    },
  );
});

test('a caller deadline keeps its own reason during local verification', async () => {
  const caller = new AbortController();
  const reason = new DOMException('Startup expired', 'TimeoutError');

  await assert.rejects(
    verifyLoaded(model, caller.signal, async () => {
      caller.abort(reason);

      return Response.json({ models: [ready] });
    }),
    (error: unknown) => error === reason,
  );
});

test('a cancelled load ends without verification or another mutation', async () => {
  const abort = new AbortController();
  const f = studio([listed()]);
  const run = f.host.run;

  f.host.run = async (args) => {
    const result = await run(args);

    if (args[0] === 'load') abort.abort();

    return result;
  };

  await assert.rejects(ensureLoaded(model, abort.signal, f.request, f.host), {
    name: 'AbortError',
  });

  assert.equal(f.reads(), 2);

  assert.deepEqual(
    f.calls.map((args) => args[0]),
    ['ls', 'load'],
  );
});

test('a failed load releases the lock for the next launch', async () => {
  const homes = await scratch('studio-');
  const failed = studio([listed()]);
  const run = failed.host.run;

  failed.host.run = async (args) => {
    if (args[0] === 'load') throw new Error('load failed');

    return run(args);
  };

  await assert.rejects(
    prepareLocal(model, signal, homes, failed.request, failed.host),
    /load failed/,
  );

  const [file] = await files.readdir(homes);

  const handle = await locks.tryOpenLocked(
    join(homes, file!),
    constants.O_RDWR,
  );

  assert.ok(handle);
  await handle.close();
  await prepareLocal(model, signal, homes, studio([ready]).request);
});

for (const stage of ['mkdir', 'acquire', 'close'] as const) {
  test(`local preparation cancels during ${stage} and closes even a late lock`, async () => {
    const homes = await scratch('studio-');
    const f = studio([ready]);
    const abort = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let closes = 0;

    const stall = () => {
      entered.resolve();

      return release.promise;
    };

    if (stage === 'mkdir')
      vi.spyOn(files, 'mkdir').mockImplementationOnce(() =>
        stall().then(() => undefined),
      );

    const original = locks.tryOpenLocked;

    vi.spyOn(locks, 'tryOpenLocked').mockImplementationOnce(async (...args) => {
      const handle = await original(...args);
      assert.ok(handle);
      const close = handle.close.bind(handle);

      vi.spyOn(handle, 'close').mockImplementation(async () => {
        closes++;

        if (stage === 'close') await stall();

        await close();
        closed.resolve();
      });

      if (stage === 'acquire') await stall();

      return handle;
    });

    const pending = prepareLocal(model, abort.signal, homes, f.request);

    try {
      await Promise.race([entered.promise, pending]);
      abort.abort();
      await assert.rejects(pending, { name: 'AbortError' });
    } finally {
      release.resolve();
    }

    if (stage !== 'mkdir') await closed.promise;

    assert.equal(closes, stage === 'mkdir' ? 0 : 1);
    assert.equal(f.reads(), stage === 'close' ? 1 : 0);
  });
}

test('a cancelled waiter never contacts the server', async () => {
  const homes = await scratch('studio-');
  const f = studio([ready]);
  const abort = new AbortController();
  const opening = locks.tryOpenLocked;

  const held = await locks.openLocked(
    join(homes, 'held'),
    constants.O_CREAT | constants.O_RDWR,
  );

  try {
    vi.spyOn(locks, 'tryOpenLocked').mockImplementationOnce(async () => {
      const handle = await opening(join(homes, 'held'), constants.O_RDWR);
      assert.equal(handle, undefined);
      abort.abort();

      return handle;
    });

    await assert.rejects(prepareLocal(model, abort.signal, homes, f.request), {
      name: 'AbortError',
    });

    // every request records its redirect option, so an empty list means no request of either kind
    assert.deepEqual(f.redirects, []);
  } finally {
    await held.close();
  }
});

test('a model LM Studio has not downloaded, a stopped server and a refused listing each say what to do', async () => {
  await assert.rejects(ensureLoaded(model, signal, studio([]).request), {
    message: `LM Studio has not downloaded ${model}; run \`lms get ${model}\``,
  });

  await assert.rejects(
    ensureLoaded(model, signal, async () => {
      throw new TypeError('fetch failed');
    }),
    { message: 'LM Studio is not answering; run `lms server start`' },
  );

  await assert.rejects(
    ensureLoaded(
      model,
      signal,
      async () => new Response('out of memory', { status: 500 }),
    ),
    { message: 'LM Studio answered /api/v1/models with 500: out of memory' },
  );
});

test('a malformed idle timeout report gives a useful diagnostic without echoing CLI output', async () => {
  const f = studio([listed()], [ready]);
  const run = f.host.run;

  f.host.run = async (args) =>
    args[0] === 'ps' ? 'unrelated diagnostic' : run(args);

  await assert.rejects(
    ensureLoaded(model, signal, f.request, f.host),
    (error: Error) => {
      assert.match(
        error.message,
        /lms ps --host 127\.0\.0\.1 --port 1234 --json/,
      );

      assert.doesNotMatch(error.message, /unrelated diagnostic/);

      return true;
    },
  );

  assert.equal(f.reads(), 2);
});
