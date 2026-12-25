// Only the wrapper's LM Studio requests are scripted. The opencode fixture uses real HTTP.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import process from 'node:process';

const { fetch: request, URL, Request, Response } = globalThis;
const model = 'qwen/qwen4-35b-a3b';
const mode = process.env.WITCH_TEST_STUDIO;
let reads = 0;

// In the contention test both wrappers share one scripted model in the parent.
function exchange(call) {
  return new Promise((resolve) => {
    process.once('message', resolve);
    process.send('studio:' + call);
  });
}

// The compiled wrapper must never start the machine's real LM Studio CLI.
globalThis.fixtureStudio = {
  pressure: async () => 'normal',
  run: async (args) => {
    const call = 'lms ' + args.join(' ');
    appendFileSync('studio-calls', call + '\n');

    if (mode !== 'shared') throw new Error('Unexpected ' + call);

    return JSON.stringify(await exchange(call));
  },
};

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);

    if (!url.endsWith('/agents/local/host.js')) return loaded;

    // Keep the production command construction and replace only the host operations.
    return {
      ...loaded,
      source:
        String(loaded.source) +
        '\nObject.assign(localHost, globalThis.fixtureStudio);',
    };
  },
});

if (mode === 'shared') {
  globalThis.waitForStudioLock = () => exchange('contended');

  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);

      if (!url.endsWith('/agents/local/load.js')) return loaded;

      const source = String(loaded.source).replace(
        /await delay\(25, undefined, \{ signal \}\)/,
        'await globalThis.waitForStudioLock()',
      );

      if (source === String(loaded.source))
        throw new Error('Missing local lock retry');

      return { ...loaded, source };
    },
  });
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);

  if (url.origin !== 'http://127.0.0.1:1234') return request(input, init);

  const call = `${init?.method ?? 'GET'} ${url.pathname}`;
  appendFileSync('studio-calls', call + '\n');

  if (mode === 'stopped') throw new TypeError('connection refused');

  if (mode === 'shared') return Response.json(await exchange(call));

  // the refresh of a warm instance's idle timer.
  if (call === 'POST /api/v1/chat') return Response.json({ output: [] });

  if (call !== 'GET /api/v1/models')
    throw new Error(`Unexpected LM Studio request: ${call}`);

  const shortened = ++reads === Number(mode);

  return Response.json({
    models: [
      {
        type: 'llm',
        key: model,
        max_context_length: 262144,
        loaded_instances: [
          { id: model, config: { context_length: shortened ? 8192 : 131072 } },
        ],
      },
    ],
  });
};
