import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ensureLoaded, localContext } from '../../../src/agents/local/load.js';

const model = 'qwen/qwen4-35b-a3b';

/** a stand-in LM Studio that lists `models` and records every other call. */
function studio(models: unknown[]) {
  const calls: { path: string; body: unknown }[] = [];

  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;

    if (init?.method === 'POST')
      calls.push({ path, body: JSON.parse(String(init.body)) });

    return new Response(
      JSON.stringify(path.endsWith('/models') ? { models } : {}),
    );
  }) as typeof fetch;

  return { calls, request };
}

const signal = new AbortController().signal;

test('a model already loaded with enough context is left as it is', async () => {
  const { calls, request } = studio([
    {
      key: model,
      max_context_length: 1_048_576,
      loaded_instances: [
        { id: model, config: { context_length: localContext } },
      ],
    },
  ]);

  await ensureLoaded(model, signal, request);
  assert.deepEqual(calls, []);
});

test('a model that is not loaded is loaded with the familiar context', async () => {
  const { calls, request } = studio([
    { key: model, max_context_length: 1_048_576, loaded_instances: [] },
  ]);

  await ensureLoaded(model, signal, request);

  assert.deepEqual(calls, [
    {
      path: '/api/v1/models/load',
      body: { model, context_length: localContext },
    },
  ]);
});

test("a model loaded with LM Studio's small default context is unloaded and loaded again, up to the model's own limit", async () => {
  const { calls, request } = studio([
    {
      key: model,
      max_context_length: 65_536,
      loaded_instances: [{ id: 'first', config: { context_length: 8192 } }],
    },
  ]);

  await ensureLoaded(model, signal, request);

  assert.deepEqual(calls, [
    { path: '/api/v1/models/unload', body: { instance_id: 'first' } },
    { path: '/api/v1/models/load', body: { model, context_length: 65_536 } },
  ]);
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
