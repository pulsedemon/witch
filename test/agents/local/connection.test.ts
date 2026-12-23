import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, onTestFinished, test, vi } from 'vitest';
import * as discovery from '../../../src/agents/local/connection.js';
import { localHost } from '../../../src/agents/local/host.js';
import * as hosted from '../../../src/agents/opencode/connection.js';
import { checkConnections } from '../../../src/core/runtime/familiar-only.js';
import { studioHome } from '../../fixtures/opencode-home.js';

beforeEach(async () => {
  vi.stubEnv('HOME', await studioHome());

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
});

const { checkLocalConnection } = discovery;
const qwen = 'qwen/qwen4-35b-a3b';
const laguna = 'poolside/laguna-s-2.1';

const serving = (ids: string[], status = 200) =>
  (async (url) => {
    assert.equal(String(url), 'http://127.0.0.1:1234/api/v1/models');

    return Response.json(
      {
        models: ids.map((key) => ({ type: 'llm', key, loaded_instances: [] })),
      },
      { status },
    );
  }) as typeof fetch;

test('discovery includes downloaded but unloaded models with JIT disabled', async () => {
  for (const [ids, wanted] of [
    [[], []],
    [['other'], []],
    [[qwen], [qwen]],
    [
      ['qwen3.5-4b-mlx', qwen],
      [qwen, 'qwen3.5-4b-mlx'],
    ],
    [[laguna, laguna, 'other'], [laguna]],
    [
      [laguna, qwen],
      [qwen, laguna],
    ],
  ] as const)
    assert.deepEqual(
      await checkLocalConnection(undefined, serving([...ids])),
      wanted,
    );
});

test('discovery requires an explicit JIT opt-out for the configured port', async () => {
  const home = await studioHome();
  vi.stubEnv('HOME', home);

  const config = join(
    home,
    '.lmstudio',
    '.internal',
    'http-server-config.json',
  );

  for (const body of [
    '{"port":1234,"justInTimeModelLoading":true}',
    '{"port":4321,"justInTimeModelLoading":false}',
    '{"port":1234}',
    'not JSON',
  ]) {
    await writeFile(config, body);

    assert.deepEqual(
      await checkLocalConnection(undefined, serving([qwen])),
      [],
    );
  }
});

test('a bad, stopped or redirecting server cannot retain a previous local route', async () => {
  assert.deepEqual(await checkLocalConnection(undefined, serving([qwen])), [
    qwen,
  ]);

  assert.deepEqual(
    await checkLocalConnection(undefined, serving([qwen], 500)),
    [],
  );

  assert.deepEqual(
    await checkLocalConnection(undefined, async () =>
      Response.json({ bad: true }),
    ),
    [],
  );

  let redirect: RequestRedirect | undefined;

  const result = await checkLocalConnection(undefined, async (_, init) => {
    redirect = init?.redirect;

    throw new TypeError('redirect');
  });

  assert.equal(redirect, 'error');
  assert.deepEqual(result, []);
});

test('a cancelled older probe cannot return a snapshot after a newer one', async () => {
  const abort = new AbortController();
  const reply = Promise.withResolvers<Response>();
  const pending = checkLocalConnection(abort.signal, () => reply.promise);
  abort.abort();

  assert.deepEqual(await checkLocalConnection(undefined, serving([laguna])), [
    laguna,
  ]);

  reply.resolve(Response.json({ models: [{ type: 'llm', key: qwen }] }));
  assert.equal(await pending, undefined);
});

test('an already-aborted caller gets no answer and sends no request', async () => {
  let asked = 0;

  assert.equal(
    await checkLocalConnection(AbortSignal.abort(), async () => {
      asked++;

      return new Response('{}');
    }),
    undefined,
  );

  assert.equal(asked, 0);
});

test('a stalled pressure probe cannot withhold either connection result', async () => {
  const reply = Promise.withResolvers<readonly string[]>();
  const pressure = Promise.withResolvers<'warning'>();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  vi.spyOn(hosted, 'checkOpencodeConnection').mockResolvedValue(true);
  vi.spyOn(discovery, 'checkLocalConnection').mockReturnValue(reply.promise);

  const probe = vi
    .spyOn(localHost, 'pressure')
    .mockReturnValue(pressure.promise);

  const pending = checkConnections();

  try {
    assert.equal(probe.mock.calls.length, 1);
    deadline.abort();
    reply.resolve([qwen]);
    const result = await pending;
    assert.equal(result.opencode, true);
    assert.deepEqual(result.local, [qwen]);
    pressure.resolve('warning');
    assert.equal(result.localPressure, undefined);
  } finally {
    reply.resolve([qwen]);
    pressure.resolve('warning');
    await pending;
  }
});

test('availability counts unloaded language models outside the routing allowlist and clears on a failed read', async () => {
  const signal = new AbortController().signal;

  assert.equal(
    await discovery.localAvailable(signal, serving(['other'])),
    true,
  );

  assert.equal(await discovery.localAvailable(signal, serving([])), false);

  assert.equal(
    await discovery.localAvailable(signal, serving([qwen], 500)),
    false,
  );

  assert.equal(
    await discovery.localAvailable(signal, async () =>
      Response.json({ models: [{ key: 'other', type: 'embedding' }] }),
    ),
    false,
  );
});
