import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import * as files from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  ensureLoaded,
  prepareLocal,
  verifyLoaded,
} from '../../../src/agents/local/load.js';
import * as locks from '../../../src/persistence/lock.js';
import { scratch } from '../../fixtures/scratch.js';

vi.mock('node:fs/promises', { spy: true });
const model = 'qwen/qwen4-35b-a3b';
const signal = new AbortController().signal;

const instance = (context: number, id = model) => ({
  id,
  config: { context_length: context },
});

const listed = (...instances: unknown[]) => ({
  key: model,
  max_context_length: 65536,
  loaded_instances: instances,
});

const ready = listed(instance(65536));
const loaded = { status: 'loaded', instance_id: model };

/** LM Studio list replies in order, with a separate response for the load POST. */
function studio(
  models: unknown[],
  after: unknown[] = models,
  result: unknown = loaded,
) {
  const calls: { path: string; body: unknown }[] = [];
  const redirects: (RequestRedirect | undefined)[] = [];
  let reads = 0;

  const request: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    redirects.push(init?.redirect);

    if (init?.method === 'POST') {
      calls.push({ path, body: JSON.parse(String(init.body)) });

      return Response.json(result);
    }

    return Response.json({ models: reads++ ? after : models });
  };

  return { calls, request, redirects, reads: () => reads };
}

test('a canonical warm instance suffices even beside an unrelated or custom instance', async () => {
  const f = studio([
    { key: 'other', max_context_length: null },
    listed(instance(8192, 'custom'), instance(131072)),
  ]);

  await ensureLoaded(model, signal, f.request);
  await verifyLoaded(model, signal, f.request);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.redirects, ['error', 'error']);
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
    await assert.rejects(ensureLoaded(model, signal, f.request), /65536/);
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
    await assert.rejects(ensureLoaded(model, signal, f.request));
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
    await ensureLoaded(model, signal, f.request);

    assert.deepEqual(f.calls, [
      { path: '/api/v1/models/load', body: { model, context_length: wanted } },
    ]);

    assert.equal(f.reads(), 2);
    assert.deepEqual(f.redirects, ['error', 'error', 'error']);
  }
});

test('a load that cannot be verified never prompts a second mutation', async () => {
  for (const [result, after] of [
    [{ ...loaded, status: 'failed' }, [ready]],
    [{ ...loaded, instance_id: 'other' }, [ready]],
    [loaded, []],
    [loaded, [listed()]],
    [loaded, [listed(instance(8192))]],
    [loaded, [listed(instance(65536, 'other'))]],
  ] as const) {
    const f = studio([listed()], [...after], result);
    await assert.rejects(ensureLoaded(model, signal, f.request));

    assert.deepEqual(
      f.calls.map(({ path }) => path),
      ['/api/v1/models/load'],
    );
  }
});

test('a redirect during listing or loading fails without following it', async () => {
  for (const at of [1, 2]) {
    let count = 0;
    const options = studio([listed()]);

    const request: typeof fetch = async (url, init) => {
      if (++count === at && init?.redirect === 'error')
        throw new TypeError('redirect');

      return options.request(url, init);
    };

    await assert.rejects(ensureLoaded(model, signal, request), /LM Studio/);
    assert.equal(count, at);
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

  const request: typeof fetch = async (url, init) => {
    const response = await f.request(url, init);

    if (init?.method === 'POST') abort.abort();

    return response;
  };

  await assert.rejects(ensureLoaded(model, abort.signal, request), {
    name: 'AbortError',
  });

  assert.equal(f.reads(), 1);
  assert.equal(f.calls.length, 1);
});

test('a failed load releases the lock for the next launch', async () => {
  const homes = await scratch('studio-');
  const failed = studio([listed()], [], { status: 'failed' });
  await assert.rejects(prepareLocal(model, signal, homes, failed.request));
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

    assert.equal(f.reads(), 0);
  } finally {
    await held.close();
  }
});

test('a model LM Studio has not downloaded, a stopped server and a refused load each say what to do', async () => {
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
